/* 素材サバイバル CPU v8.3 (Step 1 戦術強化版):
 *  - 土台: v8.2 進化重み (69パラメータ) + ValueNet v8.2 (159 -> 96 -> 48 -> 4)
 *  - 強化1: 同マスハンマー4方向のバグ修正＆厳密評価（シミュレータ・ブラウザ版両対応）
 *  - 強化2: 王冠選択 (crownChoice)・破棄選択 (chooseDiscard) の ValueNet 直接評価化
 *  - 強化3: 探索候補の複線化（攻撃温存・別ターゲット/別武器/ハンマー別方向・村の別クラフト）
 *           ＋ 1-ply ValueNet ゲーティングによる有望バリエーション厳選注入
 *  - 強化4: ブラウザ版 executePlan が探索で選んだ plan.attack（温存/ターゲット/方向）を忠実実行
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Sim = require('./sim_engine.js');
const PolicyV6 = require('./cpu_policy.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');
const PolicyV82 = require('./cpu_policy_v8_2.js');
const VN = require('./value_net_v8_1.js');

const {
  C, CELL_COUNT, R, CENTER, RECIPES, CARDINAL_DIRS,
  MASK_WORDS, RANGE_TO_ID, VILLAGE_MASK, STOP_MASK, ATTACKERS_MASK,
  DIST_TO_VILLAGE, DIST_TO_RES, MOBILITY_SCORE,
  cellType, mountainResource, manhattan, enumerateStops, findExactPath,
  canHitAt, hammerKnockDest, createRng
} = Sim;

const {
  CENTER_DIST,
  DIST_COST_TO_CENTER,
  MIN_CENTER_DIST_STOP,
  AVG_NEXT_CENTER_DIST_NO_SHOE,
  AVG_NEXT_CENTER_DIST_SHOE,
  calcMyCrownGain,
  calcMyCrownLossRisk,
  fillR5CrownWinProbs
} = BaseV81;

const CRAFT_PRIORITY = ['魔法の杖', '剣', '銃砲', '爆弾', '弓矢', 'ハンマー', 'ロープ', '靴', '棍棒'];
const WEAPON_RECIPES = ['魔法の杖', '剣', '銃砲', '爆弾', '弓矢', 'ハンマー', '棍棒'];
const ALT_WEAPON_ORDER = ['魔法の杖', '銃砲', '剣', '爆弾', 'ハンマー', '弓矢'];

const DEFAULT_SEARCH_CONFIG = {
  // --- 3〜4人戦 適応配分ロールアウト ---
  adaptiveRollout: 1,
  rolloutTopK: 8,
  crownExtraK: 2,
  rolloutBudget: 84,
  rolloutCount: 8,
  rolloutMinPerCand: 2,
  rolloutMaxPerCand: 30,
  rolloutHorizon: 6,
  crownHorizonMax: 9,
  crownHorizonCap: 10,
  ucbC: 13.5,
  pruneMinSamples: 3,
  pruneZ: 1.65,
  pruneSigmaFloor: 7.5,
  heuristicPrior: 0.08,
  priorMaxPenalty: 1.25,
  variantPriorMaxPenalty: 0.45,
  timeBudgetMs: 240,

  // --- 残り2人戦 (タイマン) 厳密 2-ply Expectimax ---
  duelTopK: 8,
  duelChaseExtraK: 2,
  duelUse2ndPly: 1,
  duel2ndPlyRolls: 6,
  duelPrior: 0.06,

  // --- v8.3 Step 1: 複線候補注入 & ValueNet意思決定 ---
  enableVariants: 1,
  variantStopScanK: 5,
  maxVariantExtrasMulti: 4,
  maxVariantExtrasDuel: 4,
  variantVnMargin: 5.5,       // ベース最良の1-ply VN勝率からこの%以内なら本探索へ採用
  useVnCrownChoice: 1,
  useVnDiscard: 1,
  useVnCrownInRollout: 0,     // ロールアウト内は高速化のため既定0（切替可）
  crownStaticTieBreak: 0.02,
  discardStaticTieBreak: 0.02
};

// =========================================================================
// スクラッチバッファ & 共通ヘルパー
// =========================================================================
const SCRATCH_REACH = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_VREACH = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_MY_NEXT = new Uint32Array(6 * MASK_WORDS);
const tmpCrownProbs = new Float32Array(13);
const tmpVnProbs = new Float32Array(4);

function masksIntersect(bufA, offA, bufB, offB) {
  return (
    (bufA[offA] & bufB[offB]) |
    (bufA[offA + 1] & bufB[offB + 1]) |
    (bufA[offA + 2] & bufB[offB + 2]) |
    (bufA[offA + 3] & bufB[offB + 3]) |
    (bufA[offA + 4] & bufB[offB + 4]) |
    (bufA[offA + 5] & bufB[offB + 5])
  ) !== 0;
}

function fillReachMasks(outBuf, cellIdx, ropeCount, hasShoe) {
  const rc = ropeCount > 2 ? 2 : ropeCount;
  const base = (cellIdx * 3 + rc) * 10;
  for (let r = 1; r <= 6; r++) {
    const o = (r - 1) * MASK_WORDS;
    const s1 = (base + r) * MASK_WORDS;
    if (!hasShoe) {
      for (let k = 0; k < 6; k++) outBuf[o + k] = STOP_MASK[s1 + k];
    } else {
      const s2 = (base + r + 3) * MASK_WORDS;
      for (let k = 0; k < 6; k++) outBuf[o + k] = STOP_MASK[s1 + k] | STOP_MASK[s2 + k];
    }
  }
}

function baseItemValue(name, w) {
  switch (name) {
    case '魔法の杖': return w.val_staff;
    case '剣': return w.val_sword;
    case '銃砲': return w.val_gun;
    case '爆弾': return w.val_bomb;
    case '弓矢': return w.val_bow;
    case 'ハンマー': return w.val_hammer;
    case '棍棒': return w.val_club;
    case 'ロープ': return w.val_rope;
    case '靴': return w.val_shoe;
    default: return 2.0;
  }
}

function bagValue(items, kind, w) {
  const n = items.length;
  if (n === 0) return 0;
  let sum = 0;
  if (kind === 'weapon') {
    sum += w.bonusFirstWeapon;
    for (let i = 0; i < n; i++) {
      const name = items[i];
      sum += baseItemValue(name, w);
      for (let j = 0; j < i; j++) {
        if (items[j] === name) { sum -= w.duplicateWeaponPenalty; break; }
      }
    }
  } else {
    let hasRope = false, hasShoe = false;
    for (let i = 0; i < n; i++) {
      const name = items[i];
      sum += baseItemValue(name, w);
      if (name === 'ロープ') hasRope = true;
      else if (name === '靴') hasShoe = true;
    }
    if (hasRope) sum += w.bonusFirstRope;
    if (hasShoe) sum += w.bonusFirstShoe;
  }
  return sum;
}

function pickBestDiscardIndexStatic(bag, kind, protectedName, w) {
  let protCount = 0;
  if (protectedName) {
    for (let i = 0; i < bag.length; i++) if (bag[i] === protectedName) protCount++;
  }
  let bestIdx = -1, bestRemVal = -1e18;
  for (let i = 0; i < bag.length; i++) {
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    const rem = [];
    for (let j = 0; j < bag.length; j++) if (j !== i) rem.push(bag[j]);
    const val = bagValue(rem, kind, w);
    if (val > bestRemVal) { bestRemVal = val; bestIdx = i; }
  }
  return bestIdx >= 0 ? bestIdx : bag.length - 1;
}

function evalAddOrReplace(bag, newName, kind, cap, protectedName, w) {
  const beforeVal = bagValue(bag, kind, w);
  if (bag.length < cap) {
    const nextBag = [...bag, newName];
    return { gain: bagValue(nextBag, kind, w) - beforeVal, nextBag, discarded: null };
  }
  let protCount = 0;
  if (protectedName) {
    for (let i = 0; i < bag.length; i++) if (bag[i] === protectedName) protCount++;
  }
  let bestGain = -1e18, bestIdx = -1, bestBag = null;
  for (let i = 0; i < bag.length; i++) {
    if (bag[i] === newName) continue;
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    const cand = [...bag];
    cand[i] = newName;
    const g = bagValue(cand, kind, w) - beforeVal;
    if (g > bestGain) { bestGain = g; bestIdx = i; bestBag = cand; }
  }
  if (bestIdx < 0) return { gain: -1e18, nextBag: bag, discarded: null };
  return { gain: bestGain, nextBag: bestBag, discarded: bag[bestIdx] };
}

function mergedBagUpgradeGain(baseBag, lootBag, kind, cap, w) {
  if (!lootBag || lootBag.length === 0) return 0;
  const beforeVal = bagValue(baseBag, kind, w);
  const merged = [...baseBag, ...lootBag];
  while (merged.length > cap) merged.splice(pickBestDiscardIndexStatic(merged, kind, null, w), 1);
  return Math.max(0, bagValue(merged, kind, w) - beforeVal);
}

function expectedResourceValue(res, k, w) {
  if (res[k] >= 8) return 0;
  let v = w.resBase + (8 - res[k]) * w.resScarcity;
  for (let i = 0; i < CRAFT_PRIORITY.length; i++) {
    const name = CRAFT_PRIORITY[i], r = RECIPES[name], needK = r.cost[k];
    if (!needK) continue;
    let missing = 0;
    for (const ck in r.cost) {
      const diff = r.cost[ck] - res[ck];
      if (diff > 0) missing += diff;
    }
    if (missing > 0) {
      const isHigh = (name === '魔法の杖' || name === '剣' || name === '銃砲');
      v += needK * (isHigh ? w.resHighTierNeed : w.resLowTierNeed);
      if (isHigh && missing <= 2 && res[k] < needK) v += w.highTierReachBonus / missing;
    }
  }
  return v;
}

function resourceStrategicWeight(k) {
  switch (k) {
    case 'crystal': return 1.85;
    case 'iron': return 1.35;
    case 'powder': return 1.25;
    case 'wood': return 0.92;
    case 'squirrel': return 0.90;
    default: return 1.0;
  }
}

function expectedSquareGain(player, x, y, w) {
  const t = cellType(x, y);
  if (t === 'forest') {
    const evWood = expectedResourceValue(player.res, 'wood', w);
    const evSq = expectedResourceValue(player.res, 'squirrel', w);
    const ovWood = Math.max(0, player.res.wood + 2 - 8);
    const ovSq = Math.max(0, player.res.squirrel + 2 - 8);
    return w.forestGainMult * (evWood + evSq) * 0.5 - (ovWood + ovSq) * 0.5 * w.overflowPenalty;
  }
  if (t === 'mountain') {
    const k = mountainResource(x, y);
    const ev = expectedResourceValue(player.res, k, w);
    const ov = Math.max(0, player.res[k] + 2 - 8);
    return w.mountainGainMult * ev - ov * w.overflowPenalty;
  }
  return 0;
}

function recipeResourceCost(cost, res, w) {
  let sum = 0;
  for (const ck in cost) sum += cost[ck] * Math.max(w.resBase, expectedResourceValue(res, ck, w));
  return sum * w.craftResCostWeight;
}

function canAfford(res, cost) {
  for (const ck in cost) if (res[ck] < cost[ck]) return false;
  return true;
}

function greedyCraftFrom(initRes, initWeapons, initTools, w, protectedWeapon = null) {
  const res = { ...initRes };
  let weapons = [...initWeapons], tools = [...initTools];
  const made = [], discardWeapons = [], discardTools = [];
  let netScore = 0, spentResVal = 0;

  for (let g = 0; g < 5; g++) {
    let bestChoice = null, bestNet = 0, bestCost = 0, bestRes = null;
    for (let i = 0; i < CRAFT_PRIORITY.length; i++) {
      const name = CRAFT_PRIORITY[i], r = RECIPES[name];
      if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon';
      const evalRes = evalAddOrReplace(isW ? weapons : tools, name, r.kind, isW ? 3 : 2, isW ? protectedWeapon : null, w);
      if (evalRes.gain <= 0) continue;
      const cost = recipeResourceCost(r.cost, res, w);
      const net = evalRes.gain - cost;
      if (net > bestNet) { bestNet = net; bestCost = cost; bestChoice = name; bestRes = evalRes; }
    }
    if (!bestChoice) break;
    const r = RECIPES[bestChoice];
    for (const ck in r.cost) res[ck] -= r.cost[ck];
    if (r.kind === 'weapon') {
      weapons = bestRes.nextBag;
      if (bestRes.discarded) discardWeapons.push(bestRes.discarded);
    } else {
      tools = bestRes.nextBag;
      if (bestRes.discarded) discardTools.push(bestRes.discarded);
    }
    made.push(bestChoice);
    netScore += bestNet;
    spentResVal += bestCost;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}

function craftWithSeedItem(initRes, initWeapons, initTools, seedName, w, protectSeed = false) {
  const r = RECIPES[seedName];
  if (!r || !canAfford(initRes, r.cost)) return null;
  const isW = r.kind === 'weapon';
  const add1 = evalAddOrReplace(isW ? initWeapons : initTools, seedName, r.kind, isW ? 3 : 2, null, w);
  if (add1.gain <= -1e17) return null;
  const res1 = { ...initRes };
  const cost1 = recipeResourceCost(r.cost, res1, w);
  for (const ck in r.cost) res1[ck] -= r.cost[ck];
  const net1 = add1.gain - cost1;
  const w1 = isW ? add1.nextBag : [...initWeapons];
  const t1 = isW ? [...initTools] : add1.nextBag;
  const rest = greedyCraftFrom(res1, w1, t1, w, (isW && protectSeed) ? seedName : null);
  return {
    res: rest.res,
    weapons: rest.weapons,
    tools: rest.tools,
    made: [seedName, ...rest.made],
    discardWeapons: (isW && add1.discarded) ? [add1.discarded, ...rest.discardWeapons] : rest.discardWeapons,
    discardTools: (!isW && add1.discarded) ? [add1.discarded, ...rest.discardTools] : rest.discardTools,
    netScore: net1 + rest.netScore,
    spentResVal: cost1 + rest.spentResVal
  };
}

function craftCrownDump(initRes, initWeapons, initTools, w) {
  // 王冠没収回避: 希少かつ多く持つ素材を優先消費するクラフト（スロット悪化が少ない範囲）
  const res = { ...initRes };
  let weapons = [...initWeapons], tools = [...initTools];
  const made = [], discardWeapons = [], discardTools = [];
  let netScore = 0, spentResVal = 0;

  for (let g = 0; g < 5; g++) {
    let bestChoice = null, bestMetric = 0, bestNet = 0, bestCost = 0, bestRes = null;
    for (let i = 0; i < CRAFT_PRIORITY.length; i++) {
      const name = CRAFT_PRIORITY[i], r = RECIPES[name];
      if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon';
      const evalRes = evalAddOrReplace(isW ? weapons : tools, name, r.kind, isW ? 3 : 2, null, w);
      if (evalRes.gain < -0.5) continue;
      let dumpSaved = 0;
      for (const ck in r.cost) dumpSaved += r.cost[ck] * resourceStrategicWeight(ck) * (res[ck] >= 2 ? 1.8 : 1.0);
      const cost = recipeResourceCost(r.cost, res, w);
      const net = evalRes.gain - cost;
      const metric = evalRes.gain + dumpSaved * 1.4;
      if (metric > bestMetric) { bestMetric = metric; bestNet = net; bestCost = cost; bestChoice = name; bestRes = evalRes; }
    }
    if (!bestChoice) break;
    const r = RECIPES[bestChoice];
    for (const ck in r.cost) res[ck] -= r.cost[ck];
    if (r.kind === 'weapon') {
      weapons = bestRes.nextBag;
      if (bestRes.discarded) discardWeapons.push(bestRes.discarded);
    } else {
      tools = bestRes.nextBag;
      if (bestRes.discarded) discardTools.push(bestRes.discarded);
    }
    made.push(bestChoice);
    netScore += bestNet;
    spentResVal += bestCost;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}

function buildWeaponRangeList(weapons) {
  const bestByRange = new Int8Array(6);
  for (let i = 0; i < weapons.length; i++) {
    const r = RECIPES[weapons[i]];
    if (!r) continue;
    const rid = RANGE_TO_ID[r.range];
    if (r.dmg > bestByRange[rid]) bestByRange[rid] = r.dmg;
  }
  const list = [];
  for (let rid = 0; rid < 6; rid++) if (bestByRange[rid] > 0) list.push({ rid, dmg: bestByRange[rid] });
  list.sort((a, b) => b.dmg - a.dmg);
  return list;
}

function buildCraftableWeaponRangeList(enemy, heldByRange) {
  const bestByRange = new Int8Array(6);
  for (let i = 0; i < WEAPON_RECIPES.length; i++) {
    const r = RECIPES[WEAPON_RECIPES[i]];
    if (!canAfford(enemy.res, r.cost)) continue;
    const rid = RANGE_TO_ID[r.range];
    if (r.dmg > heldByRange[rid] && r.dmg > bestByRange[rid]) bestByRange[rid] = r.dmg;
  }
  const list = [];
  for (let rid = 0; rid < 6; rid++) if (bestByRange[rid] > 0) list.push({ rid, dmg: bestByRange[rid] });
  list.sort((a, b) => b.dmg - a.dmg);
  return list;
}

function calcR4CrownProspect(posCell, ropes, hasShoe, ctx, killedMask, knockIdx, knockPos) {
  const rc = ropes > 2 ? 2 : ropes;
  const myNext = hasShoe
    ? (AVG_NEXT_CENTER_DIST_NO_SHOE[posCell * 3 + rc] * 0.45 + AVG_NEXT_CENTER_DIST_SHOE[posCell * 3 + rc] * 0.55)
    : AVG_NEXT_CENTER_DIST_NO_SHOE[posCell * 3 + rc];
  let prod = 1.0;
  for (let ei = 0; ei < ctx.enemies.length; ei++) {
    const ec = ctx.enemies[ei];
    if (killedMask & (1 << ec.index)) continue;
    let enemyExpDist = ec.r4ExpectedR5Dist;
    if (ec.index === knockIdx && knockPos) {
      const kCell = knockPos[1] * C + knockPos[0];
      const erc = ec.ropes > 2 ? 2 : ec.ropes;
      const baseNext = ec.hasShoe
        ? (AVG_NEXT_CENTER_DIST_NO_SHOE[kCell * 3 + erc] * 0.55 + AVG_NEXT_CENTER_DIST_SHOE[kCell * 3 + erc] * 0.45)
        : AVG_NEXT_CENTER_DIST_NO_SHOE[kCell * 3 + erc];
      enemyExpDist = ec.alreadyMoved ? baseNext : Math.max(0.5, baseNext - 1.8);
    }
    prod *= 1.0 / (1.0 + Math.exp(-(enemyExpDist - myNext) * 0.85));
  }
  return prod;
}

function buildTurnContext(state, playerIndex, w, cp) {
  const me = state.players[playerIndex];
  const aliveIndices = [];
  let minEnemyCenterDist = 99, enemiesLeftThisRound = 0, crownTieCount = 0;

  for (let i = 0; i < 4; i++) {
    const q = state.players[i];
    if (!q.alive) continue;
    aliveIndices.push(i);
    if (i !== playerIndex) {
      const dc = manhattan(q.pos, CENTER);
      if (dc < minEnemyCenterDist) { minEnemyCenterDist = dc; crownTieCount = 1; }
      else if (dc === minEnemyCenterDist) crownTieCount++;
      if (i > playerIndex) enemiesLeftThisRound++;
    }
  }

  const turnsUntil = [0, 0, 0, 0];
  let step = 0;
  for (let off = 1; off <= 3; off++) {
    const idx = (playerIndex + off) % 4;
    if (state.players[idx].alive) { step++; turnsUntil[idx] = step; }
  }

  const myCrownGain = calcMyCrownGain(me.res, state, playerIndex, w);
  const myCrownLossRisk = calcMyCrownLossRisk(me.res, state, playerIndex);
  const crownSwingValue = cp.crownBaseValue + myCrownGain * cp.crownGainScale + myCrownLossRisk * cp.crownDefenseScale;

  const enemies = [];
  for (let i = 0; i < 4; i++) {
    if (i === playerIndex) continue;
    const e = state.players[i];
    if (!e.alive) continue;
    const eCell = e.pos[1] * C + e.pos[0];
    let ropes = 0, hasShoe = 0;
    for (let ti = 0; ti < e.tools.length; ti++) {
      if (e.tools[ti] === 'ロープ') ropes++;
      else if (e.tools[ti] === '靴') hasShoe = 1;
    }
    const reachBuf = SCRATCH_REACH[i];
    fillReachMasks(reachBuf, eCell, ropes, hasShoe);
    const heldRanges = buildWeaponRangeList(e.weapons);
    const heldByRange = new Int8Array(6);
    for (let hi = 0; hi < heldRanges.length; hi++) heldByRange[heldRanges[hi].rid] = heldRanges[hi].dmg;
    const craftRanges = buildCraftableWeaponRangeList(e, heldByRange);

    const vReachBuf = SCRATCH_VREACH[i];
    const vNonZero = new Uint8Array(6);
    if (craftRanges.length > 0) {
      for (let r = 0; r < 6; r++) {
        const o = r * MASK_WORDS;
        let any = 0;
        for (let k = 0; k < MASK_WORDS; k++) {
          const v = reachBuf[o + k] & VILLAGE_MASK[k];
          vReachBuf[o + k] = v;
          any |= v;
        }
        vNonZero[r] = any !== 0 ? 1 : 0;
      }
    }

    let wSum = 0;
    for (let wi = 0; wi < e.weapons.length; wi++) wSum += baseItemValue(e.weapons[wi], w);
    const resTotal = e.res.squirrel + e.res.wood + e.res.iron + e.res.powder + e.res.crystal;
    const threatScore = e.heart * 2.0 + wSum * 0.5 + resTotal * 0.25 + (CENTER_DIST[eCell] === minEnemyCenterDist ? 1.5 : 0);

    const alreadyMoved = (i < playerIndex);
    const erc = ropes > 2 ? 2 : ropes;
    const nextDist = hasShoe
      ? (AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc] * 0.55 + AVG_NEXT_CENTER_DIST_SHOE[eCell * 3 + erc] * 0.45)
      : AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc];
    const r4ExpectedR5Dist = alreadyMoved ? nextDist : Math.max(0.5, nextDist - 1.8);

    enemies.push({
      index: i, player: e, cell: eCell, ropes, hasShoe,
      reachBuf, vReachBuf, vNonZero, heldRanges, craftRanges,
      turnsUntil: turnsUntil[i], turnMult: Math.pow(w.threatTurnDecay, turnsUntil[i] - 1),
      threatScore, resTotal, alreadyMoved, r4ExpectedR5Dist
    });
  }

  const r5CrownProbs = new Float32Array(13);
  if ((5 - (state.round % 5)) === 5) {
    fillR5CrownWinProbs(enemies, 0, -1, null, cp, r5CrownProbs);
  }

  let topNeedRes = null, topNeedVal = 0;
  for (let i = 0; i < R.length; i++) {
    const k = R[i];
    if (me.res[k] >= 8) continue;
    const ev = expectedResourceValue(me.res, k, w);
    if (ev > topNeedVal) { topNeedVal = ev; topNeedRes = k; }
  }

  return {
    aliveCount: aliveIndices.length,
    minEnemyCenterDist, crownTieCount, enemiesLeftThisRound,
    myCrownGain, myCrownLossRisk, crownSwingValue, r5CrownProbs,
    enemies, topNeedRes, topNeedVal
  };
}

function hammerLandingPos(attPos, targetPos, overrideDir = null) {
  let sx, sy;
  if (overrideDir) {
    sx = overrideDir.dx; sy = overrideDir.dy;
  } else {
    const dx = targetPos[0] - attPos[0], dy = targetPos[1] - attPos[1];
    sx = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  }
  if (sx === 0 && sy === 0) return [targetPos[0], targetPos[1]];
  return hammerKnockDest(targetPos, sx, sy);
}

function smartHammerDirSim(simState, target) {
  let best = CARDINAL_DIRS[0], bestScore = -1e9;
  for (let i = 0; i < CARDINAL_DIRS.length; i++) {
    const d = CARDINAL_DIRS[i];
    const [x, y] = hammerKnockDest(target.pos, d.dx, d.dy);
    let nearest = 99;
    for (let j = 0; j < 4; j++) {
      const p = simState.players[j];
      if (p.alive && p !== target) {
        const md = Math.abs(p.pos[0] - x) + Math.abs(p.pos[1] - y);
        if (md < nearest) nearest = md;
      }
    }
    const score = nearest * 2 + Math.abs(x - 6) + Math.abs(y - 6);
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

function computePoachProb(ctx, targetIdx, targetCell) {
  let maxProb = 0;
  for (let i = 0; i < ctx.enemies.length; i++) {
    const other = ctx.enemies[i];
    if (other.index === targetIdx || other.heldRanges.length === 0) continue;
    let hits = 0;
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      for (let hi = 0; hi < other.heldRanges.length; hi++) {
        if (masksIntersect(other.reachBuf, rOff, ATTACKERS_MASK, (other.heldRanges[hi].rid * CELL_COUNT + targetCell) * MASK_WORDS)) {
          hits++; break;
        }
      }
    }
    const prob = (hits / 6) * other.turnMult;
    if (prob > maxProb) maxProb = prob;
  }
  return maxProb;
}

function scoreSingleTargetHit(meRes, remWeaponsAfterUse, curTools, targetCtx, r, isDuel, isCrownSoon, attPos, ctx, w, overrideDir = null) {
  const t = targetCtx.player;
  const kill = t.heart <= r.dmg;
  const leaveOne = !kill && (t.heart - r.dmg === 1);
  const aggro = isDuel ? w.duelAggroMult : 1.0;

  let s = r.dmg * w.atkDmgWeight;
  if (kill) {
    s += w.atkKillBonus;
    for (let ri = 0; ri < R.length; ri++) {
      const k = R[ri];
      const gain = Math.min(8 - meRes[k], t.res[k]);
      if (gain > 0) s += gain * Math.max(0.5, expectedResourceValue(meRes, k, w) * 0.4) * w.atkLootResWeight;
    }
    s += (mergedBagUpgradeGain(remWeaponsAfterUse, t.weapons, 'weapon', 3, w) +
          mergedBagUpgradeGain(curTools, t.tools, 'tool', 2, w) * 0.8) * w.atkLootWeaponWeight;
  } else if (leaveOne) {
    if (isDuel) s += w.atkDuelLeaveOneBonus;
    else s -= computePoachProb(ctx, targetCtx.index, targetCtx.cell) * w.atkPoachRiskPenalty * (1 + targetCtx.resTotal * 0.08);
  }

  s += targetCtx.threatScore * w.atkTargetThreatWeight * (kill ? 1.4 : 0.45 * r.dmg);

  let knockPos = null;
  if (r.knock && !kill) {
    knockPos = hammerLandingPos(attPos, t.pos, overrideDir);
    const centerPush = manhattan(knockPos, CENTER) - manhattan(t.pos, CENTER);
    const selfPush = manhattan(knockPos, attPos) - manhattan(t.pos, attPos);
    const crownMult = isCrownSoon ? 2.8 : 1.0;
    if (centerPush > 0) s += centerPush * w.hammerKnockCenterWeight * crownMult;
    if (selfPush > 0) s += selfPush * w.hammerKnockSelfDistWeight;
  }

  return { score: s * aggro, kill, knockPos };
}

/**
 * 指定マスで実行可能な全攻撃オプションを列挙（同マスハンマーは4方向展開）
 */
function enumerateAttacksAt(pos, curRes, weapons, tools, ctx, isCrownSoon, w) {
  const list = [];
  const isDuel = ctx.aliveCount === 2;
  const seenWeapons = new Set();

  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi];
    if (seenWeapons.has(wName)) continue;
    seenWeapons.add(wName);
    const r = RECIPES[wName];
    if (!r) continue;
    const wCost = baseItemValue(wName, w) * w.atkWeaponCostWeight;
    const remWeapons = [];
    for (let j = 0; j < weapons.length; j++) if (j !== wi) remWeapons.push(weapons[j]);

    if (r.range === 'bomb') {
      for (let di = 0; di < CARDINAL_DIRS.length; di++) {
        const d = CARDINAL_DIRS[di];
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3;
        if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hitCount = 0, score = -wCost, firstTarget = -1, killedMask = 0;
        for (let ei = 0; ei < ctx.enemies.length; ei++) {
          const ec = ctx.enemies[ei], t = ec.player;
          if (Math.abs(t.pos[0] - cx) + Math.abs(t.pos[1] - cy) <= 1) {
            hitCount++;
            if (firstTarget === -1) firstTarget = ec.index;
            const res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx, w, null);
            score += res.score;
            if (res.kill) killedMask |= (1 << ec.index);
          }
        }
        if (hitCount > 0) {
          list.push({
            weapon: wName, weaponIndex: wi, targetIndex: firstTarget, dir: d, score,
            killedMask, knockEnemyIdx: -1, knockPos: null
          });
        }
      }
    } else {
      for (let ei = 0; ei < ctx.enemies.length; ei++) {
        const ec = ctx.enemies[ei];
        if (!canHitAt(pos, ec.player.pos, wName)) continue;
        const sameCellHammer = r.knock && pos[0] === ec.player.pos[0] && pos[1] === ec.player.pos[1] && ec.player.heart > r.dmg;
        if (sameCellHammer) {
          const seenDest = new Set();
          for (let di = 0; di < CARDINAL_DIRS.length; di++) {
            const d = CARDINAL_DIRS[di];
            const res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx, w, d);
            const destKey = res.knockPos[0] + ',' + res.knockPos[1];
            if (seenDest.has(destKey)) continue;
            seenDest.add(destKey);
            list.push({
              weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: d,
              score: res.score - wCost, killedMask: 0,
              knockEnemyIdx: ec.index, knockPos: res.knockPos
            });
          }
        } else {
          const res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx, w, null);
          list.push({
            weapon: wName, weaponIndex: wi, targetIndex: ec.index,
            dir: (r.knock && pos[0] === ec.player.pos[0] && pos[1] === ec.player.pos[1]) ? CARDINAL_DIRS[0] : null,
            score: res.score - wCost,
            killedMask: res.kill ? (1 << ec.index) : 0,
            knockEnemyIdx: res.knockPos ? ec.index : -1,
            knockPos: res.knockPos
          });
        }
      }
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

function bestAttackAt(pos, curRes, weapons, tools, ctx, isCrownSoon, w) {
  const list = enumerateAttacksAt(pos, curRes, weapons, tools, ctx, isCrownSoon, w);
  return (list.length > 0 && list[0].score > 0) ? list[0] : null;
}

function evaluateThreatAt(meHeart, pos, posCell, ctx, attack, w) {
  const caution = ctx.aliveCount >= 3 ? w.multiplayerCautionMult : 1.0;
  const killedMask = attack ? attack.killedMask : 0;
  const knockIdx = attack ? attack.knockEnemyIdx : -1;
  const knockPos = attack ? attack.knockPos : null;
  let penalty = 0, totalWeightedExpDmg = 0;

  for (let ei = 0; ei < ctx.enemies.length; ei++) {
    const ec = ctx.enemies[ei];
    if (killedMask & (1 << ec.index)) continue;
    let ePos = ec.player.pos, isKnocked = false;
    if (ec.index === knockIdx && knockPos) { ePos = knockPos; isKnocked = true; }

    let expDmg = 0, lethalProb = 0;
    const heldRanges = ec.heldRanges, craftRanges = ec.craftRanges;
    if (heldRanges.length > 0 || (!isKnocked && craftRanges.length > 0)) {
      if (isKnocked) {
        const kCell = ePos[1] * C + ePos[0], rc = ec.ropes > 2 ? 2 : ec.ropes, base = (kCell * 3 + rc) * 10;
        for (let r = 1; r <= 6; r++) {
          let maxD = 0;
          const s1 = (base + r) * MASK_WORDS, s2 = ec.hasShoe ? (base + r + 3) * MASK_WORDS : -1;
          for (let hi = 0; hi < heldRanges.length; hi++) {
            const hr = heldRanges[hi];
            if (hr.dmg <= maxD) break;
            const aOff = (hr.rid * CELL_COUNT + posCell) * MASK_WORDS;
            if (masksIntersect(STOP_MASK, s1, ATTACKERS_MASK, aOff) || (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) maxD = hr.dmg;
          }
          if (maxD > 0) { expDmg += maxD / 6; if (maxD >= meHeart) lethalProb += 1 / 6; }
        }
      } else {
        for (let r = 0; r < 6; r++) {
          const rOff = r * MASK_WORDS;
          let maxD = 0;
          for (let hi = 0; hi < heldRanges.length; hi++) {
            const hr = heldRanges[hi];
            if (hr.dmg <= maxD) break;
            if (masksIntersect(ec.reachBuf, rOff, ATTACKERS_MASK, (hr.rid * CELL_COUNT + posCell) * MASK_WORDS)) maxD = hr.dmg;
          }
          let rollDmg = maxD, rollLethal = maxD >= meHeart ? 1.0 : 0.0;
          if (craftRanges.length > 0 && ec.vNonZero[r]) {
            for (let ci = 0; ci < craftRanges.length; ci++) {
              const cr = craftRanges[ci];
              if (cr.dmg <= maxD) break;
              if (masksIntersect(ec.vReachBuf, rOff, ATTACKERS_MASK, (cr.rid * CELL_COUNT + posCell) * MASK_WORDS)) {
                const effDmg = maxD + (cr.dmg - maxD) * w.enemyCraftThreatDiscount;
                if (effDmg > rollDmg) rollDmg = effDmg;
                if (cr.dmg >= meHeart && rollLethal < w.enemyCraftThreatDiscount) rollLethal = w.enemyCraftThreatDiscount;
                break;
              }
            }
          }
          if (rollDmg > 0) expDmg += rollDmg / 6;
          if (rollLethal > 0) lethalProb += rollLethal / 6;
        }
      }
      penalty += (expDmg * w.enemyMoveDmgPenalty + lethalProb * w.enemyMoveLethalPenalty) * ec.turnMult;
      totalWeightedExpDmg += expDmg * ec.turnMult;
    }

    let maxStatic = 0;
    for (let wi = 0; wi < ec.player.weapons.length; wi++) {
      const wn = ec.player.weapons[wi];
      if (canHitAt(ePos, pos, wn)) { const d = RECIPES[wn].dmg; if (d > maxStatic) maxStatic = d; }
    }
    if (maxStatic > 0) penalty += maxStatic * w.enemyStaticDmgPenalty * ec.turnMult;
    if (meHeart === 1) {
      const ed = manhattan(pos, ePos);
      if (ed <= 3) penalty += Math.max(0, w.enemyNearHp1Penalty - ed * 0.8) * ec.turnMult;
    }
  }
  if (totalWeightedExpDmg >= meHeart * 0.75) {
    penalty += (totalWeightedExpDmg - meHeart * 0.75) * w.enemyMoveLethalPenalty * 0.5;
  }
  return penalty * caution;
}

function evaluateNextTurnKillSetup(posCell, remWeapons, remTools, ctx, attack, w) {
  if (remWeapons.length === 0) return 0;
  const killedMask = attack ? attack.killedMask : 0;
  const knockIdx = attack ? attack.knockEnemyIdx : -1;
  const knockPos = attack ? attack.knockPos : null;
  const myRanges = buildWeaponRangeList(remWeapons);
  if (myRanges.length === 0) return 0;

  let ropes = 0, hasShoe = 0;
  for (let i = 0; i < remTools.length; i++) {
    if (remTools[i] === 'ロープ') ropes++;
    else if (remTools[i] === '靴') hasShoe = 1;
  }
  fillReachMasks(SCRATCH_MY_NEXT, posCell, ropes, hasShoe);

  let bestEnemyVal = 0;
  for (let ei = 0; ei < ctx.enemies.length; ei++) {
    const ec = ctx.enemies[ei];
    if (killedMask & (1 << ec.index)) continue;
    const eCell = (ec.index === knockIdx && knockPos) ? (knockPos[1] * C + knockPos[0]) : ec.cell;
    let probSum = 0;
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      for (let ri = 0; ri < myRanges.length; ri++) {
        const mr = myRanges[ri];
        if (masksIntersect(SCRATCH_MY_NEXT, rOff, ATTACKERS_MASK, (mr.rid * CELL_COUNT + eCell) * MASK_WORDS)) {
          probSum += (mr.dmg >= ec.player.heart) ? 1.5 : 0.65 * mr.dmg;
          break;
        }
      }
    }
    const ev = probSum / 6;
    if (ev > bestEnemyVal) bestEnemyVal = ev;
  }
  return bestEnemyVal * w.nextTurnKillSetupWeight * (ctx.aliveCount === 2 ? w.duelAggroMult : 1.0);
}

function scorePlanComponents(state, playerIndex, node, ctx, readyCraftVal, crafted, attack, w, cp, isVariant = false) {
  const player = state.players[playerIndex];
  const pos = [node.x, node.y];
  const posCell = node.y * C + node.x;
  const sqType = cellType(node.x, node.y);
  const shoeUses = node.shoeUses !== undefined ? node.shoeUses : (node.shoe ? 1 : 0);
  const ropeUses = node.ropeUses !== undefined ? node.ropeUses : (node.rope ? 1 : 0);

  const tc = 5 - (state.round % 5);
  const isRound5 = (tc === 5), isRound4 = (tc === 1), isRound3 = (tc === 2);

  let score = expectedSquareGain(player, node.x, node.y, w);
  if (sqType === 'village') score += crafted.netScore + w.villageBase;
  if (attack) score += attack.score;
  const threat = evaluateThreatAt(player.heart, pos, posCell, ctx, attack, w);
  score -= threat;

  const dCenter = CENTER_DIST[posCell];
  const killedMask = attack ? attack.killedMask : 0;
  const knockIdx = attack ? attack.knockEnemyIdx : -1;
  const knockPos = attack ? attack.knockPos : null;

  let remRopes = 0, remShoe = 0;
  for (let i = 0; i < crafted.tools.length; i++) {
    if (crafted.tools[i] === 'ロープ') remRopes++;
    else if (crafted.tools[i] === '靴') remShoe = 1;
  }

  let crownWinProb = 0, crownScore = 0, shoeCostMult = 1.0;
  if (isRound5) {
    if (killedMask !== 0 || knockIdx >= 0) {
      fillR5CrownWinProbs(ctx.enemies, killedMask, knockIdx, knockPos, cp, tmpCrownProbs);
      crownWinProb = tmpCrownProbs[dCenter];
    } else {
      crownWinProb = ctx.r5CrownProbs[dCenter];
    }
    let swingVal = ctx.crownSwingValue, postLossRisk = ctx.myCrownLossRisk;
    if (sqType === 'village' && crafted.made.length > 0) {
      postLossRisk = calcMyCrownLossRisk(crafted.res, state, playerIndex);
      swingVal = cp.crownBaseValue + ctx.myCrownGain * cp.crownGainScale + postLossRisk * cp.crownDefenseScale;
    }
    crownScore = crownWinProb * swingVal * cp.crownR5Scale;
    if (crownWinProb > 0.75) crownScore += Math.min(dCenter, 4) * cp.crownR5SafetyBonus;
    if (sqType === 'village' && crafted.made.length > 0) {
      crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - postLossRisk) * cp.crownSpendDefenseMult;
    }
    if (shoeUses > 0 && crownWinProb >= 0.55) {
      shoeCostMult = Math.max(0.45, 1.0 - cp.crownShoeRelief * crownWinProb);
    }
  } else if (isRound4) {
    crownWinProb = calcR4CrownProspect(posCell, remRopes, remShoe, ctx, killedMask, knockIdx, knockPos);
    let postLossRisk = ctx.myCrownLossRisk;
    if (sqType === 'village' && crafted.made.length > 0) {
      postLossRisk = calcMyCrownLossRisk(crafted.res, state, playerIndex);
    }
    crownScore = crownWinProb * ctx.crownSwingValue * cp.crownR4Scale;
    const rcCost = DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14;
    crownScore += (14 - Math.min(14, rcCost)) * 0.08;
    if (sqType === 'village' && crafted.made.length > 0) {
      crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - postLossRisk) * cp.crownSpendDefenseMult * 0.55;
    }
  } else if (isRound3) {
    const rcCost = DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14;
    crownScore = (14 - Math.min(14, rcCost)) * cp.crownR3Scale * Math.min(2.0, 0.5 + ctx.crownSwingValue / 14.0);
  } else {
    crownScore = (12 - dCenter) * w.crownNormalWeight;
  }
  score += crownScore;

  if (sqType !== 'village' && readyCraftVal > 0 && DIST_TO_VILLAGE[posCell] < 255) {
    score += readyCraftVal * w.villageApproachWeight / (1 + DIST_TO_VILLAGE[posCell] * 0.45);
  }
  if (ctx.topNeedRes && sqType !== 'village' && DIST_TO_RES[ctx.topNeedRes][posCell] < 255) {
    score += ctx.topNeedVal * w.resApproachWeight / (1 + DIST_TO_RES[ctx.topNeedRes][posCell] * 0.5);
  }

  let remWeapons = crafted.weapons;
  if (attack) remWeapons = crafted.weapons.filter((_, idx) => idx !== attack.weaponIndex);
  if (remWeapons.length > 0 && w.nextTurnKillSetupWeight > 0) {
    score += evaluateNextTurnKillSetup(posCell, remWeapons, crafted.tools, ctx, attack, w);
  }
  score += MOBILITY_SCORE[posCell] * w.mobilityWeight;
  score -= shoeUses * w.costShoe * shoeCostMult + ropeUses * w.costRope + (node.estimatedDistance || 0) * w.distPenalty;

  return {
    ...node,
    score,
    crownWinProb,
    crownScore,
    threat,
    craft: crafted.made,
    discardWeapons: crafted.discardWeapons,
    discardTools: crafted.discardTools,
    attack,
    _crafted: crafted,
    _isVariant: isVariant
  };
}

function chooseBestVillagePlan(pos, posCell, player, curTools, ctx, isCrownSoon, w) {
  const baseCraft = greedyCraftFrom(player.res, player.weapons, curTools, w, null);
  const baseAtk = bestAttackAt(pos, baseCraft.res, baseCraft.weapons, baseCraft.tools, ctx, isCrownSoon, w);
  const baseThreat = evaluateThreatAt(player.heart, pos, posCell, ctx, baseAtk, w);
  let bestPlan = {
    craft: baseCraft, attack: baseAtk, threat: baseThreat,
    comboScore: baseCraft.netScore + (baseAtk ? baseAtk.score : 0) - baseThreat
  };

  for (let i = 0; i < WEAPON_RECIPES.length; i++) {
    const name = WEAPON_RECIPES[i], r = RECIPES[name];
    if (!canAfford(player.res, r.cost)) continue;
    let canHitAny = false;
    for (let ei = 0; ei < ctx.enemies.length; ei++) {
      if (canHitAt(pos, ctx.enemies[ei].player.pos, name)) { canHitAny = true; break; }
    }
    if (!canHitAny) continue;
    const craftObj = craftWithSeedItem(player.res, player.weapons, curTools, name, w, true);
    if (!craftObj) continue;
    const atk = bestAttackAt(pos, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, w);
    const threat = evaluateThreatAt(player.heart, pos, posCell, ctx, atk, w);
    const comboScore = craftObj.netScore + (atk ? atk.score : 0) - threat;
    if (comboScore > bestPlan.comboScore) bestPlan = { craft: craftObj, attack: atk, threat, comboScore };
  }
  return bestPlan;
}

function getToolsAfterMove(player, node) {
  const shoeUses = node.shoeUses !== undefined ? node.shoeUses : (node.shoe ? 1 : 0);
  const ropeUses = node.ropeUses !== undefined ? node.ropeUses : (node.rope ? 1 : 0);
  if (shoeUses === 0 && ropeUses === 0) return player.tools;
  const curTools = player.tools.slice();
  for (let s = 0; s < shoeUses; s++) { const idx = curTools.indexOf('靴'); if (idx >= 0) curTools.splice(idx, 1); }
  for (let r = 0; r < ropeUses; r++) { const idx = curTools.indexOf('ロープ'); if (idx >= 0) curTools.splice(idx, 1); }
  return curTools;
}

function evaluateBasePlan(state, playerIndex, node, ctx, readyCraftVal, w, cp) {
  const player = state.players[playerIndex];
  const pos = [node.x, node.y];
  const posCell = node.y * C + node.x;
  const sqType = cellType(node.x, node.y);
  const curTools = getToolsAfterMove(player, node);
  const tc = 5 - (state.round % 5);
  const isCrownSoon = (tc === 5 || tc === 1);

  let crafted, attack;
  if (sqType === 'village') {
    const vp = chooseBestVillagePlan(pos, posCell, player, curTools, ctx, isCrownSoon, w);
    crafted = vp.craft; attack = vp.attack;
  } else {
    crafted = { res: player.res, weapons: player.weapons, tools: curTools, made: [], discardWeapons: [], discardTools: [], netScore: 0, spentResVal: 0 };
    attack = bestAttackAt(pos, player.res, player.weapons, curTools, ctx, isCrownSoon, w);
  }
  return scorePlanComponents(state, playerIndex, node, ctx, readyCraftVal, crafted, attack, w, cp, false);
}

// =========================================================================
// シミュレーション & ValueNet 意思決定 (王冠・破棄・探索)
// =========================================================================
function cloneSimState(state) {
  const players = new Array(4);
  for (let i = 0; i < 4; i++) {
    const p = state.players[i];
    players[i] = {
      index: i,
      pos: [p.pos[0], p.pos[1]],
      heart: p.heart,
      res: {
        squirrel: p.res.squirrel, wood: p.res.wood, iron: p.res.iron,
        powder: p.res.powder, crystal: p.res.crystal
      },
      weapons: p.weapons.slice(),
      tools: p.tools.slice(),
      alive: p.alive
    };
  }
  return {
    players,
    current: state.current,
    round: state.round,
    winner: state.winner !== undefined ? state.winner : null
  };
}

function addResCapped(p, k, n) {
  const nv = p.res[k] + n;
  p.res[k] = nv > 8 ? 8 : nv;
}

function staticCrownScore(state, winnerIndex, k, w, cp) {
  const winner = state.players[winnerIndex];
  let available = 0, leaderHeld = 0;
  for (let j = 0; j < 4; j++) {
    const p = state.players[j];
    if (j !== winnerIndex && p.alive) {
      available += p.res[k];
      if (p.res[k] > leaderHeld) leaderHeld = p.res[k];
    }
  }
  const capacity = 8 - winner.res[k];
  const take = Math.min(capacity, available);
  const waste = Math.max(0, available - capacity);
  const ev = expectedResourceValue(winner.res, k, w);
  const sw = resourceStrategicWeight(k);
  return {
    available,
    score:
      take * cp.crownChoiceTakeBoost * sw * (0.7 + ev * 0.16) +
      available * w.crownDenialWeight * cp.crownChoiceDenialMult * sw +
      leaderHeld * 0.28 * w.crownDenialWeight * sw -
      waste * w.crownWastePenalty
  };
}

function chooseCrownStatic(state, winnerIndex, w, cp) {
  let bestK = R[0], bestScore = -1e18;
  for (let i = 0; i < R.length; i++) {
    const k = R[i];
    const s = staticCrownScore(state, winnerIndex, k, w, cp).score;
    if (s > bestScore) { bestScore = s; bestK = k; }
  }
  return bestK;
}

function chooseCrownValueNet(state, winnerIndex, w, cp, valueNet, cfg) {
  let firstAlive = -1;
  for (let i = 0; i < 4; i++) if (state.players[i].alive) { firstAlive = i; break; }
  if (firstAlive < 0) return R[0];

  let anyAvailable = false;
  let bestK = R[0], bestVal = -1e18;
  for (let i = 0; i < R.length; i++) {
    const k = R[i];
    const stInfo = staticCrownScore(state, winnerIndex, k, w, cp);
    if (stInfo.available <= 0) continue;
    anyAvailable = true;

    const sim = cloneSimState(state);
    const winP = sim.players[winnerIndex];
    let got = 0;
    for (let j = 0; j < 4; j++) {
      if (j !== winnerIndex && sim.players[j].alive) {
        got += sim.players[j].res[k];
        sim.players[j].res[k] = 0;
      }
    }
    addResCapped(winP, k, got);
    sim.round = state.round + 1;
    sim.current = firstAlive;

    VN.predictWinProbs(valueNet, sim, tmpVnProbs);
    const val = tmpVnProbs[winnerIndex] * 100.0 + stInfo.score * cfg.crownStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestK = k; }
  }
  return anyAvailable ? bestK : chooseCrownStatic(state, winnerIndex, w, cp);
}

function chooseDiscardValueNet(state, playerIndex, kind, protectedName, w, valueNet, cfg) {
  const p = state.players[playerIndex];
  const bag = kind === 'weapon' ? p.weapons : p.tools;
  if (bag.length <= 1) return 0;

  let protCount = 0;
  if (protectedName) {
    for (let i = 0; i < bag.length; i++) if (bag[i] === protectedName) protCount++;
  }

  const candIndices = [];
  const seenNames = new Set();
  for (let i = 0; i < bag.length; i++) {
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    if (seenNames.has(bag[i])) continue;
    seenNames.add(bag[i]);
    candIndices.push(i);
  }
  if (candIndices.length === 0) return bag.length - 1;
  if (candIndices.length === 1) return candIndices[0];

  // 次手番インデックス算出（protectedName===null なら攻撃終了後の状態として評価）
  let nextCur = playerIndex;
  let nextRound = state.round;
  if (!protectedName) {
    let nxt = playerIndex;
    do { nxt = (nxt + 1) % 4; } while (!state.players[nxt].alive && nxt !== playerIndex);
    if (nxt !== playerIndex) {
      nextCur = nxt;
      if (nxt <= playerIndex) nextRound = state.round + 1;
    }
  }

  let bestIdx = candIndices[0], bestVal = -1e18;
  for (let ci = 0; ci < candIndices.length; ci++) {
    const idx = candIndices[ci];
    const sim = cloneSimState(state);
    const sp = sim.players[playerIndex];
    const sBag = kind === 'weapon' ? sp.weapons : sp.tools;
    sBag.splice(idx, 1);
    sim.current = nextCur;
    sim.round = nextRound;

    VN.predictWinProbs(valueNet, sim, tmpVnProbs);
    const staticB = bagValue(sBag, kind, w);
    const val = tmpVnProbs[playerIndex] * 100.0 + staticB * cfg.discardStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestIdx = idx; }
  }
  return bestIdx;
}

function trimInvSim(simState, p, w, protectedW) {
  while (p.weapons.length > 3) {
    p.weapons.splice(pickBestDiscardIndexStatic(p.weapons, 'weapon', protectedW || null, w), 1);
  }
  while (p.tools.length > 2) {
    p.tools.splice(pickBestDiscardIndexStatic(p.tools, 'tool', null, w), 1);
  }
}

function applyDamageSim(simState, targetIdx, dmg, attacker, w) {
  const q = simState.players[targetIdx];
  if (!q.alive) return;
  q.heart -= dmg;
  if (q.heart <= 0) {
    q.heart = 0; q.alive = false;
    for (let i = 0; i < R.length; i++) {
      const k = R[i];
      addResCapped(attacker, k, q.res[k]);
      q.res[k] = 0;
    }
    for (let i = 0; i < q.weapons.length; i++) attacker.weapons.push(q.weapons[i]);
    for (let i = 0; i < q.tools.length; i++) attacker.tools.push(q.tools[i]);
    q.weapons.length = 0; q.tools.length = 0;
    trimInvSim(simState, attacker, w, null);
  }
}

function runCrownEventSim(simState, w, cp, valueNet, cfg, rng) {
  let minD = 99;
  const alive = [];
  for (let i = 0; i < 4; i++) {
    const p = simState.players[i];
    if (!p.alive) continue;
    alive.push(p);
    const d = manhattan(p.pos, CENTER);
    if (d < minD) minD = d;
  }
  if (alive.length <= 1) return;
  const cands = alive.filter(p => manhattan(p.pos, CENTER) === minD);
  const winner = cands.length === 1 ? cands[0] : cands[Math.floor(rng() * cands.length)];
  const k = (cfg.useVnCrownInRollout && valueNet)
    ? chooseCrownValueNet(simState, winner.index, w, cp, valueNet, cfg)
    : chooseCrownStatic(simState, winner.index, w, cp);
  let got = 0;
  for (let i = 0; i < 4; i++) {
    const p = simState.players[i];
    if (p !== winner && p.alive) { got += p.res[k]; p.res[k] = 0; }
  }
  addResCapped(winner, k, got);
}

function applyPlanSim(simState, cur, plan, w, cp, valueNet, cfg, rng, expectedSquare) {
  const p = simState.players[cur];
  if (plan) {
    const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
    for (let s = 0; s < shoeUses; s++) { const idx = p.tools.indexOf('靴'); if (idx >= 0) p.tools.splice(idx, 1); }
    const ropeUses = plan.ropeUses !== undefined ? plan.ropeUses : (plan.rope ? 1 : 0);
    for (let r = 0; r < ropeUses; r++) { const idx = p.tools.indexOf('ロープ'); if (idx >= 0) p.tools.splice(idx, 1); }
    p.pos[0] = plan.x; p.pos[1] = plan.y;

    const sq = cellType(p.pos[0], p.pos[1]);
    if (sq === 'forest') {
      if (expectedSquare) { addResCapped(p, 'squirrel', 1); addResCapped(p, 'wood', 1); }
      else { const d = 1 + Math.floor(rng() * 6); addResCapped(p, (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2)); }
    } else if (sq === 'mountain') {
      const mk = mountainResource(p.pos[0], p.pos[1]);
      if (expectedSquare) addResCapped(p, mk, 1);
      else { const d = 1 + Math.floor(rng() * 6); if (d > 1) addResCapped(p, mk, d <= 3 ? 1 : d <= 5 ? 2 : 3); }
    } else if (sq === 'village' && plan.craft && plan.craft.length) {
      for (let ci = 0; ci < plan.craft.length; ci++) {
        const name = plan.craft[ci], r = RECIPES[name];
        if (!r || !canAfford(p.res, r.cost)) continue;
        for (const ck in r.cost) p.res[ck] -= r.cost[ck];
        (r.kind === 'weapon' ? p.weapons : p.tools).push(name);
      }
      if (plan.discardWeapons && plan.discardWeapons.length) {
        for (let di = 0; di < plan.discardWeapons.length && p.weapons.length > 3; di++) {
          const idx = p.weapons.indexOf(plan.discardWeapons[di]);
          if (idx >= 0) p.weapons.splice(idx, 1);
        }
      }
      if (plan.discardTools && plan.discardTools.length) {
        for (let di = 0; di < plan.discardTools.length && p.tools.length > 2; di++) {
          const idx = p.tools.indexOf(plan.discardTools[di]);
          if (idx >= 0) p.tools.splice(idx, 1);
        }
      }
      trimInvSim(simState, p, w, plan.attack ? plan.attack.weapon : null);
    }

    if (plan.attack) {
      const atk = plan.attack;
      let wi = atk.weaponIndex;
      if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
      if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
        const r = RECIPES[atk.weapon];
        p.weapons.splice(wi, 1);
        if (r.range === 'bomb') {
          const dir = atk.dir || CARDINAL_DIRS[0];
          const bx = p.pos[0] + dir.dx * 3, by = p.pos[1] + dir.dy * 3;
          if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) {
            for (let j = 0; j < 4; j++) {
              if (j === cur) continue;
              const q = simState.players[j];
              if (q.alive && Math.abs(q.pos[0] - bx) + Math.abs(q.pos[1] - by) <= 1) applyDamageSim(simState, j, r.dmg, p, w);
            }
          }
        } else {
          const ti = atk.targetIndex, t = simState.players[ti];
          if (t && t.alive && canHitAt(p.pos, t.pos, atk.weapon)) {
            const dx = t.pos[0] - p.pos[0], dy = t.pos[1] - p.pos[1];
            applyDamageSim(simState, ti, r.dmg, p, w);
            if (r.knock && t.alive) {
              let sx = dx > 0 ? 1 : dx < 0 ? -1 : 0;
              let sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
              if (sx === 0 && sy === 0) {
                const dir = atk.dir || smartHammerDirSim(simState, t);
                sx = dir.dx; sy = dir.dy;
              }
              const dest = hammerKnockDest(t.pos, sx, sy);
              t.pos[0] = dest[0]; t.pos[1] = dest[1];
            }
          }
        }
      }
    }
  }

  let aliveCount = 0, lastAlive = -1;
  for (let i = 0; i < 4; i++) if (simState.players[i].alive) { aliveCount++; lastAlive = i; }
  if (aliveCount === 1) { simState.winner = lastAlive; return; }

  let next = cur;
  do { next = (next + 1) % 4; } while (!simState.players[next].alive && next !== cur);
  if (next <= cur) {
    if (simState.round % 5 === 0) runCrownEventSim(simState, w, cp, valueNet, cfg, rng);
    simState.round++;
  }
  simState.current = next;
}

function evaluateStateValueNet(simState, meIdx, valueNet) {
  const me = simState.players[meIdx];
  if (simState.winner === meIdx) return 100.5 - simState.round * 0.004;
  if (!me.alive) return -0.5 + simState.round * 0.004;
  VN.predictWinProbs(valueNet, simState, tmpVnProbs);
  return tmpVnProbs[meIdx] * 100.0;
}

function planSignature(pl) {
  const su = pl.shoeUses !== undefined ? pl.shoeUses : (pl.shoe ? 1 : 0);
  const ru = pl.ropeUses !== undefined ? pl.ropeUses : (pl.rope ? 1 : 0);
  const cr = (pl.craft && pl.craft.length) ? pl.craft.join(',') : '';
  const ak = pl.attack
    ? (pl.attack.weapon + ':' + pl.attack.targetIndex + ':' + (pl.attack.dir ? pl.attack.dir.n : ''))
    : 'NONE';
  return pl.x + ',' + pl.y + ',' + su + ',' + ru + '|' + cr + '|' + ak;
}

// =========================================================================
// 候補選出 ＋ Step 1 複線バリエーション生成 & 1-ply ValueNet ゲーティング
// =========================================================================
function selectCandidatesV83(state, playerIndex, roll, w, cp, valueNet, cfg) {
  const player = state.players[playerIndex];
  const ctx = buildTurnContext(state, playerIndex, w, cp);
  const stops = enumerateStops(player, roll);
  if (!stops.length) return { candidates: [], ranked: [] };

  const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, w, null).netScore;
  const ranked = stops
    .map(n => evaluateBasePlan(state, playerIndex, n, ctx, readyCraftVal, w, cp))
    .sort((a, b) => b.score - a.score);

  const aliveCount = ctx.aliveCount;
  const baseK = aliveCount === 2 ? cfg.duelTopK : cfg.rolloutTopK;
  const selected = ranked.slice(0, baseK);
  const pickedSig = new Set(selected.map(planSignature));
  const rest = ranked.slice(baseK);

  // 王冠別枠 / タイマン追跡別枠（v8.1/v8.2 継承）
  if (rest.length > 0) {
    if (aliveCount >= 3) {
      const crownRem = (5 - (state.round % 5)) % 5;
      if ((crownRem === 0 || crownRem === 1) && cfg.crownExtraK > 0) {
        const scored = [];
        for (let i = 0; i < rest.length; i++) {
          const c = rest[i];
          if ((c.crownWinProb || 0) < 0.15) continue;
          const cScore = (c.crownWinProb || 0) * 26.0 - (c.threat || 0) * 0.45 + (c.attack ? c.attack.score * 0.35 : 0);
          scored.push({ c, cScore });
        }
        scored.sort((a, b) => b.cScore - a.cScore);
        let added = 0;
        for (let i = 0; i < scored.length && added < cfg.crownExtraK; i++) {
          const sig = planSignature(scored[i].c);
          if (!pickedSig.has(sig)) {
            selected.push(scored[i].c);
            pickedSig.add(sig);
            added++;
          }
        }
      }
    } else if (aliveCount === 2 && cfg.duelChaseExtraK > 0) {
      let opp = null;
      for (let i = 0; i < 4; i++) if (i !== playerIndex && state.players[i].alive) { opp = state.players[i]; break; }
      if (opp) {
        const myHas2 = player.weapons.some(wn => RECIPES[wn] && RECIPES[wn].dmg >= 2);
        const hasAdv = (player.heart > opp.heart) || (player.heart === opp.heart && myHas2 && player.weapons.length >= opp.weapons.length);
        if (hasAdv) {
          const scored = rest.map(c => ({
            c, chaseScore: -(Math.abs(c.x - opp.pos[0]) + Math.abs(c.y - opp.pos[1])) * 2.5 - (c.threat || 0) * 0.6 + (c.attack ? c.attack.score * 0.5 : 0)
          })).sort((a, b) => b.chaseScore - a.chaseScore);
          let added = 0;
          for (let i = 0; i < scored.length && added < cfg.duelChaseExtraK; i++) {
            const sig = planSignature(scored[i].c);
            if (!pickedSig.has(sig)) {
              selected.push(scored[i].c);
              pickedSig.add(sig);
              added++;
            }
          }
        }
      }
    }
  }

  if (!cfg.enableVariants || selected.length === 0) {
    return { candidates: selected, ranked };
  }

  // --- Step 1 複線バリエーション生成 ---
  const tc = 5 - (state.round % 5);
  const isCrownSoon = (tc === 5 || tc === 1);
  const variantPool = [];
  const variantSigs = new Set(pickedSig);

  const pushVariant = (pl) => {
    if (!pl) return;
    const sig = planSignature(pl);
    if (variantSigs.has(sig)) return;
    variantSigs.add(sig);
    variantPool.push(pl);
  };

  const scanCount = Math.min(selected.length, cfg.variantStopScanK);
  let villageScanned = false;

  for (let si = 0; si < scanCount; si++) {
    const base = selected[si];
    const crafted = base._crafted;
    const pos = [base.x, base.y];

    // (A) 攻撃温存バリエーション (attack: null)
    if (base.attack && (!base.attack.killedMask || (player.heart <= 2 && base.threat >= 8.0))) {
      pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, crafted, null, w, cp, true));
    }

    // (B) 別ターゲット / 別武器 / 同マスハンマー別方向 / 静的マイナスだが可能な攻撃
    const allAtks = enumerateAttacksAt(pos, crafted.res, crafted.weapons, crafted.tools, ctx, isCrownSoon, w);
    if (allAtks.length > 0) {
      const baseAtk = base.attack;
      if (!baseAtk) {
        // 元の静的評価では攻撃見送りだったが、実は攻撃できる最有力手
        pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, crafted, allAtks[0], w, cp, true));
      } else {
        const addedTargets = new Set([baseAtk.targetIndex]);
        let addedAltWeaponSameTarget = false;
        let addedAltDir = false;
        for (let ai = 0; ai < allAtks.length; ai++) {
          const a = allAtks[ai];
          if (a.weapon === baseAtk.weapon && a.targetIndex === baseAtk.targetIndex &&
              ((a.dir ? a.dir.n : '') === (baseAtk.dir ? baseAtk.dir.n : ''))) continue;

          if (!addedTargets.has(a.targetIndex)) {
            addedTargets.add(a.targetIndex);
            pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, crafted, a, w, cp, true));
          } else if (a.targetIndex === baseAtk.targetIndex && a.weapon !== baseAtk.weapon && !addedAltWeaponSameTarget) {
            addedAltWeaponSameTarget = true;
            pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, crafted, a, w, cp, true));
          } else if (a.weapon === baseAtk.weapon && a.dir && (!baseAtk.dir || a.dir.n !== baseAtk.dir.n) && !addedAltDir) {
            addedAltDir = true;
            pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, crafted, a, w, cp, true));
          }
        }
      }
    }

    // (C) 村マスの別クラフトバリエーション
    if (cellType(base.x, base.y) === 'village') {
      villageScanned = true;
      generateVillageCraftVariants(state, playerIndex, base, ctx, readyCraftVal, isCrownSoon, w, cp, pushVariant);
    }
  }

  // 上位 scanCount に村が無くても、selected 内の最初の村には別クラフトを展開
  if (!villageScanned) {
    for (let si = scanCount; si < selected.length; si++) {
      if (cellType(selected[si].x, selected[si].y) === 'village') {
        generateVillageCraftVariants(state, playerIndex, selected[si], ctx, readyCraftVal, isCrownSoon, w, cp, pushVariant);
        break;
      }
    }
  }

  if (variantPool.length === 0) {
    return { candidates: selected, ranked };
  }

  // --- 1-ply ValueNet ゲーティング ---
  const gateRng = createRng((state.round * 2654435761 + playerIndex * 131 + roll * 17) >>> 0);
  let bestBaseVn = -1e18;
  for (let i = 0; i < selected.length; i++) {
    const s1 = cloneSimState(state);
    applyPlanSim(s1, playerIndex, selected[i], w, cp, valueNet, cfg, gateRng, true);
    if (s1.winner === playerIndex) return { candidates: [selected[i]], ranked };
    const v = evaluateStateValueNet(s1, playerIndex, valueNet);
    if (v > bestBaseVn) bestBaseVn = v;
  }

  const scoredVariants = [];
  for (let i = 0; i < variantPool.length; i++) {
    const vp = variantPool[i];
    const s1 = cloneSimState(state);
    applyPlanSim(s1, playerIndex, vp, w, cp, valueNet, cfg, gateRng, true);
    if (s1.winner === playerIndex) return { candidates: [vp], ranked };
    const v = evaluateStateValueNet(s1, playerIndex, valueNet);
    if (v >= bestBaseVn - cfg.variantVnMargin) {
      scoredVariants.push({ vp, v });
    }
  }

  scoredVariants.sort((a, b) => b.v - a.v);
  const maxExtras = aliveCount === 2 ? cfg.maxVariantExtrasDuel : cfg.maxVariantExtrasMulti;
  for (let i = 0; i < scoredVariants.length && i < maxExtras; i++) {
    selected.push(scoredVariants[i].vp);
  }

  return { candidates: selected, ranked };
}

function generateVillageCraftVariants(state, playerIndex, base, ctx, readyCraftVal, isCrownSoon, w, cp, pushVariant) {
  const player = state.players[playerIndex];
  const resSum = player.res.squirrel + player.res.wood + player.res.iron + player.res.powder + player.res.crystal;
  if (resSum <= 0) return;

  const pos = [base.x, base.y];
  const curTools = getToolsAfterMove(player, base);
  const baseCraftKey = (base.craft || []).join(',');
  const seenCrafts = new Set([baseCraftKey]);

  const tryCraft = (craftObj) => {
    if (!craftObj) return;
    const ck = craftObj.made.join(',');
    if (seenCrafts.has(ck)) return;
    seenCrafts.add(ck);
    const atk = bestAttackAt(pos, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, w);
    pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, craftObj, atk, w, cp, true));
    if (atk && !atk.killedMask) {
      pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, craftObj, null, w, cp, true));
    }
  };

  // 1. クラフト温存（何も作らず素材を保持）
  tryCraft({
    res: { ...player.res }, weapons: player.weapons.slice(), tools: curTools.slice(),
    made: [], discardWeapons: [], discardTools: [], netScore: 0, spentResVal: 0
  });

  // 2. 道具優先クラフト（靴・ロープ）
  if (canAfford(player.res, RECIPES['靴'].cost)) {
    tryCraft(craftWithSeedItem(player.res, player.weapons, curTools, '靴', w, false));
  }
  if (canAfford(player.res, RECIPES['ロープ'].cost)) {
    tryCraft(craftWithSeedItem(player.res, player.weapons, curTools, 'ロープ', w, false));
  }

  // 3. 別の主力武器先行クラフト
  for (let i = 0; i < ALT_WEAPON_ORDER.length; i++) {
    const wn = ALT_WEAPON_ORDER[i];
    if (!canAfford(player.res, RECIPES[wn].cost)) continue;
    if (base.craft && base.craft.length > 0 && base.craft[0] === wn) continue;
    tryCraft(craftWithSeedItem(player.res, player.weapons, curTools, wn, w, false));
  }

  // 4. 王冠直前の没収回避クラフト
  if (isCrownSoon && (base.crownWinProb || 0) < 0.45 && resSum >= 2) {
    tryCraft(craftCrownDump(player.res, player.weapons, curTools, w));
  }
}

function computeDynamicHorizon(state, playerIndex, aliveCount, cfg) {
  let H = cfg.rolloutHorizon;
  const crownRem = (5 - (state.round % 5)) % 5;
  if (crownRem <= 1) {
    let remAfterMe = 0;
    for (let i = playerIndex + 1; i < 4; i++) if (state.players[i].alive) remAfterMe++;
    const pliesAfterMe = crownRem * aliveCount + remAfterMe;
    if (pliesAfterMe >= 1 && pliesAfterMe <= cfg.crownHorizonMax) {
      const needed = Math.min(cfg.crownHorizonCap, pliesAfterMe + 1);
      if (needed > H) H = needed;
    }
  }
  return H;
}

// =========================================================================
// ポリシー本体 (Node.js)
// =========================================================================
function createPolicy(customWeights = null, valueNet = null, customSearchConfig = {}, customCrownParams = null, noiseScale = 0.0) {
  let w = customWeights, cp = customCrownParams;
  if (!w || !cp) {
    const loaded = PolicyV82.loadV82Weights();
    if (!w) w = loaded.weights;
    if (!cp) cp = loaded.crownParams;
  }
  const net = valueNet || VN.loadNetJson(path.join(__dirname, 'v8_2_valuenet.json'));
  const cfg = { ...DEFAULT_SEARCH_CONFIG, ...customSearchConfig };

  function chooseFastPlan(sim, cur, roll) {
    const p = sim.players[cur];
    const ctx = buildTurnContext(sim, cur, w, cp);
    const stops = enumerateStops(p, roll);
    if (!stops.length) return null;
    const readyCraftVal = greedyCraftFrom(p.res, p.weapons, p.tools, w, null).netScore;
    let best = null;
    for (let i = 0; i < stops.length; i++) {
      const pl = evaluateBasePlan(sim, cur, stops[i], ctx, readyCraftVal, w, cp);
      if (!best || pl.score > best.score) best = pl;
    }
    return best;
  }

  function runSingleRollout(state, playerIndex, cand, rollSeed, H) {
    const rRng = createRng(rollSeed);
    const sim = cloneSimState(state);
    applyPlanSim(sim, playerIndex, cand, w, cp, net, cfg, rRng, false);
    for (let ply = 0; ply < H && sim.winner === null && sim.players[playerIndex].alive; ply++) {
      const cur = sim.current, p = sim.players[cur];
      if (!p.alive) break;
      const d = 1 + Math.floor(rRng() * 6);
      if (d === 1) {
        const ex = 1 + Math.floor(rRng() * 6);
        addResCapped(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1);
      }
      const pl = chooseFastPlan(sim, cur, d);
      applyPlanSim(sim, cur, pl, w, cp, net, cfg, rRng, false);
    }
    return evaluateStateValueNet(sim, playerIndex, net);
  }

  function searchDuelExpectimax(state, playerIndex, candidates, rng, budgetMs) {
    const t0 = Date.now();
    let oppIdx = -1;
    for (let i = 0; i < 4; i++) if (i !== playerIndex && state.players[i].alive) { oppIdx = i; break; }
    if (oppIdx < 0) return candidates[0];

    const topScore = candidates[0].score;
    const secondRolls = cfg.duel2ndPlyRolls >= 6 ? [1, 2, 3, 4, 5, 6] : cfg.duel2ndPlyRolls <= 2 ? [3, 4] : [1, 3, 4, 6];
    let bestCand = candidates[0], bestVal = -1e18;

    for (let ci = 0; ci < candidates.length; ci++) {
      const cand = candidates[ci];
      if (ci > 0 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;

      const s1 = cloneSimState(state);
      applyPlanSim(s1, playerIndex, cand, w, cp, net, cfg, rng, true);
      if (s1.winner === playerIndex) return cand;

      let expVal = 0;
      for (let oppRoll = 1; oppRoll <= 6; oppRoll++) {
        const sOpp = cloneSimState(s1);
        if (oppRoll === 1) addResCapped(sOpp.players[oppIdx], 'iron', 1);
        const oppPlan = chooseFastPlan(sOpp, oppIdx, oppRoll);
        applyPlanSim(sOpp, oppIdx, oppPlan, w, cp, net, cfg, rng, true);

        if (sOpp.winner === oppIdx || !sOpp.players[playerIndex].alive) {
          expVal += (-0.5 + sOpp.round * 0.004) / 6; continue;
        }
        if (sOpp.winner === playerIndex) {
          expVal += (100.5 - sOpp.round * 0.004) / 6; continue;
        }

        if (cfg.duelUse2ndPly) {
          let myRespSum = 0;
          for (let ri = 0; ri < secondRolls.length; ri++) {
            const mr = secondRolls[ri];
            const sMe = cloneSimState(sOpp);
            if (mr === 1) addResCapped(sMe.players[playerIndex], 'iron', 1);
            const myNext = chooseFastPlan(sMe, playerIndex, mr);
            applyPlanSim(sMe, playerIndex, myNext, w, cp, net, cfg, rng, true);
            myRespSum += evaluateStateValueNet(sMe, playerIndex, net);
          }
          expVal += (myRespSum / secondRolls.length) / 6;
        } else {
          expVal += evaluateStateValueNet(sOpp, playerIndex, net) / 6;
        }
      }

      const maxPen = cand._isVariant ? cfg.variantPriorMaxPenalty : cfg.priorMaxPenalty;
      const prior = Math.max(-maxPen, Math.min(0, cfg.duelPrior * (cand.score - topScore)));
      const total = expVal + prior;
      if (total > bestVal) { bestVal = total; bestCand = cand; }
    }
    return bestCand;
  }

  function searchMultiplayerRollout(state, playerIndex, aliveCount, candidates, rng, budgetMs) {
    const t0 = Date.now();
    const K = candidates.length;
    const H = computeDynamicHorizon(state, playerIndex, aliveCount, cfg);
    const baseSeed = Math.floor((rng ? rng() : Math.random()) * 0x7fffffff) ^ (state.round * 2654435761);

    for (let ci = 0; ci < K; ci++) {
      const sTest = cloneSimState(state);
      applyPlanSim(sTest, playerIndex, candidates[ci], w, cp, net, cfg, createRng(baseSeed + 1), false);
      if (sTest.winner === playerIndex) return candidates[ci];
    }

    const topScore = candidates[0].score;
    const priors = new Float64Array(K);
    for (let ci = 0; ci < K; ci++) {
      const maxPen = candidates[ci]._isVariant ? cfg.variantPriorMaxPenalty : cfg.priorMaxPenalty;
      priors[ci] = Math.max(-maxPen, Math.min(0, cfg.heuristicPrior * (candidates[ci].score - topScore)));
    }

    const maxPer = Math.max(cfg.rolloutMinPerCand, cfg.rolloutMaxPerCand);
    const totalBudget = Math.max(K * cfg.rolloutMinPerCand, cfg.rolloutBudget);
    const rollSeeds = new Uint32Array(maxPer);
    for (let n = 0; n < maxPer; n++) rollSeeds[n] = (baseSeed + (n + 1) * 1013904223) >>> 0;

    const sums = new Float64Array(K), sumSq = new Float64Array(K), counts = new Int32Array(K);
    const active = new Uint8Array(K);
    active.fill(1);
    let activeCount = K, totalDone = 0;

    const warmup = Math.min(cfg.rolloutMinPerCand, maxPer);
    for (let n = 0; n < warmup; n++) {
      if (n >= 1 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
      const seed = rollSeeds[n];
      for (let ci = 0; ci < K; ci++) {
        const v = runSingleRollout(state, playerIndex, candidates[ci], seed, H);
        sums[ci] += v; sumSq[ci] += v * v; counts[ci]++; totalDone++;
      }
    }

    const sigmaFloorSq = cfg.pruneSigmaFloor * cfg.pruneSigmaFloor;
    const calcSE = (ci) => {
      const n = counts[ci];
      if (n <= 1) return cfg.pruneSigmaFloor;
      const mu = sums[ci] / n;
      const sampleVar = Math.max(0, (sumSq[ci] - n * mu * mu) / (n - 1));
      return Math.sqrt(Math.max(sampleVar, sigmaFloorSq) / n);
    };

    while (totalDone < totalBudget) {
      if (budgetMs > 0 && Date.now() - t0 >= budgetMs) break;

      let leaderIdx = -1, leaderMean = -1e18;
      for (let ci = 0; ci < K; ci++) {
        if (!active[ci]) continue;
        const m = sums[ci] / counts[ci] + priors[ci];
        if (m > leaderMean) { leaderMean = m; leaderIdx = ci; }
      }
      if (leaderIdx < 0) break;

      if (activeCount > 1 && counts[leaderIdx] >= cfg.pruneMinSamples) {
        const leaderLCB = leaderMean - cfg.pruneZ * calcSE(leaderIdx);
        for (let ci = 0; ci < K; ci++) {
          if (!active[ci] || ci === leaderIdx || counts[ci] < cfg.pruneMinSamples) continue;
          const m = sums[ci] / counts[ci] + priors[ci];
          if (m + cfg.pruneZ * calcSE(ci) < leaderLCB) { active[ci] = 0; activeCount--; }
        }
      }
      if (activeCount <= 1 && counts[leaderIdx] >= cfg.pruneMinSamples + 1) break;

      const logT = Math.log(totalDone + 1);
      let pickIdx = -1, bestUcb = -1e18;
      for (let ci = 0; ci < K; ci++) {
        if (!active[ci] || counts[ci] >= maxPer) continue;
        const ucb = sums[ci] / counts[ci] + priors[ci] + cfg.ucbC * Math.sqrt(logT / counts[ci]);
        if (ucb > bestUcb) { bestUcb = ucb; pickIdx = ci; }
      }
      if (pickIdx < 0) break;

      const v = runSingleRollout(state, playerIndex, candidates[pickIdx], rollSeeds[counts[pickIdx]], H);
      sums[pickIdx] += v; sumSq[pickIdx] += v * v; counts[pickIdx]++; totalDone++;
    }

    let bestIdx = 0, bestVal = -1e18;
    for (let ci = 0; ci < K; ci++) {
      if (!active[ci] || counts[ci] === 0) continue;
      const v = sums[ci] / counts[ci] + priors[ci];
      if (v > bestVal) { bestVal = v; bestIdx = ci; }
    }
    return candidates[bestIdx];
  }

  function choosePlan(state, playerIndex, roll, verifyPath = false, rng = null) {
    const player = state.players[playerIndex];
    let aliveCount = 0;
    for (let i = 0; i < 4; i++) if (state.players[i].alive) aliveCount++;

    const { candidates, ranked } = selectCandidatesV83(state, playerIndex, roll, w, cp, net, cfg);
    if (!candidates.length) return null;

    let chosen = candidates[0];
    if (candidates.length > 1) {
      const useRng = rng || Math.random;
      const budget = cfg.timeBudgetMs || 0;
      chosen = aliveCount === 2
        ? searchDuelExpectimax(state, playerIndex, candidates, useRng, budget)
        : searchMultiplayerRollout(state, playerIndex, aliveCount, candidates, useRng, budget);
    }

    if (noiseScale > 0 && rng) chosen = { ...chosen, score: chosen.score + rng() * noiseScale };
    if (!verifyPath) return chosen;

    const ordered = [chosen, ...ranked.filter(c => c !== chosen)];
    for (let i = 0; i < ordered.length; i++) {
      const pl = ordered[i];
      const shoeUses = pl.shoeUses !== undefined ? pl.shoeUses : (pl.shoe ? 1 : 0);
      const pathArr = findExactPath(player.pos, pl, roll + shoeUses * 3);
      if (pathArr) return { ...pl, path: pathArr };
    }
    return null;
  }

  function chooseDiscard(state, playerIndex, kind, protectedName = null) {
    if (cfg.useVnDiscard) {
      return chooseDiscardValueNet(state, playerIndex, kind, protectedName, w, net, cfg);
    }
    const p = state.players[playerIndex];
    const bag = kind === 'weapon' ? p.weapons : p.tools;
    return pickBestDiscardIndexStatic(bag, kind, protectedName, w);
  }

  function crownChoice(state, winnerIndex) {
    if (cfg.useVnCrownChoice) {
      return chooseCrownValueNet(state, winnerIndex, w, cp, net, cfg);
    }
    return chooseCrownStatic(state, winnerIndex, w, cp);
  }

  return {
    weights: w,
    crownParams: cp,
    valueNet: net,
    searchConfig: cfg,
    choosePlan,
    chooseDiscard,
    crownChoice,
    predictWinProbs: (st, out) => VN.predictWinProbs(net, st, out)
  };
}

// =========================================================================
// ブラウザ版スタンドアロンJS (cpu_ai_v8_3_step1.js) 出力
// =========================================================================
function exportBrowserAI(weights, crownParams, valueNet, searchConfig = DEFAULT_SEARCH_CONFIG) {
  const baseSrc = BaseV81.exportBrowserBase(weights, crownParams);
  const cfgJson = JSON.stringify({ ...DEFAULT_SEARCH_CONFIG, ...searchConfig }, null, 2);
  const vnCode = VN.getBrowserValueNetCode(valueNet);

  // BaseV81 の末尾マーカーまでを取り出し、タイトル・IDを更新しつつ v8.3 拡張を結合
  const marker = '// === V8_1_MARKER ===';
  const idx = baseSrc.lastIndexOf(marker);
  if (idx < 0) throw new Error('exportBrowserBase marker not found');

  let prefix = baseSrc.slice(0, idx)
    .replace(
      '/* 素材サバイバル CPU v8.1 (厳密王冠勝率・防衛スイング + 動的ホライゾンUCB探索 + ValueNet v8.1) */',
      '/* 素材サバイバル CPU v8.3 (複線候補探索 + ValueNet王冠/破棄/同マスハンマー + 進化重み) */'
    )
    .replace(
      "id: 'v8.1', label: 'v8.1 王冠戦略・ValueNet (最強)', version: '8.1.0-crown-valuenet', delay: 280, weights: W, crownParams: CP, nextBombDir: null",
      "id: 'v8.3', label: 'v8.3 複線探索・全判断ValueNet (最強)', version: '8.3.0-step1-tactical', delay: 280, weights: W, crownParams: CP, nextBombDir: null, nextHammerDir: null"
    );

  const v83Addition = `
// === v8.3 Step 1 複線候補生成・ValueNet全判断・探索エンジン ===
const S = ${cfgJson};
const ALT_WEAPON_ORDER = ['魔法の杖', '銃砲', '剣', '爆弾', 'ハンマー', '弓矢'];
${vnCode}

function createRng(seed) {
  let a = seed >>> 0;
  return function() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cloneSimState(src) {
  return {
    players: src.players.map((p, i) => ({
      index: i,
      pos: [p.pos[0], p.pos[1]],
      heart: p.heart,
      res: { squirrel: p.res.squirrel, wood: p.res.wood, iron: p.res.iron, powder: p.res.powder, crystal: p.res.crystal },
      weapons: p.weapons.slice(),
      tools: p.tools.slice(),
      alive: p.alive
    })),
    current: src.current,
    round: src.round,
    winner: src.winner || null
  };
}

function addResCap(p, k, n) { const v = p.res[k] + n; p.res[k] = v > 8 ? 8 : v; }

function trimSimInv(p, protW) {
  while (p.weapons.length > 3) p.weapons.splice(pickBestDiscardIndex(p.weapons, 'weapon', protW || null), 1);
  while (p.tools.length > 2) p.tools.splice(pickBestDiscardIndex(p.tools, 'tool', null), 1);
}

function hammerLandingPosDir(attPos, targetPos, overrideDir) {
  let sx, sy;
  if (overrideDir) { sx = overrideDir.dx; sy = overrideDir.dy; }
  else {
    const dx = targetPos[0] - attPos[0], dy = targetPos[1] - attPos[1];
    sx = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  }
  if (!sx && !sy) return [targetPos[0], targetPos[1]];
  let x = targetPos[0], y = targetPos[1];
  while (true) {
    const nx = x + sx, ny = y + sy;
    if (nx < 0 || nx >= C || ny < 0 || ny >= C || cellType(nx, ny) === 'water') break;
    x = nx; y = ny;
  }
  return [x, y];
}

function smartHammerDirSim(sim, target) {
  let best = cardinalDirs[0], bestScore = -1e9;
  for (const d of cardinalDirs) {
    const [x, y] = hammerLandingPosDir(target.pos, target.pos, d);
    let nearest = 99;
    for (const p of sim.players) {
      if (p.alive && p !== target) {
        const md = Math.abs(p.pos[0] - x) + Math.abs(p.pos[1] - y);
        if (md < nearest) nearest = md;
      }
    }
    const sc = nearest * 2 + Math.abs(x - 6) + Math.abs(y - 6);
    if (sc > bestScore) { bestScore = sc; best = d; }
  }
  return best;
}

function scoreSingleTargetHitV83(meRes, remWeapons, curTools, ec, r, isDuel, isCrownSoon, attPos, ctx, overrideDir) {
  const t = ec.player, kill = t.heart <= r.dmg, leaveOne = !kill && (t.heart - r.dmg === 1), aggro = isDuel ? W.duelAggroMult : 1.0;
  let s = r.dmg * W.atkDmgWeight;
  if (kill) {
    s += W.atkKillBonus;
    for (const k of R) {
      const gain = Math.min(8 - meRes[k], t.res[k]);
      if (gain > 0) s += gain * Math.max(0.5, expectedResourceValue(meRes, k) * 0.4) * W.atkLootResWeight;
    }
    s += (mergedBagUpgradeGain(remWeapons, t.weapons, 'weapon', 3) + mergedBagUpgradeGain(curTools, t.tools, 'tool', 2) * 0.8) * W.atkLootWeaponWeight;
  } else if (leaveOne) {
    if (isDuel) s += W.atkDuelLeaveOneBonus;
    else s -= computePoachProb(ctx, ec.index, ec.cell) * W.atkPoachRiskPenalty * (1 + ec.resTotal * 0.08);
  }
  s += ec.threatScore * W.atkTargetThreatWeight * (kill ? 1.4 : 0.45 * r.dmg);
  let knockPos = null;
  if (r.knock && !kill) {
    knockPos = hammerLandingPosDir(attPos, t.pos, overrideDir);
    const cp = manhattan(knockPos, center) - manhattan(t.pos, center);
    const sp = manhattan(knockPos, attPos) - manhattan(t.pos, attPos);
    if (cp > 0) s += cp * W.hammerKnockCenterWeight * (isCrownSoon ? 2.8 : 1.0);
    if (sp > 0) s += sp * W.hammerKnockSelfDistWeight;
  }
  return { score: s * aggro, kill, knockPos };
}

function enumerateAttacksAtV83(pos, curRes, weapons, tools, ctx, isCrownSoon) {
  const list = [], isDuel = ctx.aliveCount === 2, seenWeapons = new Set();
  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi];
    if (seenWeapons.has(wName)) continue;
    seenWeapons.add(wName);
    const r = recipes[wName];
    if (!r) continue;
    const wCost = baseItemValue(wName) * W.atkWeaponCostWeight;
    const remWeapons = weapons.filter((_, j) => j !== wi);
    if (r.range === 'bomb') {
      for (const d of cardinalDirs) {
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3;
        if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hitCount = 0, score = -wCost, firstTarget = -1, killedMask = 0;
        for (const ec of ctx.enemies) {
          if (Math.abs(ec.player.pos[0] - cx) + Math.abs(ec.player.pos[1] - cy) <= 1) {
            hitCount++; if (firstTarget === -1) firstTarget = ec.index;
            const res = scoreSingleTargetHitV83(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx, null);
            score += res.score; if (res.kill) killedMask |= (1 << ec.index);
          }
        }
        if (hitCount > 0) list.push({ weapon: wName, weaponIndex: wi, targetIndex: firstTarget, dir: d, score, killedMask, knockEnemyIdx: -1, knockPos: null });
      }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitAt(pos, ec.player.pos, wName)) continue;
        const sameCellHammer = r.knock && pos[0] === ec.player.pos[0] && pos[1] === ec.player.pos[1] && ec.player.heart > r.dmg;
        if (sameCellHammer) {
          const seenDest = new Set();
          for (const d of cardinalDirs) {
            const res = scoreSingleTargetHitV83(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx, d);
            const dk = res.knockPos[0] + ',' + res.knockPos[1];
            if (seenDest.has(dk)) continue;
            seenDest.add(dk);
            list.push({ weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: d, score: res.score - wCost, killedMask: 0, knockEnemyIdx: ec.index, knockPos: res.knockPos });
          }
        } else {
          const res = scoreSingleTargetHitV83(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx, null);
          list.push({
            weapon: wName, weaponIndex: wi, targetIndex: ec.index,
            dir: (r.knock && pos[0] === ec.player.pos[0] && pos[1] === ec.player.pos[1]) ? cardinalDirs[0] : null,
            score: res.score - wCost,
            killedMask: res.kill ? (1 << ec.index) : 0,
            knockEnemyIdx: res.knockPos ? ec.index : -1,
            knockPos: res.knockPos
          });
        }
      }
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

function bestAttackAtV83(pos, curRes, weapons, tools, ctx, isCrownSoon) {
  const l = enumerateAttacksAtV83(pos, curRes, weapons, tools, ctx, isCrownSoon);
  return (l.length > 0 && l[0].score > 0) ? l[0] : null;
}

function craftWithSeedItemB(initRes, initWeapons, initTools, seedName, protectSeed) {
  const r = recipes[seedName];
  if (!r || !canAfford(initRes, r.cost)) return null;
  const isW = r.kind === 'weapon';
  const add1 = evalAddOrReplace(isW ? initWeapons : initTools, seedName, r.kind, isW ? 3 : 2, null);
  if (add1.gain <= -1e17) return null;
  const res1 = { ...initRes };
  const cost1 = recipeResourceCost(r.cost, res1);
  for (const ck in r.cost) res1[ck] -= r.cost[ck];
  const net1 = add1.gain - cost1;
  const w1 = isW ? add1.nextBag : initWeapons.slice();
  const t1 = isW ? initTools.slice() : add1.nextBag;
  const rest = greedyCraftFrom(res1, w1, t1, (isW && protectSeed) ? seedName : null);
  return {
    res: rest.res, weapons: rest.weapons, tools: rest.tools,
    made: [seedName, ...rest.made],
    discardWeapons: (isW && add1.discarded) ? [add1.discarded, ...rest.discardWeapons] : rest.discardWeapons,
    discardTools: (!isW && add1.discarded) ? [add1.discarded, ...rest.discardTools] : rest.discardTools,
    netScore: net1 + rest.netScore, spentResVal: cost1 + rest.spentResVal
  };
}

function craftCrownDumpB(initRes, initWeapons, initTools) {
  const res = { ...initRes };
  let weapons = initWeapons.slice(), tools = initTools.slice();
  const made = [], discardWeapons = [], discardTools = [];
  let netScore = 0, spentResVal = 0;
  for (let g = 0; g < 5; g++) {
    let bestChoice = null, bestMetric = 0, bestNet = 0, bestCost = 0, bestRes = null;
    for (const name of CRAFT_PRIORITY) {
      const r = recipes[name];
      if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon';
      const evalRes = evalAddOrReplace(isW ? weapons : tools, name, r.kind, isW ? 3 : 2, null);
      if (evalRes.gain < -0.5) continue;
      let dumpSaved = 0;
      for (const ck in r.cost) dumpSaved += r.cost[ck] * resourceStrategicWeight(ck) * (res[ck] >= 2 ? 1.8 : 1.0);
      const cost = recipeResourceCost(r.cost, res), net = evalRes.gain - cost;
      const metric = evalRes.gain + dumpSaved * 1.4;
      if (metric > bestMetric) { bestMetric = metric; bestNet = net; bestCost = cost; bestChoice = name; bestRes = evalRes; }
    }
    if (!bestChoice) break;
    const r = recipes[bestChoice];
    for (const ck in r.cost) res[ck] -= r.cost[ck];
    if (r.kind === 'weapon') { weapons = bestRes.nextBag; if (bestRes.discarded) discardWeapons.push(bestRes.discarded); }
    else { tools = bestRes.nextBag; if (bestRes.discarded) discardTools.push(bestRes.discarded); }
    made.push(bestChoice); netScore += bestNet; spentResVal += bestCost;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}

function getToolsAfterMoveB(player, node) {
  const su = node.shoeUses !== undefined ? node.shoeUses : (node.shoe ? 1 : 0);
  const ru = node.ropeUses !== undefined ? node.ropeUses : (node.rope ? 1 : 0);
  if (su === 0 && ru === 0) return player.tools;
  const curTools = player.tools.slice();
  for (let s = 0; s < su; s++) { const i = curTools.indexOf('靴'); if (i >= 0) curTools.splice(i, 1); }
  for (let r = 0; r < ru; r++) { const i = curTools.indexOf('ロープ'); if (i >= 0) curTools.splice(i, 1); }
  return curTools;
}

function scorePlanComponentsB(player, node, ctx, readyCraftVal, crafted, attack, isVariant) {
  const playerIndex = state.players.indexOf(player);
  const pos = [node.x, node.y], posCell = node.y * C + node.x, sqType = cellType(node.x, node.y);
  const shoeUses = node.shoeUses !== undefined ? node.shoeUses : (node.shoe ? 1 : 0);
  const ropeUses = node.ropeUses !== undefined ? node.ropeUses : (node.rope ? 1 : 0);
  const tc = 5 - (state.round % 5), isRound5 = (tc === 5), isRound4 = (tc === 1), isRound3 = (tc === 2);

  let score = expectedSquareGain(player, node.x, node.y);
  if (sqType === 'village') score += crafted.netScore + W.villageBase;
  if (attack) score += attack.score;
  const threat = evaluateThreatAt(player.heart, pos, posCell, ctx, attack);
  score -= threat;

  const dCenter = CENTER_DIST[posCell];
  const killedMask = attack ? attack.killedMask : 0;
  const knockIdx = attack ? attack.knockEnemyIdx : -1;
  const knockPos = attack ? attack.knockPos : null;
  let remRopes = 0, remShoe = 0;
  for (const t of crafted.tools) { if (t === 'ロープ') remRopes++; else if (t === '靴') remShoe = 1; }

  let crownWinProb = 0, crownScore = 0, shoeCostMult = 1.0;
  if (isRound5) {
    if (killedMask !== 0 || knockIdx >= 0) { fillR5CrownWinProbs(ctx.enemies, killedMask, knockIdx, knockPos, tmpCrownProbs); crownWinProb = tmpCrownProbs[dCenter]; }
    else crownWinProb = ctx.r5CrownProbs[dCenter];
    let swingVal = ctx.crownSwingValue, postLossRisk = ctx.myCrownLossRisk;
    if (sqType === 'village' && crafted.made.length > 0) {
      postLossRisk = calcMyCrownLossRisk(crafted.res);
      swingVal = CP.crownBaseValue + ctx.myCrownGain * CP.crownGainScale + postLossRisk * CP.crownDefenseScale;
    }
    crownScore = crownWinProb * swingVal * CP.crownR5Scale;
    if (crownWinProb > 0.75) crownScore += Math.min(dCenter, 4) * CP.crownR5SafetyBonus;
    if (sqType === 'village' && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - postLossRisk) * CP.crownSpendDefenseMult;
    if (shoeUses > 0 && crownWinProb >= 0.55) shoeCostMult = Math.max(0.45, 1.0 - CP.crownShoeRelief * crownWinProb);
  } else if (isRound4) {
    crownWinProb = calcR4CrownProspect(posCell, remRopes, remShoe, ctx, killedMask, knockIdx, knockPos);
    let postLossRisk = ctx.myCrownLossRisk;
    if (sqType === 'village' && crafted.made.length > 0) postLossRisk = calcMyCrownLossRisk(crafted.res);
    crownScore = crownWinProb * ctx.crownSwingValue * CP.crownR4Scale + (14 - Math.min(14, DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14)) * 0.08;
    if (sqType === 'village' && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - postLossRisk) * CP.crownSpendDefenseMult * 0.55;
  } else if (isRound3) {
    const rcCost = DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14;
    crownScore = (14 - Math.min(14, rcCost)) * CP.crownR3Scale * Math.min(2.0, 0.5 + ctx.crownSwingValue / 14.0);
  } else {
    crownScore = (12 - dCenter) * W.crownNormalWeight;
  }
  score += crownScore;

  if (sqType !== 'village' && readyCraftVal > 0 && DIST_TO_VILLAGE[posCell] < 255) score += readyCraftVal * W.villageApproachWeight / (1 + DIST_TO_VILLAGE[posCell] * 0.45);
  if (ctx.topNeedRes && sqType !== 'village' && DIST_TO_RES[ctx.topNeedRes][posCell] < 255) score += ctx.topNeedVal * W.resApproachWeight / (1 + DIST_TO_RES[ctx.topNeedRes][posCell] * 0.5);
  const remWeapons = attack ? crafted.weapons.filter((_, idx) => idx !== attack.weaponIndex) : crafted.weapons;
  if (remWeapons.length && W.nextTurnKillSetupWeight > 0) score += evaluateNextTurnKillSetup(posCell, remWeapons, crafted.tools, ctx, attack);
  score += MOBILITY_SCORE[posCell] * W.mobilityWeight;
  score -= shoeUses * W.costShoe * shoeCostMult + ropeUses * W.costRope + (node.estimatedDistance || 0) * W.distPenalty;

  return {
    ...node, score, crownWinProb, crownScore, threat,
    craft: crafted.made, discardWeapons: crafted.discardWeapons, discardTools: crafted.discardTools,
    attack, _crafted: crafted, _isVariant: !!isVariant
  };
}

function chooseBestVillagePlanV83(pos, posCell, player, curTools, ctx, isCrownSoon) {
  const baseCraft = greedyCraftFrom(player.res, player.weapons, curTools, null);
  const baseAtk = bestAttackAtV83(pos, baseCraft.res, baseCraft.weapons, baseCraft.tools, ctx, isCrownSoon);
  const baseThreat = evaluateThreatAt(player.heart, pos, posCell, ctx, baseAtk);
  let bestPlan = { craft: baseCraft, attack: baseAtk, threat: baseThreat, comboScore: baseCraft.netScore + (baseAtk ? baseAtk.score : 0) - baseThreat };
  for (const name of WEAPON_RECIPES) {
    const r = recipes[name];
    if (!canAfford(player.res, r.cost)) continue;
    if (!ctx.enemies.some(ec => canHitAt(pos, ec.player.pos, name))) continue;
    const craftObj = craftWithSeedItemB(player.res, player.weapons, curTools, name, true);
    if (!craftObj) continue;
    const atk = bestAttackAtV83(pos, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon);
    const threat = evaluateThreatAt(player.heart, pos, posCell, ctx, atk);
    const comboScore = craftObj.netScore + (atk ? atk.score : 0) - threat;
    if (comboScore > bestPlan.comboScore) bestPlan = { craft: craftObj, attack: atk, threat, comboScore };
  }
  return bestPlan;
}

function evaluateBasePlanV83(player, node, ctx, readyCraftVal) {
  const pos = [node.x, node.y], posCell = node.y * C + node.x, sqType = cellType(node.x, node.y);
  const curTools = getToolsAfterMoveB(player, node);
  const tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc === 1);
  let crafted, attack;
  if (sqType === 'village') {
    const vp = chooseBestVillagePlanV83(pos, posCell, player, curTools, ctx, isCrownSoon);
    crafted = vp.craft; attack = vp.attack;
  } else {
    crafted = { res: player.res, weapons: player.weapons, tools: curTools, made: [], discardWeapons: [], discardTools: [], netScore: 0, spentResVal: 0 };
    attack = bestAttackAtV83(pos, player.res, player.weapons, curTools, ctx, isCrownSoon);
  }
  return scorePlanComponentsB(player, node, ctx, readyCraftVal, crafted, attack, false);
}

function applyDamageSim(sim, targetIdx, dmg, attacker) {
  const q = sim.players[targetIdx];
  if (!q.alive) return;
  q.heart -= dmg;
  if (q.heart <= 0) {
    q.heart = 0; q.alive = false;
    for (const k of R) { addResCap(attacker, k, q.res[k]); q.res[k] = 0; }
    for (const w of q.weapons) attacker.weapons.push(w);
    for (const t of q.tools) attacker.tools.push(t);
    q.weapons.length = 0; q.tools.length = 0;
    trimSimInv(attacker, null);
  }
}

function staticCrownScoreSim(sim, winnerIdx, k) {
  const winner = sim.players[winnerIdx];
  let available = 0, leaderHeld = 0;
  for (let j = 0; j < 4; j++) {
    const p = sim.players[j];
    if (j !== winnerIdx && p.alive) { available += p.res[k]; if (p.res[k] > leaderHeld) leaderHeld = p.res[k]; }
  }
  const cap = 8 - winner.res[k], take = Math.min(cap, available), waste = Math.max(0, available - cap);
  const ev = expectedResourceValue(winner.res, k), sw = resourceStrategicWeight(k);
  return {
    available,
    score: take * CP.crownChoiceTakeBoost * sw * (0.7 + ev * 0.16) + available * W.crownDenialWeight * CP.crownChoiceDenialMult * sw + leaderHeld * 0.28 * W.crownDenialWeight * sw - waste * W.crownWastePenalty
  };
}

function crownChoiceStaticSim(sim, winnerIdx) {
  let bestK = R[0], bestS = -1e18;
  for (const k of R) { const s = staticCrownScoreSim(sim, winnerIdx, k).score; if (s > bestS) { bestS = s; bestK = k; } }
  return bestK;
}

function crownChoiceValueNetSim(simSrc, winnerIdx) {
  let firstAlive = -1;
  for (let i = 0; i < 4; i++) if (simSrc.players[i].alive) { firstAlive = i; break; }
  if (firstAlive < 0) return R[0];
  let anyAvail = false, bestK = R[0], bestVal = -1e18;
  for (const k of R) {
    const stInfo = staticCrownScoreSim(simSrc, winnerIdx, k);
    if (stInfo.available <= 0) continue;
    anyAvail = true;
    const sim = cloneSimState(simSrc);
    const winP = sim.players[winnerIdx];
    let got = 0;
    for (let j = 0; j < 4; j++) if (j !== winnerIdx && sim.players[j].alive) { got += sim.players[j].res[k]; sim.players[j].res[k] = 0; }
    addResCap(winP, k, got);
    sim.round = simSrc.round + 1;
    sim.current = firstAlive;
    const val = predictWinProbs(sim)[winnerIdx] * 100.0 + stInfo.score * S.crownStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestK = k; }
  }
  return anyAvail ? bestK : crownChoiceStaticSim(simSrc, winnerIdx);
}

function crownChoiceV83(winner) {
  const wIdx = state.players.indexOf(winner);
  if (wIdx < 0) return crownChoice(winner);
  if (S.useVnCrownChoice) return crownChoiceValueNetSim(cloneSimState(state), wIdx);
  return crownChoiceStaticSim(state, wIdx);
}

function chooseDiscardV83(player, kind, protectedName) {
  const bag = kind === 'weapon' ? player.weapons : player.tools;
  if (!S.useVnDiscard || bag.length <= 1) return pickBestDiscardIndex(bag, kind, protectedName || null);
  const pIdx = state.players.indexOf(player);
  if (pIdx < 0) return pickBestDiscardIndex(bag, kind, protectedName || null);

  let protCount = 0;
  if (protectedName) for (const x of bag) if (x === protectedName) protCount++;
  const candIndices = [], seen = new Set();
  for (let i = 0; i < bag.length; i++) {
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    if (seen.has(bag[i])) continue;
    seen.add(bag[i]);
    candIndices.push(i);
  }
  if (candIndices.length === 0) return bag.length - 1;
  if (candIndices.length === 1) return candIndices[0];

  let nextCur = pIdx, nextRound = state.round;
  if (!protectedName) {
    let nxt = pIdx;
    do { nxt = (nxt + 1) % 4; } while (!state.players[nxt].alive && nxt !== pIdx);
    if (nxt !== pIdx) { nextCur = nxt; if (nxt <= pIdx) nextRound = state.round + 1; }
  }

  let bestIdx = candIndices[0], bestVal = -1e18;
  for (const idx of candIndices) {
    const sim = cloneSimState(state);
    const sp = sim.players[pIdx];
    const sBag = kind === 'weapon' ? sp.weapons : sp.tools;
    sBag.splice(idx, 1);
    sim.current = nextCur;
    sim.round = nextRound;
    const val = predictWinProbs(sim)[pIdx] * 100.0 + bagValue(sBag, kind) * S.discardStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestIdx = idx; }
  }
  return bestIdx;
}

function runCrownSim(sim, rng) {
  let minD = 99;
  const alive = [];
  for (const p of sim.players) { if (!p.alive) continue; alive.push(p); const d = manhattan(p.pos, center); if (d < minD) minD = d; }
  if (alive.length <= 1) return;
  const cands = alive.filter(p => manhattan(p.pos, center) === minD);
  const winner = cands.length === 1 ? cands[0] : cands[Math.floor(rng() * cands.length)];
  const k = S.useVnCrownInRollout ? crownChoiceValueNetSim(sim, winner.index) : crownChoiceStaticSim(sim, winner.index);
  let got = 0;
  for (const p of sim.players) if (p !== winner && p.alive) { got += p.res[k]; p.res[k] = 0; }
  addResCap(winner, k, got);
}

function withSimState(sim, fn) {
  const orig = state;
  state = sim;
  try { return fn(); } finally { state = orig; }
}

function chooseFastPlanSim(sim, playerIndex, roll) {
  return withSimState(sim, () => {
    const player = sim.players[playerIndex];
    const ctx = buildTurnContext(playerIndex);
    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
    const stops = enumerateStops(player, roll);
    if (!stops.length) return null;
    let best = null;
    for (let i = 0; i < stops.length; i++) {
      const pl = evaluateBasePlanV83(player, stops[i], ctx, readyCraftVal);
      if (!best || pl.score > best.score) best = pl;
    }
    return best;
  });
}

function applyPlanSim(sim, cur, plan, rng, expectedSquare) {
  const p = sim.players[cur];
  if (plan) {
    const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
    for (let s = 0; s < shoeUses; s++) { const i = p.tools.indexOf('靴'); if (i >= 0) p.tools.splice(i, 1); }
    const ropeUses = plan.ropeUses !== undefined ? plan.ropeUses : (plan.rope ? 1 : 0);
    for (let r = 0; r < ropeUses; r++) { const i = p.tools.indexOf('ロープ'); if (i >= 0) p.tools.splice(i, 1); }
    p.pos[0] = plan.x; p.pos[1] = plan.y;

    const sq = cellType(p.pos[0], p.pos[1]);
    if (sq === 'forest') {
      if (expectedSquare) { addResCap(p, 'squirrel', 1); addResCap(p, 'wood', 1); }
      else { const d = 1 + Math.floor(rng() * 6); addResCap(p, (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2)); }
    } else if (sq === 'mountain') {
      const mk = mountainResource(p.pos[0], p.pos[1]);
      if (expectedSquare) addResCap(p, mk, 1);
      else { const d = 1 + Math.floor(rng() * 6); if (d > 1) addResCap(p, mk, d <= 3 ? 1 : d <= 5 ? 2 : 3); }
    } else if (sq === 'village' && plan.craft && plan.craft.length) {
      for (const name of plan.craft) {
        const r = recipes[name];
        if (!r || !canAfford(p.res, r.cost)) continue;
        for (const ck in r.cost) p.res[ck] -= r.cost[ck];
        (r.kind === 'weapon' ? p.weapons : p.tools).push(name);
      }
      if (plan.discardWeapons) for (const dn of plan.discardWeapons) { if (p.weapons.length <= 3) break; const i = p.weapons.indexOf(dn); if (i >= 0) p.weapons.splice(i, 1); }
      if (plan.discardTools) for (const dn of plan.discardTools) { if (p.tools.length <= 2) break; const i = p.tools.indexOf(dn); if (i >= 0) p.tools.splice(i, 1); }
      trimSimInv(p, plan.attack ? plan.attack.weapon : null);
    }

    if (plan.attack) {
      const atk = plan.attack;
      let wi = atk.weaponIndex;
      if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
      if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
        const r = recipes[atk.weapon];
        p.weapons.splice(wi, 1);
        if (r.range === 'bomb') {
          const dir = atk.dir || cardinalDirs[0], bx = p.pos[0] + dir.dx * 3, by = p.pos[1] + dir.dy * 3;
          if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) {
            for (let j = 0; j < 4; j++) {
              if (j === cur) continue;
              const q = sim.players[j];
              if (q.alive && Math.abs(q.pos[0] - bx) + Math.abs(q.pos[1] - by) <= 1) applyDamageSim(sim, j, r.dmg, p);
            }
          }
        } else {
          const ti = atk.targetIndex, t = sim.players[ti];
          if (t && t.alive && canHitAt(p.pos, t.pos, atk.weapon)) {
            const dx = t.pos[0] - p.pos[0], dy = t.pos[1] - p.pos[1];
            applyDamageSim(sim, ti, r.dmg, p);
            if (r.knock && t.alive) {
              const useDir = (dx === 0 && dy === 0) ? (atk.dir || smartHammerDirSim(sim, t)) : null;
              const dest = hammerLandingPosDir(p.pos, t.pos, useDir);
              t.pos[0] = dest[0]; t.pos[1] = dest[1];
            }
          }
        }
      }
    }
  }

  let aliveCount = 0, lastAlive = -1;
  for (let i = 0; i < 4; i++) if (sim.players[i].alive) { aliveCount++; lastAlive = i; }
  if (aliveCount === 1) { sim.winner = lastAlive; return; }

  let next = cur;
  do { next = (next + 1) % 4; } while (!sim.players[next].alive && next !== cur);
  if (next <= cur) {
    if (sim.round % 5 === 0) runCrownSim(sim, rng);
    sim.round++;
  }
  sim.current = next;
}

function evaluateStateValue(sim, meIdx) {
  const me = sim.players[meIdx];
  if (sim.winner === meIdx) return 100.5 - sim.round * 0.004;
  if (!me.alive) return -0.5 + sim.round * 0.004;
  return predictWinProbs(sim)[meIdx] * 100.0;
}

function runSingleRollout(rootSim, playerIndex, cand, rollSeed, H) {
  const rRng = createRng(rollSeed);
  const sim = cloneSimState(rootSim);
  applyPlanSim(sim, playerIndex, cand, rRng, false);
  for (let ply = 0; ply < H && sim.winner === null && sim.players[playerIndex].alive; ply++) {
    const cur = sim.current, p = sim.players[cur];
    if (!p.alive) break;
    const d = 1 + Math.floor(rRng() * 6);
    if (d === 1) { const ex = 1 + Math.floor(rRng() * 6); addResCap(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }
    const pl = chooseFastPlanSim(sim, cur, d);
    applyPlanSim(sim, cur, pl, rRng, false);
  }
  return evaluateStateValue(sim, playerIndex);
}

function computeDynamicHorizon(sim, playerIndex, aliveCount) {
  let H = S.rolloutHorizon;
  const crownRem = (5 - (sim.round % 5)) % 5;
  if (crownRem <= 1) {
    let remAfterMe = 0;
    for (let i = playerIndex + 1; i < 4; i++) if (sim.players[i].alive) remAfterMe++;
    const pliesAfterMe = crownRem * aliveCount + remAfterMe;
    if (pliesAfterMe >= 1 && pliesAfterMe <= S.crownHorizonMax) {
      const needed = Math.min(S.crownHorizonCap, pliesAfterMe + 1);
      if (needed > H) H = needed;
    }
  }
  return H;
}

function planSignatureB(pl) {
  const su = pl.shoeUses !== undefined ? pl.shoeUses : (pl.shoe ? 1 : 0);
  const ru = pl.ropeUses !== undefined ? pl.ropeUses : (pl.rope ? 1 : 0);
  const cr = (pl.craft && pl.craft.length) ? pl.craft.join(',') : '';
  const ak = pl.attack ? (pl.attack.weapon + ':' + pl.attack.targetIndex + ':' + (pl.attack.dir ? pl.attack.dir.n : '')) : 'NONE';
  return pl.x + ',' + pl.y + ',' + su + ',' + ru + '|' + cr + '|' + ak;
}

function generateVillageVariantsB(player, base, ctx, readyCraftVal, isCrownSoon, pushVariant) {
  const resSum = player.res.squirrel + player.res.wood + player.res.iron + player.res.powder + player.res.crystal;
  if (resSum <= 0) return;
  const pos = [base.x, base.y], curTools = getToolsAfterMoveB(player, base);
  const seen = new Set([(base.craft || []).join(',')]);
  const tryCraft = craftObj => {
    if (!craftObj) return;
    const ck = craftObj.made.join(',');
    if (seen.has(ck)) return;
    seen.add(ck);
    const atk = bestAttackAtV83(pos, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon);
    pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, craftObj, atk, true));
    if (atk && !atk.killedMask) pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, craftObj, null, true));
  };
  tryCraft({ res: { ...player.res }, weapons: player.weapons.slice(), tools: curTools.slice(), made: [], discardWeapons: [], discardTools: [], netScore: 0, spentResVal: 0 });
  if (canAfford(player.res, recipes['靴'].cost)) tryCraft(craftWithSeedItemB(player.res, player.weapons, curTools, '靴', false));
  if (canAfford(player.res, recipes['ロープ'].cost)) tryCraft(craftWithSeedItemB(player.res, player.weapons, curTools, 'ロープ', false));
  for (const wn of ALT_WEAPON_ORDER) {
    if (!canAfford(player.res, recipes[wn].cost)) continue;
    if (base.craft && base.craft.length > 0 && base.craft[0] === wn) continue;
    tryCraft(craftWithSeedItemB(player.res, player.weapons, curTools, wn, false));
  }
  if (isCrownSoon && (base.crownWinProb || 0) < 0.45 && resSum >= 2) tryCraft(craftCrownDumpB(player.res, player.weapons, curTools));
}

function selectCandidatesV83B(ranked, player, playerIndex, ctx, readyCraftVal, roll) {
  const aliveCount = ctx.aliveCount;
  const baseK = aliveCount === 2 ? S.duelTopK : S.rolloutTopK;
  const selected = ranked.slice(0, baseK);
  const pickedSig = new Set(selected.map(planSignatureB));
  const rest = ranked.slice(baseK);

  if (rest.length > 0) {
    if (aliveCount >= 3) {
      const crownRem = (5 - (state.round % 5)) % 5;
      if ((crownRem === 0 || crownRem === 1) && S.crownExtraK > 0) {
        const scored = [];
        for (const c of rest) {
          if ((c.crownWinProb || 0) < 0.15) continue;
          scored.push({ c, s: (c.crownWinProb || 0) * 26.0 - (c.threat || 0) * 0.45 + (c.attack ? c.attack.score * 0.35 : 0) });
        }
        scored.sort((a, b) => b.s - a.s);
        let added = 0;
        for (let i = 0; i < scored.length && added < S.crownExtraK; i++) {
          const sig = planSignatureB(scored[i].c);
          if (!pickedSig.has(sig)) { selected.push(scored[i].c); pickedSig.add(sig); added++; }
        }
      }
    } else if (aliveCount === 2 && S.duelChaseExtraK > 0) {
      const opp = state.players.find((q, i) => i !== playerIndex && q.alive);
      if (opp) {
        const myHas2 = player.weapons.some(wn => recipes[wn] && recipes[wn].dmg >= 2);
        if (player.heart > opp.heart || (player.heart === opp.heart && myHas2 && player.weapons.length >= opp.weapons.length)) {
          const scored = rest.map(c => ({
            c, s: -(Math.abs(c.x - opp.pos[0]) + Math.abs(c.y - opp.pos[1])) * 2.5 - (c.threat || 0) * 0.6 + (c.attack ? c.attack.score * 0.5 : 0)
          })).sort((a, b) => b.s - a.s);
          let added = 0;
          for (let i = 0; i < scored.length && added < S.duelChaseExtraK; i++) {
            const sig = planSignatureB(scored[i].c);
            if (!pickedSig.has(sig)) { selected.push(scored[i].c); pickedSig.add(sig); added++; }
          }
        }
      }
    }
  }

  if (!S.enableVariants || selected.length === 0) return selected;

  const tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc === 1);
  const variantPool = [], variantSigs = new Set(pickedSig);
  const pushVariant = pl => {
    if (!pl) return;
    const sig = planSignatureB(pl);
    if (variantSigs.has(sig)) return;
    variantSigs.add(sig);
    variantPool.push(pl);
  };

  const scanCount = Math.min(selected.length, S.variantStopScanK);
  let villageScanned = false;
  for (let si = 0; si < scanCount; si++) {
    const base = selected[si], crafted = base._crafted, pos = [base.x, base.y];
    if (base.attack && (!base.attack.killedMask || (player.heart <= 2 && base.threat >= 8.0))) {
      pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, null, true));
    }
    const allAtks = enumerateAttacksAtV83(pos, crafted.res, crafted.weapons, crafted.tools, ctx, isCrownSoon);
    if (allAtks.length > 0) {
      const baseAtk = base.attack;
      if (!baseAtk) {
        pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, allAtks[0], true));
      } else {
        const addedTargets = new Set([baseAtk.targetIndex]);
        let addedAltW = false, addedAltDir = false;
        for (const a of allAtks) {
          if (a.weapon === baseAtk.weapon && a.targetIndex === baseAtk.targetIndex && ((a.dir ? a.dir.n : '') === (baseAtk.dir ? baseAtk.dir.n : ''))) continue;
          if (!addedTargets.has(a.targetIndex)) { addedTargets.add(a.targetIndex); pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, a, true)); }
          else if (a.targetIndex === baseAtk.targetIndex && a.weapon !== baseAtk.weapon && !addedAltW) { addedAltW = true; pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, a, true)); }
          else if (a.weapon === baseAtk.weapon && a.dir && (!baseAtk.dir || a.dir.n !== baseAtk.dir.n) && !addedAltDir) { addedAltDir = true; pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, a, true)); }
        }
      }
    }
    if (cellType(base.x, base.y) === 'village') {
      villageScanned = true;
      generateVillageVariantsB(player, base, ctx, readyCraftVal, isCrownSoon, pushVariant);
    }
  }
  if (!villageScanned) {
    for (let si = scanCount; si < selected.length; si++) {
      if (cellType(selected[si].x, selected[si].y) === 'village') {
        generateVillageVariantsB(player, selected[si], ctx, readyCraftVal, isCrownSoon, pushVariant);
        break;
      }
    }
  }

  if (variantPool.length === 0) return selected;

  const rootSim = cloneSimState(state);
  const gateRng = createRng((rootSim.round * 2654435761 + playerIndex * 131 + roll * 17) >>> 0);
  let bestBaseVn = -1e18;
  for (const c of selected) {
    const s1 = cloneSimState(rootSim);
    applyPlanSim(s1, playerIndex, c, gateRng, true);
    if (s1.winner === playerIndex) return [c];
    const v = evaluateStateValue(s1, playerIndex);
    if (v > bestBaseVn) bestBaseVn = v;
  }
  const scoredV = [];
  for (const vp of variantPool) {
    const s1 = cloneSimState(rootSim);
    applyPlanSim(s1, playerIndex, vp, gateRng, true);
    if (s1.winner === playerIndex) return [vp];
    const v = evaluateStateValue(s1, playerIndex);
    if (v >= bestBaseVn - S.variantVnMargin) scoredV.push({ vp, v });
  }
  scoredV.sort((a, b) => b.v - a.v);
  const maxExtras = aliveCount === 2 ? S.maxVariantExtrasDuel : S.maxVariantExtrasMulti;
  for (let i = 0; i < scoredV.length && i < maxExtras; i++) selected.push(scoredV[i].vp);
  return selected;
}

function searchDuelExpectimax(rootSim, playerIndex, candidates, budgetMs) {
  const t0 = Date.now();
  let oppIdx = -1;
  for (let i = 0; i < 4; i++) if (i !== playerIndex && rootSim.players[i].alive) { oppIdx = i; break; }
  if (oppIdx < 0) return { best: candidates[0], winPct: 100, mode: 'duel' };

  const rng = createRng((rootSim.round * 2654435761 + playerIndex * 97) >>> 0);
  const topScore = candidates[0].score;
  const secondRolls = S.duel2ndPlyRolls >= 6 ? [1, 2, 3, 4, 5, 6] : S.duel2ndPlyRolls <= 2 ? [3, 4] : [1, 3, 4, 6];
  let best = candidates[0], bestVal = -1e18, bestWinPct = 50;

  for (let ci = 0; ci < candidates.length; ci++) {
    const cand = candidates[ci];
    if (ci > 0 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    const s1 = cloneSimState(rootSim);
    applyPlanSim(s1, playerIndex, cand, rng, true);
    if (s1.winner === playerIndex) return { best: cand, winPct: 100, mode: 'duel-win' };

    let expVal = 0;
    for (let oppRoll = 1; oppRoll <= 6; oppRoll++) {
      const sOpp = cloneSimState(s1);
      if (oppRoll === 1) addResCap(sOpp.players[oppIdx], 'iron', 1);
      const oppPlan = chooseFastPlanSim(sOpp, oppIdx, oppRoll);
      applyPlanSim(sOpp, oppIdx, oppPlan, rng, true);
      if (sOpp.winner === oppIdx || !sOpp.players[playerIndex].alive) { expVal += (-0.5 + sOpp.round * 0.004) / 6; continue; }
      if (sOpp.winner === playerIndex) { expVal += (100.5 - sOpp.round * 0.004) / 6; continue; }

      if (S.duelUse2ndPly) {
        let mySum = 0;
        for (const mr of secondRolls) {
          const sMe = cloneSimState(sOpp);
          if (mr === 1) addResCap(sMe.players[playerIndex], 'iron', 1);
          const myNext = chooseFastPlanSim(sMe, playerIndex, mr);
          applyPlanSim(sMe, playerIndex, myNext, rng, true);
          mySum += evaluateStateValue(sMe, playerIndex);
        }
        expVal += (mySum / secondRolls.length) / 6;
      } else {
        expVal += evaluateStateValue(sOpp, playerIndex) / 6;
      }
    }
    const maxPen = cand._isVariant ? S.variantPriorMaxPenalty : S.priorMaxPenalty;
    const prior = Math.max(-maxPen, Math.min(0, S.duelPrior * (cand.score - topScore)));
    const total = expVal + prior;
    if (total > bestVal) { bestVal = total; best = cand; bestWinPct = Math.max(0, Math.min(100, expVal)); }
  }
  return { best, winPct: bestWinPct, mode: 'VN8.3-Expectimax' };
}

function searchMultiplayerRollout(rootSim, playerIndex, aliveCount, candidates, budgetMs) {
  const t0 = Date.now();
  const K = candidates.length;
  const H = computeDynamicHorizon(rootSim, playerIndex, aliveCount);
  const baseSeed = ((Date.now() & 0xffffff) ^ (rootSim.round * 2654435761)) >>> 0;

  for (let ci = 0; ci < K; ci++) {
    const sTest = cloneSimState(rootSim);
    applyPlanSim(sTest, playerIndex, candidates[ci], createRng(baseSeed + 1), false);
    if (sTest.winner === playerIndex) return { best: candidates[ci], winPct: 100, mode: 'win' };
  }

  const topScore = candidates[0].score;
  const priors = new Float64Array(K);
  for (let ci = 0; ci < K; ci++) {
    const maxPen = candidates[ci]._isVariant ? S.variantPriorMaxPenalty : S.priorMaxPenalty;
    priors[ci] = Math.max(-maxPen, Math.min(0, S.heuristicPrior * (candidates[ci].score - topScore)));
  }

  const maxPer = Math.max(S.rolloutMinPerCand, S.rolloutMaxPerCand);
  const totalBudget = Math.max(K * S.rolloutMinPerCand, S.rolloutBudget);
  const rollSeeds = new Uint32Array(maxPer);
  for (let n = 0; n < maxPer; n++) rollSeeds[n] = (baseSeed + (n + 1) * 1013904223) >>> 0;

  const sums = new Float64Array(K), sumSq = new Float64Array(K), counts = new Int32Array(K);
  const active = new Uint8Array(K);
  active.fill(1);
  let activeCount = K, totalDone = 0;

  const warmup = Math.min(S.rolloutMinPerCand, maxPer);
  for (let n = 0; n < warmup; n++) {
    if (n >= 1 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    const seed = rollSeeds[n];
    for (let ci = 0; ci < K; ci++) {
      const v = runSingleRollout(rootSim, playerIndex, candidates[ci], seed, H);
      sums[ci] += v; sumSq[ci] += v * v; counts[ci]++; totalDone++;
    }
  }

  const sigmaFloorSq = S.pruneSigmaFloor * S.pruneSigmaFloor;
  const calcSE = ci => {
    const n = counts[ci];
    if (n <= 1) return S.pruneSigmaFloor;
    const mu = sums[ci] / n;
    const sv = Math.max(0, (sumSq[ci] - n * mu * mu) / (n - 1));
    return Math.sqrt(Math.max(sv, sigmaFloorSq) / n);
  };

  while (totalDone < totalBudget) {
    if (budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    let leaderIdx = -1, leaderMean = -1e18;
    for (let ci = 0; ci < K; ci++) {
      if (!active[ci]) continue;
      const m = sums[ci] / counts[ci] + priors[ci];
      if (m > leaderMean) { leaderMean = m; leaderIdx = ci; }
    }
    if (leaderIdx < 0) break;

    if (activeCount > 1 && counts[leaderIdx] >= S.pruneMinSamples) {
      const leaderLCB = leaderMean - S.pruneZ * calcSE(leaderIdx);
      for (let ci = 0; ci < K; ci++) {
        if (!active[ci] || ci === leaderIdx || counts[ci] < S.pruneMinSamples) continue;
        const m = sums[ci] / counts[ci] + priors[ci];
        if (m + S.pruneZ * calcSE(ci) < leaderLCB) { active[ci] = 0; activeCount--; }
      }
    }
    if (activeCount <= 1 && counts[leaderIdx] >= S.pruneMinSamples + 1) break;

    const logT = Math.log(totalDone + 1);
    let pickIdx = -1, bestUcb = -1e18;
    for (let ci = 0; ci < K; ci++) {
      if (!active[ci] || counts[ci] >= maxPer) continue;
      const ucb = sums[ci] / counts[ci] + priors[ci] + S.ucbC * Math.sqrt(logT / counts[ci]);
      if (ucb > bestUcb) { bestUcb = ucb; pickIdx = ci; }
    }
    if (pickIdx < 0) break;

    const v = runSingleRollout(rootSim, playerIndex, candidates[pickIdx], rollSeeds[counts[pickIdx]], H);
    sums[pickIdx] += v; sumSq[pickIdx] += v * v; counts[pickIdx]++; totalDone++;
  }

  let bestIdx = 0, bestVal = -1e18;
  for (let ci = 0; ci < K; ci++) {
    if (!active[ci] || counts[ci] === 0) continue;
    const v = sums[ci] / counts[ci] + priors[ci];
    if (v > bestVal) { bestVal = v; bestIdx = ci; }
  }
  const winPct = counts[bestIdx] > 0 ? Math.max(0, Math.min(100, sums[bestIdx] / counts[bestIdx])) : 25;
  return { best: candidates[bestIdx], winPct, mode: 'VN8.3-H' + H + '×' + totalDone + '(最有力' + counts[bestIdx] + '回)' };
}

function choosePlanV83(player, roll) {
  const playerIndex = state.players.indexOf(player);
  const ctx = buildTurnContext(playerIndex);
  const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
  const ranked = enumerateStops(player, roll).map(n => evaluateBasePlanV83(player, n, ctx, readyCraftVal)).sort((a, b) => b.score - a.score);
  if (!ranked.length) return null;

  const candidates = selectCandidatesV83B(ranked, player, playerIndex, ctx, readyCraftVal, roll);
  let chosen = candidates[0], searchMeta = '';

  if (candidates.length > 1) {
    const rootSim = cloneSimState(state);
    const budget = S.timeBudgetMs;
    const res = ctx.aliveCount === 2
      ? searchDuelExpectimax(rootSim, playerIndex, candidates, budget)
      : searchMultiplayerRollout(rootSim, playerIndex, ctx.aliveCount, candidates, budget);
    chosen = res.best;
    searchMeta = ' [' + res.mode + ' 勝率' + res.winPct.toFixed(1) + '%]';
  }

  const ordered = [chosen, ...ranked.filter(c => c !== chosen)];
  for (const plan of ordered) {
    const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
    const path = findExactPath(player.pos, plan, roll + shoeUses * 3);
    if (path) return { ...plan, path, searchMeta };
  }
  return null;
}

async function trimPlayerOverflowV83(p, plan) {
  if (plan && plan.discardWeapons && plan.discardWeapons.length) {
    for (const name of plan.discardWeapons) { if (p.weapons.length <= 3) break; const idx = p.weapons.indexOf(name); if (idx >= 0) { discardItem('weapon', idx, true); await wait(100); } }
  }
  if (plan && plan.discardTools && plan.discardTools.length) {
    for (const name of plan.discardTools) { if (p.tools.length <= 2) break; const idx = p.tools.indexOf(name); if (idx >= 0) { discardItem('tool', idx, true); await wait(100); } }
  }
  const protW = (plan && plan.attack) ? plan.attack.weapon : null;
  while (p.weapons.length > 3) { discardItem('weapon', chooseDiscardV83(p, 'weapon', protW), true); await wait(100); }
  while (p.tools.length > 2) { discardItem('tool', chooseDiscardV83(p, 'tool', null), true); await wait(100); }
}

async function executePlanV83(plan) {
  const p = state.players[state.current];
  const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
  for (let s = 0; s < shoeUses; s++) { if (p.tools.includes('靴')) { selectTool('靴'); await wait(160); } }
  for (const step of plan.path) {
    if (state.phase !== 'move') break;
    if (step.rope) { if (!p.tools.includes('ロープ')) break; state.tool = 'ロープ'; } else state.tool = null;
    await moveTo(step.x, step.y); await wait(AI.delay);
  }
  if (state.phase === 'move' && (cellType(...p.pos) === 'village' || (isEdgeStop(...p.pos) && state.moves === 1))) await stopMoving();
  if (state.phase !== 'action') return;
  if (cellType(...p.pos) === 'village') {
    for (const name of plan.craft) {
      const r = recipes[name];
      if (!r || !Object.entries(r.cost).every(([k, v]) => p.res[k] >= v)) break;
      makeItem(name);
      await wait(120);
    }
    if (p.weapons.length > 3 || p.tools.length > 2) await trimPlayerOverflowV83(p, plan);
  }

  // v8.3: 探索が決定した plan.attack（温存=null・別ターゲット・同マスハンマー方向）を忠実に実行
  const atk = plan.attack;
  if (atk) {
    let wi = atk.weaponIndex;
    if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
    if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
      const r = recipes[atk.weapon];
      let valid = false;
      if (r && r.range === 'bomb') {
        const d = atk.dir || cardinalDirs[0];
        const bx = p.pos[0] + d.dx * 3, by = p.pos[1] + d.dy * 3;
        valid = (bx >= 0 && bx <= 12 && by >= 0 && by <= 12);
      } else if (r) {
        const t = state.players[atk.targetIndex];
        valid = !!(t && t.alive && canHitAt(p.pos, t.pos, atk.weapon));
      }
      if (valid) {
        AI.nextBombDir = (r.range === 'bomb') ? (atk.dir || null) : null;
        AI.nextHammerDir = (r.knock) ? (atk.dir || null) : null;
        weaponSel.value = wi;
        targetSel.value = atk.targetIndex;
        window.attack(r.knock ? (atk.dir || null) : null);
        AI.nextBombDir = null;
        AI.nextHammerDir = null;
        await wait(AI.delay);
        if (!state.winner && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowV83(p, null);
      }
    }
  }
}

async function takeTurnV83() {
  if (cpuBusy || state.winner) return;
  const p = state.players[state.current];
  if (!p || !p.isCPU) return;
  cpuBusy = true;
  try {
    if (state.phase === 'roll') await rollDice();
    await wait(15);
    const plan = choosePlanV83(p, state.moves);
    if (plan) { log(p.name + 'のv8.3探索 ' + plan.score.toFixed(2) + (plan.searchMeta || '') + '：' + key(plan.x, plan.y) + 'へ移動'); await executePlanV83(plan); }
    else { log(p.name + 'は停止可能マスを見つけられませんでした。'); if (state.phase === 'move') { state.moves = 0; state.phase = 'action'; await resolveSquare(); } }
    if (!state.winner && state.players[state.current] === p && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowV83(p, null);
    if (!state.winner && state.players[state.current] === p && state.phase === 'action') await endTurn();
  } catch (e) {
    console.error(e); log('CPUエラー：' + e.message);
    if (state.players[state.current] === p) await endTurn();
  } finally { cpuBusy = false; queueCPU(); }
}

AI.enumerateStops = enumerateStops; AI.choosePlan = choosePlanV83; AI.chooseDiscard = chooseDiscardV83;
AI.takeTurn = takeTurnV83; AI.crownChoice = crownChoiceV83; AI.findExactPath = findExactPath;
AI.predictWinProbs = predictWinProbs; AI.searchConfig = S;
window.MaterialSurvivalAIs = window.MaterialSurvivalAIs || {};
window.MaterialSurvivalAIs['v8.3'] = AI;
window.MaterialSurvivalAI = AI;
})();
`;

  return prefix + v83Addition;
}

module.exports = {
  DEFAULT_SEARCH_CONFIG,
  createPolicy,
  exportBrowserAI
};

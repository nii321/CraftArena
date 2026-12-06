/* 素材サバイバル CPU v6.1: 武器・道具あふれ選択破棄対応 + 移動込み厳密脅威・状況依存クラフト・布石ポテンシャル */
'use strict';

const Sim = require('./sim_engine.js');
const {
  C, CELL_COUNT, R, CENTER, RECIPES, CARDINAL_DIRS,
  MASK_WORDS, RANGE_TO_ID, VILLAGE_MASK, STOP_MASK, ATTACKERS_MASK,
  DIST_TO_VILLAGE, DIST_TO_RES, MOBILITY_SCORE,
  cellType, mountainResource, manhattan, enumerateStops, findExactPath, canHitAt
} = Sim;

// v6 初期重み
const DEFAULT_WEIGHTS = {
  // --- 素材・資源価値 ---
  resBase: 0.85,
  resScarcity: 0.11,
  resHighTierNeed: 1.15,
  resLowTierNeed: 0.55,
  forestGainMult: 2.3,
  mountainGainMult: 1.35,
  overflowPenalty: 0.9,
  highTierReachBonus: 1.25,

  // --- アイテム基本価値 ---
  val_staff: 10.5,
  val_sword: 9.2,
  val_gun: 8.8,
  val_bomb: 8.4,
  val_bow: 6.6,
  val_hammer: 5.8,
  val_club: 2.5,
  val_rope: 3.4,
  val_shoe: 3.8,
  bonusFirstRope: 2.1,
  bonusFirstShoe: 2.4,
  bonusFirstWeapon: 3.0,
  duplicateWeaponPenalty: 0.85,
  craftResCostWeight: 0.50,
  villageBase: 0.65,

  // --- 攻撃評価 ---
  atkDmgWeight: 5.5,
  atkKillBonus: 30.0,
  atkDuelLeaveOneBonus: 4.0,
  atkPoachRiskPenalty: 3.5,
  atkLootResWeight: 0.55,
  atkLootWeaponWeight: 0.70,
  atkTargetThreatWeight: 0.35,
  atkWeaponCostWeight: 0.24,
  duelAggroMult: 1.55,
  hammerKnockCenterWeight: 1.1,
  hammerKnockSelfDistWeight: 0.45,

  // --- 移動込み脅威評価 ---
  enemyMoveDmgPenalty: 4.8,
  enemyMoveLethalPenalty: 22.0,
  enemyStaticDmgPenalty: 1.0,
  enemyCraftThreatDiscount: 0.45,
  threatTurnDecay: 0.78,
  enemyNearHp1Penalty: 4.5,
  multiplayerCautionMult: 1.75,

  // --- 次ターン布石・盤面ポテンシャル ---
  villageApproachWeight: 0.55,
  resApproachWeight: 0.35,
  nextTurnKillSetupWeight: 2.0,
  mobilityWeight: 1.1,
  preCrownSpendBonus: 0.45,

  // --- 王冠イベント ---
  crownPoolScale: 0.45,
  crownUrgentWeight: 0.85,
  crownNormalWeight: 0.10,
  crownLeadBonus: 2.0,

  // --- 移動コスト ---
  costShoe: 2.5,
  costRope: 1.45,
  distPenalty: 0.025,

  // --- 王冠素材選択 ---
  crownTakeWeight: 1.8,
  crownDenialWeight: 0.85,
  crownWastePenalty: 0.15
};

const WEIGHT_KEYS = Object.keys(DEFAULT_WEIGHTS);
const CRAFT_PRIORITY = ['魔法の杖', '剣', '銃砲', '爆弾', '弓矢', 'ハンマー', 'ロープ', '靴', '棍棒'];
const WEAPON_RECIPES = ['魔法の杖', '剣', '銃砲', '爆弾', '弓矢', 'ハンマー', '棍棒'];

// 再利用スクラッチバッファ（GC負荷削減）
const SCRATCH_REACH = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_VREACH = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_MY_NEXT = new Uint32Array(6 * MASK_WORDS);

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

// バッグ全体（武器<=3 または 道具<=2）の戦術価値を厳密算出
function bagValue(items, kind, w) {
  const n = items.length;
  if (n === 0) return 0;
  let sum = 0;
  if (kind === 'weapon') {
    sum += w.bonusFirstWeapon;
    for (let i = 0; i < n; i++) {
      const name = items[i];
      sum += baseItemValue(name, w);
      // 同一武器の重複はペナルティ（射程多様性を評価）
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

// 超過バッグから1個捨てる最適インデックスを選択（残存バッグ価値最大化）
function pickBestDiscardIndex(bag, kind, protectedName, w) {
  let protCount = 0;
  if (protectedName) {
    for (let i = 0; i < bag.length; i++) if (bag[i] === protectedName) protCount++;
  }
  let bestIdx = -1;
  let bestRemVal = -1e18;
  for (let i = 0; i < bag.length; i++) {
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    const rem = [];
    for (let j = 0; j < bag.length; j++) if (j !== i) rem.push(bag[j]);
    const val = bagValue(rem, kind, w);
    if (val > bestRemVal) {
      bestRemVal = val;
      bestIdx = i;
    }
  }
  return bestIdx >= 0 ? bestIdx : bag.length - 1;
}

// 既存バッグに1個追加（上限超過時は最善の1個を置換破棄）したときの正味増加価値
function evalAddOrReplace(bag, newName, kind, cap, protectedName, w) {
  const beforeVal = bagValue(bag, kind, w);
  if (bag.length < cap) {
    const nextBag = [...bag, newName];
    return { gain: bagValue(nextBag, kind, w) - beforeVal, nextBag, discarded: null };
  }
  // 既に上限の場合：protectedName（最後の1個）以外の最善置換先を探す
  let protCount = 0;
  if (protectedName) {
    for (let i = 0; i < bag.length; i++) if (bag[i] === protectedName) protCount++;
  }
  let bestGain = -1e18;
  let bestIdx = -1;
  let bestBag = null;
  for (let i = 0; i < bag.length; i++) {
    if (bag[i] === newName) continue; // 同名アイテムとの入れ替えは無意味
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    const cand = [...bag];
    cand[i] = newName;
    const g = bagValue(cand, kind, w) - beforeVal;
    if (g > bestGain) {
      bestGain = g;
      bestIdx = i;
      bestBag = cand;
    }
  }
  if (bestIdx < 0) return { gain: -1e18, nextBag: bag, discarded: null };
  return { gain: bestGain, nextBag: bestBag, discarded: bag[bestIdx] };
}

// 撃破ドロップをマージして上限まで最適整理したときの価値増加
function mergedBagUpgradeGain(baseBag, lootBag, kind, cap, w) {
  if (!lootBag || lootBag.length === 0) return 0;
  const beforeVal = bagValue(baseBag, kind, w);
  const merged = [...baseBag, ...lootBag];
  while (merged.length > cap) {
    const di = pickBestDiscardIndex(merged, kind, null, w);
    merged.splice(di, 1);
  }
  return Math.max(0, bagValue(merged, kind, w) - beforeVal);
}

function expectedResourceValue(res, k, w) {
  if (res[k] >= 8) return 0;
  let v = w.resBase + (8 - res[k]) * w.resScarcity;
  for (let i = 0; i < CRAFT_PRIORITY.length; i++) {
    const name = CRAFT_PRIORITY[i];
    const r = RECIPES[name];
    const needK = r.cost[k];
    if (!needK) continue;
    let missing = 0;
    for (const ck in r.cost) {
      const diff = r.cost[ck] - res[ck];
      if (diff > 0) missing += diff;
    }
    if (missing > 0) {
      const isHigh = (name === '魔法の杖' || name === '剣' || name === '銃砲');
      v += needK * (isHigh ? w.resHighTierNeed : w.resLowTierNeed);
      if (isHigh && missing <= 2 && res[k] < needK) {
        v += w.highTierReachBonus / missing;
      }
    }
  }
  return v;
}

function expectedSquareGain(player, x, y, w) {
  const t = cellType(x, y);
  if (t === 'forest') {
    const evWood = expectedResourceValue(player.res, 'wood', w);
    const evSq = expectedResourceValue(player.res, 'squirrel', w);
    let gain = w.forestGainMult * (evWood + evSq) * 0.5;
    const ovWood = Math.max(0, player.res.wood + 2 - 8);
    const ovSq = Math.max(0, player.res.squirrel + 2 - 8);
    gain -= (ovWood + ovSq) * 0.5 * w.overflowPenalty;
    return gain;
  }
  if (t === 'mountain') {
    const k = mountainResource(x, y);
    const ev = expectedResourceValue(player.res, k, w);
    let gain = w.mountainGainMult * ev;
    const ov = Math.max(0, player.res[k] + 2 - 8);
    gain -= ov * w.overflowPenalty;
    return gain;
  }
  return 0;
}

function recipeResourceCost(cost, res, w) {
  let sum = 0;
  for (const ck in cost) {
    sum += cost[ck] * Math.max(w.resBase, expectedResourceValue(res, ck, w));
  }
  return sum * w.craftResCostWeight;
}

function canAfford(res, cost) {
  for (const ck in cost) {
    if (res[ck] < cost[ck]) return false;
  }
  return true;
}

// 枠上限超過時の「入れ替え破棄」込みで価値最大化クラフトを計画
function greedyCraftFrom(initRes, initWeapons, initTools, w, protectedWeapon = null) {
  const res = { ...initRes };
  let weapons = [...initWeapons];
  let tools = [...initTools];
  const made = [];
  const discardWeapons = [];
  const discardTools = [];
  let netScore = 0;
  let spentResVal = 0;

  for (let g = 0; g < 5; g++) {
    let bestChoice = null;
    let bestNet = 0;
    let bestCost = 0;
    let bestRes = null;

    for (let i = 0; i < CRAFT_PRIORITY.length; i++) {
      const name = CRAFT_PRIORITY[i];
      const r = RECIPES[name];
      if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon';
      const evalRes = evalAddOrReplace(
        isW ? weapons : tools,
        name,
        r.kind,
        isW ? 3 : 2,
        isW ? protectedWeapon : null,
        w
      );
      if (evalRes.gain <= 0) continue;
      const cost = recipeResourceCost(r.cost, res, w);
      const net = evalRes.gain - cost;
      if (net > bestNet) {
        bestNet = net;
        bestCost = cost;
        bestChoice = name;
        bestRes = evalRes;
      }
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
  for (let rid = 0; rid < 6; rid++) {
    if (bestByRange[rid] > 0) list.push({ rid, dmg: bestByRange[rid] });
  }
  list.sort((a, b) => b.dmg - a.dmg);
  return list;
}

// 新仕様：武器3つ所持中でも村で上位武器へ入れ替え可能なため上限チェックを外す
function buildCraftableWeaponRangeList(enemy, heldByRange) {
  const bestByRange = new Int8Array(6);
  for (let i = 0; i < WEAPON_RECIPES.length; i++) {
    const name = WEAPON_RECIPES[i];
    const r = RECIPES[name];
    if (!canAfford(enemy.res, r.cost)) continue;
    const rid = RANGE_TO_ID[r.range];
    if (r.dmg > heldByRange[rid] && r.dmg > bestByRange[rid]) {
      bestByRange[rid] = r.dmg;
    }
  }
  const list = [];
  for (let rid = 0; rid < 6; rid++) {
    if (bestByRange[rid] > 0) list.push({ rid, dmg: bestByRange[rid] });
  }
  list.sort((a, b) => b.dmg - a.dmg);
  return list;
}

function buildTurnContext(state, playerIndex, w) {
  const me = state.players[playerIndex];
  const aliveIndices = [];
  let minEnemyCenterDist = 99;
  let enemiesLeftThisRound = 0;
  let crownTieCount = 0;

  for (let i = 0; i < 4; i++) {
    const q = state.players[i];
    if (!q.alive) continue;
    aliveIndices.push(i);
    if (i !== playerIndex) {
      const dc = manhattan(q.pos, CENTER);
      if (dc < minEnemyCenterDist) {
        minEnemyCenterDist = dc;
        crownTieCount = 1;
      } else if (dc === minEnemyCenterDist) {
        crownTieCount++;
      }
      if (i > playerIndex) enemiesLeftThisRound++;
    }
  }

  const turnsUntil = [0, 0, 0, 0];
  let step = 0;
  for (let off = 1; off <= 3; off++) {
    const idx = (playerIndex + off) % 4;
    if (state.players[idx].alive) {
      step++;
      turnsUntil[idx] = step;
    }
  }

  let crownPoolValue = 0;
  for (let ri = 0; ri < R.length; ri++) {
    const k = R[ri];
    let enemySum = 0;
    for (let i = 0; i < 4; i++) {
      if (i !== playerIndex && state.players[i].alive) enemySum += state.players[i].res[k];
    }
    if (enemySum === 0) continue;
    const take = Math.min(8 - me.res[k], enemySum);
    const val = take * w.crownTakeWeight + enemySum * w.crownDenialWeight * 0.5;
    if (val > crownPoolValue) crownPoolValue = val;
  }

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
    for (let hi = 0; hi < heldRanges.length; hi++) {
      heldByRange[heldRanges[hi].rid] = heldRanges[hi].dmg;
    }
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
    const eCenter = manhattan(e.pos, CENTER);
    const threatScore = e.heart * 2.0 + wSum * 0.5 + resTotal * 0.25 + (eCenter === minEnemyCenterDist ? 1.5 : 0);

    const turnMult = Math.pow(w.threatTurnDecay, turnsUntil[i] - 1);
    enemies.push({
      index: i,
      player: e,
      cell: eCell,
      ropes,
      hasShoe,
      reachBuf,
      vReachBuf,
      vNonZero,
      heldRanges,
      craftRanges,
      turnsUntil: turnsUntil[i],
      turnMult,
      threatScore,
      resTotal
    });
  }

  let topNeedRes = null;
  let topNeedVal = 0;
  for (let i = 0; i < R.length; i++) {
    const k = R[i];
    if (me.res[k] >= 8) continue;
    const ev = expectedResourceValue(me.res, k, w);
    if (ev > topNeedVal) {
      topNeedVal = ev;
      topNeedRes = k;
    }
  }

  return {
    aliveCount: aliveIndices.length,
    minEnemyCenterDist,
    crownTieCount,
    enemiesLeftThisRound,
    crownPoolValue,
    enemies,
    topNeedRes,
    topNeedVal
  };
}

function hammerLandingPos(attPos, targetPos) {
  const dx = targetPos[0] - attPos[0];
  const dy = targetPos[1] - attPos[1];
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  if (sx === 0 && sy === 0) return [targetPos[0], targetPos[1]];
  let x = targetPos[0], y = targetPos[1];
  while (true) {
    const nx = x + sx, ny = y + sy;
    if (nx < 0 || nx >= C || ny < 0 || ny >= C) break;
    if (cellType(nx, ny) === 'water') break;
    x = nx; y = ny;
  }
  return [x, y];
}

function computePoachProb(ctx, targetIdx, targetCell) {
  let maxProb = 0;
  for (let i = 0; i < ctx.enemies.length; i++) {
    const other = ctx.enemies[i];
    if (other.index === targetIdx || other.heldRanges.length === 0) continue;
    let hits = 0;
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      let canHit = false;
      for (let hi = 0; hi < other.heldRanges.length; hi++) {
        const rid = other.heldRanges[hi].rid;
        if (masksIntersect(other.reachBuf, rOff, ATTACKERS_MASK, (rid * CELL_COUNT + targetCell) * MASK_WORDS)) {
          canHit = true;
          break;
        }
      }
      if (canHit) hits++;
    }
    const prob = (hits / 6) * other.turnMult;
    if (prob > maxProb) maxProb = prob;
  }
  return maxProb;
}

function scoreSingleTargetHit(meRes, remWeaponsAfterUse, curTools, targetCtx, r, isDuel, isCrownSoon, attPos, ctx, w) {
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
      if (gain > 0) {
        s += gain * Math.max(0.5, expectedResourceValue(meRes, k, w) * 0.4) * w.atkLootResWeight;
      }
    }
    // 新仕様：撃破ドロップをマージして最適選択で残せる武器・道具の上昇価値を厳密評価
    const wUpgrade = mergedBagUpgradeGain(remWeaponsAfterUse, t.weapons, 'weapon', 3, w);
    const tUpgrade = mergedBagUpgradeGain(curTools, t.tools, 'tool', 2, w);
    s += (wUpgrade + tUpgrade * 0.8) * w.atkLootWeaponWeight;
  } else if (leaveOne) {
    if (isDuel) {
      s += w.atkDuelLeaveOneBonus;
    } else {
      const poachProb = computePoachProb(ctx, targetCtx.index, targetCtx.cell);
      s -= poachProb * w.atkPoachRiskPenalty * (1 + targetCtx.resTotal * 0.08);
    }
  }

  s += targetCtx.threatScore * w.atkTargetThreatWeight * (kill ? 1.4 : 0.45 * r.dmg);

  let knockPos = null;
  if (r.knock && !kill) {
    knockPos = hammerLandingPos(attPos, t.pos);
    const centerPush = manhattan(knockPos, CENTER) - manhattan(t.pos, CENTER);
    const selfPush = manhattan(knockPos, attPos) - manhattan(t.pos, attPos);
    const crownMult = isCrownSoon ? 2.2 : 1.0;
    if (centerPush > 0) s += centerPush * w.hammerKnockCenterWeight * crownMult;
    if (selfPush > 0) s += selfPush * w.hammerKnockSelfDistWeight;
  }

  return { score: s * aggro, kill, knockPos };
}

function bestAttackAt(state, playerIndex, pos, curRes, weapons, tools, ctx, isCrownSoon, w) {
  let best = null;
  const isDuel = ctx.aliveCount === 2;

  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi];
    const r = RECIPES[wName];
    if (!r) continue;
    const wCost = baseItemValue(wName, w) * w.atkWeaponCostWeight;
    const remWeapons = [];
    for (let j = 0; j < weapons.length; j++) if (j !== wi) remWeapons.push(weapons[j]);

    if (r.range === 'bomb') {
      for (let di = 0; di < CARDINAL_DIRS.length; di++) {
        const d = CARDINAL_DIRS[di];
        const cx = pos[0] + d.dx * 3;
        const cy = pos[1] + d.dy * 3;
        if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hitCount = 0;
        let score = -wCost;
        let firstTarget = -1;
        let killedMask = 0;
        for (let ei = 0; ei < ctx.enemies.length; ei++) {
          const ec = ctx.enemies[ei];
          const t = ec.player;
          if (Math.abs(t.pos[0] - cx) + Math.abs(t.pos[1] - cy) <= 1) {
            hitCount++;
            if (firstTarget === -1) firstTarget = ec.index;
            const res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx, w);
            score += res.score;
            if (res.kill) killedMask |= (1 << ec.index);
          }
        }
        if (hitCount > 0 && score > 0 && (!best || score > best.score)) {
          best = { weapon: wName, weaponIndex: wi, targetIndex: firstTarget, dir: d, score, killedMask, knockEnemyIdx: -1, knockPos: null };
        }
      }
    } else {
      for (let ei = 0; ei < ctx.enemies.length; ei++) {
        const ec = ctx.enemies[ei];
        if (!canHitAt(pos, ec.player.pos, wName)) continue;
        const res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx, w);
        const score = res.score - wCost;
        if (score > 0 && (!best || score > best.score)) {
          best = {
            weapon: wName,
            weaponIndex: wi,
            targetIndex: ec.index,
            score,
            killedMask: res.kill ? (1 << ec.index) : 0,
            knockEnemyIdx: res.knockPos ? ec.index : -1,
            knockPos: res.knockPos
          };
        }
      }
    }
  }
  return best;
}

function evaluateThreatAt(meHeart, pos, posCell, ctx, attack, w) {
  const caution = ctx.aliveCount >= 3 ? w.multiplayerCautionMult : 1.0;
  const killedMask = attack ? attack.killedMask : 0;
  const knockIdx = attack ? attack.knockEnemyIdx : -1;
  const knockPos = attack ? attack.knockPos : null;
  let penalty = 0;
  let totalWeightedExpDmg = 0;

  for (let ei = 0; ei < ctx.enemies.length; ei++) {
    const ec = ctx.enemies[ei];
    if (killedMask & (1 << ec.index)) continue;

    let ePos = ec.player.pos;
    let isKnocked = false;
    if (ec.index === knockIdx && knockPos) {
      ePos = knockPos;
      isKnocked = true;
    }

    let expDmg = 0;
    let lethalProb = 0;
    const heldRanges = ec.heldRanges;
    const craftRanges = ec.craftRanges;

    if (heldRanges.length > 0 || (!isKnocked && craftRanges.length > 0)) {
      if (isKnocked) {
        const kCell = ePos[1] * C + ePos[0];
        const rc = ec.ropes > 2 ? 2 : ec.ropes;
        const base = (kCell * 3 + rc) * 10;
        for (let r = 1; r <= 6; r++) {
          let maxD = 0;
          const s1 = (base + r) * MASK_WORDS;
          const s2 = ec.hasShoe ? (base + r + 3) * MASK_WORDS : -1;
          for (let hi = 0; hi < heldRanges.length; hi++) {
            const hr = heldRanges[hi];
            if (hr.dmg <= maxD) break;
            const aOff = (hr.rid * CELL_COUNT + posCell) * MASK_WORDS;
            if (masksIntersect(STOP_MASK, s1, ATTACKERS_MASK, aOff) ||
                (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) {
              maxD = hr.dmg;
            }
          }
          if (maxD > 0) {
            expDmg += maxD / 6;
            if (maxD >= meHeart) lethalProb += 1 / 6;
          }
        }
      } else {
        for (let r = 0; r < 6; r++) {
          const rOff = r * MASK_WORDS;
          let maxD = 0;
          for (let hi = 0; hi < heldRanges.length; hi++) {
            const hr = heldRanges[hi];
            if (hr.dmg <= maxD) break;
            if (masksIntersect(ec.reachBuf, rOff, ATTACKERS_MASK, (hr.rid * CELL_COUNT + posCell) * MASK_WORDS)) {
              maxD = hr.dmg;
            }
          }
          let rollDmg = maxD;
          let rollLethal = maxD >= meHeart ? 1.0 : 0.0;

          if (craftRanges.length > 0 && ec.vNonZero[r]) {
            for (let ci = 0; ci < craftRanges.length; ci++) {
              const cr = craftRanges[ci];
              if (cr.dmg <= maxD) break;
              if (masksIntersect(ec.vReachBuf, rOff, ATTACKERS_MASK, (cr.rid * CELL_COUNT + posCell) * MASK_WORDS)) {
                const effDmg = maxD + (cr.dmg - maxD) * w.enemyCraftThreatDiscount;
                if (effDmg > rollDmg) rollDmg = effDmg;
                if (cr.dmg >= meHeart && rollLethal < w.enemyCraftThreatDiscount) {
                  rollLethal = w.enemyCraftThreatDiscount;
                }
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
      if (canHitAt(ePos, pos, wn)) {
        const d = RECIPES[wn].dmg;
        if (d > maxStatic) maxStatic = d;
      }
    }
    if (maxStatic > 0) {
      penalty += maxStatic * w.enemyStaticDmgPenalty * ec.turnMult;
    }

    if (meHeart === 1) {
      const ed = manhattan(pos, ePos);
      if (ed <= 3) {
        penalty += Math.max(0, w.enemyNearHp1Penalty - ed * 0.8) * ec.turnMult;
      }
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
    const eCell = (ec.index === knockIdx && knockPos)
      ? (knockPos[1] * C + knockPos[0])
      : ec.cell;
    let probSum = 0;
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      for (let ri = 0; ri < myRanges.length; ri++) {
        const mr = myRanges[ri];
        if (masksIntersect(SCRATCH_MY_NEXT, rOff, ATTACKERS_MASK, (mr.rid * CELL_COUNT + eCell) * MASK_WORDS)) {
          const isKill = mr.dmg >= ec.player.heart;
          probSum += isKill ? 1.5 : 0.65 * mr.dmg;
          break;
        }
      }
    }
    const ev = probSum / 6;
    if (ev > bestEnemyVal) bestEnemyVal = ev;
  }

  const mult = ctx.aliveCount === 2 ? w.duelAggroMult : 1.0;
  return bestEnemyVal * w.nextTurnKillSetupWeight * mult;
}

function chooseBestVillagePlan(state, playerIndex, pos, posCell, player, curTools, ctx, isCrownSoon, w) {
  // 案1: 標準の価値最大化クラフト（入れ替え破棄込み）
  const baseCraft = greedyCraftFrom(player.res, player.weapons, curTools, w, null);
  const baseAtk = bestAttackAt(state, playerIndex, pos, baseCraft.res, baseCraft.weapons, baseCraft.tools, ctx, isCrownSoon, w);
  const baseThreat = evaluateThreatAt(player.heart, pos, posCell, ctx, baseAtk, w);
  let bestPlan = {
    craft: baseCraft,
    attack: baseAtk,
    threat: baseThreat,
    comboScore: baseCraft.netScore + (baseAtk ? baseAtk.score : 0) - baseThreat
  };

  // 案2: この村から即座に敵へ命中する武器を1手目に優先クラフト（武器3枠満杯時の入れ替えも含む）
  for (let i = 0; i < WEAPON_RECIPES.length; i++) {
    const name = WEAPON_RECIPES[i];
    const r = RECIPES[name];
    if (!canAfford(player.res, r.cost)) continue;
    let canHitAny = false;
    for (let ei = 0; ei < ctx.enemies.length; ei++) {
      if (canHitAt(pos, ctx.enemies[ei].player.pos, name)) {
        canHitAny = true;
        break;
      }
    }
    if (!canHitAny) continue;

    const add1 = evalAddOrReplace(player.weapons, name, 'weapon', 3, null, w);
    if (add1.gain <= -1e17) continue;

    const res1 = { ...player.res };
    const cost1 = recipeResourceCost(r.cost, res1, w);
    for (const ck in r.cost) res1[ck] -= r.cost[ck];
    const net1 = add1.gain - cost1;

    // 攻撃に使う武器(name)を保護しつつ残りをクラフト
    const rest = greedyCraftFrom(res1, add1.nextBag, curTools, w, name);
    const craftObj = {
      res: rest.res,
      weapons: rest.weapons,
      tools: rest.tools,
      made: [name, ...rest.made],
      discardWeapons: add1.discarded ? [add1.discarded, ...rest.discardWeapons] : rest.discardWeapons,
      discardTools: rest.discardTools,
      netScore: net1 + rest.netScore,
      spentResVal: cost1 + rest.spentResVal
    };
    const atk = bestAttackAt(state, playerIndex, pos, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, w);
    const threat = evaluateThreatAt(player.heart, pos, posCell, ctx, atk, w);
    const comboScore = craftObj.netScore + (atk ? atk.score : 0) - threat;
    if (comboScore > bestPlan.comboScore) {
      bestPlan = { craft: craftObj, attack: atk, threat, comboScore };
    }
  }

  return bestPlan;
}

function createPolicy(customWeights = {}, noiseScale = 0.0) {
  const w = { ...DEFAULT_WEIGHTS, ...customWeights };

  function evaluatePlan(state, playerIndex, node, ctx, readyCraftVal, rng) {
    const player = state.players[playerIndex];
    const pos = [node.x, node.y];
    const posCell = node.y * C + node.x;
    const sqType = cellType(node.x, node.y);

    const shoeUses = node.shoeUses !== undefined ? node.shoeUses : (node.shoe ? 1 : 0);
    const ropeUses = node.ropeUses !== undefined ? node.ropeUses : (node.rope ? 1 : 0);
    let curTools = player.tools;
    if (shoeUses > 0 || ropeUses > 0) {
      curTools = [...player.tools];
      for (let s = 0; s < shoeUses; s++) {
        const idx = curTools.indexOf('靴');
        if (idx >= 0) curTools.splice(idx, 1);
      }
      for (let r = 0; r < ropeUses; r++) {
        const idx = curTools.indexOf('ロープ');
        if (idx >= 0) curTools.splice(idx, 1);
      }
    }

    const tc = 5 - (state.round % 5);
    const isRound5 = (tc === 5);
    const isCrownSoon = (isRound5 || tc <= 1);

    let score = expectedSquareGain(player, node.x, node.y, w);
    let crafted;
    let attack;
    let threat;

    if (sqType === 'village') {
      const vp = chooseBestVillagePlan(state, playerIndex, pos, posCell, player, curTools, ctx, isCrownSoon, w);
      crafted = vp.craft;
      attack = vp.attack;
      threat = vp.threat;
      score += crafted.netScore + w.villageBase;
      if (attack) score += attack.score;
      score -= threat;
    } else {
      crafted = { res: player.res, weapons: player.weapons, tools: curTools, made: [], discardWeapons: [], discardTools: [], netScore: 0, spentResVal: 0 };
      attack = bestAttackAt(state, playerIndex, pos, player.res, player.weapons, curTools, ctx, isCrownSoon, w);
      if (attack) score += attack.score;
      threat = evaluateThreatAt(player.heart, pos, posCell, ctx, attack, w);
      score -= threat;
    }

    // --- 王冠イベント評価 ---
    const dCenter = manhattan(pos, CENTER);
    const poolFactor = 0.25 + ctx.crownPoolValue * w.crownPoolScale * 0.12;
    if (isRound5 && ctx.enemiesLeftThisRound === 0) {
      const winCrownVal = w.crownLeadBonus * 1.8 + ctx.crownPoolValue * w.crownPoolScale;
      if (dCenter < ctx.minEnemyCenterDist) {
        score += winCrownVal;
      } else if (dCenter === ctx.minEnemyCenterDist) {
        score += winCrownVal / (ctx.crownTieCount + 1);
      } else if (sqType === 'village' && crafted.spentResVal > 0) {
        score += crafted.spentResVal * w.preCrownSpendBonus;
      }
    } else if (isCrownSoon) {
      score += (12 - dCenter) * w.crownUrgentWeight * poolFactor;
      if (dCenter < ctx.minEnemyCenterDist) {
        score += w.crownLeadBonus * poolFactor;
      } else if (sqType === 'village' && crafted.spentResVal > 0) {
        score += crafted.spentResVal * w.preCrownSpendBonus * 0.6;
      }
    } else {
      score += (12 - dCenter) * w.crownNormalWeight;
    }

    // --- 次ターン布石・盤面ポテンシャル ---
    if (sqType !== 'village' && readyCraftVal > 0) {
      const dv = DIST_TO_VILLAGE[posCell];
      if (dv < 255) {
        score += readyCraftVal * w.villageApproachWeight / (1 + dv * 0.45);
      }
    }

    if (ctx.topNeedRes && sqType !== 'village') {
      const dr = DIST_TO_RES[ctx.topNeedRes][posCell];
      if (dr < 255) {
        score += ctx.topNeedVal * w.resApproachWeight / (1 + dr * 0.5);
      }
    }

    let remWeapons = crafted.weapons;
    if (attack) {
      remWeapons = crafted.weapons.filter((_, idx) => idx !== attack.weaponIndex);
    }
    if (remWeapons.length > 0 && w.nextTurnKillSetupWeight > 0) {
      score += evaluateNextTurnKillSetup(posCell, remWeapons, crafted.tools, ctx, attack, w);
    }

    score += MOBILITY_SCORE[posCell] * w.mobilityWeight;

    // --- 移動コスト ---
    score -= shoeUses * w.costShoe;
    score -= ropeUses * w.costRope;
    score -= (node.estimatedDistance || 0) * w.distPenalty;

    if (noiseScale > 0) {
      const rnd = rng ? rng() : Math.random();
      score += rnd * noiseScale;
    }

    return {
      ...node,
      score,
      craft: crafted.made,
      discardWeapons: crafted.discardWeapons,
      discardTools: crafted.discardTools,
      attack
    };
  }

  function choosePlan(state, playerIndex, roll, verifyPath = false, rng = null) {
    const player = state.players[playerIndex];
    const ctx = buildTurnContext(state, playerIndex, w);
    const stops = enumerateStops(player, roll);
    if (!stops.length) return null;

    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, w, null).netScore;

    if (!verifyPath) {
      let best = null;
      for (let i = 0; i < stops.length; i++) {
        const plan = evaluatePlan(state, playerIndex, stops[i], ctx, readyCraftVal, rng);
        if (!best || plan.score > best.score) best = plan;
      }
      return best;
    }

    const ranked = stops
      .map(n => evaluatePlan(state, playerIndex, n, ctx, readyCraftVal, rng))
      .sort((a, b) => b.score - a.score);
    for (let i = 0; i < ranked.length; i++) {
      const plan = ranked[i];
      const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
      const movement = roll + shoeUses * 3;
      const path = findExactPath(player.pos, plan, movement);
      if (path) return { ...plan, path };
    }
    return null;
  }

  function chooseDiscard(state, playerIndex, kind, protectedName = null) {
    const p = state.players[playerIndex];
    const bag = kind === 'weapon' ? p.weapons : p.tools;
    return pickBestDiscardIndex(bag, kind, protectedName, w);
  }

  function crownChoice(state, winnerIndex) {
    const winner = state.players[winnerIndex];
    let best = null;
    for (let i = 0; i < R.length; i++) {
      const k = R[i];
      let available = 0;
      let leaderHeld = 0;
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
      const rareMult = (k === 'crystal' ? 1.35 : k === 'iron' || k === 'powder' ? 1.15 : 1.0);
      const score =
        take * w.crownTakeWeight * (0.6 + ev * 0.15) +
        available * w.crownDenialWeight * rareMult +
        leaderHeld * 0.25 * w.crownDenialWeight -
        waste * w.crownWastePenalty;
      if (!best || score > best.score) best = { k, score };
    }
    return best.k;
  }

  function rankPlans(state, playerIndex, roll, rng = null) {
    const player = state.players[playerIndex];
    const ctx = buildTurnContext(state, playerIndex, w);
    const stops = enumerateStops(player, roll);
    if (!stops.length) return [];
    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, w, null).netScore;
    return stops
      .map(n => evaluatePlan(state, playerIndex, n, ctx, readyCraftVal, rng))
      .sort((a, b) => b.score - a.score);
  }

  return { weights: w, choosePlan, rankPlans, chooseDiscard, crownChoice };
}

/**
 * 学習済み重みをブラウザ版HTMLでそのまま読み込めるJSコードに変換する
 */
function exportBrowserAI(weights) {
  const wJson = JSON.stringify(weights, null, 2);
  return `/* 素材サバイバル CPU v6.1 (選択破棄対応 + 移動込み厳密脅威・状況依存クラフト・布石ポテンシャル + 学習済み重み) */
(function(){
'use strict';
const W = ${wJson};
const AI = { id: 'v6.1', label: 'v6.1 最強 (学習済)', version: '6.1.0-discard-tactical', delay: 280, weights: W, nextBombDir: null };
const wait = ms => new Promise(r => setTimeout(r, window.cpuFastMode ? Math.max(15, Math.round(ms * 0.22)) : ms));
const R = ['squirrel', 'wood', 'iron', 'powder', 'crystal'], center = [6, 6];
const CRAFT_PRIORITY = ['魔法の杖', '剣', '銃砲', '爆弾', '弓矢', 'ハンマー', 'ロープ', '靴', '棍棒'];
const WEAPON_RECIPES = ['魔法の杖', '剣', '銃砲', '爆弾', '弓矢', 'ハンマー', '棍棒'];
const CELL_COUNT = C * C;
const MASK_WORDS = 6;
const RANGE_TYPES = ['same', 'line1', 'line3', 'line4', 'diag', 'bomb'];
const RANGE_TO_ID = { same: 0, line1: 1, line3: 2, line4: 3, diag: 4, bomb: 5 };
const RANGE_SAMPLE_WEAPON = ['剣', '棍棒', '弓矢', '魔法の杖', '銃砲', '爆弾'];

const manhattan = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
function cellType(x, y) { return typeAt(x, y); }
function mountainResource(x, y) { return mountainKinds[key(x, y)] || 'iron'; }
function isEdgeStop(x, y) { return (x === 0 && y === 12) || (x === 12 && y === 0); }

function canHitAt(pos, targetPos, wName) {
  const r = recipes[wName];
  if (!r) return false;
  const dx = targetPos[0] - pos[0], dy = targetPos[1] - pos[1], ax = Math.abs(dx), ay = Math.abs(dy);
  if (r.range.startsWith('line')) {
    const lim = +r.range.replace('line', '');
    return (dx === 0 || dy === 0) && ax + ay > 0 && ax + ay <= lim;
  }
  if (r.range === 'same') return ax === 0 && ay === 0;
  if (r.range === 'diag') return ax === ay && ax > 0;
  if (r.range === 'bomb') {
    for (let i = 0; i < cardinalDirs.length; i++) {
      const d = cardinalDirs[i], cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3;
      if (cx >= 0 && cx <= 12 && cy >= 0 && cy <= 12 && Math.abs(targetPos[0] - cx) + Math.abs(targetPos[1] - cy) <= 1) return true;
    }
  }
  return false;
}

const IS_VILLAGE = new Uint8Array(CELL_COUNT);
const IS_EDGE_STOP = new Uint8Array(CELL_COUNT);
const VILLAGES = [], EDGE_STOPS = [];
const ADJ_NORMAL = Array.from({ length: CELL_COUNT }, () => []);
const ADJ_ROPE = Array.from({ length: CELL_COUNT }, () => []);
const VILLAGE_MASK = new Uint32Array(MASK_WORDS);

for (let y = 0; y < C; y++) {
  for (let x = 0; x < C; x++) {
    const idx = y * C + x, t = cellType(x, y);
    if (t === 'village') { IS_VILLAGE[idx] = 1; VILLAGES.push(idx); VILLAGE_MASK[idx >>> 5] |= (1 << (idx & 31)); }
    if (isEdgeStop(x, y)) { IS_EDGE_STOP[idx] = 1; EDGE_STOPS.push(idx); }
    if (t === 'water') continue;
    for (const d of cardinalDirs) {
      const nx = x + d.dx, ny = y + d.dy;
      if (nx < 0 || nx >= C || ny < 0 || ny >= C) continue;
      const nt = cellType(nx, ny);
      if (nt === 'water') {
        const tx = x + d.dx * 2, ty = y + d.dy * 2;
        if (tx >= 0 && tx < C && ty >= 0 && ty < C && cellType(tx, ty) !== 'water') {
          ADJ_ROPE[idx].push({ to: ty * C + tx, x: tx, y: ty, cost: cellType(tx, ty) === 'mountain' ? 2 : 1 });
        }
      } else {
        ADJ_NORMAL[idx].push({ to: ny * C + nx, x: nx, y: ny, cost: nt === 'mountain' ? 2 : 1 });
      }
    }
  }
}

const MAX_DP_MOVE = 15, DP_SLOTS = (MAX_DP_MOVE + 1) * CELL_COUNT;
const dpVisited = new Int32Array(DP_SLOTS);
const dpBestR = new Uint8Array(DP_SLOTS);
const dpBestSteps = new Uint8Array(DP_SLOTS);
const dpParentM = new Int8Array(DP_SLOTS);
const dpParentCell = new Int16Array(DP_SLOTS);
const dpParentRope = new Uint8Array(DP_SLOTS);
const dpBuckets = Array.from({ length: MAX_DP_MOVE + 1 }, () => new Uint8Array(CELL_COUNT));
const dpBucketLen = new Int16Array(MAX_DP_MOVE + 1);
let dpStamp = 0;

const stopBestStamp = new Int32Array(CELL_COUNT);
const stopBestR = new Uint8Array(CELL_COUNT);
const stopBestM = new Int8Array(CELL_COUNT);
const stopBestSteps = new Uint8Array(CELL_COUNT);
const stopTouched = new Uint8Array(CELL_COUNT);
let stopStamp = 0;

const paretoStamp = new Int32Array(CELL_COUNT);
const paretoMinR = new Uint8Array(CELL_COUNT);
let paretoCurStamp = 0;

function runMoveDP(startIdx, movement, maxRopes) {
  if (++dpStamp >= 0x7ffffff0) { dpVisited.fill(0); dpStamp = 1; }
  const stamp = dpStamp;
  for (let m = 0; m <= movement; m++) dpBucketLen[m] = 0;
  const s0 = movement * CELL_COUNT + startIdx;
  dpVisited[s0] = stamp; dpBestR[s0] = 0; dpBestSteps[s0] = 0; dpParentM[s0] = -1; dpParentCell[s0] = -1; dpParentRope[s0] = 0;
  dpBuckets[movement][dpBucketLen[movement]++] = startIdx;
  for (let m = movement; m >= 1; m--) {
    const list = dpBuckets[m], len = dpBucketLen[m], base = m * CELL_COUNT;
    for (let i = 0; i < len; i++) {
      const cell = list[i];
      if (m === 1 && IS_EDGE_STOP[cell]) continue;
      const sid = base + cell, curR = dpBestR[sid], nextSteps = dpBestSteps[sid] + 1;
      const adj = ADJ_NORMAL[cell];
      for (let j = 0; j < adj.length; j++) {
        const edge = adj[j], nm = m - edge.cost;
        if (nm < 0) continue;
        const nsid = nm * CELL_COUNT + edge.to;
        if (dpVisited[nsid] !== stamp) {
          dpVisited[nsid] = stamp; dpBestR[nsid] = curR; dpBestSteps[nsid] = nextSteps;
          dpParentM[nsid] = m; dpParentCell[nsid] = cell; dpParentRope[nsid] = 0;
          dpBuckets[nm][dpBucketLen[nm]++] = edge.to;
        } else if (curR < dpBestR[nsid] || (curR === dpBestR[nsid] && nextSteps < dpBestSteps[nsid])) {
          dpBestR[nsid] = curR; dpBestSteps[nsid] = nextSteps;
          dpParentM[nsid] = m; dpParentCell[nsid] = cell; dpParentRope[nsid] = 0;
        }
      }
      if (curR < maxRopes) {
        const radj = ADJ_ROPE[cell], nr = curR + 1;
        for (let j = 0; j < radj.length; j++) {
          const edge = radj[j], nm = m - edge.cost;
          if (nm < 0) continue;
          const nsid = nm * CELL_COUNT + edge.to;
          if (dpVisited[nsid] !== stamp) {
            dpVisited[nsid] = stamp; dpBestR[nsid] = nr; dpBestSteps[nsid] = nextSteps;
            dpParentM[nsid] = m; dpParentCell[nsid] = cell; dpParentRope[nsid] = 1;
            dpBuckets[nm][dpBucketLen[nm]++] = edge.to;
          } else if (nr < dpBestR[nsid] || (nr === dpBestR[nsid] && nextSteps < dpBestSteps[nsid])) {
            dpBestR[nsid] = nr; dpBestSteps[nsid] = nextSteps;
            dpParentM[nsid] = m; dpParentCell[nsid] = cell; dpParentRope[nsid] = 1;
          }
        }
      }
    }
  }
  return stamp;
}

function recordStopCandidate(cell, m, r, steps, curStopStamp, touched) {
  if (stopBestStamp[cell] !== curStopStamp) {
    stopBestStamp[cell] = curStopStamp; stopBestR[cell] = r; stopBestM[cell] = m; stopBestSteps[cell] = steps;
    stopTouched[touched.count++] = cell;
  } else if (r < stopBestR[cell] || (r === stopBestR[cell] && steps < stopBestSteps[cell])) {
    stopBestR[cell] = r; stopBestM[cell] = m; stopBestSteps[cell] = steps;
  }
}

function enumerateStops(player, roll) {
  const startIdx = player.pos[1] * C + player.pos[0];
  let shoeCount = 0, ropeCount = 0;
  for (const t of player.tools) { if (t === '靴') shoeCount++; else if (t === 'ロープ') ropeCount++; }
  if (++paretoCurStamp >= 0x7ffffff0) { paretoStamp.fill(0); paretoCurStamp = 1; }
  const pStamp = paretoCurStamp, results = [];
  const maxShoeUses = shoeCount > 0 ? 1 : 0;
  for (let shoeUses = 0; shoeUses <= maxShoeUses; shoeUses++) {
    const movement = roll + shoeUses * 3;
    const stamp = runMoveDP(startIdx, movement, ropeCount);
    if (++stopStamp >= 0x7ffffff0) { stopBestStamp.fill(0); stopStamp = 1; }
    const sStamp = stopStamp, touched = { count: 0 };
    const b0 = dpBuckets[0], b0Len = dpBucketLen[0];
    for (let i = 0; i < b0Len; i++) { const cell = b0[i]; recordStopCandidate(cell, 0, dpBestR[cell], dpBestSteps[cell], sStamp, touched); }
    for (const vCell of VILLAGES) {
      for (let m = movement - 1; m >= 1; m--) {
        const sid = m * CELL_COUNT + vCell;
        if (dpVisited[sid] === stamp) recordStopCandidate(vCell, m, dpBestR[sid], dpBestSteps[sid], sStamp, touched);
      }
    }
    if (movement >= 1) {
      for (const eCell of EDGE_STOPS) {
        const sid = CELL_COUNT + eCell;
        if (dpVisited[sid] === stamp) recordStopCandidate(eCell, 1, dpBestR[sid], dpBestSteps[sid], sStamp, touched);
      }
    }
    for (let i = 0; i < touched.count; i++) {
      const cell = stopTouched[i], r = stopBestR[cell];
      if (paretoStamp[cell] === pStamp && paretoMinR[cell] <= r) continue;
      paretoStamp[cell] = pStamp; paretoMinR[cell] = r;
      results.push({ x: cell % C, y: (cell / C) | 0, m: stopBestM[cell], shoe: shoeUses > 0, shoeUses, rope: r > 0, ropeUses: r, estimatedDistance: stopBestSteps[cell] });
    }
  }
  return results;
}

function findExactPath(start, candidate, movement) {
  const startIdx = start[1] * C + start[0], targetCell = candidate.y * C + candidate.x;
  const maxRopes = candidate.ropeUses !== undefined ? candidate.ropeUses : (candidate.rope ? 1 : 0);
  const stamp = runMoveDP(startIdx, movement, maxRopes);
  let bestM = -1, bestR = 255, bestSteps = 255;
  const tryStopM = m => {
    const sid = m * CELL_COUNT + targetCell;
    if (dpVisited[sid] !== stamp) return;
    const r = dpBestR[sid], st = dpBestSteps[sid];
    if (r < bestR || (r === bestR && st < bestSteps)) { bestM = m; bestR = r; bestSteps = st; }
  };
  tryStopM(0);
  if (IS_VILLAGE[targetCell]) for (let m = movement - 1; m >= 1; m--) tryStopM(m);
  if (IS_EDGE_STOP[targetCell] && movement >= 1) tryStopM(1);
  if (bestM < 0) return null;
  const path = [];
  let curM = bestM, curCell = targetCell;
  while (!(curM === movement && curCell === startIdx)) {
    const sid = curM * CELL_COUNT + curCell;
    path.push({ x: curCell % C, y: (curCell / C) | 0, rope: dpParentRope[sid] === 1 });
    const pm = dpParentM[sid], pc = dpParentCell[sid];
    curM = pm; curCell = pc;
  }
  path.reverse();
  return path;
}

const STOP_MASK = new Uint32Array(CELL_COUNT * 3 * 10 * MASK_WORDS);
const MOBILITY_SCORE = new Float32Array(CELL_COUNT);
function popcount32(v) {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
{
  let maxMob = 1;
  for (let s = 0; s < CELL_COUNT; s++) {
    if (cellType(s % C, (s / C) | 0) === 'water') continue;
    for (let rc = 0; rc <= 2; rc++) {
      for (let mv = 1; mv <= 9; mv++) {
        const stamp = runMoveDP(s, mv, rc);
        const off = ((s * 3 + rc) * 10 + mv) * MASK_WORDS;
        const b0 = dpBuckets[0], b0Len = dpBucketLen[0];
        for (let i = 0; i < b0Len; i++) { const c = b0[i]; STOP_MASK[off + (c >>> 5)] |= (1 << (c & 31)); }
        for (const vCell of VILLAGES) {
          for (let m = mv - 1; m >= 1; m--) {
            if (dpVisited[m * CELL_COUNT + vCell] === stamp) { STOP_MASK[off + (vCell >>> 5)] |= (1 << (vCell & 31)); break; }
          }
        }
        for (const eCell of EDGE_STOPS) {
          if (dpVisited[CELL_COUNT + eCell] === stamp) STOP_MASK[off + (eCell >>> 5)] |= (1 << (eCell & 31));
        }
      }
    }
    let mob = 0;
    for (let r = 1; r <= 6; r++) {
      const off = ((s * 3 + 0) * 10 + r) * MASK_WORDS;
      for (let k = 0; k < MASK_WORDS; k++) mob += popcount32(STOP_MASK[off + k]);
    }
    MOBILITY_SCORE[s] = mob / 6;
    if (MOBILITY_SCORE[s] > maxMob) maxMob = MOBILITY_SCORE[s];
  }
  for (let i = 0; i < CELL_COUNT; i++) MOBILITY_SCORE[i] /= maxMob;
}

const ATTACKERS_MASK = new Uint32Array(RANGE_TYPES.length * CELL_COUNT * MASK_WORDS);
for (let ri = 0; ri < RANGE_TYPES.length; ri++) {
  const sw = RANGE_SAMPLE_WEAPON[ri];
  for (let tc = 0; tc < CELL_COUNT; tc++) {
    const tx = tc % C, ty = (tc / C) | 0;
    if (cellType(tx, ty) === 'water') continue;
    const off = (ri * CELL_COUNT + tc) * MASK_WORDS;
    for (let fc = 0; fc < CELL_COUNT; fc++) {
      const fx = fc % C, fy = (fc / C) | 0;
      if (cellType(fx, fy) === 'water') continue;
      if (canHitAt([fx, fy], [tx, ty], sw)) ATTACKERS_MASK[off + (fc >>> 5)] |= (1 << (fc & 31));
    }
  }
}

const DIST_TO_VILLAGE = new Uint8Array(CELL_COUNT).fill(255);
const DIST_TO_RES = {
  squirrel: new Uint8Array(CELL_COUNT).fill(255),
  wood: new Uint8Array(CELL_COUNT).fill(255),
  iron: new Uint8Array(CELL_COUNT).fill(255),
  powder: new Uint8Array(CELL_COUNT).fill(255),
  crystal: new Uint8Array(CELL_COUNT).fill(255)
};
for (let s = 0; s < CELL_COUNT; s++) {
  if (cellType(s % C, (s / C) | 0) === 'water') continue;
  const dist = new Uint8Array(CELL_COUNT).fill(255);
  dist[s] = 0;
  const buckets = Array.from({ length: 64 }, () => []);
  buckets[0].push(s);
  for (let d = 0; d < 64; d++) {
    for (const u of buckets[d]) {
      if (dist[u] < d) continue;
      for (const edge of ADJ_NORMAL[u]) {
        const nd = d + edge.cost;
        if (nd < dist[edge.to] && nd < 64) { dist[edge.to] = nd; buckets[nd].push(edge.to); }
      }
    }
  }
  for (let t = 0; t < CELL_COUNT; t++) {
    const d = dist[t];
    if (d === 255) continue;
    const tx = t % C, ty = (t / C) | 0, ct = cellType(tx, ty);
    if (ct === 'village' && d < DIST_TO_VILLAGE[s]) DIST_TO_VILLAGE[s] = d;
    if (ct === 'forest') {
      if (d < DIST_TO_RES.squirrel[s]) DIST_TO_RES.squirrel[s] = d;
      if (d < DIST_TO_RES.wood[s]) DIST_TO_RES.wood[s] = d;
    } else if (ct === 'mountain') {
      const mk = mountainResource(tx, ty);
      if (d < DIST_TO_RES[mk][s]) DIST_TO_RES[mk][s] = d;
    }
  }
}

const SCRATCH_REACH = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_VREACH = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_MY_NEXT = new Uint32Array(6 * MASK_WORDS);

function masksIntersect(a, oa, b, ob) {
  return ((a[oa]&b[ob])|(a[oa+1]&b[ob+1])|(a[oa+2]&b[ob+2])|(a[oa+3]&b[ob+3])|(a[oa+4]&b[ob+4])|(a[oa+5]&b[ob+5])) !== 0;
}
function fillReachMasks(out, cell, rc, shoe) {
  const r2 = rc > 2 ? 2 : rc, base = (cell * 3 + r2) * 10;
  for (let r = 1; r <= 6; r++) {
    const o = (r - 1) * MASK_WORDS, s1 = (base + r) * MASK_WORDS;
    if (!shoe) { for (let k = 0; k < 6; k++) out[o + k] = STOP_MASK[s1 + k]; }
    else { const s2 = (base + r + 3) * MASK_WORDS; for (let k = 0; k < 6; k++) out[o + k] = STOP_MASK[s1 + k] | STOP_MASK[s2 + k]; }
  }
}

function baseItemValue(name) {
  const m = { '魔法の杖': W.val_staff, '剣': W.val_sword, '銃砲': W.val_gun, '爆弾': W.val_bomb, '弓矢': W.val_bow, 'ハンマー': W.val_hammer, '棍棒': W.val_club, 'ロープ': W.val_rope, '靴': W.val_shoe };
  return m[name] !== undefined ? m[name] : 2.0;
}
function bagValue(items, kind) {
  const n = items.length;
  if (!n) return 0;
  let sum = 0;
  if (kind === 'weapon') {
    sum += W.bonusFirstWeapon;
    for (let i = 0; i < n; i++) {
      sum += baseItemValue(items[i]);
      for (let j = 0; j < i; j++) if (items[j] === items[i]) { sum -= W.duplicateWeaponPenalty; break; }
    }
  } else {
    let hr = false, hs = false;
    for (const x of items) { sum += baseItemValue(x); if (x === 'ロープ') hr = true; else if (x === '靴') hs = true; }
    if (hr) sum += W.bonusFirstRope;
    if (hs) sum += W.bonusFirstShoe;
  }
  return sum;
}
function pickBestDiscardIndex(bag, kind, protectedName) {
  let pc = 0;
  if (protectedName) for (const x of bag) if (x === protectedName) pc++;
  let bestIdx = -1, bestVal = -1e18;
  for (let i = 0; i < bag.length; i++) {
    if (protectedName && bag[i] === protectedName && pc <= 1) continue;
    const rem = bag.filter((_, j) => j !== i);
    const v = bagValue(rem, kind);
    if (v > bestVal) { bestVal = v; bestIdx = i; }
  }
  return bestIdx >= 0 ? bestIdx : bag.length - 1;
}
function evalAddOrReplace(bag, newName, kind, cap, protectedName) {
  const bv = bagValue(bag, kind);
  if (bag.length < cap) {
    const nb = [...bag, newName];
    return { gain: bagValue(nb, kind) - bv, nextBag: nb, discarded: null };
  }
  let pc = 0;
  if (protectedName) for (const x of bag) if (x === protectedName) pc++;
  let bestGain = -1e18, bestIdx = -1, bestBag = null;
  for (let i = 0; i < bag.length; i++) {
    if (bag[i] === newName) continue;
    if (protectedName && bag[i] === protectedName && pc <= 1) continue;
    const cand = [...bag]; cand[i] = newName;
    const g = bagValue(cand, kind) - bv;
    if (g > bestGain) { bestGain = g; bestIdx = i; bestBag = cand; }
  }
  if (bestIdx < 0) return { gain: -1e18, nextBag: bag, discarded: null };
  return { gain: bestGain, nextBag: bestBag, discarded: bag[bestIdx] };
}
function mergedBagUpgradeGain(baseBag, lootBag, kind, cap) {
  if (!lootBag || !lootBag.length) return 0;
  const bv = bagValue(baseBag, kind), merged = [...baseBag, ...lootBag];
  while (merged.length > cap) merged.splice(pickBestDiscardIndex(merged, kind, null), 1);
  return Math.max(0, bagValue(merged, kind) - bv);
}
function expectedResourceValue(res, k) {
  if (res[k] >= 8) return 0;
  let v = W.resBase + (8 - res[k]) * W.resScarcity;
  for (const name of CRAFT_PRIORITY) {
    const r = recipes[name], needK = r.cost[k];
    if (!needK) continue;
    let missing = 0;
    for (const ck in r.cost) { const d = r.cost[ck] - res[ck]; if (d > 0) missing += d; }
    if (missing > 0) {
      const hi = (name === '魔法の杖' || name === '剣' || name === '銃砲');
      v += needK * (hi ? W.resHighTierNeed : W.resLowTierNeed);
      if (hi && missing <= 2 && res[k] < needK) v += W.highTierReachBonus / missing;
    }
  }
  return v;
}
function expectedSquareGain(p, x, y) {
  const t = cellType(x, y);
  if (t === 'forest') {
    let g = W.forestGainMult * (expectedResourceValue(p.res, 'wood') + expectedResourceValue(p.res, 'squirrel')) * 0.5;
    g -= (Math.max(0, p.res.wood + 2 - 8) + Math.max(0, p.res.squirrel + 2 - 8)) * 0.5 * W.overflowPenalty;
    return g;
  }
  if (t === 'mountain') {
    const k = mountainResource(x, y);
    return W.mountainGainMult * expectedResourceValue(p.res, k) - Math.max(0, p.res[k] + 2 - 8) * W.overflowPenalty;
  }
  return 0;
}
function recipeResourceCost(cost, res) {
  let s = 0;
  for (const ck in cost) s += cost[ck] * Math.max(W.resBase, expectedResourceValue(res, ck));
  return s * W.craftResCostWeight;
}
function canAfford(res, cost) {
  for (const ck in cost) if (res[ck] < cost[ck]) return false;
  return true;
}
function greedyCraftFrom(initRes, initWeapons, initTools, protectedWeapon) {
  const res = { ...initRes }, made = [], discardWeapons = [], discardTools = [];
  let weapons = [...initWeapons], tools = [...initTools], netScore = 0, spentResVal = 0;
  for (let g = 0; g < 5; g++) {
    let choice = null, bestNet = 0, bestCost = 0, bestRes = null;
    for (const name of CRAFT_PRIORITY) {
      const r = recipes[name];
      if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon';
      const er = evalAddOrReplace(isW ? weapons : tools, name, r.kind, isW ? 3 : 2, isW ? protectedWeapon : null);
      if (er.gain <= 0) continue;
      const cost = recipeResourceCost(r.cost, res), net = er.gain - cost;
      if (net > bestNet) { bestNet = net; bestCost = cost; choice = name; bestRes = er; }
    }
    if (!choice) break;
    const r = recipes[choice];
    for (const ck in r.cost) res[ck] -= r.cost[ck];
    if (r.kind === 'weapon') { weapons = bestRes.nextBag; if (bestRes.discarded) discardWeapons.push(bestRes.discarded); }
    else { tools = bestRes.nextBag; if (bestRes.discarded) discardTools.push(bestRes.discarded); }
    made.push(choice); netScore += bestNet; spentResVal += bestCost;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}
function buildWeaponRangeList(weapons) {
  const byR = new Int8Array(6);
  for (const wn of weapons) { const r = recipes[wn]; if (!r) continue; const rid = RANGE_TO_ID[r.range]; if (r.dmg > byR[rid]) byR[rid] = r.dmg; }
  const list = [];
  for (let rid = 0; rid < 6; rid++) if (byR[rid] > 0) list.push({ rid, dmg: byR[rid] });
  return list.sort((a, b) => b.dmg - a.dmg);
}
function buildCraftableWeaponRangeList(enemy, heldByR) {
  const byR = new Int8Array(6);
  for (const name of WEAPON_RECIPES) {
    const r = recipes[name];
    if (!canAfford(enemy.res, r.cost)) continue;
    const rid = RANGE_TO_ID[r.range];
    if (r.dmg > heldByR[rid] && r.dmg > byR[rid]) byR[rid] = r.dmg;
  }
  const list = [];
  for (let rid = 0; rid < 6; rid++) if (byR[rid] > 0) list.push({ rid, dmg: byR[rid] });
  return list.sort((a, b) => b.dmg - a.dmg);
}
function buildTurnContext(playerIndex) {
  const me = state.players[playerIndex];
  let aliveCount = 0, minEC = 99, crownTieCount = 0, enemiesLeftThisRound = 0;
  for (let i = 0; i < 4; i++) {
    const q = state.players[i];
    if (!q.alive) continue;
    aliveCount++;
    if (i !== playerIndex) {
      const dc = manhattan(q.pos, center);
      if (dc < minEC) { minEC = dc; crownTieCount = 1; } else if (dc === minEC) crownTieCount++;
      if (i > playerIndex) enemiesLeftThisRound++;
    }
  }
  const turnsUntil = [0, 0, 0, 0];
  let st = 0;
  for (let off = 1; off <= 3; off++) { const idx = (playerIndex + off) % 4; if (state.players[idx].alive) turnsUntil[idx] = ++st; }
  let crownPoolValue = 0;
  for (const k of R) {
    let es = 0;
    for (let i = 0; i < 4; i++) if (i !== playerIndex && state.players[i].alive) es += state.players[i].res[k];
    if (!es) continue;
    const take = Math.min(8 - me.res[k], es);
    const val = take * W.crownTakeWeight + es * W.crownDenialWeight * 0.5;
    if (val > crownPoolValue) crownPoolValue = val;
  }
  const enemies = [];
  for (let i = 0; i < 4; i++) {
    if (i === playerIndex) continue;
    const e = state.players[i];
    if (!e.alive) continue;
    const eCell = e.pos[1] * C + e.pos[0];
    let ropes = 0, hasShoe = 0;
    for (const t of e.tools) { if (t === 'ロープ') ropes++; else if (t === '靴') hasShoe = 1; }
    const reachBuf = SCRATCH_REACH[i];
    fillReachMasks(reachBuf, eCell, ropes, hasShoe);
    const heldRanges = buildWeaponRangeList(e.weapons);
    const heldByR = new Int8Array(6);
    for (const hr of heldRanges) heldByR[hr.rid] = hr.dmg;
    const craftRanges = buildCraftableWeaponRangeList(e, heldByR);
    const vReachBuf = SCRATCH_VREACH[i], vNonZero = new Uint8Array(6);
    if (craftRanges.length) {
      for (let r = 0; r < 6; r++) {
        const o = r * MASK_WORDS; let any = 0;
        for (let k = 0; k < 6; k++) { const v = reachBuf[o + k] & VILLAGE_MASK[k]; vReachBuf[o + k] = v; any |= v; }
        vNonZero[r] = any ? 1 : 0;
      }
    }
    const wSum = e.weapons.reduce((s, wn) => s + baseItemValue(wn), 0);
    const resTotal = R.reduce((s, k) => s + e.res[k], 0);
    const threatScore = e.heart * 2.0 + wSum * 0.5 + resTotal * 0.25 + (manhattan(e.pos, center) === minEC ? 1.5 : 0);
    enemies.push({ index: i, player: e, cell: eCell, ropes, hasShoe, reachBuf, vReachBuf, vNonZero, heldRanges, craftRanges, turnsUntil: turnsUntil[i], turnMult: Math.pow(W.threatTurnDecay, turnsUntil[i] - 1), threatScore, resTotal });
  }
  let topNeedRes = null, topNeedVal = 0;
  for (const k of R) { if (me.res[k] >= 8) continue; const ev = expectedResourceValue(me.res, k); if (ev > topNeedVal) { topNeedVal = ev; topNeedRes = k; } }
  return { aliveCount, minEnemyCenterDist: minEC, crownTieCount, enemiesLeftThisRound, crownPoolValue, enemies, topNeedRes, topNeedVal };
}
function hammerLandingPos(attPos, tPos) {
  const dx = tPos[0] - attPos[0], dy = tPos[1] - attPos[1];
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  if (sx === 0 && sy === 0) return [tPos[0], tPos[1]];
  let x = tPos[0], y = tPos[1];
  while (true) {
    const nx = x + sx, ny = y + sy;
    if (nx < 0 || nx >= C || ny < 0 || ny >= C || cellType(nx, ny) === 'water') break;
    x = nx; y = ny;
  }
  return [x, y];
}
function computePoachProb(ctx, targetIdx, targetCell) {
  let maxP = 0;
  for (const other of ctx.enemies) {
    if (other.index === targetIdx || !other.heldRanges.length) continue;
    let hits = 0;
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      for (const hr of other.heldRanges) {
        if (masksIntersect(other.reachBuf, rOff, ATTACKERS_MASK, (hr.rid * CELL_COUNT + targetCell) * MASK_WORDS)) { hits++; break; }
      }
    }
    const p = (hits / 6) * other.turnMult;
    if (p > maxP) maxP = p;
  }
  return maxP;
}
function scoreSingleTargetHit(meRes, remW, curTools, tc, r, isDuel, isCrownSoon, attPos, ctx) {
  const t = tc.player, kill = t.heart <= r.dmg, leaveOne = !kill && (t.heart - r.dmg === 1), aggro = isDuel ? W.duelAggroMult : 1.0;
  let s = r.dmg * W.atkDmgWeight;
  if (kill) {
    s += W.atkKillBonus;
    for (const k of R) { const g = Math.min(8 - meRes[k], t.res[k]); if (g > 0) s += g * Math.max(0.5, expectedResourceValue(meRes, k) * 0.4) * W.atkLootResWeight; }
    s += (mergedBagUpgradeGain(remW, t.weapons, 'weapon', 3) + mergedBagUpgradeGain(curTools, t.tools, 'tool', 2) * 0.8) * W.atkLootWeaponWeight;
  } else if (leaveOne) {
    if (isDuel) s += W.atkDuelLeaveOneBonus;
    else s -= computePoachProb(ctx, tc.index, tc.cell) * W.atkPoachRiskPenalty * (1 + tc.resTotal * 0.08);
  }
  s += tc.threatScore * W.atkTargetThreatWeight * (kill ? 1.4 : 0.45 * r.dmg);
  let knockPos = null;
  if (r.knock && !kill) {
    knockPos = hammerLandingPos(attPos, t.pos);
    const cp = manhattan(knockPos, center) - manhattan(t.pos, center), sp = manhattan(knockPos, attPos) - manhattan(t.pos, attPos);
    if (cp > 0) s += cp * W.hammerKnockCenterWeight * (isCrownSoon ? 2.2 : 1.0);
    if (sp > 0) s += sp * W.hammerKnockSelfDistWeight;
  }
  return { score: s * aggro, kill, knockPos };
}
function bestAttackAt(pos, curRes, weapons, tools, ctx, isCrownSoon) {
  let best = null;
  const isDuel = ctx.aliveCount === 2;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi], r = recipes[wName];
    if (!r) continue;
    const wCost = baseItemValue(wName) * W.atkWeaponCostWeight;
    const remW = weapons.filter((_, j) => j !== wi);
    if (r.range === 'bomb') {
      for (const d of cardinalDirs) {
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3;
        if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hits = 0, score = -wCost, ti0 = -1, killedMask = 0;
        for (const ec of ctx.enemies) {
          if (Math.abs(ec.player.pos[0] - cx) + Math.abs(ec.player.pos[1] - cy) <= 1) {
            hits++; if (ti0 < 0) ti0 = ec.index;
            const res = scoreSingleTargetHit(curRes, remW, tools, ec, r, isDuel, isCrownSoon, pos, ctx);
            score += res.score; if (res.kill) killedMask |= (1 << ec.index);
          }
        }
        if (hits > 0 && score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ti0, dir: d, score, killedMask, knockEnemyIdx: -1, knockPos: null };
      }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitAt(pos, ec.player.pos, wName)) continue;
        const res = scoreSingleTargetHit(curRes, remW, tools, ec, r, isDuel, isCrownSoon, pos, ctx);
        const score = res.score - wCost;
        if (score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ec.index, score, killedMask: res.kill ? (1 << ec.index) : 0, knockEnemyIdx: res.knockPos ? ec.index : -1, knockPos: res.knockPos };
      }
    }
  }
  return best;
}
function evaluateThreatAt(meHeart, pos, posCell, ctx, attack) {
  const caution = ctx.aliveCount >= 3 ? W.multiplayerCautionMult : 1.0;
  const killedMask = attack ? attack.killedMask : 0, knockIdx = attack ? attack.knockEnemyIdx : -1, knockPos = attack ? attack.knockPos : null;
  let pen = 0, totalWeightedExpDmg = 0;
  for (const ec of ctx.enemies) {
    if (killedMask & (1 << ec.index)) continue;
    let ePos = ec.player.pos, isKnocked = false;
    if (ec.index === knockIdx && knockPos) { ePos = knockPos; isKnocked = true; }
    let expDmg = 0, lethalProb = 0;
    if (ec.heldRanges.length || (!isKnocked && ec.craftRanges.length)) {
      if (isKnocked) {
        const kCell = ePos[1] * C + ePos[0], rc = ec.ropes > 2 ? 2 : ec.ropes, base = (kCell * 3 + rc) * 10;
        for (let r = 1; r <= 6; r++) {
          let maxD = 0; const s1 = (base + r) * MASK_WORDS, s2 = ec.hasShoe ? (base + r + 3) * MASK_WORDS : -1;
          for (const hr of ec.heldRanges) {
            if (hr.dmg <= maxD) break;
            const aOff = (hr.rid * CELL_COUNT + posCell) * MASK_WORDS;
            if (masksIntersect(STOP_MASK, s1, ATTACKERS_MASK, aOff) || (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) maxD = hr.dmg;
          }
          if (maxD > 0) { expDmg += maxD / 6; if (maxD >= meHeart) lethalProb += 1 / 6; }
        }
      } else {
        for (let r = 0; r < 6; r++) {
          const rOff = r * MASK_WORDS; let maxD = 0;
          for (const hr of ec.heldRanges) {
            if (hr.dmg <= maxD) break;
            if (masksIntersect(ec.reachBuf, rOff, ATTACKERS_MASK, (hr.rid * CELL_COUNT + posCell) * MASK_WORDS)) maxD = hr.dmg;
          }
          let rollDmg = maxD, rollLethal = maxD >= meHeart ? 1.0 : 0.0;
          if (ec.craftRanges.length && ec.vNonZero[r]) {
            for (const cr of ec.craftRanges) {
              if (cr.dmg <= maxD) break;
              if (masksIntersect(ec.vReachBuf, rOff, ATTACKERS_MASK, (cr.rid * CELL_COUNT + posCell) * MASK_WORDS)) {
                const eff = maxD + (cr.dmg - maxD) * W.enemyCraftThreatDiscount;
                if (eff > rollDmg) rollDmg = eff;
                if (cr.dmg >= meHeart && rollLethal < W.enemyCraftThreatDiscount) rollLethal = W.enemyCraftThreatDiscount;
                break;
              }
            }
          }
          if (rollDmg > 0) expDmg += rollDmg / 6;
          if (rollLethal > 0) lethalProb += rollLethal / 6;
        }
      }
      pen += (expDmg * W.enemyMoveDmgPenalty + lethalProb * W.enemyMoveLethalPenalty) * ec.turnMult;
      totalWeightedExpDmg += expDmg * ec.turnMult;
    }
    let maxStatic = 0;
    for (const wn of ec.player.weapons) if (canHitAt(ePos, pos, wn)) maxStatic = Math.max(maxStatic, recipes[wn].dmg);
    if (maxStatic > 0) pen += maxStatic * W.enemyStaticDmgPenalty * ec.turnMult;
    if (meHeart === 1) { const ed = manhattan(pos, ePos); if (ed <= 3) pen += Math.max(0, W.enemyNearHp1Penalty - ed * 0.8) * ec.turnMult; }
  }
  if (totalWeightedExpDmg >= meHeart * 0.75) pen += (totalWeightedExpDmg - meHeart * 0.75) * W.enemyMoveLethalPenalty * 0.5;
  return pen * caution;
}
function evaluateNextTurnKillSetup(posCell, remWeapons, remTools, ctx, attack) {
  if (!remWeapons.length) return 0;
  const killedMask = attack ? attack.killedMask : 0, knockIdx = attack ? attack.knockEnemyIdx : -1, knockPos = attack ? attack.knockPos : null;
  const myRanges = buildWeaponRangeList(remWeapons);
  if (!myRanges.length) return 0;
  let ropes = 0, hasShoe = 0;
  for (const t of remTools) { if (t === 'ロープ') ropes++; else if (t === '靴') hasShoe = 1; }
  fillReachMasks(SCRATCH_MY_NEXT, posCell, ropes, hasShoe);
  let bestEV = 0;
  for (const ec of ctx.enemies) {
    if (killedMask & (1 << ec.index)) continue;
    const eCell = (ec.index === knockIdx && knockPos) ? (knockPos[1] * C + knockPos[0]) : ec.cell;
    let sum = 0;
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      for (const mr of myRanges) {
        if (masksIntersect(SCRATCH_MY_NEXT, rOff, ATTACKERS_MASK, (mr.rid * CELL_COUNT + eCell) * MASK_WORDS)) {
          sum += (mr.dmg >= ec.player.heart) ? 1.5 : 0.65 * mr.dmg; break;
        }
      }
    }
    if (sum / 6 > bestEV) bestEV = sum / 6;
  }
  return bestEV * W.nextTurnKillSetupWeight * (ctx.aliveCount === 2 ? W.duelAggroMult : 1.0);
}
function chooseBestVillagePlan(pos, posCell, player, curTools, ctx, isCrownSoon) {
  const baseCraft = greedyCraftFrom(player.res, player.weapons, curTools, null);
  const baseAtk = bestAttackAt(pos, baseCraft.res, baseCraft.weapons, baseCraft.tools, ctx, isCrownSoon);
  const baseThreat = evaluateThreatAt(player.heart, pos, posCell, ctx, baseAtk);
  let bestPlan = { craft: baseCraft, attack: baseAtk, threat: baseThreat, comboScore: baseCraft.netScore + (baseAtk ? baseAtk.score : 0) - baseThreat };
  for (const name of WEAPON_RECIPES) {
    const r = recipes[name];
    if (!canAfford(player.res, r.cost) || !ctx.enemies.some(ec => canHitAt(pos, ec.player.pos, name))) continue;
    const add1 = evalAddOrReplace(player.weapons, name, 'weapon', 3, null);
    if (add1.gain <= -1e17) continue;
    const res1 = { ...player.res }, cost1 = recipeResourceCost(r.cost, res1);
    for (const ck in r.cost) res1[ck] -= r.cost[ck];
    const net1 = add1.gain - cost1;
    const rest = greedyCraftFrom(res1, add1.nextBag, curTools, name);
    const c1 = {
      res: rest.res, weapons: rest.weapons, tools: rest.tools,
      made: [name, ...rest.made],
      discardWeapons: add1.discarded ? [add1.discarded, ...rest.discardWeapons] : rest.discardWeapons,
      discardTools: rest.discardTools,
      netScore: net1 + rest.netScore, spentResVal: cost1 + rest.spentResVal
    };
    const atk1 = bestAttackAt(pos, c1.res, c1.weapons, c1.tools, ctx, isCrownSoon);
    const th1 = evaluateThreatAt(player.heart, pos, posCell, ctx, atk1);
    const cs1 = c1.netScore + (atk1 ? atk1.score : 0) - th1;
    if (cs1 > bestPlan.comboScore) bestPlan = { craft: c1, attack: atk1, threat: th1, comboScore: cs1 };
  }
  return bestPlan;
}
function evaluatePlan(player, node, ctx, readyCraftVal) {
  const pos = [node.x, node.y], posCell = node.y * C + node.x, sqType = cellType(node.x, node.y);
  const shoeUses = node.shoeUses !== undefined ? node.shoeUses : (node.shoe ? 1 : 0);
  const ropeUses = node.ropeUses !== undefined ? node.ropeUses : (node.rope ? 1 : 0);
  let curTools = player.tools;
  if (shoeUses > 0 || ropeUses > 0) {
    curTools = [...player.tools];
    for (let s = 0; s < shoeUses; s++) { const i = curTools.indexOf('靴'); if (i >= 0) curTools.splice(i, 1); }
    for (let r = 0; r < ropeUses; r++) { const i = curTools.indexOf('ロープ'); if (i >= 0) curTools.splice(i, 1); }
  }
  const tc = 5 - (state.round % 5), isRound5 = (tc === 5), isCrownSoon = (isRound5 || tc <= 1);
  let score = expectedSquareGain(player, node.x, node.y), crafted, attack, threat;
  if (sqType === 'village') {
    const vp = chooseBestVillagePlan(pos, posCell, player, curTools, ctx, isCrownSoon);
    crafted = vp.craft; attack = vp.attack; threat = vp.threat;
    score += crafted.netScore + W.villageBase + (attack ? attack.score : 0) - threat;
  } else {
    crafted = { res: player.res, weapons: player.weapons, tools: curTools, made: [], discardWeapons: [], discardTools: [], netScore: 0, spentResVal: 0 };
    attack = bestAttackAt(pos, player.res, player.weapons, curTools, ctx, isCrownSoon);
    if (attack) score += attack.score;
    threat = evaluateThreatAt(player.heart, pos, posCell, ctx, attack);
    score -= threat;
  }
  const dCenter = manhattan(pos, center), poolFactor = 0.25 + ctx.crownPoolValue * W.crownPoolScale * 0.12;
  if (isRound5 && ctx.enemiesLeftThisRound === 0) {
    const winCrownVal = W.crownLeadBonus * 1.8 + ctx.crownPoolValue * W.crownPoolScale;
    if (dCenter < ctx.minEnemyCenterDist) score += winCrownVal;
    else if (dCenter === ctx.minEnemyCenterDist) score += winCrownVal / (ctx.crownTieCount + 1);
    else if (sqType === 'village' && crafted.spentResVal > 0) score += crafted.spentResVal * W.preCrownSpendBonus;
  } else if (isCrownSoon) {
    score += (12 - dCenter) * W.crownUrgentWeight * poolFactor;
    if (dCenter < ctx.minEnemyCenterDist) score += W.crownLeadBonus * poolFactor;
    else if (sqType === 'village' && crafted.spentResVal > 0) score += crafted.spentResVal * W.preCrownSpendBonus * 0.6;
  } else {
    score += (12 - dCenter) * W.crownNormalWeight;
  }
  if (sqType !== 'village' && readyCraftVal > 0 && DIST_TO_VILLAGE[posCell] < 255) {
    score += readyCraftVal * W.villageApproachWeight / (1 + DIST_TO_VILLAGE[posCell] * 0.45);
  }
  if (ctx.topNeedRes && sqType !== 'village' && DIST_TO_RES[ctx.topNeedRes][posCell] < 255) {
    score += ctx.topNeedVal * W.resApproachWeight / (1 + DIST_TO_RES[ctx.topNeedRes][posCell] * 0.5);
  }
  const remWeapons = attack ? crafted.weapons.filter((_, idx) => idx !== attack.weaponIndex) : crafted.weapons;
  if (remWeapons.length && W.nextTurnKillSetupWeight > 0) score += evaluateNextTurnKillSetup(posCell, remWeapons, crafted.tools, ctx, attack);
  score += MOBILITY_SCORE[posCell] * W.mobilityWeight;
  score -= shoeUses * W.costShoe + ropeUses * W.costRope + (node.estimatedDistance || 0) * W.distPenalty;
  score += Math.random() * 0.02;
  return { ...node, score, craft: crafted.made, discardWeapons: crafted.discardWeapons, discardTools: crafted.discardTools, attack };
}
function choosePlan(player, roll) {
  const playerIndex = state.players.indexOf(player);
  const ctx = buildTurnContext(playerIndex);
  const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
  const ranked = enumerateStops(player, roll).map(n => evaluatePlan(player, n, ctx, readyCraftVal)).sort((a, b) => b.score - a.score);
  for (const plan of ranked) {
    const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
    const path = findExactPath(player.pos, plan, roll + shoeUses * 3);
    if (path) return { ...plan, path };
  }
  return null;
}
function chooseDiscard(player, kind, protectedName) {
  const bag = kind === 'weapon' ? player.weapons : player.tools;
  return pickBestDiscardIndex(bag, kind, protectedName || null);
}
async function trimPlayerOverflowCPU(p, plan) {
  if (plan && plan.discardWeapons && plan.discardWeapons.length) {
    for (const name of plan.discardWeapons) {
      if (p.weapons.length <= 3) break;
      const idx = p.weapons.indexOf(name);
      if (idx >= 0) { discardItem('weapon', idx, true); await wait(100); }
    }
  }
  if (plan && plan.discardTools && plan.discardTools.length) {
    for (const name of plan.discardTools) {
      if (p.tools.length <= 2) break;
      const idx = p.tools.indexOf(name);
      if (idx >= 0) { discardItem('tool', idx, true); await wait(100); }
    }
  }
  const protW = (plan && plan.attack) ? plan.attack.weapon : null;
  while (p.weapons.length > 3) {
    const idx = chooseDiscard(p, 'weapon', protW);
    discardItem('weapon', idx, true);
    await wait(100);
  }
  while (p.tools.length > 2) {
    const idx = chooseDiscard(p, 'tool', null);
    discardItem('tool', idx, true);
    await wait(100);
  }
}
async function executePlan(plan) {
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
    if (p.weapons.length > 3 || p.tools.length > 2) {
      await trimPlayerOverflowCPU(p, plan);
    }
  }
  const tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc <= 1);
  const ctx = buildTurnContext(state.current);
  const attack = bestAttackAt(p.pos, p.res, p.weapons, p.tools, ctx, isCrownSoon);
  if (attack) {
    AI.nextBombDir = attack.dir || null;
    weaponSel.value = attack.weaponIndex;
    targetSel.value = attack.targetIndex;
    window.attack();
    AI.nextBombDir = null;
    await wait(AI.delay);
    if (!state.winner && (p.weapons.length > 3 || p.tools.length > 2)) {
      await trimPlayerOverflowCPU(p, null);
    }
  }
}
async function takeTurn() {
  if (cpuBusy || state.winner) return;
  const p = state.players[state.current];
  if (!p || !p.isCPU) return;
  cpuBusy = true;
  try {
    if (state.phase === 'roll') await rollDice();
    const plan = choosePlan(p, state.moves);
    if (plan) { log(p.name + 'の評価値 ' + plan.score.toFixed(2) + '：' + key(plan.x, plan.y) + 'へ移動'); await executePlan(plan); }
    else { log(p.name + 'は停止可能マスを見つけられませんでした。'); if (state.phase === 'move') { state.moves = 0; state.phase = 'action'; await resolveSquare(); } }
    if (!state.winner && state.players[state.current] === p && (p.weapons.length > 3 || p.tools.length > 2)) {
      await trimPlayerOverflowCPU(p, null);
    }
    if (!state.winner && state.players[state.current] === p && state.phase === 'action') await endTurn();
  } catch (e) {
    console.error(e); log('CPUエラー：' + e.message);
    if (state.players[state.current] === p) await endTurn();
  } finally { cpuBusy = false; queueCPU(); }
}
function crownChoice(winner) {
  let best = null;
  for (const k of R) {
    let available = 0, leaderHeld = 0;
    for (const p of state.players) if (p !== winner && p.alive) { available += p.res[k]; if (p.res[k] > leaderHeld) leaderHeld = p.res[k]; }
    const capacity = 8 - winner.res[k], take = Math.min(capacity, available), waste = Math.max(0, available - capacity);
    const ev = expectedResourceValue(winner.res, k);
    const rareMult = (k === 'crystal' ? 1.35 : k === 'iron' || k === 'powder' ? 1.15 : 1.0);
    const score = take * W.crownTakeWeight * (0.6 + ev * 0.15) + available * W.crownDenialWeight * rareMult + leaderHeld * 0.25 * W.crownDenialWeight - waste * W.crownWastePenalty;
    if (!best || score > best.score) best = { k, score };
  }
  return best.k;
}
AI.enumerateStops = enumerateStops; AI.choosePlan = choosePlan; AI.chooseDiscard = chooseDiscard;
AI.takeTurn = takeTurn; AI.crownChoice = crownChoice; AI.findExactPath = findExactPath;
window.MaterialSurvivalAIs = window.MaterialSurvivalAIs || {};
window.MaterialSurvivalAIs['v6.1'] = AI;
window.MaterialSurvivalAI = AI;
})();
`;
}

module.exports = { DEFAULT_WEIGHTS, WEIGHT_KEYS, createPolicy, exportBrowserAI };

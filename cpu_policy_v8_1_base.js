/* 素材サバイバル CPU v8.1-base:
 *  v6.1 を土台に、他プレイヤーの位置・行動済み/未行動・移動範囲(STOP_MASK)を厳密考慮した
 *  王冠獲得確率 P_crown および「奪取＋防衛スイング価値」を組み込んだ強化版高速方策。
 *  v8.1 の候補生成・ロールアウト方策・ValueNet学習データ生成の土台となる。
 */
'use strict';

const Sim = require('./sim_engine.js');
const PolicyV6 = require('./cpu_policy.js');
const {
  C, CELL_COUNT, R, CENTER, RECIPES, CARDINAL_DIRS,
  MASK_WORDS, RANGE_TO_ID, VILLAGE_MASK, STOP_MASK, ATTACKERS_MASK,
  DIST_COST, DIST_TO_VILLAGE, DIST_TO_RES, MOBILITY_SCORE,
  cellType, mountainResource, manhattan, enumerateStops, findExactPath, canHitAt
} = Sim;

// v8.1 王冠・戦術強化パラメータ（1000試合アブレーション検証済み・v6.1比 1v3 +3.9%, 2v2 +4.1%）
const DEFAULT_CROWN_PARAMS = {
  crownBaseValue: 1.2,          // 王冠獲得の基本戦略価値（素材ゼロでの無謀突撃を防止）
  crownGainScale: 0.90,         // 奪取素材価値（獲得＋敵妨害）のスケール
  crownDefenseScale: 0.70,      // 自分の保有素材が没収されるのを防ぐ防衛価値スケール
  crownR5Scale: 1.00,           // R5（王冠発動ラウンド）での P_crown 評価倍率
  crownR4Scale: 0.16,           // R4（次ラウンド王冠）での控えめな布石倍率
  crownR3Scale: 0.02,           // R3（2ラウンド後王冠）での極軽い布石倍率
  crownR5SafetyBonus: 0.22,     // 高勝率帯で無理に中心へ突っ込まない安全性微調整
  crownSpendDefenseMult: 1.50,  // 王冠を逃しそうなときの村での素材消費（没収回避）倍率
  crownEnemyAggroNoShoe: 0.88,  // R5未行動敵が靴なしで抜ける場合の王冠狙い推定確率
  crownEnemyAggroShoe: 0.58,    // R5未行動敵が靴込みで抜ける場合の王冠狙い推定確率
  crownChoiceTakeBoost: 1.35,   // 王冠発動時の素材選択：自分のクラフト需要重視補正
  crownChoiceDenialMult: 1.05,  // 王冠発動時の素材選択：敵妨害倍率
  crownShoeRelief: 0.0          // 靴コスト軽減なし（本当に高価値な王冠でのみ靴を切る）
};

const CRAFT_PRIORITY = ['魔法の杖', '剣', '銃砲', '爆弾', '弓矢', 'ハンマー', 'ロープ', '靴', '棍棒'];
const WEAPON_RECIPES = ['魔法の杖', '剣', '銃砲', '爆弾', '弓矢', 'ハンマー', '棍棒'];

// =========================================================================
// 王冠用 事前計算テーブル（全セル→G7距離、実移動コスト、出目別最小到達G7距離）
// =========================================================================
const CENTER_DIST = new Uint8Array(CELL_COUNT);
const DIST_COST_TO_CENTER = new Uint8Array(CELL_COUNT).fill(255);
// MIN_CENTER_DIST_STOP[(cell * 3 + rc) * 10 + mv] = 移動力 mv で到達可能な最小 G7 マンハッタン距離
const MIN_CENTER_DIST_STOP = new Uint8Array(CELL_COUNT * 3 * 10).fill(99);
// AVG_NEXT_CENTER_DIST_NO_SHOE[cell * 3 + rc], AVG_NEXT_CENTER_DIST_SHOE[cell * 3 + rc]
const AVG_NEXT_CENTER_DIST_NO_SHOE = new Float32Array(CELL_COUNT * 3);
const AVG_NEXT_CENTER_DIST_SHOE = new Float32Array(CELL_COUNT * 3);

{
  for (let cell = 0; cell < CELL_COUNT; cell++) {
    const x = cell % C, y = (cell / C) | 0;
    CENTER_DIST[cell] = Math.abs(x - CENTER[0]) + Math.abs(y - CENTER[1]);
  }

  const centerCell = CENTER[1] * C + CENTER[0];
  for (let s = 0; s < CELL_COUNT; s++) {
    DIST_COST_TO_CENTER[s] = DIST_COST[s][centerCell];
  }

  // STOP_MASK から各 (cell, rc, mv) の最小到達 G7 マンハッタン距離を事前計算
  for (let cell = 0; cell < CELL_COUNT; cell++) {
    if (cellType(cell % C, (cell / C) | 0) === 'water') continue;
    for (let rc = 0; rc <= 2; rc++) {
      const idxBase = (cell * 3 + rc) * 10;
      for (let mv = 1; mv <= 9; mv++) {
        const off = (idxBase + mv) * MASK_WORDS;
        let minD = 99;
        for (let w = 0; w < MASK_WORDS; w++) {
          let word = STOP_MASK[off + w];
          while (word !== 0) {
            const lsb = word & -word;
            const bit = 31 - Math.clz32(lsb);
            const tc = (w << 5) + bit;
            if (tc < CELL_COUNT) {
              const d = CENTER_DIST[tc];
              if (d < minD) minD = d;
            }
            word ^= lsb;
          }
        }
        MIN_CENTER_DIST_STOP[idxBase + mv] = minD;
      }
      let sumNo = 0, sumSh = 0;
      for (let r = 1; r <= 6; r++) {
        const dNo = MIN_CENTER_DIST_STOP[idxBase + r];
        const dSh = Math.min(dNo, MIN_CENTER_DIST_STOP[idxBase + r + 3]);
        sumNo += (dNo < 99 ? dNo : CENTER_DIST[cell]);
        sumSh += (dSh < 99 ? dSh : CENTER_DIST[cell]);
      }
      AVG_NEXT_CENTER_DIST_NO_SHOE[cell * 3 + rc] = sumNo / 6;
      AVG_NEXT_CENTER_DIST_SHOE[cell * 3 + rc] = sumSh / 6;
    }
  }
}

// =========================================================================
// 再利用スクラッチバッファ
// =========================================================================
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

function greedyCraftFrom(initRes, initWeapons, initTools, w, protectedWeapon = null) {
  const res = { ...initRes };
  let weapons = [...initWeapons];
  let tools = [...initTools];
  const made = [], discardWeapons = [], discardTools = [];
  let netScore = 0, spentResVal = 0;

  for (let g = 0; g < 5; g++) {
    let bestChoice = null, bestNet = 0, bestCost = 0, bestRes = null;
    for (let i = 0; i < CRAFT_PRIORITY.length; i++) {
      const name = CRAFT_PRIORITY[i];
      const r = RECIPES[name];
      if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon';
      const evalRes = evalAddOrReplace(
        isW ? weapons : tools, name, r.kind, isW ? 3 : 2,
        isW ? protectedWeapon : null, w
      );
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
    const name = WEAPON_RECIPES[i];
    const r = RECIPES[name];
    if (!canAfford(enemy.res, r.cost)) continue;
    const rid = RANGE_TO_ID[r.range];
    if (r.dmg > heldByRange[rid] && r.dmg > bestByRange[rid]) bestByRange[rid] = r.dmg;
  }
  const list = [];
  for (let rid = 0; rid < 6; rid++) if (bestByRange[rid] > 0) list.push({ rid, dmg: bestByRange[rid] });
  list.sort((a, b) => b.dmg - a.dmg);
  return list;
}

// =========================================================================
// 王冠スイング価値（奪取価値 + 防衛価値）＆ 厳密王冠獲得確率計算
// =========================================================================

/**
 * 自分が王冠を取った場合の「獲得＋妨害」価値（現実的スケール）
 */
function calcMyCrownGain(meRes, state, playerIndex, w) {
  let bestVal = 0;
  for (let ri = 0; ri < R.length; ri++) {
    const k = R[ri];
    let enemySum = 0;
    for (let i = 0; i < 4; i++) {
      if (i !== playerIndex && state.players[i].alive) enemySum += state.players[i].res[k];
    }
    if (enemySum === 0) continue;
    const take = Math.min(8 - meRes[k], enemySum);
    const sw = resourceStrategicWeight(k);
    const evBoost = 0.75 + Math.min(4.0, expectedResourceValue(meRes, k, w)) * 0.12;
    // 自分が使える獲得価値 + 敵から没収する妨害価値
    const val = take * sw * evBoost + enemySum * sw * 0.55;
    if (val > bestVal) bestVal = val;
  }
  return bestVal;
}

/**
 * 他プレイヤーが王冠を取った場合に、自分の素材が没収される期待損失価値
 */
function calcMyCrownLossRisk(myRes, state, playerIndex) {
  // 敵が最も選びそうな素材（自分の所持量 + 他敵の所持量 + 希少性）を推定
  let topScore = 0, topLoss = 0;
  let secScore = 0, secLoss = 0;
  for (let ri = 0; ri < R.length; ri++) {
    const k = R[ri];
    const myAmt = myRes[k];
    if (myAmt <= 0) continue;
    let totalAll = 0;
    for (let i = 0; i < 4; i++) {
      if (state.players[i].alive) totalAll += state.players[i].res[k];
    }
    const sw = resourceStrategicWeight(k);
    // 敵視点では「他全員から奪える総量 × 希少性」が最大の素材を選びやすい
    const pickScore = (totalAll * 0.75 + myAmt * 0.45) * sw;
    const lossVal = myAmt * sw * 1.15;
    if (pickScore > topScore) {
      secScore = topScore; secLoss = topLoss;
      topScore = pickScore; topLoss = lossVal;
    } else if (pickScore > secScore) {
      secScore = pickScore; secLoss = lossVal;
    }
  }
  return topLoss * 0.78 + secLoss * 0.22;
}

/**
 * R5（今ラウンド王冠発動）における、各距離 myD (0..12) での厳密王冠獲得確率を計算
 * @param {Array} enemies ctx.enemies
 * @param {number} killedMask 攻撃で撃破した敵のビットマスク
 * @param {number} knockIdx ハンマーで吹き飛ばした敵インデックス (-1ならなし)
 * @param {Array|null} knockPos 吹き飛ばし先座標
 * @param {Object} cp crownParams
 * @param {Float32Array} outProbs 長さ13の出力バッファ
 */
function fillR5CrownWinProbs(enemies, killedMask, knockIdx, knockPos, cp, outProbs) {
  let doneMinDist = 99;
  let doneTieCount = 0;
  const pending = [];

  for (let ei = 0; ei < enemies.length; ei++) {
    const ec = enemies[ei];
    if (killedMask & (1 << ec.index)) continue;
    const isKnocked = (ec.index === knockIdx && knockPos);
    const ePos = isKnocked ? knockPos : ec.player.pos;
    const eCell = ePos[1] * C + ePos[0];
    const eDist = CENTER_DIST[eCell];

    if (ec.alreadyMoved) {
      if (eDist < doneMinDist) { doneMinDist = eDist; doneTieCount = 1; }
      else if (eDist === doneMinDist) { doneTieCount++; }
    } else {
      pending.push({ ec, eCell, eDist });
    }
  }

  for (let myD = 0; myD <= 12; myD++) {
    if (myD > doneMinDist) {
      outProbs[myD] = 0.0;
      continue;
    }
    let dp0 = 0, dp1 = 0, dp2 = 0, dp3 = 0;
    if (myD < doneMinDist) {
      dp0 = 1.0;
    } else {
      // myD === doneMinDist
      if (doneTieCount === 1) dp1 = 1.0;
      else if (doneTieCount === 2) dp2 = 1.0;
      else dp3 = 1.0;
    }

    for (let pi = 0; pi < pending.length; pi++) {
      const { ec, eCell } = pending[pi];
      const rc = ec.ropes > 2 ? 2 : ec.ropes;
      const base = (eCell * 3 + rc) * 10;
      const hpFactor = ec.player.heart <= 1 ? 0.72 : 1.0;
      const aggNo = cp.crownEnemyAggroNoShoe * hpFactor;
      const aggSh = cp.crownEnemyAggroShoe * hpFactor;

      let pLoseSum = 0, pTieSum = 0;
      for (let r = 1; r <= 6; r++) {
        const dNo = MIN_CENTER_DIST_STOP[base + r];
        const dSh = ec.hasShoe ? Math.min(dNo, MIN_CENTER_DIST_STOP[base + r + 3]) : dNo;

        if (dNo < myD) {
          pLoseSum += aggNo;
          // 敵が王冠を見送る残余確率でも、現在地が同率以下なら考慮せず beat 扱い
        } else if (dSh < myD) {
          pLoseSum += aggSh;
          if (dNo === myD) pTieSum += (1.0 - aggSh) * aggNo * 0.5;
        } else if (dNo === myD) {
          pTieSum += aggNo;
        } else if (dSh === myD) {
          pTieSum += aggSh * 0.75;
        }
      }
      const pLose = Math.min(1.0, pLoseSum / 6.0);
      const pTie = Math.min(1.0 - pLose, pTieSum / 6.0);
      const pBeat = Math.max(0.0, 1.0 - pLose - pTie);

      const nd0 = dp0 * pBeat;
      const nd1 = dp1 * pBeat + dp0 * pTie;
      const nd2 = dp2 * pBeat + dp1 * pTie;
      const nd3 = dp3 * pBeat + dp2 * pTie;
      dp0 = nd0; dp1 = nd1; dp2 = nd2; dp3 = nd3;
    }

    outProbs[myD] = dp0 + dp1 * 0.5 + dp2 * (1.0 / 3.0) + dp3 * 0.25;
  }
}

/**
 * R4（次ラウンド王冠）時点での、自分が posCell に止まったときの次ラウンド王冠見込み (0..1)
 */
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
      // R4未行動敵なら今ターンも近づける分を約1.8マス差し引く
      enemyExpDist = ec.alreadyMoved ? baseNext : Math.max(0.5, baseNext - 1.8);
    }
    // 自分が相手より何マス有利か（正なら有利）
    const diff = enemyExpDist - myNext;
    // シグモイド: diff=0 → 0.5, diff=+2 → 0.85, diff=-2 → 0.15
    const beatProb = 1.0 / (1.0 + Math.exp(-diff * 0.85));
    prod *= beatProb;
  }
  return prod;
}

function buildTurnContext(state, playerIndex, w, cp) {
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
    const eCenter = CENTER_DIST[eCell];
    const threatScore = e.heart * 2.0 + wSum * 0.5 + resTotal * 0.25 + (eCenter === minEnemyCenterDist ? 1.5 : 0);

    const alreadyMoved = (i < playerIndex);
    const erc = ropes > 2 ? 2 : ropes;
    const nextDist = hasShoe
      ? (AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc] * 0.55 + AVG_NEXT_CENTER_DIST_SHOE[eCell * 3 + erc] * 0.45)
      : AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc];
    const r4ExpectedR5Dist = alreadyMoved ? nextDist : Math.max(0.5, nextDist - 1.8);

    const turnMult = Math.pow(w.threatTurnDecay, turnsUntil[i] - 1);
    enemies.push({
      index: i, player: e, cell: eCell, ropes, hasShoe,
      reachBuf, vReachBuf, vNonZero, heldRanges, craftRanges,
      turnsUntil: turnsUntil[i], turnMult, threatScore, resTotal,
      alreadyMoved, r4ExpectedR5Dist
    });
  }

  // R5 用の事前王冠勝率テーブル（攻撃なし基準）
  const r5CrownProbs = new Float32Array(13);
  const tc = 5 - (state.round % 5);
  if (tc === 5) {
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
    minEnemyCenterDist,
    crownTieCount,
    enemiesLeftThisRound,
    myCrownGain,
    myCrownLossRisk,
    crownSwingValue,
    r5CrownProbs,
    enemies,
    topNeedRes,
    topNeedVal
  };
}

function hammerLandingPos(attPos, targetPos) {
  const dx = targetPos[0] - attPos[0], dy = targetPos[1] - attPos[1];
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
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
          canHit = true; break;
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
      if (gain > 0) s += gain * Math.max(0.5, expectedResourceValue(meRes, k, w) * 0.4) * w.atkLootResWeight;
    }
    const wUpgrade = mergedBagUpgradeGain(remWeaponsAfterUse, t.weapons, 'weapon', 3, w);
    const tUpgrade = mergedBagUpgradeGain(curTools, t.tools, 'tool', 2, w);
    s += (wUpgrade + tUpgrade * 0.8) * w.atkLootWeaponWeight;
  } else if (leaveOne) {
    if (isDuel) s += w.atkDuelLeaveOneBonus;
    else {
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
    const crownMult = isCrownSoon ? 2.8 : 1.0;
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
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3;
        if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hitCount = 0, score = -wCost, firstTarget = -1, killedMask = 0;
        for (let ei = 0; ei < ctx.enemies.length; ei++) {
          const ec = ctx.enemies[ei], t = ec.player;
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
            weapon: wName, weaponIndex: wi, targetIndex: ec.index, score,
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
                (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) maxD = hr.dmg;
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
      if (canHitAt(ePos, pos, wn)) {
        const d = RECIPES[wn].dmg;
        if (d > maxStatic) maxStatic = d;
      }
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

function chooseBestVillagePlan(state, playerIndex, pos, posCell, player, curTools, ctx, isCrownSoon, w) {
  const baseCraft = greedyCraftFrom(player.res, player.weapons, curTools, w, null);
  const baseAtk = bestAttackAt(state, playerIndex, pos, baseCraft.res, baseCraft.weapons, baseCraft.tools, ctx, isCrownSoon, w);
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

    const add1 = evalAddOrReplace(player.weapons, name, 'weapon', 3, null, w);
    if (add1.gain <= -1e17) continue;

    const res1 = { ...player.res };
    const cost1 = recipeResourceCost(r.cost, res1, w);
    for (const ck in r.cost) res1[ck] -= r.cost[ck];
    const net1 = add1.gain - cost1;

    const rest = greedyCraftFrom(res1, add1.nextBag, curTools, w, name);
    const craftObj = {
      res: rest.res, weapons: rest.weapons, tools: rest.tools,
      made: [name, ...rest.made],
      discardWeapons: add1.discarded ? [add1.discarded, ...rest.discardWeapons] : rest.discardWeapons,
      discardTools: rest.discardTools,
      netScore: net1 + rest.netScore, spentResVal: cost1 + rest.spentResVal
    };
    const atk = bestAttackAt(state, playerIndex, pos, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, w);
    const threat = evaluateThreatAt(player.heart, pos, posCell, ctx, atk, w);
    const comboScore = craftObj.netScore + (atk ? atk.score : 0) - threat;
    if (comboScore > bestPlan.comboScore) bestPlan = { craft: craftObj, attack: atk, threat, comboScore };
  }
  return bestPlan;
}

const tmpCrownProbs = new Float32Array(13);

function createPolicy(customWeights = {}, customCrownParams = {}, noiseScale = 0.0) {
  const w = { ...PolicyV6.DEFAULT_WEIGHTS, ...customWeights };
  const cp = { ...DEFAULT_CROWN_PARAMS, ...customCrownParams };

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
      for (let s = 0; s < shoeUses; s++) { const idx = curTools.indexOf('靴'); if (idx >= 0) curTools.splice(idx, 1); }
      for (let r = 0; r < ropeUses; r++) { const idx = curTools.indexOf('ロープ'); if (idx >= 0) curTools.splice(idx, 1); }
    }

    const tc = 5 - (state.round % 5); // 5=R5, 1=R4, 2=R3, 3=R2, 4=R1
    const isRound5 = (tc === 5);
    const isRound4 = (tc === 1);
    const isRound3 = (tc === 2);
    const isCrownSoon = (isRound5 || isRound4);

    let score = expectedSquareGain(player, node.x, node.y, w);
    let crafted, attack, threat;

    if (sqType === 'village') {
      const vp = chooseBestVillagePlan(state, playerIndex, pos, posCell, player, curTools, ctx, isCrownSoon, w);
      crafted = vp.craft; attack = vp.attack; threat = vp.threat;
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

    // --- v8.1 厳密王冠評価（他プレイヤー位置・行動済み/未行動・到達範囲・防衛価値込み） ---
    const dCenter = CENTER_DIST[posCell];
    const killedMask = attack ? attack.killedMask : 0;
    const knockIdx = attack ? attack.knockEnemyIdx : -1;
    const knockPos = attack ? attack.knockPos : null;

    let remRopes = 0, remShoe = 0;
    for (let i = 0; i < crafted.tools.length; i++) {
      if (crafted.tools[i] === 'ロープ') remRopes++;
      else if (crafted.tools[i] === '靴') remShoe = 1;
    }

    let crownWinProb = 0;
    let crownScore = 0;
    let shoeCostMult = 1.0;

    if (isRound5) {
      if (killedMask !== 0 || knockIdx >= 0) {
        fillR5CrownWinProbs(ctx.enemies, killedMask, knockIdx, knockPos, cp, tmpCrownProbs);
        crownWinProb = tmpCrownProbs[dCenter];
      } else {
        crownWinProb = ctx.r5CrownProbs[dCenter];
      }

      // 村クラフトで保有素材が変わった場合は奪取・防衛スイングを微補正
      let swingVal = ctx.crownSwingValue;
      let postLossRisk = ctx.myCrownLossRisk;
      if (sqType === 'village' && crafted.made.length > 0) {
        postLossRisk = calcMyCrownLossRisk(crafted.res, state, playerIndex);
        swingVal = cp.crownBaseValue + ctx.myCrownGain * cp.crownGainScale + postLossRisk * cp.crownDefenseScale;
      }

      crownScore = crownWinProb * swingVal * cp.crownR5Scale;

      // 同じ高勝率なら無理に中心へ突っ込まず少し外周を選好する微調整（安全性）
      if (crownWinProb > 0.75) {
        crownScore += Math.min(dCenter, 4) * cp.crownR5SafetyBonus;
      }

      // 王冠を逃す確率が高いとき、村で素材を使い切って没収を防ぐ価値を正確に加点
      if (sqType === 'village' && crafted.made.length > 0) {
        const savedLoss = Math.max(0, ctx.myCrownLossRisk - postLossRisk);
        crownScore += (1.0 - crownWinProb) * savedLoss * cp.crownSpendDefenseMult;
      }

      // 靴を使って王冠勝率が大きく上がる場合は靴のペナルティを一部軽減
      if (shoeUses > 0 && crownWinProb >= 0.55) {
        shoeCostMult = Math.max(0.45, 1.0 - cp.crownShoeRelief * crownWinProb);
      }
    } else if (isRound4) {
      crownWinProb = calcR4CrownProspect(posCell, remRopes, remShoe, ctx, killedMask, knockIdx, knockPos);
      // 村クラフト時は没収リスク軽減も評価
      let postLossRisk = ctx.myCrownLossRisk;
      if (sqType === 'village' && crafted.made.length > 0) {
        postLossRisk = calcMyCrownLossRisk(crafted.res, state, playerIndex);
      }
      crownScore = crownWinProb * ctx.crownSwingValue * cp.crownR4Scale;
      // R4 では中央実移動コストの近さも軽く補助（同確率帯のタイブレーク）
      const rcCost = DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14;
      crownScore += (14 - Math.min(14, rcCost)) * 0.08;
      if (sqType === 'village' && crafted.made.length > 0) {
        const savedLoss = Math.max(0, ctx.myCrownLossRisk - postLossRisk);
        crownScore += (1.0 - crownWinProb) * savedLoss * cp.crownSpendDefenseMult * 0.55;
      }
    } else if (isRound3) {
      const rcCost = DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14;
      const poolScale = Math.min(2.0, 0.5 + ctx.crownSwingValue / 14.0);
      crownScore = (14 - Math.min(14, rcCost)) * cp.crownR3Scale * poolScale;
    } else {
      crownScore = (12 - dCenter) * w.crownNormalWeight;
    }

    score += crownScore;

    // --- 次ターン布石・盤面ポテンシャル ---
    if (sqType !== 'village' && readyCraftVal > 0) {
      const dv = DIST_TO_VILLAGE[posCell];
      if (dv < 255) score += readyCraftVal * w.villageApproachWeight / (1 + dv * 0.45);
    }

    if (ctx.topNeedRes && sqType !== 'village') {
      const dr = DIST_TO_RES[ctx.topNeedRes][posCell];
      if (dr < 255) score += ctx.topNeedVal * w.resApproachWeight / (1 + dr * 0.5);
    }

    let remWeapons = crafted.weapons;
    if (attack) remWeapons = crafted.weapons.filter((_, idx) => idx !== attack.weaponIndex);
    if (remWeapons.length > 0 && w.nextTurnKillSetupWeight > 0) {
      score += evaluateNextTurnKillSetup(posCell, remWeapons, crafted.tools, ctx, attack, w);
    }

    score += MOBILITY_SCORE[posCell] * w.mobilityWeight;

    // --- 移動コスト ---
    score -= shoeUses * w.costShoe * shoeCostMult;
    score -= ropeUses * w.costRope;
    score -= (node.estimatedDistance || 0) * w.distPenalty;

    if (noiseScale > 0) {
      const rnd = rng ? rng() : Math.random();
      score += rnd * noiseScale;
    }

    return {
      ...node,
      score,
      crownWinProb,
      crownScore,
      threat,
      craft: crafted.made,
      discardWeapons: crafted.discardWeapons,
      discardTools: crafted.discardTools,
      attack
    };
  }

  function choosePlan(state, playerIndex, roll, verifyPath = false, rng = null) {
    const player = state.players[playerIndex];
    const ctx = buildTurnContext(state, playerIndex, w, cp);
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
      const path = findExactPath(player.pos, plan, roll + shoeUses * 3);
      if (path) return { ...plan, path };
    }
    return null;
  }

  function rankPlans(state, playerIndex, roll, rng = null) {
    const player = state.players[playerIndex];
    const ctx = buildTurnContext(state, playerIndex, w, cp);
    const stops = enumerateStops(player, roll);
    if (!stops.length) return [];
    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, w, null).netScore;
    return stops
      .map(n => evaluatePlan(state, playerIndex, n, ctx, readyCraftVal, rng))
      .sort((a, b) => b.score - a.score);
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
      // 自分のクラフト需要（特にクリスタル・鉄・火薬）と敵妨害のバランス評価
      const score =
        take * cp.crownChoiceTakeBoost * sw * (0.7 + ev * 0.16) +
        available * w.crownDenialWeight * cp.crownChoiceDenialMult * sw +
        leaderHeld * 0.28 * w.crownDenialWeight * sw -
        waste * w.crownWastePenalty;
      if (!best || score > best.score) best = { k, score };
    }
    return best.k;
  }

  return { weights: w, crownParams: cp, choosePlan, rankPlans, chooseDiscard, crownChoice };
}

/**
 * ブラウザ版 v8.1 スタンドアロンJSのベース部分を生成（cpu_policy_v8_1.js がこれに探索・ValueNetを結合する）
 */
function exportBrowserBase(weights, crownParams = DEFAULT_CROWN_PARAMS) {
  const wJson = JSON.stringify({ ...PolicyV6.DEFAULT_WEIGHTS, ...weights }, null, 2);
  const cpJson = JSON.stringify({ ...DEFAULT_CROWN_PARAMS, ...crownParams }, null, 2);
  return `/* 素材サバイバル CPU v8.1 (厳密王冠勝率・防衛スイング + 動的ホライゾンUCB探索 + ValueNet v8.1) */
(function(){
'use strict';
const W = ${wJson};
const CP = ${cpJson};
const AI = { id: 'v8.1', label: 'v8.1 王冠戦略・ValueNet (最強)', version: '8.1.0-crown-valuenet', delay: 280, weights: W, crownParams: CP, nextBombDir: null };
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
    return (dx === 0 || dy === 0) && ax + ay <= lim;
  }
  if (r.range === 'same') return ax === 0 && ay === 0;
  if (r.range === 'diag') return ax === ay;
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
const CENTER_DIST = new Uint8Array(CELL_COUNT);
const DIST_COST_TO_CENTER = new Uint8Array(CELL_COUNT).fill(255);
const MIN_CENTER_DIST_STOP = new Uint8Array(CELL_COUNT * 3 * 10).fill(99);
const AVG_NEXT_CENTER_DIST_NO_SHOE = new Float32Array(CELL_COUNT * 3);
const AVG_NEXT_CENTER_DIST_SHOE = new Float32Array(CELL_COUNT * 3);

function popcount32(v) {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
{
  let maxMob = 1;
  for (let s = 0; s < CELL_COUNT; s++) {
    const sx = s % C, sy = (s / C) | 0;
    CENTER_DIST[s] = Math.abs(sx - center[0]) + Math.abs(sy - center[1]);
    if (cellType(sx, sy) === 'water') continue;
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

  for (let cell = 0; cell < CELL_COUNT; cell++) {
    if (cellType(cell % C, (cell / C) | 0) === 'water') continue;
    for (let rc = 0; rc <= 2; rc++) {
      const idxBase = (cell * 3 + rc) * 10;
      for (let mv = 1; mv <= 9; mv++) {
        const off = (idxBase + mv) * MASK_WORDS;
        let minD = 99;
        for (let w = 0; w < MASK_WORDS; w++) {
          let word = STOP_MASK[off + w];
          while (word !== 0) {
            const lsb = word & -word;
            const tc = (w << 5) + (31 - Math.clz32(lsb));
            if (tc < CELL_COUNT && CENTER_DIST[tc] < minD) minD = CENTER_DIST[tc];
            word ^= lsb;
          }
        }
        MIN_CENTER_DIST_STOP[idxBase + mv] = minD;
      }
      let sumNo = 0, sumSh = 0;
      for (let r = 1; r <= 6; r++) {
        const dNo = MIN_CENTER_DIST_STOP[idxBase + r];
        const dSh = Math.min(dNo, MIN_CENTER_DIST_STOP[idxBase + r + 3]);
        sumNo += (dNo < 99 ? dNo : CENTER_DIST[cell]);
        sumSh += (dSh < 99 ? dSh : CENTER_DIST[cell]);
      }
      AVG_NEXT_CENTER_DIST_NO_SHOE[cell * 3 + rc] = sumNo / 6;
      AVG_NEXT_CENTER_DIST_SHOE[cell * 3 + rc] = sumSh / 6;
    }
  }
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
const CENTER_CELL = center[1] * C + center[0];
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
  DIST_COST_TO_CENTER[s] = dist[CENTER_CELL];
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
const tmpCrownProbs = new Float32Array(13);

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
    const rem = [];
    for (let j = 0; j < bag.length; j++) if (j !== i) rem.push(bag[j]);
    const val = bagValue(rem, kind);
    if (val > bestVal) { bestVal = val; bestIdx = i; }
  }
  return bestIdx >= 0 ? bestIdx : bag.length - 1;
}
function evalAddOrReplace(bag, newName, kind, cap, protectedName) {
  const beforeVal = bagValue(bag, kind);
  if (bag.length < cap) { const nb = [...bag, newName]; return { gain: bagValue(nb, kind) - beforeVal, nextBag: nb, discarded: null }; }
  let pc = 0;
  if (protectedName) for (const x of bag) if (x === protectedName) pc++;
  let bestGain = -1e18, bestIdx = -1, bestBag = null;
  for (let i = 0; i < bag.length; i++) {
    if (bag[i] === newName) continue;
    if (protectedName && bag[i] === protectedName && pc <= 1) continue;
    const cand = [...bag]; cand[i] = newName;
    const g = bagValue(cand, kind) - beforeVal;
    if (g > bestGain) { bestGain = g; bestIdx = i; bestBag = cand; }
  }
  if (bestIdx < 0) return { gain: -1e18, nextBag: bag, discarded: null };
  return { gain: bestGain, nextBag: bestBag, discarded: bag[bestIdx] };
}
function mergedBagUpgradeGain(baseBag, lootBag, kind, cap) {
  if (!lootBag || !lootBag.length) return 0;
  const beforeVal = bagValue(baseBag, kind);
  const merged = [...baseBag, ...lootBag];
  while (merged.length > cap) merged.splice(pickBestDiscardIndex(merged, kind, null), 1);
  return Math.max(0, bagValue(merged, kind) - beforeVal);
}
function expectedResourceValue(res, k) {
  if (res[k] >= 8) return 0;
  let v = W.resBase + (8 - res[k]) * W.resScarcity;
  for (const name of CRAFT_PRIORITY) {
    const r = recipes[name], needK = r.cost[k];
    if (!needK) continue;
    let missing = 0;
    for (const ck in r.cost) { const diff = r.cost[ck] - res[ck]; if (diff > 0) missing += diff; }
    if (missing > 0) {
      const isHigh = (name === '魔法の杖' || name === '剣' || name === '銃砲');
      v += needK * (isHigh ? W.resHighTierNeed : W.resLowTierNeed);
      if (isHigh && missing <= 2 && res[k] < needK) v += W.highTierReachBonus / missing;
    }
  }
  return v;
}
function resourceStrategicWeight(k) {
  return k === 'crystal' ? 1.85 : k === 'iron' ? 1.35 : k === 'powder' ? 1.25 : k === 'wood' ? 0.92 : 0.90;
}
function expectedSquareGain(player, x, y) {
  const t = cellType(x, y);
  if (t === 'forest') {
    const evW = expectedResourceValue(player.res, 'wood'), evS = expectedResourceValue(player.res, 'squirrel');
    return W.forestGainMult * (evW + evS) * 0.5 - (Math.max(0, player.res.wood + 2 - 8) + Math.max(0, player.res.squirrel + 2 - 8)) * 0.5 * W.overflowPenalty;
  }
  if (t === 'mountain') {
    const k = mountainResource(x, y);
    return W.mountainGainMult * expectedResourceValue(player.res, k) - Math.max(0, player.res[k] + 2 - 8) * W.overflowPenalty;
  }
  return 0;
}
function recipeResourceCost(cost, res) {
  let sum = 0;
  for (const ck in cost) sum += cost[ck] * Math.max(W.resBase, expectedResourceValue(res, ck));
  return sum * W.craftResCostWeight;
}
function canAfford(res, cost) { for (const ck in cost) if (res[ck] < cost[ck]) return false; return true; }
function greedyCraftFrom(initRes, initWeapons, initTools, protectedWeapon) {
  const res = { ...initRes };
  let weapons = [...initWeapons], tools = [...initTools];
  const made = [], discardWeapons = [], discardTools = [];
  let netScore = 0, spentResVal = 0;
  for (let g = 0; g < 5; g++) {
    let bestChoice = null, bestNet = 0, bestCost = 0, bestRes = null;
    for (const name of CRAFT_PRIORITY) {
      const r = recipes[name];
      if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon';
      const evalRes = evalAddOrReplace(isW ? weapons : tools, name, r.kind, isW ? 3 : 2, isW ? protectedWeapon : null);
      if (evalRes.gain <= 0) continue;
      const cost = recipeResourceCost(r.cost, res), net = evalRes.gain - cost;
      if (net > bestNet) { bestNet = net; bestCost = cost; bestChoice = name; bestRes = evalRes; }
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
function buildWeaponRangeList(weapons) {
  const b = new Int8Array(6);
  for (const wn of weapons) { const r = recipes[wn]; if (r) { const rid = RANGE_TO_ID[r.range]; if (r.dmg > b[rid]) b[rid] = r.dmg; } }
  const l = []; for (let rid = 0; rid < 6; rid++) if (b[rid] > 0) l.push({ rid, dmg: b[rid] });
  return l.sort((a, x) => x.dmg - a.dmg);
}
function buildCraftableWeaponRangeList(enemy, heldByRange) {
  const b = new Int8Array(6);
  for (const name of WEAPON_RECIPES) {
    const r = recipes[name];
    if (!canAfford(enemy.res, r.cost)) continue;
    const rid = RANGE_TO_ID[r.range];
    if (r.dmg > heldByRange[rid] && r.dmg > b[rid]) b[rid] = r.dmg;
  }
  const l = []; for (let rid = 0; rid < 6; rid++) if (b[rid] > 0) l.push({ rid, dmg: b[rid] });
  return l.sort((a, x) => x.dmg - a.dmg);
}
function calcMyCrownGain(meRes, playerIndex) {
  let bestVal = 0;
  for (const k of R) {
    let enemySum = 0;
    for (let i = 0; i < 4; i++) if (i !== playerIndex && state.players[i].alive) enemySum += state.players[i].res[k];
    if (enemySum === 0) continue;
    const take = Math.min(8 - meRes[k], enemySum);
    const sw = resourceStrategicWeight(k);
    const evBoost = 0.75 + Math.min(4.0, expectedResourceValue(meRes, k)) * 0.12;
    const val = take * sw * evBoost + enemySum * sw * 0.55;
    if (val > bestVal) bestVal = val;
  }
  return bestVal;
}
function calcMyCrownLossRisk(myRes) {
  let topScore = 0, topLoss = 0, secScore = 0, secLoss = 0;
  for (const k of R) {
    const myAmt = myRes[k];
    if (myAmt <= 0) continue;
    let totalAll = 0;
    for (let i = 0; i < 4; i++) if (state.players[i].alive) totalAll += state.players[i].res[k];
    const sw = resourceStrategicWeight(k);
    const pickScore = (totalAll * 0.75 + myAmt * 0.45) * sw;
    const lossVal = myAmt * sw * 1.15;
    if (pickScore > topScore) { secScore = topScore; secLoss = topLoss; topScore = pickScore; topLoss = lossVal; }
    else if (pickScore > secScore) { secScore = pickScore; secLoss = lossVal; }
  }
  return topLoss * 0.78 + secLoss * 0.22;
}
function fillR5CrownWinProbs(enemies, killedMask, knockIdx, knockPos, outProbs) {
  let doneMinDist = 99, doneTieCount = 0;
  const pending = [];
  for (let ei = 0; ei < enemies.length; ei++) {
    const ec = enemies[ei];
    if (killedMask & (1 << ec.index)) continue;
    const ePos = (ec.index === knockIdx && knockPos) ? knockPos : ec.player.pos;
    const eCell = ePos[1] * C + ePos[0], eDist = CENTER_DIST[eCell];
    if (ec.alreadyMoved) {
      if (eDist < doneMinDist) { doneMinDist = eDist; doneTieCount = 1; }
      else if (eDist === doneMinDist) doneTieCount++;
    } else pending.push({ ec, eCell });
  }
  for (let myD = 0; myD <= 12; myD++) {
    if (myD > doneMinDist) { outProbs[myD] = 0.0; continue; }
    let dp0 = 0, dp1 = 0, dp2 = 0, dp3 = 0;
    if (myD < doneMinDist) dp0 = 1.0;
    else if (doneTieCount === 1) dp1 = 1.0;
    else if (doneTieCount === 2) dp2 = 1.0;
    else dp3 = 1.0;
    for (let pi = 0; pi < pending.length; pi++) {
      const { ec, eCell } = pending[pi];
      const rc = ec.ropes > 2 ? 2 : ec.ropes, base = (eCell * 3 + rc) * 10;
      const hpFactor = ec.player.heart <= 1 ? 0.72 : 1.0;
      const aggNo = CP.crownEnemyAggroNoShoe * hpFactor, aggSh = CP.crownEnemyAggroShoe * hpFactor;
      let pLoseSum = 0, pTieSum = 0;
      for (let r = 1; r <= 6; r++) {
        const dNo = MIN_CENTER_DIST_STOP[base + r];
        const dSh = ec.hasShoe ? Math.min(dNo, MIN_CENTER_DIST_STOP[base + r + 3]) : dNo;
        if (dNo < myD) pLoseSum += aggNo;
        else if (dSh < myD) { pLoseSum += aggSh; if (dNo === myD) pTieSum += (1.0 - aggSh) * aggNo * 0.5; }
        else if (dNo === myD) pTieSum += aggNo;
        else if (dSh === myD) pTieSum += aggSh * 0.75;
      }
      const pLose = Math.min(1.0, pLoseSum / 6.0);
      const pTie = Math.min(1.0 - pLose, pTieSum / 6.0);
      const pBeat = Math.max(0.0, 1.0 - pLose - pTie);
      const nd0 = dp0 * pBeat, nd1 = dp1 * pBeat + dp0 * pTie, nd2 = dp2 * pBeat + dp1 * pTie, nd3 = dp3 * pBeat + dp2 * pTie;
      dp0 = nd0; dp1 = nd1; dp2 = nd2; dp3 = nd3;
    }
    outProbs[myD] = dp0 + dp1 * 0.5 + dp2 * (1.0 / 3.0) + dp3 * 0.25;
  }
}
function calcR4CrownProspect(posCell, ropes, hasShoe, ctx, killedMask, knockIdx, knockPos) {
  const rc = ropes > 2 ? 2 : ropes;
  const myNext = hasShoe
    ? (AVG_NEXT_CENTER_DIST_NO_SHOE[posCell * 3 + rc] * 0.45 + AVG_NEXT_CENTER_DIST_SHOE[posCell * 3 + rc] * 0.55)
    : AVG_NEXT_CENTER_DIST_NO_SHOE[posCell * 3 + rc];
  let prod = 1.0;
  for (const ec of ctx.enemies) {
    if (killedMask & (1 << ec.index)) continue;
    let enemyExpDist = ec.r4ExpectedR5Dist;
    if (ec.index === knockIdx && knockPos) {
      const kCell = knockPos[1] * C + knockPos[0], erc = ec.ropes > 2 ? 2 : ec.ropes;
      const bn = ec.hasShoe ? (AVG_NEXT_CENTER_DIST_NO_SHOE[kCell * 3 + erc] * 0.55 + AVG_NEXT_CENTER_DIST_SHOE[kCell * 3 + erc] * 0.45) : AVG_NEXT_CENTER_DIST_NO_SHOE[kCell * 3 + erc];
      enemyExpDist = ec.alreadyMoved ? bn : Math.max(0.5, bn - 1.8);
    }
    prod *= 1.0 / (1.0 + Math.exp(-(enemyExpDist - myNext) * 0.85));
  }
  return prod;
}
function buildTurnContext(playerIndex) {
  const me = state.players[playerIndex];
  let aliveCount = 0, minEnemyCenterDist = 99, enemiesLeftThisRound = 0, crownTieCount = 0;
  for (let i = 0; i < 4; i++) {
    const q = state.players[i];
    if (!q.alive) continue;
    aliveCount++;
    if (i !== playerIndex) {
      const dc = manhattan(q.pos, center);
      if (dc < minEnemyCenterDist) { minEnemyCenterDist = dc; crownTieCount = 1; }
      else if (dc === minEnemyCenterDist) crownTieCount++;
      if (i > playerIndex) enemiesLeftThisRound++;
    }
  }
  const turnsUntil = [0, 0, 0, 0];
  let step = 0;
  for (let off = 1; off <= 3; off++) { const idx = (playerIndex + off) % 4; if (state.players[idx].alive) turnsUntil[idx] = ++step; }
  const myCrownGain = calcMyCrownGain(me.res, playerIndex);
  const myCrownLossRisk = calcMyCrownLossRisk(me.res);
  const crownSwingValue = CP.crownBaseValue + myCrownGain * CP.crownGainScale + myCrownLossRisk * CP.crownDefenseScale;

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
    const heldByRange = new Int8Array(6);
    for (const hr of heldRanges) heldByRange[hr.rid] = hr.dmg;
    const craftRanges = buildCraftableWeaponRangeList(e, heldByRange);
    const vReachBuf = SCRATCH_VREACH[i], vNonZero = new Uint8Array(6);
    if (craftRanges.length) {
      for (let r = 0; r < 6; r++) {
        const o = r * MASK_WORDS; let any = 0;
        for (let k = 0; k < 6; k++) { const v = reachBuf[o + k] & VILLAGE_MASK[k]; vReachBuf[o + k] = v; any |= v; }
        vNonZero[r] = any ? 1 : 0;
      }
    }
    let wSum = 0; for (const wn of e.weapons) wSum += baseItemValue(wn);
    const resTotal = e.res.squirrel + e.res.wood + e.res.iron + e.res.powder + e.res.crystal;
    const threatScore = e.heart * 2.0 + wSum * 0.5 + resTotal * 0.25 + (CENTER_DIST[eCell] === minEnemyCenterDist ? 1.5 : 0);
    const alreadyMoved = (i < playerIndex);
    const erc = ropes > 2 ? 2 : ropes;
    const nd = hasShoe ? (AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc] * 0.55 + AVG_NEXT_CENTER_DIST_SHOE[eCell * 3 + erc] * 0.45) : AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc];
    const r4ExpectedR5Dist = alreadyMoved ? nd : Math.max(0.5, nd - 1.8);
    enemies.push({
      index: i, player: e, cell: eCell, ropes, hasShoe, reachBuf, vReachBuf, vNonZero,
      heldRanges, craftRanges, turnsUntil: turnsUntil[i], turnMult: Math.pow(W.threatTurnDecay, turnsUntil[i] - 1),
      threatScore, resTotal, alreadyMoved, r4ExpectedR5Dist
    });
  }
  const r5CrownProbs = new Float32Array(13);
  if ((5 - (state.round % 5)) === 5) fillR5CrownWinProbs(enemies, 0, -1, null, r5CrownProbs);
  let topNeedRes = null, topNeedVal = 0;
  for (const k of R) { if (me.res[k] < 8) { const ev = expectedResourceValue(me.res, k); if (ev > topNeedVal) { topNeedVal = ev; topNeedRes = k; } } }
  return { aliveCount, minEnemyCenterDist, crownTieCount, enemiesLeftThisRound, myCrownGain, myCrownLossRisk, crownSwingValue, r5CrownProbs, enemies, topNeedRes, topNeedVal };
}
function hammerLandingPos(attPos, targetPos) {
  const dx = targetPos[0] - attPos[0], dy = targetPos[1] - attPos[1];
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  if (!sx && !sy) return [targetPos[0], targetPos[1]];
  let x = targetPos[0], y = targetPos[1];
  while (true) {
    const nx = x + sx, ny = y + sy;
    if (nx < 0 || nx >= C || ny < 0 || ny >= C || cellType(nx, ny) === 'water') break;
    x = nx; y = ny;
  }
  return [x, y];
}
function computePoachProb(ctx, targetIdx, targetCell) {
  let maxProb = 0;
  for (const other of ctx.enemies) {
    if (other.index === targetIdx || !other.heldRanges.length) continue;
    let hits = 0;
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      for (const hr of other.heldRanges) {
        if (masksIntersect(other.reachBuf, rOff, ATTACKERS_MASK, (hr.rid * CELL_COUNT + targetCell) * MASK_WORDS)) { hits++; break; }
      }
    }
    const prob = (hits / 6) * other.turnMult;
    if (prob > maxProb) maxProb = prob;
  }
  return maxProb;
}
function scoreSingleTargetHit(meRes, remWeapons, curTools, ec, r, isDuel, isCrownSoon, attPos, ctx) {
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
    knockPos = hammerLandingPos(attPos, t.pos);
    const cp = manhattan(knockPos, center) - manhattan(t.pos, center);
    const sp = manhattan(knockPos, attPos) - manhattan(t.pos, attPos);
    if (cp > 0) s += cp * W.hammerKnockCenterWeight * (isCrownSoon ? 2.8 : 1.0);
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
    const remWeapons = weapons.filter((_, j) => j !== wi);
    if (r.range === 'bomb') {
      for (const d of cardinalDirs) {
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3;
        if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hitCount = 0, score = -wCost, firstTarget = -1, killedMask = 0;
        for (const ec of ctx.enemies) {
          if (Math.abs(ec.player.pos[0] - cx) + Math.abs(ec.player.pos[1] - cy) <= 1) {
            hitCount++; if (firstTarget === -1) firstTarget = ec.index;
            const res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx);
            score += res.score; if (res.kill) killedMask |= (1 << ec.index);
          }
        }
        if (hitCount > 0 && score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: firstTarget, dir: d, score, killedMask, knockEnemyIdx: -1, knockPos: null };
      }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitAt(pos, ec.player.pos, wName)) continue;
        const res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx);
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
  let penalty = 0, totalWeightedExpDmg = 0;
  for (const ec of ctx.enemies) {
    if (killedMask & (1 << ec.index)) continue;
    let ePos = ec.player.pos, isKnocked = false;
    if (ec.index === knockIdx && knockPos) { ePos = knockPos; isKnocked = true; }
    let expDmg = 0, lethalProb = 0;
    const heldRanges = ec.heldRanges, craftRanges = ec.craftRanges;
    if (heldRanges.length || (!isKnocked && craftRanges.length)) {
      if (isKnocked) {
        const kCell = ePos[1] * C + ePos[0], rc = ec.ropes > 2 ? 2 : ec.ropes, base = (kCell * 3 + rc) * 10;
        for (let r = 1; r <= 6; r++) {
          let maxD = 0;
          const s1 = (base + r) * MASK_WORDS, s2 = ec.hasShoe ? (base + r + 3) * MASK_WORDS : -1;
          for (const hr of heldRanges) {
            if (hr.dmg <= maxD) break;
            const aOff = (hr.rid * CELL_COUNT + posCell) * MASK_WORDS;
            if (masksIntersect(STOP_MASK, s1, ATTACKERS_MASK, aOff) || (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) maxD = hr.dmg;
          }
          if (maxD > 0) { expDmg += maxD / 6; if (maxD >= meHeart) lethalProb += 1 / 6; }
        }
      } else {
        for (let r = 0; r < 6; r++) {
          const rOff = r * MASK_WORDS; let maxD = 0;
          for (const hr of heldRanges) {
            if (hr.dmg <= maxD) break;
            if (masksIntersect(ec.reachBuf, rOff, ATTACKERS_MASK, (hr.rid * CELL_COUNT + posCell) * MASK_WORDS)) maxD = hr.dmg;
          }
          let rollDmg = maxD, rollLethal = maxD >= meHeart ? 1.0 : 0.0;
          if (craftRanges.length && ec.vNonZero[r]) {
            for (const cr of craftRanges) {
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
      penalty += (expDmg * W.enemyMoveDmgPenalty + lethalProb * W.enemyMoveLethalPenalty) * ec.turnMult;
      totalWeightedExpDmg += expDmg * ec.turnMult;
    }
    let maxStatic = 0;
    for (const wn of ec.player.weapons) if (canHitAt(ePos, pos, wn)) { const d = recipes[wn].dmg; if (d > maxStatic) maxStatic = d; }
    if (maxStatic > 0) penalty += maxStatic * W.enemyStaticDmgPenalty * ec.turnMult;
    if (meHeart === 1) { const ed = manhattan(pos, ePos); if (ed <= 3) penalty += Math.max(0, W.enemyNearHp1Penalty - ed * 0.8) * ec.turnMult; }
  }
  if (totalWeightedExpDmg >= meHeart * 0.75) penalty += (totalWeightedExpDmg - meHeart * 0.75) * W.enemyMoveLethalPenalty * 0.5;
  return penalty * caution;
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
  const tc = 5 - (state.round % 5), isRound5 = (tc === 5), isRound4 = (tc === 1), isRound3 = (tc === 2), isCrownSoon = (isRound5 || isRound4);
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
  const dCenter = CENTER_DIST[posCell];
  const killedMask = attack ? attack.killedMask : 0, knockIdx = attack ? attack.knockEnemyIdx : -1, knockPos = attack ? attack.knockPos : null;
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
    crownScore = crownWinProb * ctx.crownSwingValue * CP.crownR4Scale;
    const rcCost = DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14;
    crownScore += (14 - Math.min(14, rcCost)) * 0.08;
    if (sqType === 'village' && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - postLossRisk) * CP.crownSpendDefenseMult * 0.55;
  } else if (isRound3) {
    const rcCost = DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14;
    crownScore = (14 - Math.min(14, rcCost)) * CP.crownR3Scale * Math.min(2.0, 0.5 + ctx.crownSwingValue / 14.0);
  } else {
    crownScore = (12 - dCenter) * W.crownNormalWeight;
  }
  score += crownScore;

  if (sqType !== 'village' && readyCraftVal > 0 && DIST_TO_VILLAGE[posCell] < 255) {
    score += readyCraftVal * W.villageApproachWeight / (1 + DIST_TO_VILLAGE[posCell] * 0.45);
  }
  if (ctx.topNeedRes && sqType !== 'village' && DIST_TO_RES[ctx.topNeedRes][posCell] < 255) {
    score += ctx.topNeedVal * W.resApproachWeight / (1 + DIST_TO_RES[ctx.topNeedRes][posCell] * 0.5);
  }
  const remWeapons = attack ? crafted.weapons.filter((_, idx) => idx !== attack.weaponIndex) : crafted.weapons;
  if (remWeapons.length && W.nextTurnKillSetupWeight > 0) score += evaluateNextTurnKillSetup(posCell, remWeapons, crafted.tools, ctx, attack);
  score += MOBILITY_SCORE[posCell] * W.mobilityWeight;
  score -= shoeUses * W.costShoe * shoeCostMult + ropeUses * W.costRope + (node.estimatedDistance || 0) * W.distPenalty;
  return { ...node, score, crownWinProb, crownScore, threat, craft: crafted.made, discardWeapons: crafted.discardWeapons, discardTools: crafted.discardTools, attack };
}
function chooseDiscard(player, kind, protectedName) {
  const bag = kind === 'weapon' ? player.weapons : player.tools;
  return pickBestDiscardIndex(bag, kind, protectedName || null);
}
async function trimPlayerOverflowCPU(p, plan) {
  if (plan && plan.discardWeapons && plan.discardWeapons.length) {
    for (const name of plan.discardWeapons) { if (p.weapons.length <= 3) break; const idx = p.weapons.indexOf(name); if (idx >= 0) { discardItem('weapon', idx, true); await wait(100); } }
  }
  if (plan && plan.discardTools && plan.discardTools.length) {
    for (const name of plan.discardTools) { if (p.tools.length <= 2) break; const idx = p.tools.indexOf(name); if (idx >= 0) { discardItem('tool', idx, true); await wait(100); } }
  }
  const protW = (plan && plan.attack) ? plan.attack.weapon : null;
  while (p.weapons.length > 3) { discardItem('weapon', chooseDiscard(p, 'weapon', protW), true); await wait(100); }
  while (p.tools.length > 2) { discardItem('tool', chooseDiscard(p, 'tool', null), true); await wait(100); }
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
    if (p.weapons.length > 3 || p.tools.length > 2) await trimPlayerOverflowCPU(p, plan);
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
    if (!state.winner && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowCPU(p, null);
  }
}
function crownChoice(winner) {
  let best = null;
  for (const k of R) {
    let available = 0, leaderHeld = 0;
    for (const p of state.players) if (p !== winner && p.alive) { available += p.res[k]; if (p.res[k] > leaderHeld) leaderHeld = p.res[k]; }
    const capacity = 8 - winner.res[k], take = Math.min(capacity, available), waste = Math.max(0, available - capacity);
    const ev = expectedResourceValue(winner.res, k), sw = resourceStrategicWeight(k);
    const score = take * CP.crownChoiceTakeBoost * sw * (0.7 + ev * 0.16) + available * W.crownDenialWeight * CP.crownChoiceDenialMult * sw + leaderHeld * 0.28 * W.crownDenialWeight * sw - waste * W.crownWastePenalty;
    if (!best || score > best.score) best = { k, score };
  }
  return best.k;
}
// === V8_1_MARKER ===
`;
}

module.exports = {
  DEFAULT_CROWN_PARAMS,
  CENTER_DIST,
  DIST_COST_TO_CENTER,
  MIN_CENTER_DIST_STOP,
  AVG_NEXT_CENTER_DIST_NO_SHOE,
  AVG_NEXT_CENTER_DIST_SHOE,
  calcMyCrownGain,
  calcMyCrownLossRisk,
  fillR5CrownWinProbs,
  createPolicy,
  exportBrowserBase
};

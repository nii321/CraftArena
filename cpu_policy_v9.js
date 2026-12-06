/* 素材サバイバル CPU v9.0 (Step 3: ValueNet v9 + PolicyNet + 3〜4人戦 MaxN Chance-MCTS + タイマン真Min-Max Expectimax)
 *
 *  - ValueNet v9: 2人戦(Duel 123→96→96R→48→1) / 3〜4人戦(Multi 246→128→128R→64→4) 分離 Residual MLP
 *  - PolicyNet v9: 探索蒸留 Action Scorer (28→32→1) による PUCT Prior / 内部ノード候補強化
 *  - 3〜4人戦探索: MaxN型 Chance-MCTS (PUCT + Stratified Dice Sampling + 動的/直接VN葉評価)
 *                  ※ アブレーション用に rollout / mcts / hybrid 切替対応
 *  - 2人戦探索:    高速ビットマスク評価 + 真 2-ply Min-Max Expectimax (Star1/Alpha-Beta) + ValueNet v9 Duel
 *  - 後方互換:     v8.4 以前は一切変更せず完全独立実装
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Sim = require('./sim_engine.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');
const PolicyV82 = require('./cpu_policy_v8_2.js');
const VN81 = require('./value_net_v8_1.js');
const VN9 = require('./value_net_v9.js');

const {
  C, CELL_COUNT, R, CENTER, RECIPES, CARDINAL_DIRS,
  MASK_WORDS, RANGE_TO_ID, VILLAGE_MASK, STOP_MASK, ATTACKERS_MASK,
  DIST_TO_VILLAGE, DIST_TO_RES, MOBILITY_SCORE,
  cellType, mountainResource, manhattan, findExactPath,
  hammerKnockDest, createRng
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
  // --- 探索モード ---
  multiSearchMode: 'mcts',     // 3〜4人戦: 'mcts' | 'rollout'
  duelSearchMode: 'minmax',    // 2人戦:    'minmax' | 'mcts'

  // --- MaxN Chance-MCTS (PUCT) パラメータ ---
  mctsSimulations: 220,
  mctsCrownSimulations: 280,
  mctsDuelSimulations: 520,
  mctsDuelMaxDepth: 6,
  mctsCpuct: 1.35,             // PUCT 探索係数（Q値は 0..1 スケール）
  mctsInternalM: 3,            // 内部意思決定ノードでの上位候補数
  mctsInternalHold: 1,         // 内部ノードで非キル攻撃温存を含める
  mctsMaxDepth: 4,             // 最大木深さ（手数）
  mctsRootVnPriorWeight: 0.45, // ルート Prior における 1-ply VN の寄与
  mctsRootPolPriorWeight: 0.55,// ルート Prior における PolicyNet/静的スコアの寄与
  mctsRootTemp: 0.08,          // ルート VN softmax 温度 (0..1 スケール)
  mctsPolicyTemp: 1.25,        // PolicyNet ロジット温度
  mctsStaticTemp: 4.5,         // PolicyNet 不使用時の静的スコア温度
  mctsLeafRolloutPlies: 2,     // Hybrid MCTS: 葉から2手ロールアウト＋VNブレンド
  mctsLeafRolloutWeight: 0.35, // ハイブリッド時のロールアウト寄与
  mctsLcbBeta: 0.08,           // 最終手選択時の LCB ペナルティ (Q - beta / sqrt(N))
  mctsMinVisitsRatio: 0.12,    // 最終手選択の最低訪問比率

  // --- 3〜4人戦 適応配分ロールアウト（アブレーション・フォールバック用） ---
  adaptiveRollout: 1,
  rolloutTopK: 8,
  crownExtraK: 2,
  rolloutBudget: 160,
  rolloutCount: 8,
  rolloutMinPerCand: 3,
  rolloutMaxPerCand: 54,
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

  // --- PolicyNet 統合フラグ（アブレーション可能） ---
  usePolicyNetPrior: 1,
  usePolicyNetInternal: 0,
  policyInternalWeight: 1.5,

  // --- 残り2人戦 (タイマン) 真 Min-Max Expectimax + Star1/Alpha-Beta ---
  duelTopK: 10,
  duelChaseExtraK: 3,
  duelUse2ndPly: 1,
  duel2ndPlyRolls: 6,
  duelOppTopM: 2,
  duelOppTopMCritical: 3,
  duelMyReplyTopM: 3,
  duelIncludeOppHold: 1,
  duelIncludeMyHold: 0,
  duelOppChase: 0,
  duelUsePruning: 1,
  duelPrior: 0.02,

  // --- 複線候補注入 & ValueNet全判断 ---
  enableVariants: 1,
  variantStopScanK: 5,
  maxVariantExtrasMulti: 4,
  maxVariantExtrasDuel: 4,
  variantVnMargin: 5.5,
  useVnCrownChoice: 1,
  useVnDiscard: 1,
  useVnCrownInRollout: 0,
  crownStaticTieBreak: 0.02,
  discardStaticTieBreak: 0.02
};

// =========================================================================
// 事前計算高速テーブル
// =========================================================================
const CELL_TYPE_ID = new Uint8Array(CELL_COUNT);
const MOUNTAIN_RES_IDX = new Int8Array(CELL_COUNT).fill(-1);
const RES_TO_IDX = { squirrel: 0, wood: 1, iron: 2, powder: 3, crystal: 4 };

for (let cell = 0; cell < CELL_COUNT; cell++) {
  const x = cell % C, y = (cell / C) | 0;
  const t = cellType(x, y);
  if (t === 'water') CELL_TYPE_ID[cell] = 1;
  else if (t === 'forest') CELL_TYPE_ID[cell] = 2;
  else if (t === 'mountain') {
    CELL_TYPE_ID[cell] = 3;
    MOUNTAIN_RES_IDX[cell] = RES_TO_IDX[mountainResource(x, y)];
  } else if (t === 'village') CELL_TYPE_ID[cell] = 4;
  else if (t === 'crown') CELL_TYPE_ID[cell] = 5;
  else CELL_TYPE_ID[cell] = 0;
}

const VICTIMS_MASK = new Uint32Array(6 * CELL_COUNT * MASK_WORDS);
for (let rid = 0; rid < 6; rid++) {
  for (let tc = 0; tc < CELL_COUNT; tc++) {
    const aOff = (rid * CELL_COUNT + tc) * MASK_WORDS;
    const tWord = tc >>> 5, tBit = 1 << (tc & 31);
    for (let w = 0; w < MASK_WORDS; w++) {
      let bits = ATTACKERS_MASK[aOff + w];
      while (bits !== 0) {
        const lsb = bits & -bits;
        const fc = (w << 5) + (31 - Math.clz32(lsb));
        if (fc < CELL_COUNT) VICTIMS_MASK[(rid * CELL_COUNT + fc) * MASK_WORDS + tWord] |= tBit;
        bits ^= lsb;
      }
    }
  }
}

const WEAPON_META = {};
for (const name of WEAPON_RECIPES) {
  const r = RECIPES[name];
  WEAPON_META[name] = {
    name, rid: RANGE_TO_ID[r.range], dmg: r.dmg, knock: !!r.knock, isBomb: r.range === 'bomb', cost: r.cost
  };
}

function canHitCellFast(fromCell, targetCell, rid) {
  return (ATTACKERS_MASK[(rid * CELL_COUNT + targetCell) * MASK_WORDS + (fromCell >>> 5)] & (1 << (fromCell & 31))) !== 0;
}

// =========================================================================
// スクラッチバッファ & StatePool
// =========================================================================
const SCRATCH_REACH = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_VREACH = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_DMG2 = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_DMG1 = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_CDMG2 = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_CDMG1 = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_STATIC2 = [0, 1, 2, 3].map(() => new Uint32Array(MASK_WORDS));
const SCRATCH_E_STATIC1 = [0, 1, 2, 3].map(() => new Uint32Array(MASK_WORDS));
const SCRATCH_BASE_THREAT = new Float32Array(CELL_COUNT);
const SCRATCH_BASE_THREAT_STAMP = new Int32Array(CELL_COUNT);
let baseThreatStamp = 0;

const SCRATCH_MY_HIT_MASK = new Uint32Array(MASK_WORDS);
const SCRATCH_TMP_STOP0 = new Uint32Array(MASK_WORDS);
const SCRATCH_TMP_STOP1 = new Uint32Array(MASK_WORDS);
const SCRATCH_TMP_STOP2 = new Uint32Array(MASK_WORDS);
const tmpCrownProbs = new Float32Array(13);
const tmpVnProbs = new Float32Array(4);
const tmpPolLogits = new Float32Array(64);

function createBlankSimState() {
  const players = new Array(4);
  for (let i = 0; i < 4; i++) {
    players[i] = {
      index: i, pos: [0, 0], heart: 3,
      res: { squirrel: 0, wood: 0, iron: 0, powder: 0, crystal: 0 },
      weapons: [], tools: [], alive: true
    };
  }
  return { players, current: 0, round: 1, winner: null };
}

function copyStateInto(dst, src) {
  for (let i = 0; i < 4; i++) {
    const sp = src.players[i], dp = dst.players[i];
    dp.pos[0] = sp.pos[0]; dp.pos[1] = sp.pos[1];
    dp.heart = sp.heart; dp.alive = sp.alive;
    dp.res.squirrel = sp.res.squirrel; dp.res.wood = sp.res.wood;
    dp.res.iron = sp.res.iron; dp.res.powder = sp.res.powder; dp.res.crystal = sp.res.crystal;
    const wl = sp.weapons.length; dp.weapons.length = wl;
    for (let j = 0; j < wl; j++) dp.weapons[j] = sp.weapons[j];
    const tl = sp.tools.length; dp.tools.length = tl;
    for (let j = 0; j < tl; j++) dp.tools[j] = sp.tools[j];
  }
  dst.current = src.current; dst.round = src.round;
  dst.winner = src.winner !== undefined ? src.winner : null;
  return dst;
}

function cloneStateFast(src) {
  return copyStateInto(createBlankSimState(), src);
}

const SIM_POOL = Array.from({ length: 14 }, createBlankSimState);

function masksIntersect(bufA, offA, bufB, offB) {
  return (
    (bufA[offA] & bufB[offB]) | (bufA[offA + 1] & bufB[offB + 1]) |
    (bufA[offA + 2] & bufB[offB + 2]) | (bufA[offA + 3] & bufB[offB + 3]) |
    (bufA[offA + 4] & bufB[offB + 4]) | (bufA[offA + 5] & bufB[offB + 5])
  ) !== 0;
}

function fillReachMasks(outBuf, cellIdx, ropeCount, hasShoe) {
  const rc = ropeCount > 2 ? 2 : ropeCount;
  const base = (cellIdx * 3 + rc) * 10;
  for (let r = 1; r <= 6; r++) {
    const o = (r - 1) * MASK_WORDS;
    const s1 = (base + r) * MASK_WORDS;
    if (!hasShoe) {
      outBuf[o] = STOP_MASK[s1]; outBuf[o + 1] = STOP_MASK[s1 + 1];
      outBuf[o + 2] = STOP_MASK[s1 + 2]; outBuf[o + 3] = STOP_MASK[s1 + 3];
      outBuf[o + 4] = STOP_MASK[s1 + 4]; outBuf[o + 5] = STOP_MASK[s1 + 5];
    } else {
      const s2 = (base + r + 3) * MASK_WORDS;
      outBuf[o] = STOP_MASK[s1] | STOP_MASK[s2]; outBuf[o + 1] = STOP_MASK[s1 + 1] | STOP_MASK[s2 + 1];
      outBuf[o + 2] = STOP_MASK[s1 + 2] | STOP_MASK[s2 + 2]; outBuf[o + 3] = STOP_MASK[s1 + 3] | STOP_MASK[s2 + 3];
      outBuf[o + 4] = STOP_MASK[s1 + 4] | STOP_MASK[s2 + 4]; outBuf[o + 5] = STOP_MASK[s1 + 5] | STOP_MASK[s2 + 5];
    }
  }
}

function fastEnumerateStops(player, roll) {
  const sx = player.pos[0], sy = player.pos[1], startIdx = sy * C + sx;
  let hasShoe = 0, ropeCount = 0;
  const tools = player.tools;
  for (let i = 0; i < tools.length; i++) {
    if (tools[i] === '靴') hasShoe = 1;
    else if (tools[i] === 'ロープ') ropeCount++;
  }
  const rcMax = ropeCount > 2 ? 2 : ropeCount;
  const results = [];
  const base0 = (startIdx * 3) * 10;
  const off0_0 = (base0 + roll) * MASK_WORDS;
  for (let w = 0; w < MASK_WORDS; w++) {
    const m0 = STOP_MASK[off0_0 + w]; SCRATCH_TMP_STOP0[w] = m0;
    let bits = m0;
    while (bits !== 0) {
      const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb));
      const x = cell % C, y = (cell / C) | 0;
      results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
      bits ^= lsb;
    }
  }
  if (rcMax >= 1) {
    const off0_1 = (base0 + 10 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m1 = STOP_MASK[off0_1 + w]; SCRATCH_TMP_STOP1[w] = m1;
      let bits = m1 & ~SCRATCH_TMP_STOP0[w];
      while (bits !== 0) {
        const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb));
        const x = cell % C, y = (cell / C) | 0;
        results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
        bits ^= lsb;
      }
    }
  }
  if (rcMax >= 2) {
    const off0_2 = (base0 + 20 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m2 = STOP_MASK[off0_2 + w]; SCRATCH_TMP_STOP2[w] = m2;
      let bits = m2 & ~SCRATCH_TMP_STOP1[w];
      while (bits !== 0) {
        const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb));
        const x = cell % C, y = (cell / C) | 0;
        results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
        bits ^= lsb;
      }
    }
  }
  if (hasShoe) {
    const mv1 = roll + 3, off1_0 = (base0 + mv1) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m0 = STOP_MASK[off1_0 + w];
      let bits = m0 & ~SCRATCH_TMP_STOP0[w];
      while (bits !== 0) {
        const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb));
        const x = cell % C, y = (cell / C) | 0;
        results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
        bits ^= lsb;
      }
      SCRATCH_TMP_STOP0[w] |= m0;
    }
    if (rcMax >= 1) {
      const off1_1 = (base0 + 10 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) {
        const m1 = STOP_MASK[off1_1 + w];
        let bits = m1 & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w];
        while (bits !== 0) {
          const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb));
          const x = cell % C, y = (cell / C) | 0;
          results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
          bits ^= lsb;
        }
        SCRATCH_TMP_STOP1[w] |= m1;
      }
    }
    if (rcMax >= 2) {
      const off1_2 = (base0 + 20 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) {
        const m2 = STOP_MASK[off1_2 + w];
        let bits = m2 & ~SCRATCH_TMP_STOP2[w] & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w];
        while (bits !== 0) {
          const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb));
          const x = cell % C, y = (cell / C) | 0;
          results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
          bits ^= lsb;
        }
      }
    }
  }
  return results;
}

// =========================================================================
// ValueNet 統一インターフェース (v9 Bundle / v8.2 単体 両対応)
// =========================================================================
function isV9Bundle(net) {
  return !!(net && net.duel && net.multi);
}

function predictWinProbsAny(net, simState, outProbs) {
  if (isV9Bundle(net)) return VN9.predictWinProbs(net, simState, outProbs);
  return VN81.predictWinProbs(net, simState, outProbs);
}

// =========================================================================
// 静的評価・脅威評価・クラフト（v8.4 高速ビットマスクエンジン継承）
// =========================================================================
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
      for (let j = 0; j < i; j++) if (items[j] === name) { sum -= w.duplicateWeaponPenalty; break; }
    }
  } else {
    let hasRope = false, hasShoe = false;
    for (let i = 0; i < n; i++) {
      const name = items[i]; sum += baseItemValue(name, w);
      if (name === 'ロープ') hasRope = true; else if (name === '靴') hasShoe = true;
    }
    if (hasRope) sum += w.bonusFirstRope;
    if (hasShoe) sum += w.bonusFirstShoe;
  }
  return sum;
}

function pickBestDiscardIndexStatic(bag, kind, protectedName, w) {
  let protCount = 0;
  if (protectedName) for (let i = 0; i < bag.length; i++) if (bag[i] === protectedName) protCount++;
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
    const nextBag = bag.slice(); nextBag.push(newName);
    return { gain: bagValue(nextBag, kind, w) - beforeVal, nextBag, discarded: null };
  }
  let protCount = 0;
  if (protectedName) for (let i = 0; i < bag.length; i++) if (bag[i] === protectedName) protCount++;
  let bestGain = -1e18, bestIdx = -1, bestBag = null;
  for (let i = 0; i < bag.length; i++) {
    if (bag[i] === newName) continue;
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    const cand = bag.slice(); cand[i] = newName;
    const g = bagValue(cand, kind, w) - beforeVal;
    if (g > bestGain) { bestGain = g; bestIdx = i; bestBag = cand; }
  }
  if (bestIdx < 0) return { gain: -1e18, nextBag: bag, discarded: null };
  return { gain: bestGain, nextBag: bestBag, discarded: bag[bestIdx] };
}

function mergedBagUpgradeGain(baseBag, lootBag, kind, cap, w) {
  if (!lootBag || lootBag.length === 0) return 0;
  const beforeVal = bagValue(baseBag, kind, w);
  const merged = baseBag.concat(lootBag);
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
    for (const ck in r.cost) { const diff = r.cost[ck] - res[ck]; if (diff > 0) missing += diff; }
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
    case 'crystal': return 1.85; case 'iron': return 1.35; case 'powder': return 1.25;
    case 'wood': return 0.92; case 'squirrel': return 0.90; default: return 1.0;
  }
}

function expectedSquareGainFast(player, cell, ctx, w) {
  const tid = CELL_TYPE_ID[cell];
  if (tid === 2) {
    const ovW = player.res.wood > 6 ? player.res.wood - 6 : 0;
    const ovS = player.res.squirrel > 6 ? player.res.squirrel - 6 : 0;
    return w.forestGainMult * (ctx.resEV[1] + ctx.resEV[0]) * 0.5 - (ovW + ovS) * 0.5 * w.overflowPenalty;
  }
  if (tid === 3) {
    const rIdx = MOUNTAIN_RES_IDX[cell], amt = player.res[R[rIdx]], ov = amt > 6 ? amt - 6 : 0;
    return w.mountainGainMult * ctx.resEV[rIdx] - ov * w.overflowPenalty;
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
  const res = { squirrel: initRes.squirrel, wood: initRes.wood, iron: initRes.iron, powder: initRes.powder, crystal: initRes.crystal };
  let weapons = initWeapons.slice(), tools = initTools.slice();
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
    if (r.kind === 'weapon') { weapons = bestRes.nextBag; if (bestRes.discarded) discardWeapons.push(bestRes.discarded); }
    else { tools = bestRes.nextBag; if (bestRes.discarded) discardTools.push(bestRes.discarded); }
    made.push(bestChoice); netScore += bestNet; spentResVal += bestCost;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}

function craftWithSeedItem(initRes, initWeapons, initTools, seedName, w, protectSeed = false) {
  const r = RECIPES[seedName];
  if (!r || !canAfford(initRes, r.cost)) return null;
  const isW = r.kind === 'weapon';
  const add1 = evalAddOrReplace(isW ? initWeapons : initTools, seedName, r.kind, isW ? 3 : 2, null, w);
  if (add1.gain <= -1e17) return null;
  const res1 = { squirrel: initRes.squirrel, wood: initRes.wood, iron: initRes.iron, powder: initRes.powder, crystal: initRes.crystal };
  const cost1 = recipeResourceCost(r.cost, res1, w);
  for (const ck in r.cost) res1[ck] -= r.cost[ck];
  const net1 = add1.gain - cost1;
  const w1 = isW ? add1.nextBag : initWeapons.slice();
  const t1 = isW ? initTools.slice() : add1.nextBag;
  const rest = greedyCraftFrom(res1, w1, t1, w, (isW && protectSeed) ? seedName : null);
  return {
    res: rest.res, weapons: rest.weapons, tools: rest.tools,
    made: [seedName, ...rest.made],
    discardWeapons: (isW && add1.discarded) ? [add1.discarded, ...rest.discardWeapons] : rest.discardWeapons,
    discardTools: (!isW && add1.discarded) ? [add1.discarded, ...rest.discardTools] : rest.discardTools,
    netScore: net1 + rest.netScore, spentResVal: cost1 + rest.spentResVal
  };
}

function craftCrownDump(initRes, initWeapons, initTools, w) {
  const res = { squirrel: initRes.squirrel, wood: initRes.wood, iron: initRes.iron, powder: initRes.powder, crystal: initRes.crystal };
  let weapons = initWeapons.slice(), tools = initTools.slice();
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
    if (r.kind === 'weapon') { weapons = bestRes.nextBag; if (bestRes.discarded) discardWeapons.push(bestRes.discarded); }
    else { tools = bestRes.nextBag; if (bestRes.discarded) discardTools.push(bestRes.discarded); }
    made.push(bestChoice); netScore += bestNet; spentResVal += bestCost;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}

function weaponsToRangeBits(weapons) {
  let b1 = 0, b2 = 0;
  for (let i = 0; i < weapons.length; i++) {
    const m = WEAPON_META[weapons[i]]; if (!m) continue;
    const bit = 1 << m.rid; b1 |= bit; if (m.dmg >= 2) b2 |= bit;
  }
  return b1 | (b2 << 6);
}

function buildWeaponRangeList(weapons) {
  const bestByRange = new Int8Array(6);
  for (let i = 0; i < weapons.length; i++) { const m = WEAPON_META[weapons[i]]; if (m && m.dmg > bestByRange[m.rid]) bestByRange[m.rid] = m.dmg; }
  const list = [];
  for (let rid = 0; rid < 6; rid++) if (bestByRange[rid] > 0) list.push({ rid, dmg: bestByRange[rid] });
  list.sort((a, b) => b.dmg - a.dmg);
  return list;
}

function buildCraftableWeaponRangeList(enemy, heldByRange) {
  const bestByRange = new Int8Array(6);
  for (let i = 0; i < WEAPON_RECIPES.length; i++) {
    const m = WEAPON_META[WEAPON_RECIPES[i]];
    if (!canAfford(enemy.res, m.cost)) continue;
    if (m.dmg > heldByRange[m.rid] && m.dmg > bestByRange[m.rid]) bestByRange[m.rid] = m.dmg;
  }
  const list = [];
  for (let rid = 0; rid < 6; rid++) if (bestByRange[rid] > 0) list.push({ rid, dmg: bestByRange[rid] });
  list.sort((a, b) => b.dmg - a.dmg);
  return list;
}

function buildThreatMaskFromReach(reachBuf, rOff, rangeBits, outMask, outOff) {
  outMask[outOff] = 0; outMask[outOff + 1] = 0; outMask[outOff + 2] = 0;
  outMask[outOff + 3] = 0; outMask[outOff + 4] = 0; outMask[outOff + 5] = 0;
  if (rangeBits === 0) return;
  for (let w = 0; w < MASK_WORDS; w++) {
    let bits = reachBuf[rOff + w];
    while (bits !== 0) {
      const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb));
      if (cell < CELL_COUNT) {
        let rb = rangeBits;
        while (rb !== 0) {
          const rlsb = rb & -rb, rid = 31 - Math.clz32(rlsb), vOff = (rid * CELL_COUNT + cell) * MASK_WORDS;
          outMask[outOff] |= VICTIMS_MASK[vOff]; outMask[outOff + 1] |= VICTIMS_MASK[vOff + 1];
          outMask[outOff + 2] |= VICTIMS_MASK[vOff + 2]; outMask[outOff + 3] |= VICTIMS_MASK[vOff + 3];
          outMask[outOff + 4] |= VICTIMS_MASK[vOff + 4]; outMask[outOff + 5] |= VICTIMS_MASK[vOff + 5];
          rb ^= rlsb;
        }
      }
      bits ^= lsb;
    }
  }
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
      const kCell = knockPos[1] * C + knockPos[0], erc = ec.ropes > 2 ? 2 : ec.ropes;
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
  let aliveCount = 0, minEnemyCenterDist = 99, enemiesLeftThisRound = 0, crownTieCount = 0;
  for (let i = 0; i < 4; i++) {
    const q = state.players[i]; if (!q.alive) continue;
    aliveCount++;
    if (i !== playerIndex) {
      const dc = CENTER_DIST[q.pos[1] * C + q.pos[0]];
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
  const resEV = new Float32Array(5);
  let topNeedRes = null, topNeedVal = 0;
  for (let i = 0; i < 5; i++) {
    const k = R[i], ev = expectedResourceValue(me.res, k, w);
    resEV[i] = ev;
    if (me.res[k] < 8 && ev > topNeedVal) { topNeedVal = ev; topNeedRes = k; }
  }
  const myCrownGain = calcMyCrownGain(me.res, state, playerIndex, w);
  const myCrownLossRisk = calcMyCrownLossRisk(me.res, state, playerIndex);
  const crownSwingValue = cp.crownBaseValue + myCrownGain * cp.crownGainScale + myCrownLossRisk * cp.crownDefenseScale;
  const myHeldBits = weaponsToRangeBits(me.weapons), myHeldR1 = myHeldBits & 63;
  SCRATCH_MY_HIT_MASK.fill(0);
  if (++baseThreatStamp >= 0x7ffffff0) { SCRATCH_BASE_THREAT_STAMP.fill(0); baseThreatStamp = 1; }
  const threatCacheStamp = baseThreatStamp;

  const enemies = [];
  for (let i = 0; i < 4; i++) {
    if (i === playerIndex) continue;
    const e = state.players[i]; if (!e.alive) continue;
    const eCell = e.pos[1] * C + e.pos[0];
    let ropes = 0, hasShoe = 0;
    for (let ti = 0; ti < e.tools.length; ti++) { if (e.tools[ti] === 'ロープ') ropes++; else if (e.tools[ti] === '靴') hasShoe = 1; }
    const reachBuf = SCRATCH_REACH[i]; fillReachMasks(reachBuf, eCell, ropes, hasShoe);
    const heldRanges = buildWeaponRangeList(e.weapons), heldByRange = new Int8Array(6);
    let hBits1 = 0, hBits2 = 0;
    for (let hi = 0; hi < heldRanges.length; hi++) { const hr = heldRanges[hi]; heldByRange[hr.rid] = hr.dmg; if (hr.dmg >= 2) hBits2 |= (1 << hr.rid); else hBits1 |= (1 << hr.rid); }
    const craftRanges = buildCraftableWeaponRangeList(e, heldByRange);
    let cBits1 = 0, cBits2 = 0;
    for (let ci = 0; ci < craftRanges.length; ci++) { const cr = craftRanges[ci]; if (cr.dmg >= 2) cBits2 |= (1 << cr.rid); else cBits1 |= (1 << cr.rid); }
    const vReachBuf = SCRATCH_VREACH[i], dmg2Buf = SCRATCH_E_DMG2[i], dmg1Buf = SCRATCH_E_DMG1[i], cDmg2Buf = SCRATCH_E_CDMG2[i], cDmg1Buf = SCRATCH_E_CDMG1[i];
    const hasCraft = craftRanges.length > 0, hasHeld = heldRanges.length > 0;
    if (hasHeld || hasCraft) {
      for (let r = 0; r < 6; r++) {
        const o = r * MASK_WORDS;
        if (hasHeld) { buildThreatMaskFromReach(reachBuf, o, hBits2, dmg2Buf, o); buildThreatMaskFromReach(reachBuf, o, hBits1, dmg1Buf, o); }
        if (hasCraft) {
          let anyV = 0;
          for (let k = 0; k < MASK_WORDS; k++) { const v = reachBuf[o + k] & VILLAGE_MASK[k]; vReachBuf[o + k] = v; anyV |= v; }
          if (anyV !== 0) { buildThreatMaskFromReach(vReachBuf, o, cBits2, cDmg2Buf, o); buildThreatMaskFromReach(vReachBuf, o, cBits1, cDmg1Buf, o); }
          else { for (let k = 0; k < 6; k++) { cDmg2Buf[o + k] = 0; cDmg1Buf[o + k] = 0; } }
        }
      }
    }
    const st2 = SCRATCH_E_STATIC2[i], st1 = SCRATCH_E_STATIC1[i]; st2.fill(0); st1.fill(0);
    if (hBits2 !== 0) { let rb = hBits2; while (rb !== 0) { const lsb = rb & -rb, rid = 31 - Math.clz32(lsb), vOff = (rid * CELL_COUNT + eCell) * MASK_WORDS; for (let k = 0; k < 6; k++) st2[k] |= VICTIMS_MASK[vOff + k]; rb ^= lsb; } }
    if (hBits1 !== 0) { let rb = hBits1; while (rb !== 0) { const lsb = rb & -rb, rid = 31 - Math.clz32(lsb), vOff = (rid * CELL_COUNT + eCell) * MASK_WORDS; for (let k = 0; k < 6; k++) st1[k] |= VICTIMS_MASK[vOff + k]; rb ^= lsb; } }
    if (myHeldR1 !== 0) { let rb = myHeldR1; while (rb !== 0) { const lsb = rb & -rb, rid = 31 - Math.clz32(lsb), aOff = (rid * CELL_COUNT + eCell) * MASK_WORDS; for (let k = 0; k < 6; k++) SCRATCH_MY_HIT_MASK[k] |= ATTACKERS_MASK[aOff + k]; rb ^= lsb; } }
    let wSum = 0; for (let wi = 0; wi < e.weapons.length; wi++) wSum += baseItemValue(e.weapons[wi], w);
    const resTotal = e.res.squirrel + e.res.wood + e.res.iron + e.res.powder + e.res.crystal;
    const threatScore = e.heart * 2.0 + wSum * 0.5 + resTotal * 0.25 + (CENTER_DIST[eCell] === minEnemyCenterDist ? 1.5 : 0);
    const alreadyMoved = (i < playerIndex), erc = ropes > 2 ? 2 : ropes;
    const nextDist = hasShoe ? (AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc] * 0.55 + AVG_NEXT_CENTER_DIST_SHOE[eCell * 3 + erc] * 0.45) : AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc];
    const r4ExpectedR5Dist = alreadyMoved ? nextDist : Math.max(0.5, nextDist - 1.8);
    enemies.push({
      index: i, player: e, cell: eCell, ropes, hasShoe, reachBuf, heldRanges, craftRanges, hasHeld, hasCraft,
      dmg2Buf, dmg1Buf, cDmg2Buf, cDmg1Buf, st2, st1,
      turnsUntil: turnsUntil[i], turnMult: Math.pow(w.threatTurnDecay, turnsUntil[i] - 1),
      threatScore, resTotal, alreadyMoved, r4ExpectedR5Dist
    });
  }
  const r5CrownProbs = new Float32Array(13);
  if ((5 - (state.round % 5)) === 5) fillR5CrownWinProbs(enemies, 0, -1, null, cp, r5CrownProbs);
  return {
    aliveCount, minEnemyCenterDist, crownTieCount, enemiesLeftThisRound,
    myCrownGain, myCrownLossRisk, crownSwingValue, r5CrownProbs,
    enemies, topNeedRes, topNeedVal, resEV, myHeldBits, myHitMask: SCRATCH_MY_HIT_MASK, threatCacheStamp
  };
}

function hammerLandingPos(attPos, targetPos, overrideDir = null) {
  let sx, sy;
  if (overrideDir) { sx = overrideDir.dx; sy = overrideDir.dy; }
  else { const dx = targetPos[0] - attPos[0], dy = targetPos[1] - attPos[1]; sx = dx > 0 ? 1 : dx < 0 ? -1 : 0; sy = dy > 0 ? 1 : dy < 0 ? -1 : 0; }
  if (sx === 0 && sy === 0) return [targetPos[0], targetPos[1]];
  return hammerKnockDest(targetPos, sx, sy);
}

function smartHammerDirSim(simState, target) {
  let best = CARDINAL_DIRS[0], bestScore = -1e9;
  for (let i = 0; i < 4; i++) {
    const d = CARDINAL_DIRS[i], [x, y] = hammerKnockDest(target.pos, d.dx, d.dy);
    let nearest = 99;
    for (let j = 0; j < 4; j++) { const p = simState.players[j]; if (p.alive && p !== target) { const md = Math.abs(p.pos[0] - x) + Math.abs(p.pos[1] - y); if (md < nearest) nearest = md; } }
    const score = nearest * 2 + Math.abs(x - 6) + Math.abs(y - 6);
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

function computePoachProb(ctx, targetIdx, targetCell) {
  const tWord = targetCell >>> 5, tBit = 1 << (targetCell & 31);
  let maxProb = 0;
  for (let i = 0; i < ctx.enemies.length; i++) {
    const other = ctx.enemies[i];
    if (other.index === targetIdx || !other.hasHeld) continue;
    let hits = 0;
    const d2 = other.dmg2Buf, d1 = other.dmg1Buf;
    for (let r = 0; r < 6; r++) { const idx = r * MASK_WORDS + tWord; if (((d2[idx] | d1[idx]) & tBit) !== 0) hits++; }
    const prob = (hits / 6) * other.turnMult;
    if (prob > maxProb) maxProb = prob;
  }
  return maxProb;
}

function scoreSingleTargetHit(meRes, remWeaponsAfterUse, curTools, targetCtx, meta, isDuel, isCrownSoon, attPos, ctx, w, overrideDir = null) {
  const t = targetCtx.player, kill = t.heart <= meta.dmg, leaveOne = !kill && (t.heart - meta.dmg === 1);
  const aggro = isDuel ? w.duelAggroMult : 1.0;
  let s = meta.dmg * w.atkDmgWeight;
  if (kill) {
    s += w.atkKillBonus;
    for (let ri = 0; ri < 5; ri++) {
      const k = R[ri], gain = Math.min(8 - meRes[k], t.res[k]);
      if (gain > 0) s += gain * Math.max(0.5, expectedResourceValue(meRes, k, w) * 0.4) * w.atkLootResWeight;
    }
    s += (mergedBagUpgradeGain(remWeaponsAfterUse, t.weapons, 'weapon', 3, w) + mergedBagUpgradeGain(curTools, t.tools, 'tool', 2, w) * 0.8) * w.atkLootWeaponWeight;
  } else if (leaveOne) {
    if (isDuel) s += w.atkDuelLeaveOneBonus;
    else s -= computePoachProb(ctx, targetCtx.index, targetCtx.cell) * w.atkPoachRiskPenalty * (1 + targetCtx.resTotal * 0.08);
  }
  s += targetCtx.threatScore * w.atkTargetThreatWeight * (kill ? 1.4 : 0.45 * meta.dmg);
  let knockPos = null;
  if (meta.knock && !kill) {
    knockPos = hammerLandingPos(attPos, t.pos, overrideDir);
    const centerPush = manhattan(knockPos, CENTER) - manhattan(t.pos, CENTER);
    const selfPush = manhattan(knockPos, attPos) - manhattan(t.pos, attPos);
    const crownMult = isCrownSoon ? 2.8 : 1.0;
    if (centerPush > 0) s += centerPush * w.hammerKnockCenterWeight * crownMult;
    if (selfPush > 0) s += selfPush * w.hammerKnockSelfDistWeight;
  }
  return { score: s * aggro, kill, knockPos };
}

function bestAttackAtFast(pos, posCell, curRes, weapons, tools, ctx, isCrownSoon, w, useHeldMask) {
  if (weapons.length === 0) return null;
  if (useHeldMask && (ctx.myHitMask[posCell >>> 5] & (1 << (posCell & 31))) === 0) return null;
  let best = null; const isDuel = ctx.aliveCount === 2; let seenMask = 0;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi], meta = WEAPON_META[wName]; if (!meta) continue;
    const wBit = 1 << (meta.rid + (meta.knock ? 6 : 0)); if (seenMask & wBit) continue; seenMask |= wBit;
    const wCost = baseItemValue(wName, w) * w.atkWeaponCostWeight;
    let remWeapons = null;
    const getRem = () => { if (remWeapons) return remWeapons; remWeapons = []; for (let j = 0; j < weapons.length; j++) if (j !== wi) remWeapons.push(weapons[j]); return remWeapons; };
    if (meta.isBomb) {
      for (let di = 0; di < 4; di++) {
        const d = CARDINAL_DIRS[di], cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3;
        if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hitCount = 0, score = -wCost, firstTarget = -1, killedMask = 0;
        for (let ei = 0; ei < ctx.enemies.length; ei++) {
          const ec = ctx.enemies[ei], t = ec.player;
          if (Math.abs(t.pos[0] - cx) + Math.abs(t.pos[1] - cy) <= 1) {
            hitCount++; if (firstTarget === -1) firstTarget = ec.index;
            const res = scoreSingleTargetHit(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, w, null);
            score += res.score; if (res.kill) killedMask |= (1 << ec.index);
          }
        }
        if (hitCount > 0 && score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: firstTarget, dir: d, score, killedMask, knockEnemyIdx: -1, knockPos: null };
      }
    } else {
      for (let ei = 0; ei < ctx.enemies.length; ei++) {
        const ec = ctx.enemies[ei]; if (!canHitCellFast(posCell, ec.cell, meta.rid)) continue;
        const sameCellHammer = meta.knock && posCell === ec.cell && ec.player.heart > meta.dmg;
        if (sameCellHammer) {
          for (let di = 0; di < 4; di++) {
            const d = CARDINAL_DIRS[di], res = scoreSingleTargetHit(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, w, d), score = res.score - wCost;
            if (score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: d, score, killedMask: 0, knockEnemyIdx: ec.index, knockPos: res.knockPos };
          }
        } else {
          const res = scoreSingleTargetHit(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, w, null), score = res.score - wCost;
          if (score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: (meta.knock && posCell === ec.cell) ? CARDINAL_DIRS[0] : null, score, killedMask: res.kill ? (1 << ec.index) : 0, knockEnemyIdx: res.knockPos ? ec.index : -1, knockPos: res.knockPos };
        }
      }
    }
  }
  return best;
}

function enumerateAttacksAt(pos, posCell, curRes, weapons, tools, ctx, isCrownSoon, w) {
  const list = []; if (weapons.length === 0) return list;
  const isDuel = ctx.aliveCount === 2; let seenMask = 0;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi], meta = WEAPON_META[wName]; if (!meta) continue;
    const wBit = 1 << (meta.rid + (meta.knock ? 6 : 0)); if (seenMask & wBit) continue; seenMask |= wBit;
    const wCost = baseItemValue(wName, w) * w.atkWeaponCostWeight;
    const remWeapons = []; for (let j = 0; j < weapons.length; j++) if (j !== wi) remWeapons.push(weapons[j]);
    if (meta.isBomb) {
      for (let di = 0; di < 4; di++) {
        const d = CARDINAL_DIRS[di], cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3;
        if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hitCount = 0, score = -wCost, firstTarget = -1, killedMask = 0;
        for (let ei = 0; ei < ctx.enemies.length; ei++) {
          const ec = ctx.enemies[ei], t = ec.player;
          if (Math.abs(t.pos[0] - cx) + Math.abs(t.pos[1] - cy) <= 1) {
            hitCount++; if (firstTarget === -1) firstTarget = ec.index;
            const res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, w, null);
            score += res.score; if (res.kill) killedMask |= (1 << ec.index);
          }
        }
        if (hitCount > 0) list.push({ weapon: wName, weaponIndex: wi, targetIndex: firstTarget, dir: d, score, killedMask, knockEnemyIdx: -1, knockPos: null });
      }
    } else {
      for (let ei = 0; ei < ctx.enemies.length; ei++) {
        const ec = ctx.enemies[ei]; if (!canHitCellFast(posCell, ec.cell, meta.rid)) continue;
        const sameCellHammer = meta.knock && posCell === ec.cell && ec.player.heart > meta.dmg;
        if (sameCellHammer) {
          const seenDest = new Set();
          for (let di = 0; di < 4; di++) {
            const d = CARDINAL_DIRS[di], res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, w, d);
            const destKey = res.knockPos[0] * 16 + res.knockPos[1];
            if (seenDest.has(destKey)) continue; seenDest.add(destKey);
            list.push({ weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: d, score: res.score - wCost, killedMask: 0, knockEnemyIdx: ec.index, knockPos: res.knockPos });
          }
        } else {
          const res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, w, null);
          list.push({ weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: (meta.knock && posCell === ec.cell) ? CARDINAL_DIRS[0] : null, score: res.score - wCost, killedMask: res.kill ? (1 << ec.index) : 0, knockEnemyIdx: res.knockPos ? ec.index : -1, knockPos: res.knockPos });
        }
      }
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

function evaluateThreatFast(meHeart, pos, posCell, ctx, attack, w) {
  const killedMask = attack ? attack.killedMask : 0;
  const knockIdx = attack ? attack.knockEnemyIdx : -1;
  const knockPos = attack ? attack.knockPos : null;
  if (killedMask === 0 && knockIdx < 0 && SCRATCH_BASE_THREAT_STAMP[posCell] === ctx.threatCacheStamp) return SCRATCH_BASE_THREAT[posCell];
  const caution = ctx.aliveCount >= 3 ? w.multiplayerCautionMult : 1.0;
  const pWord = posCell >>> 5, pBit = 1 << (posCell & 31), disc = w.enemyCraftThreatDiscount;
  let penalty = 0, totalWeightedExpDmg = 0;
  for (let ei = 0; ei < ctx.enemies.length; ei++) {
    const ec = ctx.enemies[ei]; if (killedMask & (1 << ec.index)) continue;
    const isKnocked = (ec.index === knockIdx && knockPos);
    const ePos = isKnocked ? knockPos : ec.player.pos;
    let expDmg = 0, lethalProb = 0;
    if (isKnocked) {
      if (ec.hasHeld) {
        const kCell = ePos[1] * C + ePos[0], rc = ec.ropes > 2 ? 2 : ec.ropes, base = (kCell * 3 + rc) * 10, hr = ec.heldRanges;
        for (let r = 1; r <= 6; r++) {
          let maxD = 0; const s1 = (base + r) * MASK_WORDS, s2 = ec.hasShoe ? (base + r + 3) * MASK_WORDS : -1;
          for (let hi = 0; hi < hr.length; hi++) { if (hr[hi].dmg <= maxD) break; const aOff = (hr[hi].rid * CELL_COUNT + posCell) * MASK_WORDS; if (masksIntersect(STOP_MASK, s1, ATTACKERS_MASK, aOff) || (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) maxD = hr[hi].dmg; }
          if (maxD > 0) { expDmg += maxD; if (maxD >= meHeart) lethalProb += 1.0; }
        }
        expDmg /= 6; lethalProb /= 6;
      }
      let maxStatic = 0; const kCell = ePos[1] * C + ePos[0], hr = ec.heldRanges;
      for (let hi = 0; hi < hr.length; hi++) { if (hr[hi].dmg <= maxStatic) break; if (canHitCellFast(kCell, posCell, hr[hi].rid)) maxStatic = hr[hi].dmg; }
      if (maxStatic > 0) penalty += maxStatic * w.enemyStaticDmgPenalty * ec.turnMult;
    } else {
      if (ec.hasHeld || ec.hasCraft) {
        const d2 = ec.dmg2Buf, d1 = ec.dmg1Buf, cd2 = ec.cDmg2Buf, cd1 = ec.cDmg1Buf;
        for (let r = 0; r < 6; r++) {
          const idx = r * MASK_WORDS + pWord; let maxD = 0;
          if (ec.hasHeld) { if ((d2[idx] & pBit) !== 0) maxD = 2; else if ((d1[idx] & pBit) !== 0) maxD = 1; }
          let rollDmg = maxD, rollLethal = maxD >= meHeart ? 1.0 : 0.0;
          if (ec.hasCraft) {
            let cD = 0; if ((cd2[idx] & pBit) !== 0) cD = 2; else if ((cd1[idx] & pBit) !== 0) cD = 1;
            if (cD > maxD) { const eff = maxD + (cD - maxD) * disc; if (eff > rollDmg) rollDmg = eff; if (cD >= meHeart && rollLethal < disc) rollLethal = disc; }
          }
          if (rollDmg > 0) expDmg += rollDmg; if (rollLethal > 0) lethalProb += rollLethal;
        }
        expDmg /= 6; lethalProb /= 6;
      }
      let maxStatic = 0; if ((ec.st2[pWord] & pBit) !== 0) maxStatic = 2; else if ((ec.st1[pWord] & pBit) !== 0) maxStatic = 1;
      if (maxStatic > 0) penalty += maxStatic * w.enemyStaticDmgPenalty * ec.turnMult;
    }
    if (expDmg > 0 || lethalProb > 0) { penalty += (expDmg * w.enemyMoveDmgPenalty + lethalProb * w.enemyMoveLethalPenalty) * ec.turnMult; totalWeightedExpDmg += expDmg * ec.turnMult; }
    if (meHeart === 1) { const ed = Math.abs(pos[0] - ePos[0]) + Math.abs(pos[1] - ePos[1]); if (ed <= 3) penalty += Math.max(0, w.enemyNearHp1Penalty - ed * 0.8) * ec.turnMult; }
  }
  if (totalWeightedExpDmg >= meHeart * 0.75) penalty += (totalWeightedExpDmg - meHeart * 0.75) * w.enemyMoveLethalPenalty * 0.5;
  const out = penalty * caution;
  if (killedMask === 0 && knockIdx < 0) { SCRATCH_BASE_THREAT[posCell] = out; SCRATCH_BASE_THREAT_STAMP[posCell] = ctx.threatCacheStamp; }
  return out;
}

function evaluateNextTurnKillSetupFast(posCell, remWeapons, remTools, ctx, attack, w, precompBits = -1) {
  if (remWeapons.length === 0) return 0;
  const bits = precompBits >= 0 ? precompBits : weaponsToRangeBits(remWeapons);
  const r2Bits = bits >>> 6, r1OnlyBits = (bits & 63) & ~r2Bits;
  if (r2Bits === 0 && r1OnlyBits === 0) return 0;
  const killedMask = attack ? attack.killedMask : 0, knockIdx = attack ? attack.knockEnemyIdx : -1, knockPos = attack ? attack.knockPos : null;
  let ropes = 0, hasShoe = 0;
  for (let i = 0; i < remTools.length; i++) { if (remTools[i] === 'ロープ') ropes++; else if (remTools[i] === '靴') hasShoe = 1; }
  const rc = ropes > 2 ? 2 : ropes, baseStop = (posCell * 3 + rc) * 10;
  let bestEnemyVal = 0;
  for (let ei = 0; ei < ctx.enemies.length; ei++) {
    const ec = ctx.enemies[ei]; if (killedMask & (1 << ec.index)) continue;
    const eCell = (ec.index === knockIdx && knockPos) ? (knockPos[1] * C + knockPos[0]) : ec.cell, eHeart = ec.player.heart;
    let a2_0 = 0, a2_1 = 0, a2_2 = 0, a2_3 = 0, a2_4 = 0, a2_5 = 0;
    if (r2Bits !== 0) { let rb = r2Bits; while (rb !== 0) { const lsb = rb & -rb, rid = 31 - Math.clz32(lsb), off = (rid * CELL_COUNT + eCell) * MASK_WORDS; a2_0 |= ATTACKERS_MASK[off]; a2_1 |= ATTACKERS_MASK[off+1]; a2_2 |= ATTACKERS_MASK[off+2]; a2_3 |= ATTACKERS_MASK[off+3]; a2_4 |= ATTACKERS_MASK[off+4]; a2_5 |= ATTACKERS_MASK[off+5]; rb ^= lsb; } }
    let a1_0 = 0, a1_1 = 0, a1_2 = 0, a1_3 = 0, a1_4 = 0, a1_5 = 0;
    if (r1OnlyBits !== 0) { let rb = r1OnlyBits; while (rb !== 0) { const lsb = rb & -rb, rid = 31 - Math.clz32(lsb), off = (rid * CELL_COUNT + eCell) * MASK_WORDS; a1_0 |= ATTACKERS_MASK[off]; a1_1 |= ATTACKERS_MASK[off+1]; a1_2 |= ATTACKERS_MASK[off+2]; a1_3 |= ATTACKERS_MASK[off+3]; a1_4 |= ATTACKERS_MASK[off+4]; a1_5 |= ATTACKERS_MASK[off+5]; rb ^= lsb; } }
    const v2 = (2 >= eHeart) ? 1.5 : 1.3, v1 = (1 >= eHeart) ? 1.5 : 0.65;
    let probSum = 0;
    for (let r = 1; r <= 6; r++) {
      const s1 = (baseStop + r) * MASK_WORDS;
      let m0 = STOP_MASK[s1], m1 = STOP_MASK[s1+1], m2 = STOP_MASK[s1+2], m3 = STOP_MASK[s1+3], m4 = STOP_MASK[s1+4], m5 = STOP_MASK[s1+5];
      if (hasShoe) { const s2 = (baseStop + r + 3) * MASK_WORDS; m0 |= STOP_MASK[s2]; m1 |= STOP_MASK[s2+1]; m2 |= STOP_MASK[s2+2]; m3 |= STOP_MASK[s2+3]; m4 |= STOP_MASK[s2+4]; m5 |= STOP_MASK[s2+5]; }
      if (r2Bits !== 0 && ((m0 & a2_0) | (m1 & a2_1) | (m2 & a2_2) | (m3 & a2_3) | (m4 & a2_4) | (m5 & a2_5)) !== 0) probSum += v2;
      else if (r1OnlyBits !== 0 && ((m0 & a1_0) | (m1 & a1_1) | (m2 & a1_2) | (m3 & a1_3) | (m4 & a1_4) | (m5 & a1_5)) !== 0) probSum += v1;
    }
    const ev = probSum / 6; if (ev > bestEnemyVal) bestEnemyVal = ev;
  }
  return bestEnemyVal * w.nextTurnKillSetupWeight * (ctx.aliveCount === 2 ? w.duelAggroMult : 1.0);
}

function scorePlanComponents(state, playerIndex, node, ctx, readyCraftVal, crafted, attack, w, cp, isVariant = false, isUnchangedWeapons = false) {
  const player = state.players[playerIndex];
  const pos = [node.x, node.y], posCell = node.cell !== undefined ? node.cell : (node.y * C + node.x);
  const tid = CELL_TYPE_ID[posCell], isVillage = (tid === 4);
  const shoeUses = node.shoeUses !== undefined ? node.shoeUses : (node.shoe ? 1 : 0);
  const ropeUses = node.ropeUses !== undefined ? node.ropeUses : (node.rope ? 1 : 0);
  const tc = 5 - (state.round % 5), isRound5 = (tc === 5), isRound4 = (tc === 1), isRound3 = (tc === 2);

  let score = expectedSquareGainFast(player, posCell, ctx, w);
  if (isVillage) score += crafted.netScore + w.villageBase;
  if (attack) score += attack.score;
  const threat = evaluateThreatFast(player.heart, pos, posCell, ctx, attack, w);
  score -= threat;

  const dCenter = CENTER_DIST[posCell];
  const killedMask = attack ? attack.killedMask : 0, knockIdx = attack ? attack.knockEnemyIdx : -1, knockPos = attack ? attack.knockPos : null;
  let remRopes = 0, remShoe = 0;
  for (let i = 0; i < crafted.tools.length; i++) { if (crafted.tools[i] === 'ロープ') remRopes++; else if (crafted.tools[i] === '靴') remShoe = 1; }

  let crownWinProb = 0, crownScore = 0, shoeCostMult = 1.0;
  if (isRound5) {
    if (killedMask !== 0 || knockIdx >= 0) { fillR5CrownWinProbs(ctx.enemies, killedMask, knockIdx, knockPos, cp, tmpCrownProbs); crownWinProb = tmpCrownProbs[dCenter]; }
    else crownWinProb = ctx.r5CrownProbs[dCenter];
    let swingVal = ctx.crownSwingValue, postLossRisk = ctx.myCrownLossRisk;
    if (isVillage && crafted.made.length > 0) { postLossRisk = calcMyCrownLossRisk(crafted.res, state, playerIndex); swingVal = cp.crownBaseValue + ctx.myCrownGain * cp.crownGainScale + postLossRisk * cp.crownDefenseScale; }
    crownScore = crownWinProb * swingVal * cp.crownR5Scale;
    if (crownWinProb > 0.75) crownScore += Math.min(dCenter, 4) * cp.crownR5SafetyBonus;
    if (isVillage && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - postLossRisk) * cp.crownSpendDefenseMult;
    if (shoeUses > 0 && crownWinProb >= 0.55) shoeCostMult = Math.max(0.45, 1.0 - cp.crownShoeRelief * crownWinProb);
  } else if (isRound4) {
    crownWinProb = calcR4CrownProspect(posCell, remRopes, remShoe, ctx, killedMask, knockIdx, knockPos);
    let postLossRisk = ctx.myCrownLossRisk;
    if (isVillage && crafted.made.length > 0) postLossRisk = calcMyCrownLossRisk(crafted.res, state, playerIndex);
    crownScore = crownWinProb * ctx.crownSwingValue * cp.crownR4Scale + (14 - Math.min(14, DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14)) * 0.08;
    if (isVillage && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - postLossRisk) * cp.crownSpendDefenseMult * 0.55;
  } else if (isRound3) {
    const rcCost = DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14;
    crownScore = (14 - Math.min(14, rcCost)) * cp.crownR3Scale * Math.min(2.0, 0.5 + ctx.crownSwingValue / 14.0);
  } else {
    crownScore = (12 - dCenter) * w.crownNormalWeight;
  }
  score += crownScore;

  if (!isVillage && readyCraftVal > 0 && DIST_TO_VILLAGE[posCell] < 255) score += readyCraftVal * w.villageApproachWeight / (1 + DIST_TO_VILLAGE[posCell] * 0.45);
  if (ctx.topNeedRes && !isVillage && DIST_TO_RES[ctx.topNeedRes][posCell] < 255) score += ctx.topNeedVal * w.resApproachWeight / (1 + DIST_TO_RES[ctx.topNeedRes][posCell] * 0.5);

  let remWeapons = crafted.weapons, preBits = (isUnchangedWeapons && !attack) ? ctx.myHeldBits : -1;
  if (attack) { remWeapons = []; for (let i = 0; i < crafted.weapons.length; i++) if (i !== attack.weaponIndex) remWeapons.push(crafted.weapons[i]); }
  if (remWeapons.length > 0 && w.nextTurnKillSetupWeight > 0) score += evaluateNextTurnKillSetupFast(posCell, remWeapons, crafted.tools, ctx, attack, w, preBits);
  score += MOBILITY_SCORE[posCell] * w.mobilityWeight;
  score -= shoeUses * w.costShoe * shoeCostMult + ropeUses * w.costRope + (node.estimatedDistance || 0) * w.distPenalty;

  return {
    x: node.x, y: node.y, cell: posCell, shoe: shoeUses > 0, shoeUses, rope: ropeUses > 0, ropeUses,
    estimatedDistance: node.estimatedDistance, score, crownWinProb, crownScore, threat,
    craft: crafted.made, discardWeapons: crafted.discardWeapons, discardTools: crafted.discardTools,
    attack, _crafted: crafted, _isVariant: isVariant
  };
}

function chooseBestVillagePlan(pos, posCell, player, curTools, ctx, isCrownSoon, w) {
  const baseCraft = greedyCraftFrom(player.res, player.weapons, curTools, w, null);
  const baseAtk = bestAttackAtFast(pos, posCell, baseCraft.res, baseCraft.weapons, baseCraft.tools, ctx, isCrownSoon, w, false);
  const baseThreat = evaluateThreatFast(player.heart, pos, posCell, ctx, baseAtk, w);
  let bestPlan = { craft: baseCraft, attack: baseAtk, threat: baseThreat, comboScore: baseCraft.netScore + (baseAtk ? baseAtk.score : 0) - baseThreat };
  for (let i = 0; i < WEAPON_RECIPES.length; i++) {
    const name = WEAPON_RECIPES[i], meta = WEAPON_META[name];
    if (!canAfford(player.res, meta.cost)) continue;
    let canHitAny = false;
    for (let ei = 0; ei < ctx.enemies.length; ei++) if (canHitCellFast(posCell, ctx.enemies[ei].cell, meta.rid)) { canHitAny = true; break; }
    if (!canHitAny) continue;
    const craftObj = craftWithSeedItem(player.res, player.weapons, curTools, name, w, true);
    if (!craftObj) continue;
    const atk = bestAttackAtFast(pos, posCell, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, w, false);
    const threat = evaluateThreatFast(player.heart, pos, posCell, ctx, atk, w);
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

const EMPTY_MADE = [];
function evaluateBasePlan(state, playerIndex, node, ctx, readyCraftVal, w, cp) {
  const player = state.players[playerIndex];
  const pos = [node.x, node.y], posCell = node.cell !== undefined ? node.cell : (node.y * C + node.x);
  const isVillage = (CELL_TYPE_ID[posCell] === 4), curTools = getToolsAfterMove(player, node);
  const tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc === 1);
  if (isVillage) {
    const vp = chooseBestVillagePlan(pos, posCell, player, curTools, ctx, isCrownSoon, w);
    return scorePlanComponents(state, playerIndex, node, ctx, readyCraftVal, vp.craft, vp.attack, w, cp, false, false);
  }
  const crafted = { res: player.res, weapons: player.weapons, tools: curTools, made: EMPTY_MADE, discardWeapons: EMPTY_MADE, discardTools: EMPTY_MADE, netScore: 0, spentResVal: 0 };
  const attack = bestAttackAtFast(pos, posCell, player.res, player.weapons, curTools, ctx, isCrownSoon, w, true);
  return scorePlanComponents(state, playerIndex, node, ctx, readyCraftVal, crafted, attack, w, cp, false, true);
}

// =========================================================================
// シミュレーション & ValueNet 判断
// =========================================================================
function addResCapped(p, k, n) { const nv = p.res[k] + n; p.res[k] = nv > 8 ? 8 : nv; }

function staticCrownScore(state, winnerIndex, k, w, cp) {
  const winner = state.players[winnerIndex];
  let available = 0, leaderHeld = 0;
  for (let j = 0; j < 4; j++) {
    const p = state.players[j];
    if (j !== winnerIndex && p.alive) { available += p.res[k]; if (p.res[k] > leaderHeld) leaderHeld = p.res[k]; }
  }
  const capacity = 8 - winner.res[k], take = Math.min(capacity, available), waste = Math.max(0, available - capacity);
  const ev = expectedResourceValue(winner.res, k, w), sw = resourceStrategicWeight(k);
  return {
    available,
    score: take * cp.crownChoiceTakeBoost * sw * (0.7 + ev * 0.16) + available * w.crownDenialWeight * cp.crownChoiceDenialMult * sw + leaderHeld * 0.28 * w.crownDenialWeight * sw - waste * w.crownWastePenalty
  };
}

function chooseCrownStatic(state, winnerIndex, w, cp) {
  let bestK = R[0], bestScore = -1e18;
  for (let i = 0; i < 5; i++) { const k = R[i], s = staticCrownScore(state, winnerIndex, k, w, cp).score; if (s > bestScore) { bestScore = s; bestK = k; } }
  return bestK;
}

function chooseCrownValueNet(state, winnerIndex, w, cp, valueNet, cfg) {
  let firstAlive = -1;
  for (let i = 0; i < 4; i++) if (state.players[i].alive) { firstAlive = i; break; }
  if (firstAlive < 0) return R[0];
  const sim = SIM_POOL[10];
  let anyAvailable = false, bestK = R[0], bestVal = -1e18;
  for (let i = 0; i < 5; i++) {
    const k = R[i], stInfo = staticCrownScore(state, winnerIndex, k, w, cp);
    if (stInfo.available <= 0) continue;
    anyAvailable = true;
    copyStateInto(sim, state);
    const winP = sim.players[winnerIndex];
    let got = 0;
    for (let j = 0; j < 4; j++) if (j !== winnerIndex && sim.players[j].alive) { got += sim.players[j].res[k]; sim.players[j].res[k] = 0; }
    addResCapped(winP, k, got);
    sim.round = state.round + 1; sim.current = firstAlive;
    predictWinProbsAny(valueNet, sim, tmpVnProbs);
    const val = tmpVnProbs[winnerIndex] * 100.0 + stInfo.score * cfg.crownStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestK = k; }
  }
  return anyAvailable ? bestK : chooseCrownStatic(state, winnerIndex, w, cp);
}

function chooseDiscardValueNet(state, playerIndex, kind, protectedName, w, valueNet, cfg) {
  const p = state.players[playerIndex], bag = kind === 'weapon' ? p.weapons : p.tools;
  if (bag.length <= 1) return 0;
  let protCount = 0;
  if (protectedName) for (let i = 0; i < bag.length; i++) if (bag[i] === protectedName) protCount++;
  const candIndices = [], seenNames = new Set();
  for (let i = 0; i < bag.length; i++) {
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    if (seenNames.has(bag[i])) continue; seenNames.add(bag[i]); candIndices.push(i);
  }
  if (candIndices.length === 0) return bag.length - 1;
  if (candIndices.length === 1) return candIndices[0];
  let nextCur = playerIndex, nextRound = state.round;
  if (!protectedName) {
    let nxt = playerIndex;
    do { nxt = (nxt + 1) % 4; } while (!state.players[nxt].alive && nxt !== playerIndex);
    if (nxt !== playerIndex) { nextCur = nxt; if (nxt <= playerIndex) nextRound = state.round + 1; }
  }
  const sim = SIM_POOL[11];
  let bestIdx = candIndices[0], bestVal = -1e18;
  for (let ci = 0; ci < candIndices.length; ci++) {
    const idx = candIndices[ci];
    copyStateInto(sim, state);
    const sp = sim.players[playerIndex], sBag = kind === 'weapon' ? sp.weapons : sp.tools;
    sBag.splice(idx, 1); sim.current = nextCur; sim.round = nextRound;
    predictWinProbsAny(valueNet, sim, tmpVnProbs);
    const val = tmpVnProbs[playerIndex] * 100.0 + bagValue(sBag, kind, w) * cfg.discardStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestIdx = idx; }
  }
  return bestIdx;
}

function trimInvSim(p, w, protectedW) {
  while (p.weapons.length > 3) p.weapons.splice(pickBestDiscardIndexStatic(p.weapons, 'weapon', protectedW || null, w), 1);
  while (p.tools.length > 2) p.tools.splice(pickBestDiscardIndexStatic(p.tools, 'tool', null, w), 1);
}

function applyDamageSim(simState, targetIdx, dmg, attacker, w) {
  const q = simState.players[targetIdx]; if (!q.alive) return;
  q.heart -= dmg;
  if (q.heart <= 0) {
    q.heart = 0; q.alive = false;
    for (let i = 0; i < 5; i++) { const k = R[i]; addResCapped(attacker, k, q.res[k]); q.res[k] = 0; }
    for (let i = 0; i < q.weapons.length; i++) attacker.weapons.push(q.weapons[i]);
    for (let i = 0; i < q.tools.length; i++) attacker.tools.push(q.tools[i]);
    q.weapons.length = 0; q.tools.length = 0;
    trimInvSim(attacker, w, null);
  }
}

function runCrownEventSim(simState, w, cp, valueNet, cfg, rng) {
  let minD = 99; const alive = [];
  for (let i = 0; i < 4; i++) { const p = simState.players[i]; if (!p.alive) continue; alive.push(p); const d = CENTER_DIST[p.pos[1] * C + p.pos[0]]; if (d < minD) minD = d; }
  if (alive.length <= 1) return;
  const cands = alive.filter(p => CENTER_DIST[p.pos[1] * C + p.pos[0]] === minD);
  const winner = cands.length === 1 ? cands[0] : cands[Math.floor(rng() * cands.length)];
  const k = (cfg.useVnCrownInRollout && valueNet) ? chooseCrownValueNet(simState, winner.index, w, cp, valueNet, cfg) : chooseCrownStatic(simState, winner.index, w, cp);
  let got = 0;
  for (let i = 0; i < 4; i++) { const p = simState.players[i]; if (p !== winner && p.alive) { got += p.res[k]; p.res[k] = 0; } }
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

    const pCell = plan.y * C + plan.x, tid = CELL_TYPE_ID[pCell];
    if (tid === 2) {
      if (expectedSquare) { addResCapped(p, 'squirrel', 1); addResCapped(p, 'wood', 1); }
      else { const d = 1 + Math.floor(rng() * 6); addResCapped(p, (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2)); }
    } else if (tid === 3) {
      const mk = R[MOUNTAIN_RES_IDX[pCell]];
      if (expectedSquare) addResCapped(p, mk, 1);
      else { const d = 1 + Math.floor(rng() * 6); if (d > 1) addResCapped(p, mk, d <= 3 ? 1 : d <= 5 ? 2 : 3); }
    } else if (tid === 4 && plan.craft && plan.craft.length) {
      for (let ci = 0; ci < plan.craft.length; ci++) {
        const name = plan.craft[ci], r = RECIPES[name]; if (!r || !canAfford(p.res, r.cost)) continue;
        for (const ck in r.cost) p.res[ck] -= r.cost[ck];
        (r.kind === 'weapon' ? p.weapons : p.tools).push(name);
      }
      if (plan.discardWeapons && plan.discardWeapons.length) for (let di = 0; di < plan.discardWeapons.length && p.weapons.length > 3; di++) { const idx = p.weapons.indexOf(plan.discardWeapons[di]); if (idx >= 0) p.weapons.splice(idx, 1); }
      if (plan.discardTools && plan.discardTools.length) for (let di = 0; di < plan.discardTools.length && p.tools.length > 2; di++) { const idx = p.tools.indexOf(plan.discardTools[di]); if (idx >= 0) p.tools.splice(idx, 1); }
      trimInvSim(p, w, plan.attack ? plan.attack.weapon : null);
    }
    if (plan.attack) {
      const atk = plan.attack; let wi = atk.weaponIndex;
      if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
      if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
        const meta = WEAPON_META[atk.weapon]; p.weapons.splice(wi, 1);
        if (meta.isBomb) {
          const dir = atk.dir || CARDINAL_DIRS[0], bx = p.pos[0] + dir.dx * 3, by = p.pos[1] + dir.dy * 3;
          if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) {
            for (let j = 0; j < 4; j++) { if (j === cur) continue; const q = simState.players[j]; if (q.alive && Math.abs(q.pos[0] - bx) + Math.abs(q.pos[1] - by) <= 1) applyDamageSim(simState, j, meta.dmg, p, w); }
          }
        } else {
          const ti = atk.targetIndex, t = simState.players[ti];
          if (t && t.alive && canHitCellFast(pCell, t.pos[1] * C + t.pos[0], meta.rid)) {
            const dx = t.pos[0] - p.pos[0], dy = t.pos[1] - p.pos[1];
            applyDamageSim(simState, ti, meta.dmg, p, w);
            if (meta.knock && t.alive) {
              let sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
              if (sx === 0 && sy === 0) { const dir = atk.dir || smartHammerDirSim(simState, t); sx = dir.dx; sy = dir.dy; }
              const dest = hammerKnockDest(t.pos, sx, sy); t.pos[0] = dest[0]; t.pos[1] = dest[1];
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
  predictWinProbsAny(valueNet, simState, tmpVnProbs);
  return tmpVnProbs[meIdx] * 100.0;
}

function evaluateStateProbsVec(simState, valueNet, outVec) {
  if (simState.winner !== null && simState.winner !== undefined) {
    outVec[0] = 0; outVec[1] = 0; outVec[2] = 0; outVec[3] = 0;
    outVec[simState.winner] = 1.0;
    return outVec;
  }
  predictWinProbsAny(valueNet, simState, outVec);
  return outVec;
}

function planSignature(pl) {
  const su = pl.shoeUses !== undefined ? pl.shoeUses : (pl.shoe ? 1 : 0);
  const ru = pl.ropeUses !== undefined ? pl.ropeUses : (pl.rope ? 1 : 0);
  const cr = (pl.craft && pl.craft.length) ? pl.craft.join(',') : '';
  const ak = pl.attack ? (pl.attack.weapon + ':' + pl.attack.targetIndex + ':' + (pl.attack.dir ? pl.attack.dir.n : '')) : 'NONE';
  return pl.x + ',' + pl.y + ',' + su + ',' + ru + '|' + cr + '|' + ak;
}

function generateVillageCraftVariants(state, playerIndex, base, ctx, readyCraftVal, isCrownSoon, w, cp, pushVariant) {
  const player = state.players[playerIndex];
  const resSum = player.res.squirrel + player.res.wood + player.res.iron + player.res.powder + player.res.crystal;
  if (resSum <= 0) return;
  const pos = [base.x, base.y], posCell = base.cell !== undefined ? base.cell : (base.y * C + base.x);
  const curTools = getToolsAfterMove(player, base);
  const seenCrafts = new Set([(base.craft || []).join(',')]);
  const tryCraft = (craftObj) => {
    if (!craftObj) return;
    const ck = craftObj.made.join(','); if (seenCrafts.has(ck)) return; seenCrafts.add(ck);
    const atk = bestAttackAtFast(pos, posCell, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, w, false);
    pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, craftObj, atk, w, cp, true, false));
    if (atk && !atk.killedMask) pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, craftObj, null, w, cp, true, false));
  };
  tryCraft({ res: { squirrel: player.res.squirrel, wood: player.res.wood, iron: player.res.iron, powder: player.res.powder, crystal: player.res.crystal }, weapons: player.weapons.slice(), tools: curTools.slice(), made: [], discardWeapons: [], discardTools: [], netScore: 0, spentResVal: 0 });
  if (canAfford(player.res, RECIPES['靴'].cost)) tryCraft(craftWithSeedItem(player.res, player.weapons, curTools, '靴', w, false));
  if (canAfford(player.res, RECIPES['ロープ'].cost)) tryCraft(craftWithSeedItem(player.res, player.weapons, curTools, 'ロープ', w, false));
  for (let i = 0; i < ALT_WEAPON_ORDER.length; i++) {
    const wn = ALT_WEAPON_ORDER[i];
    if (!canAfford(player.res, RECIPES[wn].cost)) continue;
    if (base.craft && base.craft.length > 0 && base.craft[0] === wn) continue;
    tryCraft(craftWithSeedItem(player.res, player.weapons, curTools, wn, w, false));
  }
  if (isCrownSoon && (base.crownWinProb || 0) < 0.45 && resSum >= 2) tryCraft(craftCrownDump(player.res, player.weapons, curTools, w));
}

function selectCandidatesV9(state, playerIndex, roll, w, cp, valueNet, cfg) {
  const player = state.players[playerIndex];
  const ctx = buildTurnContext(state, playerIndex, w, cp);
  const stops = fastEnumerateStops(player, roll);
  if (!stops.length) return { candidates: [], ranked: [] };
  const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, w, null).netScore;
  const ranked = new Array(stops.length);
  for (let i = 0; i < stops.length; i++) ranked[i] = evaluateBasePlan(state, playerIndex, stops[i], ctx, readyCraftVal, w, cp);
  ranked.sort((a, b) => b.score - a.score);

  const aliveCount = ctx.aliveCount;
  const baseK = aliveCount === 2 ? cfg.duelTopK : cfg.rolloutTopK;
  const selected = ranked.slice(0, baseK);
  const pickedSig = new Set(selected.map(planSignature));
  const rest = ranked.slice(baseK);

  if (rest.length > 0) {
    if (aliveCount >= 3) {
      const crownRem = (5 - (state.round % 5)) % 5;
      if ((crownRem === 0 || crownRem === 1) && cfg.crownExtraK > 0) {
        const scored = [];
        for (let i = 0; i < rest.length; i++) {
          const c = rest[i]; if ((c.crownWinProb || 0) < 0.15) continue;
          scored.push({ c, cScore: (c.crownWinProb || 0) * 26.0 - (c.threat || 0) * 0.45 + (c.attack ? c.attack.score * 0.35 : 0) });
        }
        scored.sort((a, b) => b.cScore - a.cScore);
        let added = 0;
        for (let i = 0; i < scored.length && added < cfg.crownExtraK; i++) {
          const sig = planSignature(scored[i].c);
          if (!pickedSig.has(sig)) { selected.push(scored[i].c); pickedSig.add(sig); added++; }
        }
      }
    } else if (aliveCount === 2 && cfg.duelChaseExtraK > 0) {
      let opp = null;
      for (let i = 0; i < 4; i++) if (i !== playerIndex && state.players[i].alive) { opp = state.players[i]; break; }
      if (opp) {
        const myHas2 = player.weapons.some(wn => WEAPON_META[wn] && WEAPON_META[wn].dmg >= 2);
        if (player.heart > opp.heart || (player.heart === opp.heart && myHas2 && player.weapons.length >= opp.weapons.length)) {
          const scored = rest.map(c => ({ c, chaseScore: -(Math.abs(c.x - opp.pos[0]) + Math.abs(c.y - opp.pos[1])) * 2.5 - (c.threat || 0) * 0.6 + (c.attack ? c.attack.score * 0.5 : 0) })).sort((a, b) => b.chaseScore - a.chaseScore);
          let added = 0;
          for (let i = 0; i < scored.length && added < cfg.duelChaseExtraK; i++) {
            const sig = planSignature(scored[i].c);
            if (!pickedSig.has(sig)) { selected.push(scored[i].c); pickedSig.add(sig); added++; }
          }
        }
      }
    }
  }

  if (!cfg.enableVariants || selected.length === 0) return { candidates: selected, ranked };

  const tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc === 1);
  const variantPool = [], variantSigs = new Set(pickedSig);
  const pushVariant = (pl) => { if (!pl) return; const sig = planSignature(pl); if (variantSigs.has(sig)) return; variantSigs.add(sig); variantPool.push(pl); };

  const scanCount = Math.min(selected.length, cfg.variantStopScanK);
  let villageScanned = false;
  for (let si = 0; si < scanCount; si++) {
    const base = selected[si], crafted = base._crafted, pos = [base.x, base.y], posCell = base.cell;
    if (base.attack && (!base.attack.killedMask || (player.heart <= 2 && base.threat >= 8.0))) pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, crafted, null, w, cp, true, false));
    const allAtks = enumerateAttacksAt(pos, posCell, crafted.res, crafted.weapons, crafted.tools, ctx, isCrownSoon, w);
    if (allAtks.length > 0) {
      const baseAtk = base.attack;
      if (!baseAtk) pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, crafted, allAtks[0], w, cp, true, false));
      else {
        const addedTargets = new Set([baseAtk.targetIndex]); let addedAltW = false, addedAltDir = false;
        for (let ai = 0; ai < allAtks.length; ai++) {
          const a = allAtks[ai];
          if (a.weapon === baseAtk.weapon && a.targetIndex === baseAtk.targetIndex && ((a.dir ? a.dir.n : '') === (baseAtk.dir ? baseAtk.dir.n : ''))) continue;
          if (!addedTargets.has(a.targetIndex)) { addedTargets.add(a.targetIndex); pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, crafted, a, w, cp, true, false)); }
          else if (a.targetIndex === baseAtk.targetIndex && a.weapon !== baseAtk.weapon && !addedAltW) { addedAltW = true; pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, crafted, a, w, cp, true, false)); }
          else if (a.weapon === baseAtk.weapon && a.dir && (!baseAtk.dir || a.dir.n !== baseAtk.dir.n) && !addedAltDir) { addedAltDir = true; pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, crafted, a, w, cp, true, false)); }
        }
      }
    }
    if (CELL_TYPE_ID[posCell] === 4) { villageScanned = true; generateVillageCraftVariants(state, playerIndex, base, ctx, readyCraftVal, isCrownSoon, w, cp, pushVariant); }
  }
  if (!villageScanned) {
    for (let si = scanCount; si < selected.length; si++) if (CELL_TYPE_ID[selected[si].cell] === 4) { generateVillageCraftVariants(state, playerIndex, selected[si], ctx, readyCraftVal, isCrownSoon, w, cp, pushVariant); break; }
  }

  // 1-ply ValueNet ゲーティング（兼 MCTS / タイマン用 _vn1 付与）
  const gateRng = createRng((state.round * 2654435761 + playerIndex * 131 + roll * 17) >>> 0);
  const sGate = SIM_POOL[9];
  let bestBaseVn = -1e18;
  for (let i = 0; i < selected.length; i++) {
    copyStateInto(sGate, state);
    applyPlanSim(sGate, playerIndex, selected[i], w, cp, valueNet, cfg, gateRng, true);
    if (sGate.winner === playerIndex) { selected[i]._vn1 = 100.5; return { candidates: [selected[i]], ranked, instantWin: true }; }
    const v = evaluateStateValueNet(sGate, playerIndex, valueNet);
    selected[i]._vn1 = v;
    if (v > bestBaseVn) bestBaseVn = v;
  }

  if (variantPool.length > 0) {
    const scoredVariants = [];
    for (let i = 0; i < variantPool.length; i++) {
      const vp = variantPool[i];
      copyStateInto(sGate, state);
      applyPlanSim(sGate, playerIndex, vp, w, cp, valueNet, cfg, gateRng, true);
      if (sGate.winner === playerIndex) { vp._vn1 = 100.5; return { candidates: [vp], ranked, instantWin: true }; }
      const v = evaluateStateValueNet(sGate, playerIndex, valueNet);
      vp._vn1 = v;
      if (v >= bestBaseVn - cfg.variantVnMargin) scoredVariants.push({ vp, v });
    }
    scoredVariants.sort((a, b) => b.v - a.v);
    const maxExtras = aliveCount === 2 ? cfg.maxVariantExtrasDuel : cfg.maxVariantExtrasMulti;
    for (let i = 0; i < scoredVariants.length && i < maxExtras; i++) selected.push(scoredVariants[i].vp);
  }
  return { candidates: selected, ranked, instantWin: false };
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
  let net = valueNet;
  if (!net) {
    const v9Path = path.join(__dirname, 'v9_valuenet.json');
    net = fs.existsSync(v9Path)
      ? VN9.loadBundleJson(v9Path)
      : VN81.loadNetJson(path.join(__dirname, 'v8_2_valuenet.json'));
  }
  const policyNet = (net && net.policy) ? net.policy : null;
  const cfg = { ...DEFAULT_SEARCH_CONFIG, ...customSearchConfig };

  function chooseFastPlan(sim, cur, roll) {
    const p = sim.players[cur];
    const ctx = buildTurnContext(sim, cur, w, cp);
    const stops = fastEnumerateStops(p, roll);
    if (!stops.length) return null;
    const readyCraftVal = greedyCraftFrom(p.res, p.weapons, p.tools, w, null).netScore;
    let best = null;
    for (let i = 0; i < stops.length; i++) {
      const pl = evaluateBasePlan(sim, cur, stops[i], ctx, readyCraftVal, w, cp);
      if (!best || pl.score > best.score) best = pl;
    }
    return best;
  }

  function pickTopMPlans(sim, cur, roll, topM, includeHold, chaseTargetIdx = -1) {
    const p = sim.players[cur];
    const ctx = buildTurnContext(sim, cur, w, cp);
    const stops = fastEnumerateStops(p, roll);
    if (!stops.length) return [];
    const readyCraftVal = greedyCraftFrom(p.res, p.weapons, p.tools, w, null).netScore;
    const chaseTarget = (chaseTargetIdx >= 0 && sim.players[chaseTargetIdx].alive) ? sim.players[chaseTargetIdx] : null;
    let bestChase = null, bestChaseScore = -1e18;

    const usePolInt = !!(cfg.usePolicyNetInternal && policyNet);
    const poolM = usePolInt ? Math.max(topM + 4, 7) : topM;
    const top = [];
    for (let i = 0; i < stops.length; i++) {
      const pl = evaluateBasePlan(sim, cur, stops[i], ctx, readyCraftVal, w, cp);
      if (top.length < poolM) {
        top.push(pl);
        let j = top.length - 1;
        while (j > 0 && top[j].score > top[j - 1].score) { const tmp = top[j]; top[j] = top[j - 1]; top[j - 1] = tmp; j--; }
      } else if (pl.score > top[poolM - 1].score) {
        top[poolM - 1] = pl;
        let j = poolM - 1;
        while (j > 0 && top[j].score > top[j - 1].score) { const tmp = top[j]; top[j] = top[j - 1]; top[j - 1] = tmp; j--; }
      }
      if (chaseTarget) {
        const cs = -(Math.abs(pl.x - chaseTarget.pos[0]) + Math.abs(pl.y - chaseTarget.pos[1])) * 2.5 - (pl.threat || 0) * 0.6 + (pl.attack ? pl.attack.score * 0.5 : 0);
        if (cs > bestChaseScore) { bestChaseScore = cs; bestChase = pl; }
      }
    }

    if (usePolInt && top.length > topM) {
      VN9.scorePlansWithPolicyNet(policyNet, top, sim, cur, tmpPolLogits);
      const scored = top.map((pl, idx) => ({ pl, s: pl.score + tmpPolLogits[idx] * cfg.policyInternalWeight }));
      scored.sort((a, b) => b.s - a.s);
      top.length = 0;
      for (let i = 0; i < topM; i++) top.push(scored[i].pl);
    }

    if (bestChase && !top.includes(bestChase)) top.push(bestChase);
    if (includeHold && top.length > 0 && top[0].attack && !top[0].attack.killedMask) {
      top.push(scorePlanComponents(sim, cur, top[0], ctx, readyCraftVal, top[0]._crafted, null, w, cp, true, false));
    }
    return top;
  }

  function computeActionPriors(plans, sim, cur, isRoot) {
    const M = plans.length;
    const priors = new Float32Array(M);
    if (M === 1) { priors[0] = 1.0; return priors; }

    // 1) PolicyNet または静的スコアによる Prior 分布
    const polP = new Float32Array(M);
    if (cfg.usePolicyNetPrior && policyNet) {
      VN9.scorePlansWithPolicyNet(policyNet, plans, sim, cur, tmpPolLogits);
      const invT = 1.0 / Math.max(0.1, cfg.mctsPolicyTemp);
      let maxZ = -1e30;
      for (let i = 0; i < M; i++) { const z = tmpPolLogits[i] * invT; polP[i] = z; if (z > maxZ) maxZ = z; }
      let eSum = 0;
      for (let i = 0; i < M; i++) { const e = Math.exp(polP[i] - maxZ); polP[i] = e; eSum += e; }
      for (let i = 0; i < M; i++) polP[i] /= eSum;
    } else {
      const invT = 1.0 / Math.max(0.5, cfg.mctsStaticTemp);
      let maxS = -1e30;
      for (let i = 0; i < M; i++) if (plans[i].score > maxS) maxS = plans[i].score;
      let eSum = 0;
      for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-12, (plans[i].score - maxS) * invT)); polP[i] = e; eSum += e; }
      for (let i = 0; i < M; i++) polP[i] /= eSum;
    }

    if (!isRoot || plans[0]._vn1 === undefined) {
      for (let i = 0; i < M; i++) priors[i] = polP[i];
      return priors;
    }

    // 2) ルートでは 1-ply ValueNet 分布ともブレンド
    const vnP = new Float32Array(M);
    const invTvn = 1.0 / Math.max(0.01, cfg.mctsRootTemp);
    let maxV = -1e30;
    for (let i = 0; i < M; i++) { const v = (plans[i]._vn1 || 0) * 0.01; if (v > maxV) maxV = v; }
    let eSum = 0;
    for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-12, ((plans[i]._vn1 || 0) * 0.01 - maxV) * invTvn)); vnP[i] = e; eSum += e; }
    for (let i = 0; i < M; i++) vnP[i] /= eSum;

    const wV = cfg.mctsRootVnPriorWeight, wP = cfg.mctsRootPolPriorWeight, wSum = wV + wP;
    for (let i = 0; i < M; i++) priors[i] = (wV * vnP[i] + wP * polP[i]) / wSum;
    return priors;
  }

  // =========================================================================
  // 3〜4人戦 本丸: MaxN型 Chance-MCTS (PUCT + Stratified Dice Sampling)
  // =========================================================================
  function searchMultiplayerMaxNMCTS(state, playerIndex, aliveCount, candidates, rng, budgetMs) {
    const t0 = Date.now();
    const K = candidates.length;
    const baseSeed = Math.floor((rng ? rng() : Math.random()) * 0x7fffffff) ^ (state.round * 2654435761);
    const mRng = createRng(baseSeed);

    const crownRem = (5 - (state.round % 5)) % 5;
    const totalSims = aliveCount === 2
      ? (cfg.mctsDuelSimulations || 520)
      : ((crownRem <= 1) ? cfg.mctsCrownSimulations : cfg.mctsSimulations);
    const cpuct = cfg.mctsCpuct;
    const maxDepth = aliveCount === 2 ? (cfg.mctsDuelMaxDepth || 6) : cfg.mctsMaxDepth;
    const leafRolloutH = cfg.mctsLeafRolloutPlies || 0;
    const leafRolloutW = cfg.mctsLeafRolloutWeight || 0.35;
    const leafProbs = new Float32Array(4);
    const rollProbs = new Float32Array(4);

    function makeShuffledDice() {
      const a = [1, 2, 3, 4, 5, 6];
      for (let i = 5; i > 0; i--) { const j = Math.floor(mRng() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
      return a;
    }

    function evalLeaf4P(simState) {
      if (simState.winner !== null && simState.winner !== undefined) {
        leafProbs[0] = 0; leafProbs[1] = 0; leafProbs[2] = 0; leafProbs[3] = 0;
        leafProbs[simState.winner] = 1.0;
        return leafProbs;
      }
      evaluateStateProbsVec(simState, net, leafProbs);
      if (leafRolloutH > 0) {
        const rSim = copyStateInto(SIM_POOL[12], simState);
        for (let ply = 0; ply < leafRolloutH && rSim.winner === null; ply++) {
          const cur = rSim.current, p = rSim.players[cur];
          if (!p.alive) break;
          const d = 1 + Math.floor(mRng() * 6);
          if (d === 1) { const ex = 1 + Math.floor(mRng() * 6); addResCapped(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }
          const pl = chooseFastPlan(rSim, cur, d);
          applyPlanSim(rSim, cur, pl, w, cp, net, cfg, mRng, false);
        }
        evaluateStateProbsVec(rSim, net, rollProbs);
        const w1 = 1.0 - leafRolloutW;
        for (let i = 0; i < 4; i++) leafProbs[i] = w1 * leafProbs[i] + leafRolloutW * rollProbs[i];
      }
      return leafProbs;
    }

    function createChanceNode(simState) {
      const term = (simState.winner !== null && simState.winner !== undefined);
      let termProbs = null;
      if (term) { termProbs = new Float32Array(4); termProbs[simState.winner] = 1.0; }
      return {
        simState,
        terminal: term,
        termProbs,
        visits: 0,
        dieOrder: term ? null : makeShuffledDice(),
        dieNodes: term ? null : [null, null, null, null, null, null]
      };
    }

    function createDecisionNode(simState, cur, roll, actions, isRoot) {
      const M = actions.length;
      return {
        simState,
        cur,
        roll,
        actions,
        priors: computeActionPriors(actions, simState, cur, isRoot),
        children: new Array(M).fill(null),
        childN: new Int32Array(M),
        childW: new Float64Array(M * 4),
        totalN: 0
      };
    }

    // ルート意思決定ノード構築
    const rootNode = createDecisionNode(state, playerIndex, 0, candidates, true);

    // 事前チェック: ルート候補で即勝利があれば即返す（selectCandidates で検出済みだが念のため）
    const pathNodes = [];
    const pathActs = [];

    for (let simIdx = 0; simIdx < totalSims; simIdx++) {
      if ((simIdx & 15) === 0 && simIdx >= K && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;

      pathNodes.length = 0;
      pathActs.length = 0;
      let dNode = rootNode;
      let depth = 0;
      let leafVal = null;

      while (true) {
        // 1) MaxN PUCT 選択（現在の手番プレイヤー dNode.cur が自分の勝率 Q[cur] を最大化）
        const cur = dNode.cur;
        const M = dNode.actions.length;
        const sqrtN = Math.sqrt(dNode.totalN + 1);
        let bestA = 0, bestScore = -1e18;
        for (let a = 0; a < M; a++) {
          const n = dNode.childN[a];
          const q = n > 0 ? (dNode.childW[a * 4 + cur] / n) : (dNode.totalN > 0 ? (1.0 / aliveCount) : 0.25);
          const u = cpuct * dNode.priors[a] * sqrtN / (1 + n);
          const sc = q + u;
          if (sc > bestScore) { bestScore = sc; bestA = a; }
        }
        pathNodes.push(dNode);
        pathActs.push(bestA);

        // 2) Chance Node への遷移（初回訪問時は生成して葉評価→即バックプロパゲーション）
        let cNode = dNode.children[bestA];
        if (!cNode) {
          const nextSim = cloneStateFast(dNode.simState);
          applyPlanSim(nextSim, cur, dNode.actions[bestA], w, cp, net, cfg, mRng, true);
          cNode = createChanceNode(nextSim);
          dNode.children[bestA] = cNode;
          cNode.visits = 1;
          leafVal = cNode.terminal ? cNode.termProbs : evalLeaf4P(nextSim);
          break;
        }

        cNode.visits++;
        if (cNode.terminal) {
          leafVal = cNode.termProbs;
          break;
        }
        depth++;
        if (depth >= maxDepth) {
          leafVal = evalLeaf4P(cNode.simState);
          break;
        }

        // 3) Stratified Dice Sampling で次の出目 d ∈ {1..6} を選択
        const dIdx = (cNode.visits - 2) % 6;
        const roll = cNode.dieOrder[dIdx];
        let nextDNode = cNode.dieNodes[roll - 1];
        if (!nextDNode) {
          const rolledSim = cloneStateFast(cNode.simState);
          const nextCur = rolledSim.current;
          if (roll === 1) {
            // 救済素材: 決定論的に期待バランス（またはシード付きランダム）で付与
            const ex = 1 + Math.floor(mRng() * 6);
            addResCapped(rolledSim.players[nextCur], ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1);
          }
          const subPlans = pickTopMPlans(rolledSim, nextCur, roll, cfg.mctsInternalM, !!cfg.mctsInternalHold, -1);
          if (subPlans.length === 0) {
            leafVal = evalLeaf4P(rolledSim);
            break;
          }
          nextDNode = createDecisionNode(rolledSim, nextCur, roll, subPlans, false);
          cNode.dieNodes[roll - 1] = nextDNode;
        }
        dNode = nextDNode;
      }

      // 4) Backpropagation（4人全員の勝率ベクトルを全祖先ノードへ加算）
      const v0 = leafVal[0], v1 = leafVal[1], v2 = leafVal[2], v3 = leafVal[3];
      for (let pi = 0; pi < pathNodes.length; pi++) {
        const dn = pathNodes[pi], a = pathActs[pi];
        dn.totalN++;
        dn.childN[a]++;
        const wo = a * 4;
        dn.childW[wo] += v0; dn.childW[wo + 1] += v1;
        dn.childW[wo + 2] += v2; dn.childW[wo + 3] += v3;
      }
    }

    // 最終手選択（訪問数フィルタ + LCB補正付き平均勝率最大）
    let maxN = 0;
    for (let a = 0; a < K; a++) if (rootNode.childN[a] > maxN) maxN = rootNode.childN[a];
    const minReqN = Math.max(1, Math.floor(maxN * cfg.mctsMinVisitsRatio));
    let bestIdx = 0, bestVal = -1e18;
    for (let a = 0; a < K; a++) {
      const n = rootNode.childN[a];
      if (n < minReqN) continue;
      const q = rootNode.childW[a * 4 + playerIndex] / n;
      const score = q - cfg.mctsLcbBeta / Math.sqrt(n);
      if (score > bestVal) { bestVal = score; bestIdx = a; }
    }

    const searchProbs = new Float32Array(4);
    const bn = rootNode.childN[bestIdx];
    if (bn > 0) {
      let s = 0;
      for (let i = 0; i < 4; i++) { searchProbs[i] = rootNode.childW[bestIdx * 4 + i] / bn; s += searchProbs[i]; }
      if (s > 0) for (let i = 0; i < 4; i++) searchProbs[i] /= s;
    }
    return { plan: candidates[bestIdx], chosenIdx: bestIdx, searchProbs, simsDone: rootNode.totalN, bestVisits: bn };
  }

  // =========================================================================
  // 3〜4人戦 適応配分ロールアウト（アブレーション比較・Gen1データ生成用）
  // =========================================================================
  function runSingleRolloutVec(state, playerIndex, cand, rollSeed, H, outVec) {
    const rRng = createRng(rollSeed);
    const sim = copyStateInto(SIM_POOL[0], state);
    applyPlanSim(sim, playerIndex, cand, w, cp, net, cfg, rRng, false);
    for (let ply = 0; ply < H && sim.winner === null && sim.players[playerIndex].alive; ply++) {
      const cur = sim.current, p = sim.players[cur];
      if (!p.alive) break;
      const d = 1 + Math.floor(rRng() * 6);
      if (d === 1) { const ex = 1 + Math.floor(rRng() * 6); addResCapped(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }
      const pl = chooseFastPlan(sim, cur, d);
      applyPlanSim(sim, cur, pl, w, cp, net, cfg, rRng, false);
    }
    evaluateStateProbsVec(sim, net, outVec);
    if (sim.winner === playerIndex) return 100.5 - sim.round * 0.004;
    if (!sim.players[playerIndex].alive) return -0.5 + sim.round * 0.004;
    return outVec[playerIndex] * 100.0;
  }

  function searchMultiplayerRollout(state, playerIndex, aliveCount, candidates, rng, budgetMs) {
    const t0 = Date.now();
    const K = candidates.length;
    const H = computeDynamicHorizon(state, playerIndex, aliveCount, cfg);
    const baseSeed = Math.floor((rng ? rng() : Math.random()) * 0x7fffffff) ^ (state.round * 2654435761);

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
    const vecSums = new Float64Array(K * 4);
    const active = new Uint8Array(K); active.fill(1);
    let activeCount = K, totalDone = 0;
    const rVec = new Float32Array(4);

    const warmup = Math.min(cfg.rolloutMinPerCand, maxPer);
    for (let n = 0; n < warmup; n++) {
      if (n >= 1 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
      const seed = rollSeeds[n];
      for (let ci = 0; ci < K; ci++) {
        const v = runSingleRolloutVec(state, playerIndex, candidates[ci], seed, H, rVec);
        sums[ci] += v; sumSq[ci] += v * v; counts[ci]++; totalDone++;
        const vo = ci * 4;
        vecSums[vo] += rVec[0]; vecSums[vo+1] += rVec[1]; vecSums[vo+2] += rVec[2]; vecSums[vo+3] += rVec[3];
      }
    }

    const sigmaFloorSq = cfg.pruneSigmaFloor * cfg.pruneSigmaFloor;
    const calcSE = (ci) => {
      const n = counts[ci]; if (n <= 1) return cfg.pruneSigmaFloor;
      const mu = sums[ci] / n, sampleVar = Math.max(0, (sumSq[ci] - n * mu * mu) / (n - 1));
      return Math.sqrt(Math.max(sampleVar, sigmaFloorSq) / n);
    };

    while (totalDone < totalBudget) {
      if (budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
      let leaderIdx = -1, leaderMean = -1e18;
      for (let ci = 0; ci < K; ci++) { if (!active[ci]) continue; const m = sums[ci] / counts[ci] + priors[ci]; if (m > leaderMean) { leaderMean = m; leaderIdx = ci; } }
      if (leaderIdx < 0) break;
      if (activeCount > 1 && counts[leaderIdx] >= cfg.pruneMinSamples) {
        const leaderLCB = leaderMean - cfg.pruneZ * calcSE(leaderIdx);
        for (let ci = 0; ci < K; ci++) { if (!active[ci] || ci === leaderIdx || counts[ci] < cfg.pruneMinSamples) continue; const m = sums[ci] / counts[ci] + priors[ci]; if (m + cfg.pruneZ * calcSE(ci) < leaderLCB) { active[ci] = 0; activeCount--; } }
      }
      if (activeCount <= 1 && counts[leaderIdx] >= cfg.pruneMinSamples + 1) break;
      const logT = Math.log(totalDone + 1);
      let pickIdx = -1, bestUcb = -1e18;
      for (let ci = 0; ci < K; ci++) { if (!active[ci] || counts[ci] >= maxPer) continue; const ucb = sums[ci] / counts[ci] + priors[ci] + cfg.ucbC * Math.sqrt(logT / counts[ci]); if (ucb > bestUcb) { bestUcb = ucb; pickIdx = ci; } }
      if (pickIdx < 0) break;
      const v = runSingleRolloutVec(state, playerIndex, candidates[pickIdx], rollSeeds[counts[pickIdx]], H, rVec);
      sums[pickIdx] += v; sumSq[pickIdx] += v * v; counts[pickIdx]++; totalDone++;
      const vo = pickIdx * 4;
      vecSums[vo] += rVec[0]; vecSums[vo+1] += rVec[1]; vecSums[vo+2] += rVec[2]; vecSums[vo+3] += rVec[3];
    }

    let bestIdx = 0, bestVal = -1e18;
    for (let ci = 0; ci < K; ci++) { if (!active[ci] || counts[ci] === 0) continue; const v = sums[ci] / counts[ci] + priors[ci]; if (v > bestVal) { bestVal = v; bestIdx = ci; } }
    const searchProbs = new Float32Array(4);
    const bn = counts[bestIdx];
    if (bn > 0) {
      let s = 0;
      for (let i = 0; i < 4; i++) { searchProbs[i] = vecSums[bestIdx * 4 + i] / bn; s += searchProbs[i]; }
      if (s > 0) for (let i = 0; i < 4; i++) searchProbs[i] /= s;
    }
    return { plan: candidates[bestIdx], chosenIdx: bestIdx, searchProbs, simsDone: totalDone, bestVisits: bn };
  }

  // =========================================================================
  // 残り2人戦: 真 2-ply Min-Max Expectimax + Star1 / Alpha-Beta + ValueNet v9 Duel
  // =========================================================================
  function searchDuelMinMaxExpectimax(state, playerIndex, candidates, rng, budgetMs) {
    const t0 = Date.now();
    let oppIdx = -1;
    for (let i = 0; i < 4; i++) if (i !== playerIndex && state.players[i].alive) { oppIdx = i; break; }
    if (oppIdx < 0) {
      const sp = new Float32Array(4); sp[playerIndex] = 1.0;
      return { plan: candidates[0], chosenIdx: 0, searchProbs: sp };
    }

    const topScore = candidates[0].score;
    const K = candidates.length;
    const priors = new Float64Array(K);
    const order = new Array(K);
    for (let ci = 0; ci < K; ci++) {
      const c = candidates[ci];
      const maxPen = c._isVariant ? cfg.variantPriorMaxPenalty : cfg.priorMaxPenalty;
      priors[ci] = Math.max(-maxPen, Math.min(0, cfg.duelPrior * (c.score - topScore)));
      order[ci] = ci;
    }
    if (cfg.duelUsePruning) {
      order.sort((a, b) => ((candidates[b]._vn1 || 0) + priors[b]) - ((candidates[a]._vn1 || 0) + priors[a]));
    }

    const meP = state.players[playerIndex], oppP = state.players[oppIdx];
    const isCritical = (meP.heart <= 1 || oppP.heart <= 1 || manhattan(meP.pos, oppP.pos) <= 5);
    const oppTopM = isCritical ? cfg.duelOppTopMCritical : cfg.duelOppTopM;
    const myTopM = cfg.duelMyReplyTopM;
    const secondRolls = cfg.duel2ndPlyRolls >= 6 ? [1, 2, 3, 4, 5, 6] : cfg.duel2ndPlyRolls <= 2 ? [3, 4] : [1, 3, 4, 6];
    const nSec = secondRolls.length;
    const V_MIN = -0.5, V_MAX = 100.5, usePrune = !!cfg.duelUsePruning;

    const s1 = SIM_POOL[1], sOppBase = SIM_POOL[2], sOppAfter = SIM_POOL[3];
    const sMeBase = SIM_POOL[4], sMeAfter = SIM_POOL[5];

    let bestIdx = order[0], bestTotal = -1e18, bestRawExp = 50.0;

    for (let oi = 0; oi < K; oi++) {
      const ci = order[oi], cand = candidates[ci];
      if (oi > 0 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;

      copyStateInto(s1, state);
      applyPlanSim(s1, playerIndex, cand, w, cp, net, cfg, rng, true);
      if (s1.winner === playerIndex) {
        const sp = new Float32Array(4); sp[playerIndex] = 1.0;
        return { plan: cand, chosenIdx: ci, searchProbs: sp };
      }

      const reqExpVal = bestTotal - priors[ci];
      let sumOpp = 0, prunedCand = false;

      for (let oppRoll = 1; oppRoll <= 6; oppRoll++) {
        const remOppRolls = 6 - oppRoll;
        const oppCutBelow = usePrune ? (reqExpVal * 6.0 - sumOpp - remOppRolls * V_MAX) : -1e18;

        copyStateInto(sOppBase, s1);
        if (oppRoll === 1) addResCapped(sOppBase.players[oppIdx], 'iron', 1);

        const oppPlans = oppTopM <= 1
          ? [chooseFastPlan(sOppBase, oppIdx, oppRoll)].filter(Boolean)
          : pickTopMPlans(sOppBase, oppIdx, oppRoll, oppTopM, !!cfg.duelIncludeOppHold, cfg.duelOppChase ? playerIndex : -1);

        if (oppPlans.length === 0) { sumOpp += evaluateStateValueNet(sOppBase, playerIndex, net); continue; }

        let minVal = V_MAX + 1.0;
        for (let opi = 0; opi < oppPlans.length; opi++) {
          copyStateInto(sOppAfter, sOppBase);
          applyPlanSim(sOppAfter, oppIdx, oppPlans[opi], w, cp, net, cfg, rng, true);

          let valForOppPlan;
          if (sOppAfter.winner === oppIdx || !sOppAfter.players[playerIndex].alive) valForOppPlan = -0.5 + sOppAfter.round * 0.004;
          else if (sOppAfter.winner === playerIndex) valForOppPlan = 100.5 - sOppAfter.round * 0.004;
          else if (!cfg.duelUse2ndPly) valForOppPlan = evaluateStateValueNet(sOppAfter, playerIndex, net);
          else {
            let sumMe = 0, betaCutChance2 = false;
            for (let ri = 0; ri < nSec; ri++) {
              const mr = secondRolls[ri], remMe = nSec - 1 - ri;
              if (usePrune && (sumMe + (remMe + 1) * V_MIN) >= minVal * nSec) { betaCutChance2 = true; break; }
              copyStateInto(sMeBase, sOppAfter);
              if (mr === 1) addResCapped(sMeBase.players[playerIndex], 'iron', 1);

              let bestReplyVal;
              if (myTopM <= 1) {
                const myNext = chooseFastPlan(sMeBase, playerIndex, mr);
                copyStateInto(sMeAfter, sMeBase);
                applyPlanSim(sMeAfter, playerIndex, myNext, w, cp, net, cfg, rng, true);
                bestReplyVal = evaluateStateValueNet(sMeAfter, playerIndex, net);
              } else {
                const myPlans = pickTopMPlans(sMeBase, playerIndex, mr, myTopM, !!cfg.duelIncludeMyHold, -1);
                if (myPlans.length === 0) bestReplyVal = evaluateStateValueNet(sMeBase, playerIndex, net);
                else {
                  bestReplyVal = -1e18;
                  const meCutAbove = usePrune ? (minVal * nSec - sumMe - remMe * V_MIN) : 1e18;
                  for (let mpi = 0; mpi < myPlans.length; mpi++) {
                    copyStateInto(sMeAfter, sMeBase);
                    applyPlanSim(sMeAfter, playerIndex, myPlans[mpi], w, cp, net, cfg, rng, true);
                    const rv = evaluateStateValueNet(sMeAfter, playerIndex, net);
                    if (rv > bestReplyVal) { bestReplyVal = rv; if (bestReplyVal >= meCutAbove) break; }
                  }
                }
              }
              sumMe += bestReplyVal;
              if (usePrune && (sumMe + remMe * V_MIN) >= minVal * nSec) { betaCutChance2 = true; break; }
            }
            valForOppPlan = betaCutChance2 ? minVal : (sumMe / nSec);
          }

          if (valForOppPlan < minVal) {
            minVal = valForOppPlan;
            if (usePrune && minVal <= oppCutBelow) { prunedCand = true; break; }
          }
        }
        if (prunedCand) break;
        sumOpp += minVal;
      }

      if (!prunedCand) {
        const rawExp = sumOpp / 6.0;
        const total = rawExp + priors[ci];
        if (total > bestTotal) { bestTotal = total; bestRawExp = rawExp; bestIdx = ci; }
      }
    }

    const pMe = Math.max(0.01, Math.min(0.99, bestRawExp / 100.0));
    const searchProbs = new Float32Array(4);
    searchProbs[playerIndex] = pMe;
    searchProbs[oppIdx] = 1.0 - pMe;
    return { plan: candidates[bestIdx], chosenIdx: bestIdx, searchProbs };
  }

  function choosePlanWithMeta(state, playerIndex, roll, verifyPath = false, rng = null) {
    const player = state.players[playerIndex];
    let aliveCount = 0;
    for (let i = 0; i < 4; i++) if (state.players[i].alive) aliveCount++;

    const { candidates, ranked, instantWin } = selectCandidatesV9(state, playerIndex, roll, w, cp, net, cfg);
    if (!candidates.length) return { plan: null, candidates: [], chosenIdx: -1, searchProbs: null };

    let res;
    if (candidates.length === 1 || instantWin) {
      const sp = new Float32Array(4);
      if (instantWin) sp[playerIndex] = 1.0;
      else predictWinProbsAny(net, state, sp);
      res = { plan: candidates[0], chosenIdx: 0, searchProbs: sp };
    } else {
      const useRng = rng || Math.random;
      const budget = cfg.timeBudgetMs || 0;
      if (aliveCount === 2) {
        res = cfg.duelSearchMode === 'mcts'
          ? searchMultiplayerMaxNMCTS(state, playerIndex, 2, candidates, useRng, budget)
          : searchDuelMinMaxExpectimax(state, playerIndex, candidates, useRng, budget);
      } else if (cfg.multiSearchMode === 'rollout') {
        res = searchMultiplayerRollout(state, playerIndex, aliveCount, candidates, useRng, budget);
      } else {
        res = searchMultiplayerMaxNMCTS(state, playerIndex, aliveCount, candidates, useRng, budget);
      }
    }

    let chosen = res.plan;
    if (noiseScale > 0 && rng) chosen = { ...chosen, score: chosen.score + rng() * noiseScale };
    if (verifyPath) {
      const ordered = [chosen, ...ranked.filter(c => c !== chosen)];
      let verified = null;
      for (let i = 0; i < ordered.length; i++) {
        const pl = ordered[i];
        const shoeUses = pl.shoeUses !== undefined ? pl.shoeUses : (pl.shoe ? 1 : 0);
        const pathArr = findExactPath(player.pos, pl, roll + shoeUses * 3);
        if (pathArr) { verified = { ...pl, path: pathArr }; break; }
      }
      chosen = verified;
    }
    return { plan: chosen, candidates, chosenIdx: res.chosenIdx, searchProbs: res.searchProbs, simsDone: res.simsDone || 0 };
  }

  function choosePlan(state, playerIndex, roll, verifyPath = false, rng = null) {
    return choosePlanWithMeta(state, playerIndex, roll, verifyPath, rng).plan;
  }

  function chooseDiscard(state, playerIndex, kind, protectedName = null) {
    if (cfg.useVnDiscard) return chooseDiscardValueNet(state, playerIndex, kind, protectedName, w, net, cfg);
    const p = state.players[playerIndex];
    const bag = kind === 'weapon' ? p.weapons : p.tools;
    return pickBestDiscardIndexStatic(bag, kind, protectedName, w);
  }

  function crownChoice(state, winnerIndex) {
    if (cfg.useVnCrownChoice) return chooseCrownValueNet(state, winnerIndex, w, cp, net, cfg);
    return chooseCrownStatic(state, winnerIndex, w, cp);
  }

  return {
    weights: w,
    crownParams: cp,
    valueNet: net,
    searchConfig: cfg,
    choosePlan,
    choosePlanWithMeta,
    chooseDiscard,
    crownChoice,
    predictWinProbs: (st, out) => predictWinProbsAny(net, st, out)
  };
}

// =========================================================================
// ブラウザ版スタンドアロンJS (cpu_ai_v9.js) 出力
// =========================================================================
function exportBrowserAI(weights, crownParams, valueNetBundle, searchConfig = DEFAULT_SEARCH_CONFIG) {
  const baseSrc = BaseV81.exportBrowserBase(weights, crownParams);
  const cfgJson = JSON.stringify({ ...DEFAULT_SEARCH_CONFIG, ...searchConfig }, null, 2);
  const vnCode = VN9.getBrowserValueNetCode(valueNetBundle);

  const marker = '// === V8_1_MARKER ===';
  const idx = baseSrc.lastIndexOf(marker);
  if (idx < 0) throw new Error('exportBrowserBase marker not found');

  const prefix = baseSrc.slice(0, idx)
    .replace(
      '/* 素材サバイバル CPU v8.1 (厳密王冠勝率・防衛スイング + 動的ホライゾンUCB探索 + ValueNet v8.1) */',
      '/* 素材サバイバル CPU v9.0 (分離Residual ValueNet v9 + 蒸留PolicyNet + MaxN Chance-MCTS + タイマン真Min-Max Expectimax) */'
    )
    .replace(
      "id: 'v8.1', label: 'v8.1 王冠戦略・ValueNet (最強)', version: '8.1.0-crown-valuenet', delay: 280, weights: W, crownParams: CP, nextBombDir: null",
      "id: 'v9.0', label: 'v9.0 ValueNet v9・MaxN-MCTS (最強)', version: '9.0.0-step3-maxn-mcts', delay: 280, weights: W, crownParams: CP, nextBombDir: null, nextHammerDir: null"
    );

  // v8.4 の実証済みブラウザ高速ビットマスク補助関数（2346..3310行相当）を土台に v9 MaxN-MCTS を組み込む
  const v9Addition = `
// === v9.0 Step 3 エンジン: ValueNet v9 + PolicyNet + MaxN Chance-MCTS + タイマン真Min-Max ===
const S = ${cfgJson};
const ALT_WEAPON_ORDER = ['魔法の杖', '銃砲', '剣', '爆弾', 'ハンマー', '弓矢'];
${vnCode}

const CELL_TYPE_ID = new Uint8Array(CELL_COUNT);
const MOUNTAIN_RES_IDX = new Int8Array(CELL_COUNT).fill(-1);
const RES_TO_IDX = { squirrel: 0, wood: 1, iron: 2, powder: 3, crystal: 4 };
for (let cell = 0; cell < CELL_COUNT; cell++) {
  const x = cell % C, y = (cell / C) | 0, t = cellType(x, y);
  if (t === 'water') CELL_TYPE_ID[cell] = 1;
  else if (t === 'forest') CELL_TYPE_ID[cell] = 2;
  else if (t === 'mountain') { CELL_TYPE_ID[cell] = 3; MOUNTAIN_RES_IDX[cell] = RES_TO_IDX[mountainResource(x, y)]; }
  else if (t === 'village') CELL_TYPE_ID[cell] = 4;
  else if (t === 'crown') CELL_TYPE_ID[cell] = 5;
}

const VICTIMS_MASK = new Uint32Array(6 * CELL_COUNT * MASK_WORDS);
for (let rid = 0; rid < 6; rid++) {
  for (let tc = 0; tc < CELL_COUNT; tc++) {
    const aOff = (rid * CELL_COUNT + tc) * MASK_WORDS, tw = tc >>> 5, tb = 1 << (tc & 31);
    for (let w = 0; w < MASK_WORDS; w++) {
      let bits = ATTACKERS_MASK[aOff + w];
      while (bits !== 0) {
        const lsb = bits & -bits, fc = (w << 5) + (31 - Math.clz32(lsb));
        if (fc < CELL_COUNT) VICTIMS_MASK[(rid * CELL_COUNT + fc) * MASK_WORDS + tw] |= tb;
        bits ^= lsb;
      }
    }
  }
}

const WEAPON_META = {};
for (const name of WEAPON_RECIPES) {
  const r = recipes[name];
  WEAPON_META[name] = { name, rid: RANGE_TO_ID[r.range], dmg: r.dmg, knock: !!r.knock, isBomb: r.range === 'bomb', cost: r.cost };
}
function canHitCellFast(fc, tc, rid) {
  return (ATTACKERS_MASK[(rid * CELL_COUNT + tc) * MASK_WORDS + (fc >>> 5)] & (1 << (fc & 31))) !== 0;
}

const SCRATCH_E_DMG2 = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_DMG1 = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_CDMG2 = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_CDMG1 = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_STATIC2 = [0,1,2,3].map(() => new Uint32Array(MASK_WORDS));
const SCRATCH_E_STATIC1 = [0,1,2,3].map(() => new Uint32Array(MASK_WORDS));
const SCRATCH_BASE_THREAT = new Float32Array(CELL_COUNT);
const SCRATCH_BASE_THREAT_STAMP = new Int32Array(CELL_COUNT);
let baseThreatStamp = 0;
const SCRATCH_MY_HIT_MASK = new Uint32Array(MASK_WORDS);
const SCRATCH_TMP_STOP0 = new Uint32Array(MASK_WORDS);
const SCRATCH_TMP_STOP1 = new Uint32Array(MASK_WORDS);
const SCRATCH_TMP_STOP2 = new Uint32Array(MASK_WORDS);
const tmpPolLogitsB = new Float32Array(64);
const EMPTY_MADE = [];

function createBlankSimState() {
  return {
    players: [0,1,2,3].map(i => ({ index: i, pos: [0,0], heart: 3, res: { squirrel:0, wood:0, iron:0, powder:0, crystal:0 }, weapons: [], tools: [], alive: true })),
    current: 0, round: 1, winner: null
  };
}
function copyStateInto(dst, src) {
  for (let i = 0; i < 4; i++) {
    const sp = src.players[i], dp = dst.players[i];
    dp.pos[0] = sp.pos[0]; dp.pos[1] = sp.pos[1]; dp.heart = sp.heart; dp.alive = sp.alive;
    dp.res.squirrel = sp.res.squirrel; dp.res.wood = sp.res.wood; dp.res.iron = sp.res.iron; dp.res.powder = sp.res.powder; dp.res.crystal = sp.res.crystal;
    dp.weapons.length = sp.weapons.length; for (let j = 0; j < sp.weapons.length; j++) dp.weapons[j] = sp.weapons[j];
    dp.tools.length = sp.tools.length; for (let j = 0; j < sp.tools.length; j++) dp.tools[j] = sp.tools[j];
  }
  dst.current = src.current; dst.round = src.round; dst.winner = src.winner !== undefined && src.winner !== null ? src.winner : null;
  return dst;
}
function cloneStateFast(src) { return copyStateInto(createBlankSimState(), src); }
const SIM_POOL = Array.from({ length: 14 }, createBlankSimState);

function createRng(seed) {
  let a = seed >>> 0;
  return function() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fastEnumerateStops(player, roll) {
  const sx = player.pos[0], sy = player.pos[1], startIdx = sy * C + sx;
  let hasShoe = 0, ropeCount = 0;
  for (const t of player.tools) { if (t === '靴') hasShoe = 1; else if (t === 'ロープ') ropeCount++; }
  const rcMax = ropeCount > 2 ? 2 : ropeCount, results = [], base0 = (startIdx * 3) * 10;
  const off0_0 = (base0 + roll) * MASK_WORDS;
  for (let w = 0; w < MASK_WORDS; w++) {
    const m0 = STOP_MASK[off0_0 + w]; SCRATCH_TMP_STOP0[w] = m0; let bits = m0;
    while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
  }
  if (rcMax >= 1) {
    const off0_1 = (base0 + 10 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m1 = STOP_MASK[off0_1 + w]; SCRATCH_TMP_STOP1[w] = m1; let bits = m1 & ~SCRATCH_TMP_STOP0[w];
      while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
    }
  }
  if (rcMax >= 2) {
    const off0_2 = (base0 + 20 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m2 = STOP_MASK[off0_2 + w]; SCRATCH_TMP_STOP2[w] = m2; let bits = m2 & ~SCRATCH_TMP_STOP1[w];
      while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
    }
  }
  if (hasShoe) {
    const mv1 = roll + 3, off1_0 = (base0 + mv1) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m0 = STOP_MASK[off1_0 + w]; let bits = m0 & ~SCRATCH_TMP_STOP0[w];
      while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
      SCRATCH_TMP_STOP0[w] |= m0;
    }
    if (rcMax >= 1) {
      const off1_1 = (base0 + 10 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) {
        const m1 = STOP_MASK[off1_1 + w]; let bits = m1 & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w];
        while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
        SCRATCH_TMP_STOP1[w] |= m1;
      }
    }
    if (rcMax >= 2) {
      const off1_2 = (base0 + 20 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) {
        const m2 = STOP_MASK[off1_2 + w]; let bits = m2 & ~SCRATCH_TMP_STOP2[w] & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w];
        while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
      }
    }
  }
  return results;
}

function weaponsToRangeBits(weapons) {
  let b1 = 0, b2 = 0;
  for (let i = 0; i < weapons.length; i++) { const m = WEAPON_META[weapons[i]]; if (!m) continue; const bit = 1 << m.rid; b1 |= bit; if (m.dmg >= 2) b2 |= bit; }
  return b1 | (b2 << 6);
}
function buildThreatMaskFromReach(reachBuf, rOff, rangeBits, outMask, outOff) {
  outMask[outOff]=0; outMask[outOff+1]=0; outMask[outOff+2]=0; outMask[outOff+3]=0; outMask[outOff+4]=0; outMask[outOff+5]=0;
  if (rangeBits === 0) return;
  for (let w = 0; w < MASK_WORDS; w++) {
    let bits = reachBuf[rOff + w];
    while (bits !== 0) {
      const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb));
      if (cell < CELL_COUNT) {
        let rb = rangeBits;
        while (rb !== 0) {
          const rlsb = rb & -rb, rid = 31 - Math.clz32(rlsb), vOff = (rid * CELL_COUNT + cell) * MASK_WORDS;
          outMask[outOff]|=VICTIMS_MASK[vOff]; outMask[outOff+1]|=VICTIMS_MASK[vOff+1]; outMask[outOff+2]|=VICTIMS_MASK[vOff+2];
          outMask[outOff+3]|=VICTIMS_MASK[vOff+3]; outMask[outOff+4]|=VICTIMS_MASK[vOff+4]; outMask[outOff+5]|=VICTIMS_MASK[vOff+5];
          rb ^= rlsb;
        }
      }
      bits ^= lsb;
    }
  }
}

function buildTurnContextFast(playerIndex) {
  const me = state.players[playerIndex];
  let aliveCount = 0, minEnemyCenterDist = 99, enemiesLeftThisRound = 0, crownTieCount = 0;
  for (let i = 0; i < 4; i++) {
    const q = state.players[i]; if (!q.alive) continue; aliveCount++;
    if (i !== playerIndex) {
      const dc = CENTER_DIST[q.pos[1] * C + q.pos[0]];
      if (dc < minEnemyCenterDist) { minEnemyCenterDist = dc; crownTieCount = 1; } else if (dc === minEnemyCenterDist) crownTieCount++;
      if (i > playerIndex) enemiesLeftThisRound++;
    }
  }
  const turnsUntil = [0,0,0,0]; let step = 0;
  for (let off = 1; off <= 3; off++) { const idx = (playerIndex + off) % 4; if (state.players[idx].alive) turnsUntil[idx] = ++step; }
  const resEV = new Float32Array(5); let topNeedRes = null, topNeedVal = 0;
  for (let i = 0; i < 5; i++) { const k = R[i], ev = expectedResourceValue(me.res, k); resEV[i] = ev; if (me.res[k] < 8 && ev > topNeedVal) { topNeedVal = ev; topNeedRes = k; } }
  const myCrownGain = calcMyCrownGain(me.res, playerIndex), myCrownLossRisk = calcMyCrownLossRisk(me.res);
  const crownSwingValue = CP.crownBaseValue + myCrownGain * CP.crownGainScale + myCrownLossRisk * CP.crownDefenseScale;
  const myHeldBits = weaponsToRangeBits(me.weapons), myHeldR1 = myHeldBits & 63;
  SCRATCH_MY_HIT_MASK.fill(0);
  if (++baseThreatStamp >= 0x7ffffff0) { SCRATCH_BASE_THREAT_STAMP.fill(0); baseThreatStamp = 1; }
  const threatCacheStamp = baseThreatStamp;

  const enemies = [];
  for (let i = 0; i < 4; i++) {
    if (i === playerIndex) continue;
    const e = state.players[i]; if (!e.alive) continue;
    const eCell = e.pos[1] * C + e.pos[0]; let ropes = 0, hasShoe = 0;
    for (const t of e.tools) { if (t === 'ロープ') ropes++; else if (t === '靴') hasShoe = 1; }
    const reachBuf = SCRATCH_REACH[i]; fillReachMasks(reachBuf, eCell, ropes, hasShoe);
    const heldRanges = buildWeaponRangeList(e.weapons), heldByRange = new Int8Array(6); let hBits1 = 0, hBits2 = 0;
    for (const hr of heldRanges) { heldByRange[hr.rid] = hr.dmg; if (hr.dmg >= 2) hBits2 |= (1 << hr.rid); else hBits1 |= (1 << hr.rid); }
    const craftRanges = buildCraftableWeaponRangeList(e, heldByRange); let cBits1 = 0, cBits2 = 0;
    for (const cr of craftRanges) { if (cr.dmg >= 2) cBits2 |= (1 << cr.rid); else cBits1 |= (1 << cr.rid); }
    const vReachBuf = SCRATCH_VREACH[i], dmg2Buf = SCRATCH_E_DMG2[i], dmg1Buf = SCRATCH_E_DMG1[i], cDmg2Buf = SCRATCH_E_CDMG2[i], cDmg1Buf = SCRATCH_E_CDMG1[i];
    const hasHeld = heldRanges.length > 0, hasCraft = craftRanges.length > 0;
    if (hasHeld || hasCraft) {
      for (let r = 0; r < 6; r++) {
        const o = r * MASK_WORDS;
        if (hasHeld) { buildThreatMaskFromReach(reachBuf, o, hBits2, dmg2Buf, o); buildThreatMaskFromReach(reachBuf, o, hBits1, dmg1Buf, o); }
        if (hasCraft) {
          let anyV = 0; for (let k = 0; k < 6; k++) { const v = reachBuf[o+k] & VILLAGE_MASK[k]; vReachBuf[o+k] = v; anyV |= v; }
          if (anyV) { buildThreatMaskFromReach(vReachBuf, o, cBits2, cDmg2Buf, o); buildThreatMaskFromReach(vReachBuf, o, cBits1, cDmg1Buf, o); }
          else { for (let k = 0; k < 6; k++) { cDmg2Buf[o+k] = 0; cDmg1Buf[o+k] = 0; } }
        }
      }
    }
    const st2 = SCRATCH_E_STATIC2[i], st1 = SCRATCH_E_STATIC1[i]; st2.fill(0); st1.fill(0);
    for (let rb = hBits2; rb !== 0; ) { const lsb = rb & -rb, rid = 31 - Math.clz32(lsb), vOff = (rid * CELL_COUNT + eCell) * MASK_WORDS; for (let k = 0; k < 6; k++) st2[k] |= VICTIMS_MASK[vOff+k]; rb ^= lsb; }
    for (let rb = hBits1; rb !== 0; ) { const lsb = rb & -rb, rid = 31 - Math.clz32(lsb), vOff = (rid * CELL_COUNT + eCell) * MASK_WORDS; for (let k = 0; k < 6; k++) st1[k] |= VICTIMS_MASK[vOff+k]; rb ^= lsb; }
    for (let rb = myHeldR1; rb !== 0; ) { const lsb = rb & -rb, rid = 31 - Math.clz32(lsb), aOff = (rid * CELL_COUNT + eCell) * MASK_WORDS; for (let k = 0; k < 6; k++) SCRATCH_MY_HIT_MASK[k] |= ATTACKERS_MASK[aOff+k]; rb ^= lsb; }
    let wSum = 0; for (const wn of e.weapons) wSum += baseItemValue(wn);
    const resTotal = e.res.squirrel + e.res.wood + e.res.iron + e.res.powder + e.res.crystal;
    const threatScore = e.heart * 2.0 + wSum * 0.5 + resTotal * 0.25 + (CENTER_DIST[eCell] === minEnemyCenterDist ? 1.5 : 0);
    const alreadyMoved = (i < playerIndex), erc = ropes > 2 ? 2 : ropes;
    const nd = hasShoe ? (AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc] * 0.55 + AVG_NEXT_CENTER_DIST_SHOE[eCell * 3 + erc] * 0.45) : AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc];
    enemies.push({ index: i, player: e, cell: eCell, ropes, hasShoe, reachBuf, heldRanges, craftRanges, hasHeld, hasCraft, dmg2Buf, dmg1Buf, cDmg2Buf, cDmg1Buf, st2, st1, turnsUntil: turnsUntil[i], turnMult: Math.pow(W.threatTurnDecay, turnsUntil[i] - 1), threatScore, resTotal, alreadyMoved, r4ExpectedR5Dist: alreadyMoved ? nd : Math.max(0.5, nd - 1.8) });
  }
  const r5CrownProbs = new Float32Array(13);
  if ((5 - (state.round % 5)) === 5) fillR5CrownWinProbs(enemies, 0, -1, null, r5CrownProbs);
  return { aliveCount, minEnemyCenterDist, crownTieCount, enemiesLeftThisRound, myCrownGain, myCrownLossRisk, crownSwingValue, r5CrownProbs, enemies, topNeedRes, topNeedVal, resEV, myHeldBits, myHitMask: SCRATCH_MY_HIT_MASK, threatCacheStamp };
}

function addResCap(p, k, n) { const v = p.res[k] + n; p.res[k] = v > 8 ? 8 : v; }
function trimSimInv(p, protW) {
  while (p.weapons.length > 3) p.weapons.splice(pickBestDiscardIndex(p.weapons, 'weapon', protW || null), 1);
  while (p.tools.length > 2) p.tools.splice(pickBestDiscardIndex(p.tools, 'tool', null), 1);
}
function hammerLandingPosDir(attPos, targetPos, overrideDir) {
  let sx, sy;
  if (overrideDir) { sx = overrideDir.dx; sy = overrideDir.dy; }
  else { const dx = targetPos[0] - attPos[0], dy = targetPos[1] - attPos[1]; sx = dx > 0 ? 1 : dx < 0 ? -1 : 0; sy = dy > 0 ? 1 : dy < 0 ? -1 : 0; }
  if (!sx && !sy) return [targetPos[0], targetPos[1]];
  let x = targetPos[0], y = targetPos[1];
  while (true) { const nx = x + sx, ny = y + sy; if (nx < 0 || nx >= C || ny < 0 || ny >= C || cellType(nx, ny) === 'water') break; x = nx; y = ny; }
  return [x, y];
}
function smartHammerDirSim(sim, target) {
  let best = cardinalDirs[0], bestScore = -1e9;
  for (const d of cardinalDirs) {
    const [x, y] = hammerLandingPosDir(target.pos, target.pos, d); let nearest = 99;
    for (const p of sim.players) if (p.alive && p !== target) { const md = Math.abs(p.pos[0] - x) + Math.abs(p.pos[1] - y); if (md < nearest) nearest = md; }
    const sc = nearest * 2 + Math.abs(x - 6) + Math.abs(y - 6);
    if (sc > bestScore) { bestScore = sc; best = d; }
  }
  return best;
}
function computePoachProbFast(ctx, targetIdx, targetCell) {
  const tw = targetCell >>> 5, tb = 1 << (targetCell & 31); let maxP = 0;
  for (const other of ctx.enemies) {
    if (other.index === targetIdx || !other.hasHeld) continue;
    let hits = 0; for (let r = 0; r < 6; r++) { const idx = r * MASK_WORDS + tw; if (((other.dmg2Buf[idx] | other.dmg1Buf[idx]) & tb) !== 0) hits++; }
    const prob = (hits / 6) * other.turnMult; if (prob > maxP) maxP = prob;
  }
  return maxP;
}
function scoreSingleTargetHitV9(meRes, remWeapons, curTools, ec, meta, isDuel, isCrownSoon, attPos, ctx, overrideDir) {
  const t = ec.player, kill = t.heart <= meta.dmg, leaveOne = !kill && (t.heart - meta.dmg === 1), aggro = isDuel ? W.duelAggroMult : 1.0;
  let s = meta.dmg * W.atkDmgWeight;
  if (kill) {
    s += W.atkKillBonus;
    for (const k of R) { const g = Math.min(8 - meRes[k], t.res[k]); if (g > 0) s += g * Math.max(0.5, expectedResourceValue(meRes, k) * 0.4) * W.atkLootResWeight; }
    s += (mergedBagUpgradeGain(remWeapons, t.weapons, 'weapon', 3) + mergedBagUpgradeGain(curTools, t.tools, 'tool', 2) * 0.8) * W.atkLootWeaponWeight;
  } else if (leaveOne) {
    if (isDuel) s += W.atkDuelLeaveOneBonus;
    else s -= computePoachProbFast(ctx, ec.index, ec.cell) * W.atkPoachRiskPenalty * (1 + ec.resTotal * 0.08);
  }
  s += ec.threatScore * W.atkTargetThreatWeight * (kill ? 1.4 : 0.45 * meta.dmg);
  let knockPos = null;
  if (meta.knock && !kill) {
    knockPos = hammerLandingPosDir(attPos, t.pos, overrideDir);
    const cp = manhattan(knockPos, center) - manhattan(t.pos, center), sp = manhattan(knockPos, attPos) - manhattan(t.pos, attPos);
    if (cp > 0) s += cp * W.hammerKnockCenterWeight * (isCrownSoon ? 2.8 : 1.0);
    if (sp > 0) s += sp * W.hammerKnockSelfDistWeight;
  }
  return { score: s * aggro, kill, knockPos };
}
function bestAttackAtV9(pos, posCell, curRes, weapons, tools, ctx, isCrownSoon, useHeldMask) {
  if (!weapons.length) return null;
  if (useHeldMask && (ctx.myHitMask[posCell >>> 5] & (1 << (posCell & 31))) === 0) return null;
  let best = null, seenMask = 0; const isDuel = ctx.aliveCount === 2;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi], meta = WEAPON_META[wName]; if (!meta) continue;
    const wb = 1 << (meta.rid + (meta.knock ? 6 : 0)); if (seenMask & wb) continue; seenMask |= wb;
    const wCost = baseItemValue(wName) * W.atkWeaponCostWeight;
    let rem = null; const getRem = () => rem || (rem = weapons.filter((_, j) => j !== wi));
    if (meta.isBomb) {
      for (const d of cardinalDirs) {
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3; if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hit = 0, score = -wCost, firstT = -1, km = 0;
        for (const ec of ctx.enemies) if (Math.abs(ec.player.pos[0] - cx) + Math.abs(ec.player.pos[1] - cy) <= 1) {
          hit++; if (firstT === -1) firstT = ec.index;
          const res = scoreSingleTargetHitV9(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null);
          score += res.score; if (res.kill) km |= (1 << ec.index);
        }
        if (hit > 0 && score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: firstT, dir: d, score, killedMask: km, knockEnemyIdx: -1, knockPos: null };
      }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitCellFast(posCell, ec.cell, meta.rid)) continue;
        if (meta.knock && posCell === ec.cell && ec.player.heart > meta.dmg) {
          for (const d of cardinalDirs) {
            const res = scoreSingleTargetHitV9(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, d), score = res.score - wCost;
            if (score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: d, score, killedMask: 0, knockEnemyIdx: ec.index, knockPos: res.knockPos };
          }
        } else {
          const res = scoreSingleTargetHitV9(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null), score = res.score - wCost;
          if (score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: (meta.knock && posCell === ec.cell) ? cardinalDirs[0] : null, score, killedMask: res.kill ? (1 << ec.index) : 0, knockEnemyIdx: res.knockPos ? ec.index : -1, knockPos: res.knockPos };
        }
      }
    }
  }
  return best;
}
function enumerateAttacksAtV9(pos, posCell, curRes, weapons, tools, ctx, isCrownSoon) {
  const list = []; if (!weapons.length) return list;
  const isDuel = ctx.aliveCount === 2; let seenMask = 0;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi], meta = WEAPON_META[wName]; if (!meta) continue;
    const wb = 1 << (meta.rid + (meta.knock ? 6 : 0)); if (seenMask & wb) continue; seenMask |= wb;
    const wCost = baseItemValue(wName) * W.atkWeaponCostWeight, rem = weapons.filter((_, j) => j !== wi);
    if (meta.isBomb) {
      for (const d of cardinalDirs) {
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3; if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hit = 0, score = -wCost, firstT = -1, km = 0;
        for (const ec of ctx.enemies) if (Math.abs(ec.player.pos[0] - cx) + Math.abs(ec.player.pos[1] - cy) <= 1) {
          hit++; if (firstT === -1) firstT = ec.index;
          const res = scoreSingleTargetHitV9(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null);
          score += res.score; if (res.kill) km |= (1 << ec.index);
        }
        if (hit > 0) list.push({ weapon: wName, weaponIndex: wi, targetIndex: firstT, dir: d, score, killedMask: km, knockEnemyIdx: -1, knockPos: null });
      }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitCellFast(posCell, ec.cell, meta.rid)) continue;
        if (meta.knock && posCell === ec.cell && ec.player.heart > meta.dmg) {
          const seenDest = new Set();
          for (const d of cardinalDirs) {
            const res = scoreSingleTargetHitV9(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, d);
            const dk = res.knockPos[0] * 16 + res.knockPos[1]; if (seenDest.has(dk)) continue; seenDest.add(dk);
            list.push({ weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: d, score: res.score - wCost, killedMask: 0, knockEnemyIdx: ec.index, knockPos: res.knockPos });
          }
        } else {
          const res = scoreSingleTargetHitV9(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null);
          list.push({ weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: (meta.knock && posCell === ec.cell) ? cardinalDirs[0] : null, score: res.score - wCost, killedMask: res.kill ? (1 << ec.index) : 0, knockEnemyIdx: res.knockPos ? ec.index : -1, knockPos: res.knockPos });
        }
      }
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}
function evaluateThreatFastB(meHeart, pos, posCell, ctx, attack) {
  const km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  if (km === 0 && ki < 0 && SCRATCH_BASE_THREAT_STAMP[posCell] === ctx.threatCacheStamp) return SCRATCH_BASE_THREAT[posCell];
  const caution = ctx.aliveCount >= 3 ? W.multiplayerCautionMult : 1.0, pw = posCell >>> 5, pb = 1 << (posCell & 31), disc = W.enemyCraftThreatDiscount;
  let penalty = 0, totalWeightedExpDmg = 0;
  for (const ec of ctx.enemies) {
    if (km & (1 << ec.index)) continue;
    const isK = (ec.index === ki && kp), ePos = isK ? kp : ec.player.pos;
    let expDmg = 0, lethalProb = 0;
    if (isK) {
      if (ec.hasHeld) {
        const kc = ePos[1] * C + ePos[0], rc = ec.ropes > 2 ? 2 : ec.ropes, base = (kc * 3 + rc) * 10;
        for (let r = 1; r <= 6; r++) {
          let maxD = 0; const s1 = (base + r) * MASK_WORDS, s2 = ec.hasShoe ? (base + r + 3) * MASK_WORDS : -1;
          for (const hr of ec.heldRanges) { if (hr.dmg <= maxD) break; const aOff = (hr.rid * CELL_COUNT + posCell) * MASK_WORDS; if (masksIntersect(STOP_MASK, s1, ATTACKERS_MASK, aOff) || (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) maxD = hr.dmg; }
          if (maxD > 0) { expDmg += maxD; if (maxD >= meHeart) lethalProb += 1.0; }
        }
        expDmg /= 6; lethalProb /= 6;
      }
      let ms = 0; const kc = ePos[1] * C + ePos[0];
      for (const hr of ec.heldRanges) { if (hr.dmg <= ms) break; if (canHitCellFast(kc, posCell, hr.rid)) ms = hr.dmg; }
      if (ms > 0) penalty += ms * W.enemyStaticDmgPenalty * ec.turnMult;
    } else {
      if (ec.hasHeld || ec.hasCraft) {
        for (let r = 0; r < 6; r++) {
          const idx = r * MASK_WORDS + pw; let maxD = 0;
          if (ec.hasHeld) { if ((ec.dmg2Buf[idx] & pb) !== 0) maxD = 2; else if ((ec.dmg1Buf[idx] & pb) !== 0) maxD = 1; }
          let rd = maxD, rl = maxD >= meHeart ? 1.0 : 0.0;
          if (ec.hasCraft) {
            let cd = 0; if ((ec.cDmg2Buf[idx] & pb) !== 0) cd = 2; else if ((ec.cDmg1Buf[idx] & pb) !== 0) cd = 1;
            if (cd > maxD) { const eff = maxD + (cd - maxD) * disc; if (eff > rd) rd = eff; if (cd >= meHeart && rl < disc) rl = disc; }
          }
          if (rd > 0) expDmg += rd; if (rl > 0) lethalProb += rl;
        }
        expDmg /= 6; lethalProb /= 6;
      }
      let ms = 0; if ((ec.st2[pw] & pb) !== 0) ms = 2; else if ((ec.st1[pw] & pb) !== 0) ms = 1;
      if (ms > 0) penalty += ms * W.enemyStaticDmgPenalty * ec.turnMult;
    }
    if (expDmg > 0 || lethalProb > 0) { penalty += (expDmg * W.enemyMoveDmgPenalty + lethalProb * W.enemyMoveLethalPenalty) * ec.turnMult; totalWeightedExpDmg += expDmg * ec.turnMult; }
    if (meHeart === 1) { const ed = Math.abs(pos[0] - ePos[0]) + Math.abs(pos[1] - ePos[1]); if (ed <= 3) penalty += Math.max(0, W.enemyNearHp1Penalty - ed * 0.8) * ec.turnMult; }
  }
  if (totalWeightedExpDmg >= meHeart * 0.75) penalty += (totalWeightedExpDmg - meHeart * 0.75) * W.enemyMoveLethalPenalty * 0.5;
  const out = penalty * caution;
  if (km === 0 && ki < 0) { SCRATCH_BASE_THREAT[posCell] = out; SCRATCH_BASE_THREAT_STAMP[posCell] = ctx.threatCacheStamp; }
  return out;
}
function evaluateNextTurnKillSetupFastB(posCell, remWeapons, remTools, ctx, attack, preBits) {
  if (!remWeapons.length) return 0;
  const bits = preBits >= 0 ? preBits : weaponsToRangeBits(remWeapons);
  const r2Bits = bits >>> 6, r1Bits = (bits & 63) & ~r2Bits;
  if (!r2Bits && !r1Bits) return 0;
  const km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  let ropes = 0, hasShoe = 0; for (const t of remTools) { if (t === 'ロープ') ropes++; else if (t === '靴') hasShoe = 1; }
  const baseStop = (posCell * 3 + (ropes > 2 ? 2 : ropes)) * 10;
  let bestVal = 0;
  for (const ec of ctx.enemies) {
    if (km & (1 << ec.index)) continue;
    const eCell = (ec.index === ki && kp) ? (kp[1] * C + kp[0]) : ec.cell, eh = ec.player.heart;
    let a2_0=0,a2_1=0,a2_2=0,a2_3=0,a2_4=0,a2_5=0, a1_0=0,a1_1=0,a1_2=0,a1_3=0,a1_4=0,a1_5=0;
    for (let rb = r2Bits; rb; ) { const l = rb & -rb, off = ((31 - Math.clz32(l)) * CELL_COUNT + eCell) * MASK_WORDS; a2_0|=ATTACKERS_MASK[off]; a2_1|=ATTACKERS_MASK[off+1]; a2_2|=ATTACKERS_MASK[off+2]; a2_3|=ATTACKERS_MASK[off+3]; a2_4|=ATTACKERS_MASK[off+4]; a2_5|=ATTACKERS_MASK[off+5]; rb^=l; }
    for (let rb = r1Bits; rb; ) { const l = rb & -rb, off = ((31 - Math.clz32(l)) * CELL_COUNT + eCell) * MASK_WORDS; a1_0|=ATTACKERS_MASK[off]; a1_1|=ATTACKERS_MASK[off+1]; a1_2|=ATTACKERS_MASK[off+2]; a1_3|=ATTACKERS_MASK[off+3]; a1_4|=ATTACKERS_MASK[off+4]; a1_5|=ATTACKERS_MASK[off+5]; rb^=l; }
    const v2 = 2 >= eh ? 1.5 : 1.3, v1 = 1 >= eh ? 1.5 : 0.65; let ps = 0;
    for (let r = 1; r <= 6; r++) {
      const s1 = (baseStop + r) * MASK_WORDS;
      let m0=STOP_MASK[s1],m1=STOP_MASK[s1+1],m2=STOP_MASK[s1+2],m3=STOP_MASK[s1+3],m4=STOP_MASK[s1+4],m5=STOP_MASK[s1+5];
      if (hasShoe) { const s2 = (baseStop + r + 3) * MASK_WORDS; m0|=STOP_MASK[s2]; m1|=STOP_MASK[s2+1]; m2|=STOP_MASK[s2+2]; m3|=STOP_MASK[s2+3]; m4|=STOP_MASK[s2+4]; m5|=STOP_MASK[s2+5]; }
      if (r2Bits && ((m0&a2_0)|(m1&a2_1)|(m2&a2_2)|(m3&a2_3)|(m4&a2_4)|(m5&a2_5))) ps += v2;
      else if (r1Bits && ((m0&a1_0)|(m1&a1_1)|(m2&a1_2)|(m3&a1_3)|(m4&a1_4)|(m5&a1_5))) ps += v1;
    }
    const ev = ps / 6; if (ev > bestVal) bestVal = ev;
  }
  return bestVal * W.nextTurnKillSetupWeight * (ctx.aliveCount === 2 ? W.duelAggroMult : 1.0);
}
function craftWithSeedItemB(initRes, initWeapons, initTools, seedName, protectSeed) {
  const r = recipes[seedName]; if (!r || !canAfford(initRes, r.cost)) return null;
  const isW = r.kind === 'weapon';
  const add1 = evalAddOrReplace(isW ? initWeapons : initTools, seedName, r.kind, isW ? 3 : 2, null);
  if (add1.gain <= -1e17) return null;
  const res1 = { ...initRes }, cost1 = recipeResourceCost(r.cost, res1);
  for (const ck in r.cost) res1[ck] -= r.cost[ck];
  const rest = greedyCraftFrom(res1, isW ? add1.nextBag : initWeapons.slice(), isW ? initTools.slice() : add1.nextBag, (isW && protectSeed) ? seedName : null);
  return { res: rest.res, weapons: rest.weapons, tools: rest.tools, made: [seedName, ...rest.made], discardWeapons: (isW && add1.discarded) ? [add1.discarded, ...rest.discardWeapons] : rest.discardWeapons, discardTools: (!isW && add1.discarded) ? [add1.discarded, ...rest.discardTools] : rest.discardTools, netScore: add1.gain - cost1 + rest.netScore, spentResVal: cost1 + rest.spentResVal };
}
function craftCrownDumpB(initRes, initWeapons, initTools) {
  const res = { ...initRes }; let weapons = initWeapons.slice(), tools = initTools.slice();
  const made = [], discardWeapons = [], discardTools = []; let netScore = 0, spentResVal = 0;
  for (let g = 0; g < 5; g++) {
    let bestC = null, bestM = 0, bestN = 0, bestCo = 0, bestR = null;
    for (const name of CRAFT_PRIORITY) {
      const r = recipes[name]; if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon', ev = evalAddOrReplace(isW ? weapons : tools, name, r.kind, isW ? 3 : 2, null);
      if (ev.gain < -0.5) continue;
      let ds = 0; for (const ck in r.cost) ds += r.cost[ck] * resourceStrategicWeight(ck) * (res[ck] >= 2 ? 1.8 : 1.0);
      const co = recipeResourceCost(r.cost, res), m = ev.gain + ds * 1.4;
      if (m > bestM) { bestM = m; bestN = ev.gain - co; bestCo = co; bestC = name; bestR = ev; }
    }
    if (!bestC) break;
    const r = recipes[bestC]; for (const ck in r.cost) res[ck] -= r.cost[ck];
    if (r.kind === 'weapon') { weapons = bestR.nextBag; if (bestR.discarded) discardWeapons.push(bestR.discarded); }
    else { tools = bestR.nextBag; if (bestR.discarded) discardTools.push(bestR.discarded); }
    made.push(bestC); netScore += bestN; spentResVal += bestCo;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}
function getToolsAfterMoveB(player, node) {
  const su = node.shoeUses || 0, ru = node.ropeUses || 0; if (!su && !ru) return player.tools;
  const ct = player.tools.slice();
  for (let s = 0; s < su; s++) { const i = ct.indexOf('靴'); if (i >= 0) ct.splice(i, 1); }
  for (let r = 0; r < ru; r++) { const i = ct.indexOf('ロープ'); if (i >= 0) ct.splice(i, 1); }
  return ct;
}
function scorePlanComponentsB(player, node, ctx, readyCraftVal, crafted, attack, isVariant, isUnchW) {
  const pos = [node.x, node.y], posCell = node.cell !== undefined ? node.cell : (node.y * C + node.x);
  const tid = CELL_TYPE_ID[posCell], isV = (tid === 4);
  const su = node.shoeUses || 0, ru = node.ropeUses || 0, tc = 5 - (state.round % 5), isR5 = (tc === 5), isR4 = (tc === 1), isR3 = (tc === 2);
  let score = 0;
  if (tid === 2) score = W.forestGainMult * (ctx.resEV[1] + ctx.resEV[0]) * 0.5 - ((player.res.wood > 6 ? player.res.wood - 6 : 0) + (player.res.squirrel > 6 ? player.res.squirrel - 6 : 0)) * 0.5 * W.overflowPenalty;
  else if (tid === 3) { const ri = MOUNTAIN_RES_IDX[posCell], am = player.res[R[ri]]; score = W.mountainGainMult * ctx.resEV[ri] - (am > 6 ? am - 6 : 0) * W.overflowPenalty; }
  if (isV) score += crafted.netScore + W.villageBase;
  if (attack) score += attack.score;
  const threat = evaluateThreatFastB(player.heart, pos, posCell, ctx, attack);
  score -= threat;
  const dCenter = CENTER_DIST[posCell], km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  let remR = 0, remS = 0; for (const t of crafted.tools) { if (t === 'ロープ') remR++; else if (t === '靴') remS = 1; }
  let crownWinProb = 0, crownScore = 0, shoeCostMult = 1.0;
  if (isR5) {
    if (km !== 0 || ki >= 0) { fillR5CrownWinProbs(ctx.enemies, km, ki, kp, tmpCrownProbs); crownWinProb = tmpCrownProbs[dCenter]; }
    else crownWinProb = ctx.r5CrownProbs[dCenter];
    let sw = ctx.crownSwingValue, pl = ctx.myCrownLossRisk;
    if (isV && crafted.made.length > 0) { pl = calcMyCrownLossRisk(crafted.res); sw = CP.crownBaseValue + ctx.myCrownGain * CP.crownGainScale + pl * CP.crownDefenseScale; }
    crownScore = crownWinProb * sw * CP.crownR5Scale;
    if (crownWinProb > 0.75) crownScore += Math.min(dCenter, 4) * CP.crownR5SafetyBonus;
    if (isV && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - pl) * CP.crownSpendDefenseMult;
    if (su > 0 && crownWinProb >= 0.55) shoeCostMult = Math.max(0.45, 1.0 - CP.crownShoeRelief * crownWinProb);
  } else if (isR4) {
    crownWinProb = calcR4CrownProspect(posCell, remR, remS, ctx, km, ki, kp);
    let pl = ctx.myCrownLossRisk; if (isV && crafted.made.length > 0) pl = calcMyCrownLossRisk(crafted.res);
    crownScore = crownWinProb * ctx.crownSwingValue * CP.crownR4Scale + (14 - Math.min(14, DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14)) * 0.08;
    if (isV && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - pl) * CP.crownSpendDefenseMult * 0.55;
  } else if (isR3) {
    crownScore = (14 - Math.min(14, DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14)) * CP.crownR3Scale * Math.min(2.0, 0.5 + ctx.crownSwingValue / 14.0);
  } else crownScore = (12 - dCenter) * W.crownNormalWeight;
  score += crownScore;
  if (!isV && readyCraftVal > 0 && DIST_TO_VILLAGE[posCell] < 255) score += readyCraftVal * W.villageApproachWeight / (1 + DIST_TO_VILLAGE[posCell] * 0.45);
  if (ctx.topNeedRes && !isV && DIST_TO_RES[ctx.topNeedRes][posCell] < 255) score += ctx.topNeedVal * W.resApproachWeight / (1 + DIST_TO_RES[ctx.topNeedRes][posCell] * 0.5);
  const remW = attack ? crafted.weapons.filter((_, idx) => idx !== attack.weaponIndex) : crafted.weapons;
  if (remW.length && W.nextTurnKillSetupWeight > 0) score += evaluateNextTurnKillSetupFastB(posCell, remW, crafted.tools, ctx, attack, (isUnchW && !attack) ? ctx.myHeldBits : -1);
  score += MOBILITY_SCORE[posCell] * W.mobilityWeight;
  score -= su * W.costShoe * shoeCostMult + ru * W.costRope + (node.estimatedDistance || 0) * W.distPenalty;
  return { x: node.x, y: node.y, cell: posCell, shoe: su > 0, shoeUses: su, rope: ru > 0, ropeUses: ru, estimatedDistance: node.estimatedDistance, score, crownWinProb, crownScore, threat, craft: crafted.made, discardWeapons: crafted.discardWeapons, discardTools: crafted.discardTools, attack, _crafted: crafted, _isVariant: !!isVariant };
}
function chooseBestVillagePlanV9(pos, posCell, player, curTools, ctx, isCrownSoon) {
  const baseCraft = greedyCraftFrom(player.res, player.weapons, curTools, null);
  const baseAtk = bestAttackAtV9(pos, posCell, baseCraft.res, baseCraft.weapons, baseCraft.tools, ctx, isCrownSoon, false);
  const baseThreat = evaluateThreatFastB(player.heart, pos, posCell, ctx, baseAtk);
  let bestPlan = { craft: baseCraft, attack: baseAtk, threat: baseThreat, comboScore: baseCraft.netScore + (baseAtk ? baseAtk.score : 0) - baseThreat };
  for (const name of WEAPON_RECIPES) {
    const meta = WEAPON_META[name]; if (!canAfford(player.res, meta.cost)) continue;
    if (!ctx.enemies.some(ec => canHitCellFast(posCell, ec.cell, meta.rid))) continue;
    const craftObj = craftWithSeedItemB(player.res, player.weapons, curTools, name, true); if (!craftObj) continue;
    const atk = bestAttackAtV9(pos, posCell, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, false);
    const threat = evaluateThreatFastB(player.heart, pos, posCell, ctx, atk);
    const cs = craftObj.netScore + (atk ? atk.score : 0) - threat;
    if (cs > bestPlan.comboScore) bestPlan = { craft: craftObj, attack: atk, threat, comboScore: cs };
  }
  return bestPlan;
}
function evaluateBasePlanV9(player, node, ctx, readyCraftVal) {
  const pos = [node.x, node.y], posCell = node.cell !== undefined ? node.cell : (node.y * C + node.x);
  const curTools = getToolsAfterMoveB(player, node), tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc === 1);
  if (CELL_TYPE_ID[posCell] === 4) {
    const vp = chooseBestVillagePlanV9(pos, posCell, player, curTools, ctx, isCrownSoon);
    return scorePlanComponentsB(player, node, ctx, readyCraftVal, vp.craft, vp.attack, false, false);
  }
  const crafted = { res: player.res, weapons: player.weapons, tools: curTools, made: EMPTY_MADE, discardWeapons: EMPTY_MADE, discardTools: EMPTY_MADE, netScore: 0, spentResVal: 0 };
  const attack = bestAttackAtV9(pos, posCell, player.res, player.weapons, curTools, ctx, isCrownSoon, true);
  return scorePlanComponentsB(player, node, ctx, readyCraftVal, crafted, attack, false, true);
}

function applyDamageSim(sim, targetIdx, dmg, attacker) {
  const q = sim.players[targetIdx]; if (!q.alive) return; q.heart -= dmg;
  if (q.heart <= 0) {
    q.heart = 0; q.alive = false;
    for (const k of R) { addResCap(attacker, k, q.res[k]); q.res[k] = 0; }
    for (const w of q.weapons) attacker.weapons.push(w); for (const t of q.tools) attacker.tools.push(t);
    q.weapons.length = 0; q.tools.length = 0; trimSimInv(attacker, null);
  }
}
function staticCrownScoreSim(sim, winnerIdx, k) {
  const winner = sim.players[winnerIdx]; let available = 0, leaderHeld = 0;
  for (let j = 0; j < 4; j++) { const p = sim.players[j]; if (j !== winnerIdx && p.alive) { available += p.res[k]; if (p.res[k] > leaderHeld) leaderHeld = p.res[k]; } }
  const cap = 8 - winner.res[k], take = Math.min(cap, available), waste = Math.max(0, available - cap);
  const ev = expectedResourceValue(winner.res, k), sw = resourceStrategicWeight(k);
  return { available, score: take * CP.crownChoiceTakeBoost * sw * (0.7 + ev * 0.16) + available * W.crownDenialWeight * CP.crownChoiceDenialMult * sw + leaderHeld * 0.28 * W.crownDenialWeight * sw - waste * W.crownWastePenalty };
}
function crownChoiceStaticSim(sim, winnerIdx) {
  let bestK = R[0], bestS = -1e18;
  for (const k of R) { const s = staticCrownScoreSim(sim, winnerIdx, k).score; if (s > bestS) { bestS = s; bestK = k; } }
  return bestK;
}
function crownChoiceValueNetSim(simSrc, winnerIdx) {
  let firstAlive = -1; for (let i = 0; i < 4; i++) if (simSrc.players[i].alive) { firstAlive = i; break; }
  if (firstAlive < 0) return R[0];
  const sim = SIM_POOL[10]; let anyAvail = false, bestK = R[0], bestVal = -1e18;
  for (const k of R) {
    const stInfo = staticCrownScoreSim(simSrc, winnerIdx, k); if (stInfo.available <= 0) continue;
    anyAvail = true; copyStateInto(sim, simSrc);
    const winP = sim.players[winnerIdx]; let got = 0;
    for (let j = 0; j < 4; j++) if (j !== winnerIdx && sim.players[j].alive) { got += sim.players[j].res[k]; sim.players[j].res[k] = 0; }
    addResCap(winP, k, got); sim.round = simSrc.round + 1; sim.current = firstAlive;
    const val = predictWinProbs(sim)[winnerIdx] * 100.0 + stInfo.score * S.crownStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestK = k; }
  }
  return anyAvail ? bestK : crownChoiceStaticSim(simSrc, winnerIdx);
}
function crownChoiceV9(winner) {
  const wIdx = state.players.indexOf(winner);
  if (wIdx < 0) return crownChoice(winner);
  return S.useVnCrownChoice ? crownChoiceValueNetSim(state, wIdx) : crownChoiceStaticSim(state, wIdx);
}
function chooseDiscardV9(player, kind, protectedName) {
  const bag = kind === 'weapon' ? player.weapons : player.tools;
  if (!S.useVnDiscard || bag.length <= 1) return pickBestDiscardIndex(bag, kind, protectedName || null);
  const pIdx = state.players.indexOf(player);
  if (pIdx < 0) return pickBestDiscardIndex(bag, kind, protectedName || null);
  let protCount = 0; if (protectedName) for (const x of bag) if (x === protectedName) protCount++;
  const candIndices = [], seen = new Set();
  for (let i = 0; i < bag.length; i++) {
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    if (seen.has(bag[i])) continue; seen.add(bag[i]); candIndices.push(i);
  }
  if (candIndices.length === 0) return bag.length - 1;
  if (candIndices.length === 1) return candIndices[0];
  let nextCur = pIdx, nextRound = state.round;
  if (!protectedName) {
    let nxt = pIdx; do { nxt = (nxt + 1) % 4; } while (!state.players[nxt].alive && nxt !== pIdx);
    if (nxt !== pIdx) { nextCur = nxt; if (nxt <= pIdx) nextRound = state.round + 1; }
  }
  const sim = SIM_POOL[11]; let bestIdx = candIndices[0], bestVal = -1e18;
  for (const idx of candIndices) {
    copyStateInto(sim, state);
    const sp = sim.players[pIdx], sBag = kind === 'weapon' ? sp.weapons : sp.tools;
    sBag.splice(idx, 1); sim.current = nextCur; sim.round = nextRound;
    const val = predictWinProbs(sim)[pIdx] * 100.0 + bagValue(sBag, kind) * S.discardStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestIdx = idx; }
  }
  return bestIdx;
}
function runCrownSim(sim, rng) {
  let minD = 99; const alive = [];
  for (const p of sim.players) { if (!p.alive) continue; alive.push(p); const d = CENTER_DIST[p.pos[1] * C + p.pos[0]]; if (d < minD) minD = d; }
  if (alive.length <= 1) return;
  const cands = alive.filter(p => CENTER_DIST[p.pos[1] * C + p.pos[0]] === minD);
  const winner = cands.length === 1 ? cands[0] : cands[Math.floor(rng() * cands.length)];
  const k = S.useVnCrownInRollout ? crownChoiceValueNetSim(sim, winner.index) : crownChoiceStaticSim(sim, winner.index);
  let got = 0; for (const p of sim.players) if (p !== winner && p.alive) { got += p.res[k]; p.res[k] = 0; }
  addResCap(winner, k, got);
}
function withSimState(sim, fn) { const orig = state; state = sim; try { return fn(); } finally { state = orig; } }
function chooseFastPlanSim(sim, playerIndex, roll) {
  return withSimState(sim, () => {
    const player = sim.players[playerIndex], ctx = buildTurnContextFast(playerIndex);
    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
    const stops = fastEnumerateStops(player, roll); if (!stops.length) return null;
    let best = null;
    for (let i = 0; i < stops.length; i++) { const pl = evaluateBasePlanV9(player, stops[i], ctx, readyCraftVal); if (!best || pl.score > best.score) best = pl; }
    return best;
  });
}
function pickTopMPlansSim(sim, playerIndex, roll, topM, includeHold) {
  return withSimState(sim, () => {
    const player = sim.players[playerIndex], ctx = buildTurnContextFast(playerIndex);
    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
    const stops = fastEnumerateStops(player, roll); if (!stops.length) return [];
    const top = [];
    for (let i = 0; i < stops.length; i++) {
      const pl = evaluateBasePlanV9(player, stops[i], ctx, readyCraftVal);
      if (top.length < topM) { top.push(pl); let j = top.length - 1; while (j > 0 && top[j].score > top[j-1].score) { const t = top[j]; top[j] = top[j-1]; top[j-1] = t; j--; } }
      else if (pl.score > top[topM-1].score) { top[topM-1] = pl; let j = topM - 1; while (j > 0 && top[j].score > top[j-1].score) { const t = top[j]; top[j] = top[j-1]; top[j-1] = t; j--; } }
    }
    if (includeHold && top.length > 0 && top[0].attack && !top[0].attack.killedMask) {
      top.push(scorePlanComponentsB(player, top[0], ctx, readyCraftVal, top[0]._crafted, null, true, false));
    }
    return top;
  });
}
function applyPlanSim(sim, cur, plan, rng, expectedSquare) {
  const p = sim.players[cur];
  if (plan) {
    const su = plan.shoeUses || 0, ru = plan.ropeUses || 0;
    for (let s = 0; s < su; s++) { const i = p.tools.indexOf('靴'); if (i >= 0) p.tools.splice(i, 1); }
    for (let r = 0; r < ru; r++) { const i = p.tools.indexOf('ロープ'); if (i >= 0) p.tools.splice(i, 1); }
    p.pos[0] = plan.x; p.pos[1] = plan.y;
    const pCell = plan.y * C + plan.x, tid = CELL_TYPE_ID[pCell];
    if (tid === 2) {
      if (expectedSquare) { addResCap(p, 'squirrel', 1); addResCap(p, 'wood', 1); }
      else { const d = 1 + Math.floor(rng() * 6); addResCap(p, (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2)); }
    } else if (tid === 3) {
      const mk = R[MOUNTAIN_RES_IDX[pCell]];
      if (expectedSquare) addResCap(p, mk, 1);
      else { const d = 1 + Math.floor(rng() * 6); if (d > 1) addResCap(p, mk, d <= 3 ? 1 : d <= 5 ? 2 : 3); }
    } else if (tid === 4 && plan.craft && plan.craft.length) {
      for (const name of plan.craft) { const r = recipes[name]; if (!r || !canAfford(p.res, r.cost)) continue; for (const ck in r.cost) p.res[ck] -= r.cost[ck]; (r.kind === 'weapon' ? p.weapons : p.tools).push(name); }
      if (plan.discardWeapons) for (const dn of plan.discardWeapons) { if (p.weapons.length <= 3) break; const i = p.weapons.indexOf(dn); if (i >= 0) p.weapons.splice(i, 1); }
      if (plan.discardTools) for (const dn of plan.discardTools) { if (p.tools.length <= 2) break; const i = p.tools.indexOf(dn); if (i >= 0) p.tools.splice(i, 1); }
      trimSimInv(p, plan.attack ? plan.attack.weapon : null);
    }
    if (plan.attack) {
      const atk = plan.attack; let wi = atk.weaponIndex;
      if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
      if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
        const meta = WEAPON_META[atk.weapon]; p.weapons.splice(wi, 1);
        if (meta.isBomb) {
          const dir = atk.dir || cardinalDirs[0], bx = p.pos[0] + dir.dx * 3, by = p.pos[1] + dir.dy * 3;
          if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) for (let j = 0; j < 4; j++) { if (j === cur) continue; const q = sim.players[j]; if (q.alive && Math.abs(q.pos[0] - bx) + Math.abs(q.pos[1] - by) <= 1) applyDamageSim(sim, j, meta.dmg, p); }
        } else {
          const ti = atk.targetIndex, t = sim.players[ti];
          if (t && t.alive && canHitCellFast(pCell, t.pos[1] * C + t.pos[0], meta.rid)) {
            const dx = t.pos[0] - p.pos[0], dy = t.pos[1] - p.pos[1];
            applyDamageSim(sim, ti, meta.dmg, p);
            if (meta.knock && t.alive) {
              const dest = hammerLandingPosDir(p.pos, t.pos, (dx === 0 && dy === 0) ? (atk.dir || smartHammerDirSim(sim, t)) : null);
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
  let next = cur; do { next = (next + 1) % 4; } while (!sim.players[next].alive && next !== cur);
  if (next <= cur) { if (sim.round % 5 === 0) runCrownSim(sim, rng); sim.round++; }
  sim.current = next;
}
function evaluateStateValue(sim, meIdx) {
  const me = sim.players[meIdx];
  if (sim.winner === meIdx) return 100.5 - sim.round * 0.004;
  if (!me.alive) return -0.5 + sim.round * 0.004;
  return predictWinProbs(sim)[meIdx] * 100.0;
}
function evaluateStateProbsVecB(sim, outVec) {
  if (sim.winner !== null && sim.winner !== undefined) { outVec[0]=0; outVec[1]=0; outVec[2]=0; outVec[3]=0; outVec[sim.winner]=1.0; return outVec; }
  const p = predictWinProbs(sim); outVec[0]=p[0]; outVec[1]=p[1]; outVec[2]=p[2]; outVec[3]=p[3]; return outVec;
}
function planSignatureB(pl) {
  const cr = (pl.craft && pl.craft.length) ? pl.craft.join(',') : '';
  const ak = pl.attack ? (pl.attack.weapon + ':' + pl.attack.targetIndex + ':' + (pl.attack.dir ? pl.attack.dir.n : '')) : 'NONE';
  return pl.x + ',' + pl.y + ',' + (pl.shoeUses || 0) + ',' + (pl.ropeUses || 0) + '|' + cr + '|' + ak;
}
function generateVillageVariantsB(player, base, ctx, readyCraftVal, isCrownSoon, pushVariant) {
  const resSum = player.res.squirrel + player.res.wood + player.res.iron + player.res.powder + player.res.crystal;
  if (resSum <= 0) return;
  const pos = [base.x, base.y], posCell = base.cell, curTools = getToolsAfterMoveB(player, base);
  const seen = new Set([(base.craft || []).join(',')]);
  const tryCraft = craftObj => {
    if (!craftObj) return; const ck = craftObj.made.join(','); if (seen.has(ck)) return; seen.add(ck);
    const atk = bestAttackAtV9(pos, posCell, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, false);
    pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, craftObj, atk, true, false));
    if (atk && !atk.killedMask) pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, craftObj, null, true, false));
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
function selectCandidatesV9B(ranked, player, playerIndex, ctx, readyCraftVal, roll) {
  const aliveCount = ctx.aliveCount, baseK = aliveCount === 2 ? S.duelTopK : S.rolloutTopK;
  const selected = ranked.slice(0, baseK), pickedSig = new Set(selected.map(planSignatureB)), rest = ranked.slice(baseK);
  if (rest.length > 0) {
    if (aliveCount >= 3) {
      const crownRem = (5 - (state.round % 5)) % 5;
      if ((crownRem === 0 || crownRem === 1) && S.crownExtraK > 0) {
        const scored = [];
        for (const c of rest) { if ((c.crownWinProb || 0) < 0.15) continue; scored.push({ c, s: (c.crownWinProb || 0) * 26.0 - (c.threat || 0) * 0.45 + (c.attack ? c.attack.score * 0.35 : 0) }); }
        scored.sort((a, b) => b.s - a.s);
        let added = 0; for (let i = 0; i < scored.length && added < S.crownExtraK; i++) { const sig = planSignatureB(scored[i].c); if (!pickedSig.has(sig)) { selected.push(scored[i].c); pickedSig.add(sig); added++; } }
      }
    } else if (aliveCount === 2 && S.duelChaseExtraK > 0) {
      const opp = state.players.find((q, i) => i !== playerIndex && q.alive);
      if (opp) {
        const myHas2 = player.weapons.some(wn => WEAPON_META[wn] && WEAPON_META[wn].dmg >= 2);
        if (player.heart > opp.heart || (player.heart === opp.heart && myHas2 && player.weapons.length >= opp.weapons.length)) {
          const scored = rest.map(c => ({ c, s: -(Math.abs(c.x - opp.pos[0]) + Math.abs(c.y - opp.pos[1])) * 2.5 - (c.threat || 0) * 0.6 + (c.attack ? c.attack.score * 0.5 : 0) })).sort((a, b) => b.s - a.s);
          let added = 0; for (let i = 0; i < scored.length && added < S.duelChaseExtraK; i++) { const sig = planSignatureB(scored[i].c); if (!pickedSig.has(sig)) { selected.push(scored[i].c); pickedSig.add(sig); added++; } }
        }
      }
    }
  }
  if (!S.enableVariants || selected.length === 0) return selected;

  const tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc === 1);
  const variantPool = [], variantSigs = new Set(pickedSig);
  const pushVariant = pl => { if (!pl) return; const sig = planSignatureB(pl); if (variantSigs.has(sig)) return; variantSigs.add(sig); variantPool.push(pl); };
  const scanCount = Math.min(selected.length, S.variantStopScanK);
  let villageScanned = false;
  for (let si = 0; si < scanCount; si++) {
    const base = selected[si], crafted = base._crafted, pos = [base.x, base.y], posCell = base.cell;
    if (base.attack && (!base.attack.killedMask || (player.heart <= 2 && base.threat >= 8.0))) pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, null, true, false));
    const allAtks = enumerateAttacksAtV9(pos, posCell, crafted.res, crafted.weapons, crafted.tools, ctx, isCrownSoon);
    if (allAtks.length > 0) {
      const baseAtk = base.attack;
      if (!baseAtk) pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, allAtks[0], true, false));
      else {
        const addedTargets = new Set([baseAtk.targetIndex]); let addedAltW = false, addedAltDir = false;
        for (const a of allAtks) {
          if (a.weapon === baseAtk.weapon && a.targetIndex === baseAtk.targetIndex && ((a.dir ? a.dir.n : '') === (baseAtk.dir ? baseAtk.dir.n : ''))) continue;
          if (!addedTargets.has(a.targetIndex)) { addedTargets.add(a.targetIndex); pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, a, true, false)); }
          else if (a.targetIndex === baseAtk.targetIndex && a.weapon !== baseAtk.weapon && !addedAltW) { addedAltW = true; pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, a, true, false)); }
          else if (a.weapon === baseAtk.weapon && a.dir && (!baseAtk.dir || a.dir.n !== baseAtk.dir.n) && !addedAltDir) { addedAltDir = true; pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, a, true, false)); }
        }
      }
    }
    if (CELL_TYPE_ID[posCell] === 4) { villageScanned = true; generateVillageVariantsB(player, base, ctx, readyCraftVal, isCrownSoon, pushVariant); }
  }
  if (!villageScanned) for (let si = scanCount; si < selected.length; si++) if (CELL_TYPE_ID[selected[si].cell] === 4) { generateVillageVariantsB(player, selected[si], ctx, readyCraftVal, isCrownSoon, pushVariant); break; }

  const gateRng = createRng((state.round * 2654435761 + playerIndex * 131 + roll * 17) >>> 0);
  const sGate = SIM_POOL[9]; let bestBaseVn = -1e18;
  for (const c of selected) {
    copyStateInto(sGate, state); applyPlanSim(sGate, playerIndex, c, gateRng, true);
    if (sGate.winner === playerIndex) return [c];
    const v = evaluateStateValue(sGate, playerIndex); c._vn1 = v; if (v > bestBaseVn) bestBaseVn = v;
  }
  if (variantPool.length > 0) {
    const scoredV = [];
    for (const vp of variantPool) {
      copyStateInto(sGate, state); applyPlanSim(sGate, playerIndex, vp, gateRng, true);
      if (sGate.winner === playerIndex) return [vp];
      const v = evaluateStateValue(sGate, playerIndex); vp._vn1 = v;
      if (v >= bestBaseVn - S.variantVnMargin) scoredV.push({ vp, v });
    }
    scoredV.sort((a, b) => b.v - a.v);
    const maxExtras = aliveCount === 2 ? S.maxVariantExtrasDuel : S.maxVariantExtrasMulti;
    for (let i = 0; i < scoredV.length && i < maxExtras; i++) selected.push(scoredV[i].vp);
  }
  return selected;
}

function computeActionPriorsB(plans, sim, cur, isRoot) {
  const M = plans.length, priors = new Float32Array(M);
  if (M === 1) { priors[0] = 1.0; return priors; }
  const polP = new Float32Array(M);
  if (S.usePolicyNetPrior && VN9_BUNDLE.policy) {
    vn9ScorePlansWithPolicyNet(plans, sim, cur, tmpPolLogitsB);
    const invT = 1.0 / Math.max(0.1, S.mctsPolicyTemp); let maxZ = -1e30;
    for (let i = 0; i < M; i++) { const z = tmpPolLogitsB[i] * invT; polP[i] = z; if (z > maxZ) maxZ = z; }
    let eSum = 0; for (let i = 0; i < M; i++) { const e = Math.exp(polP[i] - maxZ); polP[i] = e; eSum += e; }
    for (let i = 0; i < M; i++) polP[i] /= eSum;
  } else {
    const invT = 1.0 / Math.max(0.5, S.mctsStaticTemp); let maxS = -1e30;
    for (let i = 0; i < M; i++) if (plans[i].score > maxS) maxS = plans[i].score;
    let eSum = 0; for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-12, (plans[i].score - maxS) * invT)); polP[i] = e; eSum += e; }
    for (let i = 0; i < M; i++) polP[i] /= eSum;
  }
  if (!isRoot || plans[0]._vn1 === undefined) { for (let i = 0; i < M; i++) priors[i] = polP[i]; return priors; }
  const vnP = new Float32Array(M), invTvn = 1.0 / Math.max(0.01, S.mctsRootTemp); let maxV = -1e30;
  for (let i = 0; i < M; i++) { const v = (plans[i]._vn1 || 0) * 0.01; if (v > maxV) maxV = v; }
  let eSum = 0; for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-12, ((plans[i]._vn1 || 0) * 0.01 - maxV) * invTvn)); vnP[i] = e; eSum += e; }
  for (let i = 0; i < M; i++) vnP[i] /= eSum;
  const wV = S.mctsRootVnPriorWeight, wP = S.mctsRootPolPriorWeight, wSum = wV + wP;
  for (let i = 0; i < M; i++) priors[i] = (wV * vnP[i] + wP * polP[i]) / wSum;
  return priors;
}

function searchMultiplayerMaxNMCTSB(rootSim, playerIndex, aliveCount, candidates, budgetMs) {
  const t0 = Date.now(), K = candidates.length;
  const baseSeed = ((Date.now() & 0xffffff) ^ (rootSim.round * 2654435761) ^ (playerIndex * 97)) >>> 0;
  const mRng = createRng(baseSeed);
  const crownRem = (5 - (rootSim.round % 5)) % 5;
  const totalSims = (crownRem <= 1) ? S.mctsCrownSimulations : S.mctsSimulations;
  const cpuct = S.mctsCpuct, maxDepth = S.mctsMaxDepth;
  const leafRollH = S.mctsLeafRolloutPlies || 0, leafRollW = S.mctsLeafRolloutWeight || 0.35;
  const leafProbs = new Float32Array(4), rollProbs = new Float32Array(4);

  function makeShuffledDice() {
    const a = [1,2,3,4,5,6];
    for (let i = 5; i > 0; i--) { const j = Math.floor(mRng() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }
  function evalLeaf4P(sim) {
    if (sim.winner !== null && sim.winner !== undefined) { leafProbs[0]=0; leafProbs[1]=0; leafProbs[2]=0; leafProbs[3]=0; leafProbs[sim.winner]=1.0; return leafProbs; }
    evaluateStateProbsVecB(sim, leafProbs);
    if (leafRollH > 0) {
      const rSim = copyStateInto(SIM_POOL[12], sim);
      for (let ply = 0; ply < leafRollH && rSim.winner === null; ply++) {
        const cur = rSim.current, p = rSim.players[cur]; if (!p.alive) break;
        const d = 1 + Math.floor(mRng() * 6);
        if (d === 1) { const ex = 1 + Math.floor(mRng() * 6); addResCap(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }
        const pl = chooseFastPlanSim(rSim, cur, d);
        applyPlanSim(rSim, cur, pl, mRng, false);
      }
      evaluateStateProbsVecB(rSim, rollProbs);
      const w1 = 1.0 - leafRollW;
      for (let i = 0; i < 4; i++) leafProbs[i] = w1 * leafProbs[i] + leafRollW * rollProbs[i];
    }
    return leafProbs;
  }
  function createChanceNode(sim) {
    const term = (sim.winner !== null && sim.winner !== undefined);
    let termProbs = null; if (term) { termProbs = new Float32Array(4); termProbs[sim.winner] = 1.0; }
    return { simState: sim, terminal: term, termProbs, visits: 0, dieOrder: term ? null : makeShuffledDice(), dieNodes: term ? null : [null,null,null,null,null,null] };
  }
  function createDecisionNode(sim, cur, roll, actions, isRoot) {
    const M = actions.length;
    return { simState: sim, cur, roll, actions, priors: computeActionPriorsB(actions, sim, cur, isRoot), children: new Array(M).fill(null), childN: new Int32Array(M), childW: new Float64Array(M * 4), totalN: 0 };
  }

  const rootNode = createDecisionNode(rootSim, playerIndex, 0, candidates, true);
  const pathNodes = [], pathActs = [];
  for (let simIdx = 0; simIdx < totalSims; simIdx++) {
    if ((simIdx & 15) === 0 && simIdx >= K && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    pathNodes.length = 0; pathActs.length = 0;
    let dNode = rootNode, depth = 0, leafVal = null;
    while (true) {
      const cur = dNode.cur, M = dNode.actions.length, sqrtN = Math.sqrt(dNode.totalN + 1);
      let bestA = 0, bestScore = -1e18;
      for (let a = 0; a < M; a++) {
        const n = dNode.childN[a];
        const q = n > 0 ? (dNode.childW[a * 4 + cur] / n) : (dNode.totalN > 0 ? (1.0 / aliveCount) : 0.25);
        const sc = q + cpuct * dNode.priors[a] * sqrtN / (1 + n);
        if (sc > bestScore) { bestScore = sc; bestA = a; }
      }
      pathNodes.push(dNode); pathActs.push(bestA);
      let cNode = dNode.children[bestA];
      if (!cNode) {
        const nextSim = cloneStateFast(dNode.simState);
        applyPlanSim(nextSim, cur, dNode.actions[bestA], mRng, true);
        cNode = createChanceNode(nextSim); dNode.children[bestA] = cNode; cNode.visits = 1;
        leafVal = cNode.terminal ? cNode.termProbs : evalLeaf4P(nextSim);
        break;
      }
      cNode.visits++;
      if (cNode.terminal) { leafVal = cNode.termProbs; break; }
      depth++;
      if (depth >= maxDepth) { leafVal = evalLeaf4P(cNode.simState); break; }
      const roll = cNode.dieOrder[(cNode.visits - 2) % 6];
      let nextDNode = cNode.dieNodes[roll - 1];
      if (!nextDNode) {
        const rolledSim = cloneStateFast(cNode.simState), nextCur = rolledSim.current;
        if (roll === 1) { const ex = 1 + Math.floor(mRng() * 6); addResCap(rolledSim.players[nextCur], ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }
        const subPlans = pickTopMPlansSim(rolledSim, nextCur, roll, S.mctsInternalM, !!S.mctsInternalHold);
        if (!subPlans.length) { leafVal = evalLeaf4P(rolledSim); break; }
        nextDNode = createDecisionNode(rolledSim, nextCur, roll, subPlans, false);
        cNode.dieNodes[roll - 1] = nextDNode;
      }
      dNode = nextDNode;
    }
    const v0 = leafVal[0], v1 = leafVal[1], v2 = leafVal[2], v3 = leafVal[3];
    for (let pi = 0; pi < pathNodes.length; pi++) {
      const dn = pathNodes[pi], a = pathActs[pi], wo = a * 4;
      dn.totalN++; dn.childN[a]++;
      dn.childW[wo] += v0; dn.childW[wo+1] += v1; dn.childW[wo+2] += v2; dn.childW[wo+3] += v3;
    }
  }
  let maxN = 0; for (let a = 0; a < K; a++) if (rootNode.childN[a] > maxN) maxN = rootNode.childN[a];
  const minReqN = Math.max(1, Math.floor(maxN * S.mctsMinVisitsRatio));
  let bestIdx = 0, bestVal = -1e18;
  for (let a = 0; a < K; a++) {
    const n = rootNode.childN[a]; if (n < minReqN) continue;
    const sc = (rootNode.childW[a * 4 + playerIndex] / n) - S.mctsLcbBeta / Math.sqrt(n);
    if (sc > bestVal) { bestVal = sc; bestIdx = a; }
  }
  const bn = rootNode.childN[bestIdx];
  const winPct = bn > 0 ? Math.max(0, Math.min(100, (rootNode.childW[bestIdx * 4 + playerIndex] / bn) * 100.0)) : 25;
  return { best: candidates[bestIdx], winPct, mode: 'VN9-MCTS×' + rootNode.totalN + '(最有力' + bn + '回)' };
}

function searchDuelMinMaxExpectimax(rootSim, playerIndex, candidates, budgetMs) {
  const t0 = Date.now();
  let oppIdx = -1; for (let i = 0; i < 4; i++) if (i !== playerIndex && rootSim.players[i].alive) { oppIdx = i; break; }
  if (oppIdx < 0) return { best: candidates[0], winPct: 100, mode: 'duel' };
  const rng = createRng((rootSim.round * 2654435761 + playerIndex * 97) >>> 0);
  const topScore = candidates[0].score, K = candidates.length;
  const priors = new Float64Array(K), order = new Array(K);
  for (let ci = 0; ci < K; ci++) { const c = candidates[ci], mp = c._isVariant ? S.variantPriorMaxPenalty : S.priorMaxPenalty; priors[ci] = Math.max(-mp, Math.min(0, S.duelPrior * (c.score - topScore))); order[ci] = ci; }
  if (S.duelUsePruning) order.sort((a, b) => ((candidates[b]._vn1 || 0) + priors[b]) - ((candidates[a]._vn1 || 0) + priors[a]));
  const meP = rootSim.players[playerIndex], oppP = rootSim.players[oppIdx];
  const isCrit = (meP.heart <= 1 || oppP.heart <= 1 || manhattan(meP.pos, oppP.pos) <= 5);
  const oppTopM = isCrit ? S.duelOppTopMCritical : S.duelOppTopM, myTopM = S.duelMyReplyTopM;
  const secondRolls = S.duel2ndPlyRolls >= 6 ? [1,2,3,4,5,6] : S.duel2ndPlyRolls <= 2 ? [3,4] : [1,3,4,6];
  const nSec = secondRolls.length, V_MIN = -0.5, V_MAX = 100.5, usePrune = !!S.duelUsePruning;
  const s1 = SIM_POOL[1], sOppBase = SIM_POOL[2], sOppAfter = SIM_POOL[3], sMeBase = SIM_POOL[4], sMeAfter = SIM_POOL[5];
  let best = candidates[order[0]], bestTotal = -1e18, bestWinPct = 50;
  for (let oi = 0; oi < K; oi++) {
    const ci = order[oi], cand = candidates[ci];
    if (oi > 0 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    copyStateInto(s1, rootSim); applyPlanSim(s1, playerIndex, cand, rng, true);
    if (s1.winner === playerIndex) return { best: cand, winPct: 100, mode: 'duel-win' };
    const reqExpVal = bestTotal - priors[ci]; let sumOpp = 0, prunedCand = false;
    for (let oppRoll = 1; oppRoll <= 6; oppRoll++) {
      const remOpp = 6 - oppRoll, oppCutBelow = usePrune ? (reqExpVal * 6.0 - sumOpp - remOpp * V_MAX) : -1e18;
      copyStateInto(sOppBase, s1); if (oppRoll === 1) addResCap(sOppBase.players[oppIdx], 'iron', 1);
      const oppPlans = oppTopM <= 1 ? [chooseFastPlanSim(sOppBase, oppIdx, oppRoll)].filter(Boolean) : pickTopMPlansSim(sOppBase, oppIdx, oppRoll, oppTopM, !!S.duelIncludeOppHold);
      if (!oppPlans.length) { sumOpp += evaluateStateValue(sOppBase, playerIndex); continue; }
      let minVal = V_MAX + 1.0;
      for (let opi = 0; opi < oppPlans.length; opi++) {
        copyStateInto(sOppAfter, sOppBase); applyPlanSim(sOppAfter, oppIdx, oppPlans[opi], rng, true);
        let valForOpp;
        if (sOppAfter.winner === oppIdx || !sOppAfter.players[playerIndex].alive) valForOpp = -0.5 + sOppAfter.round * 0.004;
        else if (sOppAfter.winner === playerIndex) valForOpp = 100.5 - sOppAfter.round * 0.004;
        else if (!S.duelUse2ndPly) valForOpp = evaluateStateValue(sOppAfter, playerIndex);
        else {
          let sumMe = 0, betaCut2 = false;
          for (let ri = 0; ri < nSec; ri++) {
            const mr = secondRolls[ri], remMe = nSec - 1 - ri;
            if (usePrune && (sumMe + (remMe + 1) * V_MIN) >= minVal * nSec) { betaCut2 = true; break; }
            copyStateInto(sMeBase, sOppAfter); if (mr === 1) addResCap(sMeBase.players[playerIndex], 'iron', 1);
            let bestR;
            if (myTopM <= 1) { const myNext = chooseFastPlanSim(sMeBase, playerIndex, mr); copyStateInto(sMeAfter, sMeBase); applyPlanSim(sMeAfter, playerIndex, myNext, rng, true); bestR = evaluateStateValue(sMeAfter, playerIndex); }
            else {
              const myPlans = pickTopMPlansSim(sMeBase, playerIndex, mr, myTopM, false);
              if (!myPlans.length) bestR = evaluateStateValue(sMeBase, playerIndex);
              else {
                bestR = -1e18; const meCutAbove = usePrune ? (minVal * nSec - sumMe - remMe * V_MIN) : 1e18;
                for (let mpi = 0; mpi < myPlans.length; mpi++) { copyStateInto(sMeAfter, sMeBase); applyPlanSim(sMeAfter, playerIndex, myPlans[mpi], rng, true); const rv = evaluateStateValue(sMeAfter, playerIndex); if (rv > bestR) { bestR = rv; if (bestR >= meCutAbove) break; } }
              }
            }
            sumMe += bestR; if (usePrune && (sumMe + remMe * V_MIN) >= minVal * nSec) { betaCut2 = true; break; }
          }
          valForOpp = betaCut2 ? minVal : (sumMe / nSec);
        }
        if (valForOpp < minVal) { minVal = valForOpp; if (usePrune && minVal <= oppCutBelow) { prunedCand = true; break; } }
      }
      if (prunedCand) break;
      sumOpp += minVal;
    }
    if (!prunedCand) { const expVal = sumOpp / 6.0, total = expVal + priors[ci]; if (total > bestTotal) { bestTotal = total; best = cand; bestWinPct = Math.max(0, Math.min(100, expVal)); } }
  }
  return { best, winPct: bestWinPct, mode: 'VN9-MinMax(' + oppTopM + '×' + myTopM + ')' };
}

function choosePlanV9(player, roll) {
  const playerIndex = state.players.indexOf(player);
  const ctx = buildTurnContextFast(playerIndex);
  const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
  const ranked = fastEnumerateStops(player, roll).map(n => evaluateBasePlanV9(player, n, ctx, readyCraftVal)).sort((a, b) => b.score - a.score);
  if (!ranked.length) return null;
  const candidates = selectCandidatesV9B(ranked, player, playerIndex, ctx, readyCraftVal, roll);
  let chosen = candidates[0], searchMeta = '';
  if (candidates.length > 1) {
    const rootSim = copyStateInto(SIM_POOL[7], state);
    const budget = S.timeBudgetMs;
    const res = ctx.aliveCount === 2
      ? searchDuelMinMaxExpectimax(rootSim, playerIndex, candidates, budget)
      : searchMultiplayerMaxNMCTSB(rootSim, playerIndex, ctx.aliveCount, candidates, budget);
    chosen = res.best;
    searchMeta = ' [' + res.mode + ' 勝率' + res.winPct.toFixed(1) + '%]';
  }
  const ordered = [chosen, ...ranked.filter(c => c !== chosen)];
  for (const plan of ordered) {
    const su = plan.shoeUses || 0;
    const path = findExactPath(player.pos, plan, roll + su * 3);
    if (path) return { ...plan, path, searchMeta };
  }
  return null;
}

async function trimPlayerOverflowV9(p, plan) {
  if (plan && plan.discardWeapons && plan.discardWeapons.length) for (const name of plan.discardWeapons) { if (p.weapons.length <= 3) break; const i = p.weapons.indexOf(name); if (i >= 0) { discardItem('weapon', i, true); await wait(100); } }
  if (plan && plan.discardTools && plan.discardTools.length) for (const name of plan.discardTools) { if (p.tools.length <= 2) break; const i = p.tools.indexOf(name); if (i >= 0) { discardItem('tool', i, true); await wait(100); } }
  const protW = (plan && plan.attack) ? plan.attack.weapon : null;
  while (p.weapons.length > 3) { discardItem('weapon', chooseDiscardV9(p, 'weapon', protW), true); await wait(100); }
  while (p.tools.length > 2) { discardItem('tool', chooseDiscardV9(p, 'tool', null), true); await wait(100); }
}

async function executePlanV9(plan) {
  const p = state.players[state.current];
  const su = plan.shoeUses || 0;
  for (let s = 0; s < su; s++) { if (p.tools.includes('靴')) { selectTool('靴'); await wait(160); } }
  for (const step of plan.path) {
    if (state.phase !== 'move') break;
    if (step.rope) { if (!p.tools.includes('ロープ')) break; state.tool = 'ロープ'; } else state.tool = null;
    await moveTo(step.x, step.y); await wait(AI.delay);
  }
  if (state.phase === 'move' && (cellType(...p.pos) === 'village' || (isEdgeStop(...p.pos) && state.moves === 1))) await stopMoving();
  if (state.phase !== 'action') return;
  if (cellType(...p.pos) === 'village') {
    for (const name of plan.craft) { const r = recipes[name]; if (!r || !Object.entries(r.cost).every(([k, v]) => p.res[k] >= v)) break; makeItem(name); await wait(120); }
    if (p.weapons.length > 3 || p.tools.length > 2) await trimPlayerOverflowV9(p, plan);
  }
  const atk = plan.attack;
  if (atk) {
    let wi = atk.weaponIndex;
    if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
    if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
      const r = recipes[atk.weapon]; let valid = false;
      if (r && r.range === 'bomb') { const d = atk.dir || cardinalDirs[0], bx = p.pos[0] + d.dx * 3, by = p.pos[1] + d.dy * 3; valid = (bx >= 0 && bx <= 12 && by >= 0 && by <= 12); }
      else if (r) { const t = state.players[atk.targetIndex]; valid = !!(t && t.alive && canHitAt(p.pos, t.pos, atk.weapon)); }
      if (valid) {
        AI.nextBombDir = (r.range === 'bomb') ? (atk.dir || null) : null;
        AI.nextHammerDir = (r.knock) ? (atk.dir || null) : null;
        weaponSel.value = wi; targetSel.value = atk.targetIndex;
        window.attack(r.knock ? (atk.dir || null) : null);
        AI.nextBombDir = null; AI.nextHammerDir = null;
        await wait(AI.delay);
        if (!state.winner && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowV9(p, null);
      }
    }
  }
}

async function takeTurnV9() {
  if (cpuBusy || state.winner) return;
  const p = state.players[state.current];
  if (!p || !p.isCPU) return;
  cpuBusy = true;
  try {
    if (state.phase === 'roll') await rollDice();
    await wait(15);
    const plan = choosePlanV9(p, state.moves);
    if (plan) { log(p.name + 'のv9.0探索 ' + plan.score.toFixed(2) + (plan.searchMeta || '') + '：' + key(plan.x, plan.y) + 'へ移動'); await executePlanV9(plan); }
    else { log(p.name + 'は停止可能マスを見つけられませんでした。'); if (state.phase === 'move') { state.moves = 0; state.phase = 'action'; await resolveSquare(); } }
    if (!state.winner && state.players[state.current] === p && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowV9(p, null);
    if (!state.winner && state.players[state.current] === p && state.phase === 'action') await endTurn();
  } catch (e) {
    console.error(e); log('CPUエラー：' + e.message);
    if (state.players[state.current] === p) await endTurn();
  } finally { cpuBusy = false; queueCPU(); }
}

AI.enumerateStops = fastEnumerateStops; AI.choosePlan = choosePlanV9; AI.chooseDiscard = chooseDiscardV9;
AI.takeTurn = takeTurnV9; AI.crownChoice = crownChoiceV9; AI.findExactPath = findExactPath;
AI.predictWinProbs = predictWinProbs; AI.searchConfig = S;
window.MaterialSurvivalAIs = window.MaterialSurvivalAIs || {};
window.MaterialSurvivalAIs['v9.0'] = AI;
window.MaterialSurvivalAI = AI;
})();
`;

  return prefix + v9Addition;
}

module.exports = {
  DEFAULT_SEARCH_CONFIG,
  createPolicy,
  exportBrowserAI
};

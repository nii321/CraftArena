/* 素材サバイバル CPU v10.0 探索エンジン
 *
 * v9.0 からの主要刷新:
 *  1) 静的Top-K足切り盲点の解消:
 *     - ルートで最大36停止マスを「厳密期待値(山4分岐/森6分岐) 1-ply ValueNet」で全評価し、
 *       VN上位 + 静的上位 + 戦術複線（単独クラフト温存含む）を統合。
 *  2) 統一・深化 MaxN / ゼロ和 Chance-MCTS (3-4人戦 & 2人戦タイマン両対応):
 *     - 遅くバイアスの強い leafRollout=2 を廃止し、純MCTSで深さ6〜8へ到達。
 *     - 親ノード勝率基準 FPU (KataGo式: parentQ - fpuReduction * sqrt(visitedPriorMass))。
 *     - ChanceNode 内での「層化採取ロール(山[0,1,1,2,2,3]/森[1..6]) × 次手番出目[1..6]」
 *       および「王冠同着ラウンドロビン」「出目1救済3種循環」による無バイアス期待値評価。
 *     - 探索内王冠選択にも ValueNet を適用 (useVnCrownInSearch: 1)。
 *  3) 内部ノード候補選定の強化:
 *     - PolicyNet v10 (44->64->32->1) による内部候補再ランク + タイマン深度1での高速VN再ランク。
 *  4) WASM SIMD (f32x4) による 9倍高速推論で 240ms ブラウザ予算内に 500〜900 sims を収める。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Sim = require('./sim_engine.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');
const PolicyV82 = require('./cpu_policy_v8_2.js');
const VN81 = require('./value_net_v8_1.js');
const VN9 = require('./value_net_v9.js');
const VN10 = require('./value_net_v10.js');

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
const SINGLE_CRAFT_ORDER = ['魔法の杖', '銃砲', '剣', '爆弾', '靴', 'ロープ'];
const MOUNTAIN_STRAT = [0, 1, 1, 2, 2, 3];
const RESCUE_CYCLE = ['squirrel', 'wood', 'iron'];

const DEFAULT_SEARCH_CONFIG = {
  // --- ルート ValueNet ハイブリッド候補選定（静的上位保証 + VN掘り起こし） ---
  rootVnScanMax: 18,          // ルートで1-ply VN厳密期待値スキャンする最大停止マス数
  rootVnTopKMulti: 4,         // VN上位から掘り起こす枠 (Multi)
  rootStaticTopKMulti: 8,     // 静的上位から保証採用する枠 (Multi)
  rootVnTopKDuel: 6,          // VN上位から掘り起こす枠 (Duel)
  rootStaticTopKDuel: 8,      // 静的上位から保証採用する枠 (Duel)
  crownExtraK: 2,
  duelChaseExtraK: 2,
  exactGatherAtRoot: 1,       // ルート1-ply VNで山4分岐・森6分岐の厳密期待値を使用

  // --- 複線候補注入 ---
  enableVariants: 1,
  variantStopScanK: 6,
  maxVariantExtrasMulti: 4,
  maxVariantExtrasDuel: 4,
  variantVnMargin: 5.5,

  // --- MaxN / Zero-Sum Chance-MCTS ---
  mctsSimulations: 3000,
  mctsCrownSimulations: 3600,
  mctsDuelSimulations: 1400,
  mctsMaxDepth: 7,
  mctsDuelMaxDepth: 8,
  mctsCpuct: 0.65,
  mctsDuelCpuct: 0.72,
  mctsFpuReduction: 0.01,
  mctsRootFpuReduction: 0.0,
  mctsDuelFpuReduction: 0.02,
  mctsInternalMMulti: 3,
  mctsInternalMDuel: 4,
  mctsInternalPoolMulti: 8,
  mctsInternalPoolDuel: 10,
  mctsInternalHold: 1,
  duelPly1VnRerank: 1,        // タイマン深度1(相手即応)を高速VNで上位選定し盲点47%を解消
  multiPly1VnRerank: 0,       // 3-4人戦は静的上位+キル+温存が最速かつ高精度

  // --- Prior & 最終手選択 ---
  usePolicyNetPrior: 1,
  usePolicyNetInternal: 0,    // 内部ノードは静的Top-M+キル+温存が高速かつ高精度（PriorでPolicyNetを活用）
  mctsRootVnPriorWeight: 0.45,
  mctsRootPolPriorWeight: 0.55,
  mctsRootTemp: 0.08,
  mctsPolicyTemp: 1.20,
  mctsStaticTemp: 4.5,
  mctsLcbBeta: 0.04,
  mctsMinVisitsRatio: 0.12,

  // --- 探索内ルール忠実化 & ValueNet全判断 ---
  useVnCrownChoice: 1,
  useVnDiscard: 1,
  useVnCrownInSearch: 1,
  crownStaticTieBreak: 0.015,
  discardStaticTieBreak: 0.015,
  timeBudgetMs: 500,

  // --- 学習自己対局用ノイズ（通常推論は 0） ---
  rootDirichletAlpha: 0.0,
  rootDirichletEps: 0.0,
  selectTemp: 0.0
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
  else if (t === 'mountain') { CELL_TYPE_ID[cell] = 3; MOUNTAIN_RES_IDX[cell] = RES_TO_IDX[mountainResource(x, y)]; }
  else if (t === 'village') CELL_TYPE_ID[cell] = 4;
  else if (t === 'crown') CELL_TYPE_ID[cell] = 5;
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
  WEAPON_META[name] = { name, rid: RANGE_TO_ID[r.range], dmg: r.dmg, knock: !!r.knock, isBomb: r.range === 'bomb', cost: r.cost };
}

function canHitCellFast(fc, tc, rid) {
  return (ATTACKERS_MASK[(rid * CELL_COUNT + tc) * MASK_WORDS + (fc >>> 5)] & (1 << (fc & 31))) !== 0;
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
const EMPTY_MADE = [];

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
    dp.pos[0] = sp.pos[0]; dp.pos[1] = sp.pos[1]; dp.heart = sp.heart; dp.alive = sp.alive;
    dp.res.squirrel = sp.res.squirrel; dp.res.wood = sp.res.wood;
    dp.res.iron = sp.res.iron; dp.res.powder = sp.res.powder; dp.res.crystal = sp.res.crystal;
    const wl = sp.weapons.length; dp.weapons.length = wl;
    for (let j = 0; j < wl; j++) dp.weapons[j] = sp.weapons[j];
    const tl = sp.tools.length; dp.tools.length = tl;
    for (let j = 0; j < tl; j++) dp.tools[j] = sp.tools[j];
  }
  dst.current = src.current; dst.round = src.round;
  dst.winner = (src.winner !== undefined && src.winner !== null) ? src.winner : null;
  return dst;
}

function cloneStateFast(src) { return copyStateInto(createBlankSimState(), src); }
const SIM_POOL = Array.from({ length: 16 }, createBlankSimState);

function masksIntersect(bufA, offA, bufB, offB) {
  return (
    (bufA[offA] & bufB[offB]) | (bufA[offA + 1] & bufB[offB + 1]) |
    (bufA[offA + 2] & bufB[offB + 2]) | (bufA[offA + 3] & bufB[offB + 3]) |
    (bufA[offA + 4] & bufB[offB + 4]) | (bufA[offA + 5] & bufB[offB + 5])
  ) !== 0;
}

function fillReachMasks(outBuf, cellIdx, ropeCount, hasShoe) {
  const rc = ropeCount > 2 ? 2 : ropeCount, base = (cellIdx * 3 + rc) * 10;
  for (let r = 1; r <= 6; r++) {
    const o = (r - 1) * MASK_WORDS, s1 = (base + r) * MASK_WORDS;
    if (!hasShoe) {
      outBuf[o] = STOP_MASK[s1]; outBuf[o+1] = STOP_MASK[s1+1]; outBuf[o+2] = STOP_MASK[s1+2];
      outBuf[o+3] = STOP_MASK[s1+3]; outBuf[o+4] = STOP_MASK[s1+4]; outBuf[o+5] = STOP_MASK[s1+5];
    } else {
      const s2 = (base + r + 3) * MASK_WORDS;
      outBuf[o] = STOP_MASK[s1] | STOP_MASK[s2]; outBuf[o+1] = STOP_MASK[s1+1] | STOP_MASK[s2+1];
      outBuf[o+2] = STOP_MASK[s1+2] | STOP_MASK[s2+2]; outBuf[o+3] = STOP_MASK[s1+3] | STOP_MASK[s2+3];
      outBuf[o+4] = STOP_MASK[s1+4] | STOP_MASK[s2+4]; outBuf[o+5] = STOP_MASK[s1+5] | STOP_MASK[s2+5];
    }
  }
}

function fastEnumerateStops(player, roll) {
  const sx = player.pos[0], sy = player.pos[1], startIdx = sy * C + sx;
  let hasShoe = 0, ropeCount = 0;
  for (let i = 0; i < player.tools.length; i++) {
    if (player.tools[i] === '靴') hasShoe = 1; else if (player.tools[i] === 'ロープ') ropeCount++;
  }
  const rcMax = ropeCount > 2 ? 2 : ropeCount, results = [], base0 = (startIdx * 3) * 10;
  const off0_0 = (base0 + roll) * MASK_WORDS;
  for (let w = 0; w < MASK_WORDS; w++) {
    const m0 = STOP_MASK[off0_0 + w]; SCRATCH_TMP_STOP0[w] = m0; let bits = m0;
    while (bits !== 0) {
      const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
      results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
      bits ^= lsb;
    }
  }
  if (rcMax >= 1) {
    const off0_1 = (base0 + 10 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m1 = STOP_MASK[off0_1 + w]; SCRATCH_TMP_STOP1[w] = m1; let bits = m1 & ~SCRATCH_TMP_STOP0[w];
      while (bits !== 0) {
        const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
        results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
        bits ^= lsb;
      }
    }
  }
  if (rcMax >= 2) {
    const off0_2 = (base0 + 20 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m2 = STOP_MASK[off0_2 + w]; SCRATCH_TMP_STOP2[w] = m2; let bits = m2 & ~SCRATCH_TMP_STOP1[w];
      while (bits !== 0) {
        const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
        results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
        bits ^= lsb;
      }
    }
  }
  if (hasShoe) {
    const mv1 = roll + 3, off1_0 = (base0 + mv1) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m0 = STOP_MASK[off1_0 + w]; let bits = m0 & ~SCRATCH_TMP_STOP0[w];
      while (bits !== 0) {
        const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
        results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
        bits ^= lsb;
      }
      SCRATCH_TMP_STOP0[w] |= m0;
    }
    if (rcMax >= 1) {
      const off1_1 = (base0 + 10 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) {
        const m1 = STOP_MASK[off1_1 + w]; let bits = m1 & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w];
        while (bits !== 0) {
          const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
          results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
          bits ^= lsb;
        }
        SCRATCH_TMP_STOP1[w] |= m1;
      }
    }
    if (rcMax >= 2) {
      const off1_2 = (base0 + 20 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) {
        const m2 = STOP_MASK[off1_2 + w]; let bits = m2 & ~SCRATCH_TMP_STOP2[w] & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w];
        while (bits !== 0) {
          const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
          results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
          bits ^= lsb;
        }
      }
    }
  }
  return results;
}

// =========================================================================
// ValueNet / PolicyNet 統一ラッパー (v10 / v9 / v8.2 全対応)
// =========================================================================
function isV10Bundle(net) { return !!(net && net.duel && net.duel.WEnc); }
function isV9Bundle(net) { return !!(net && net.duel && net.multi && !net.duel.WEnc); }

function predictWinProbsAny(net, simState, outProbs) {
  if (isV10Bundle(net)) return VN10.predictWinProbs(net, simState, outProbs);
  if (isV9Bundle(net)) return VN9.predictWinProbs(net, simState, outProbs);
  return VN81.predictWinProbs(net, simState, outProbs);
}

function scorePolicyAny(net, plans, simState, cur, outLogits) {
  if (!net || !net.policy) return false;
  if (isV10Bundle(net)) { VN10.scorePlansWithPolicyNet(net, plans, simState, cur, outLogits); return true; }
  if (isV9Bundle(net)) { VN9.scorePlansWithPolicyNet(net.policy, plans, simState, cur, outLogits); return true; }
  return false;
}

// =========================================================================
// 高速静的評価・脅威・クラフトヘルパー
// =========================================================================
function baseItemValue(name, w) {
  switch (name) {
    case '魔法の杖': return w.val_staff; case '剣': return w.val_sword; case '銃砲': return w.val_gun;
    case '爆弾': return w.val_bomb; case '弓矢': return w.val_bow; case 'ハンマー': return w.val_hammer;
    case '棍棒': return w.val_club; case 'ロープ': return w.val_rope; case '靴': return w.val_shoe;
    default: return 2.0;
  }
}

function bagValue(items, kind, w) {
  const n = items.length; if (n === 0) return 0;
  let sum = 0;
  if (kind === 'weapon') {
    sum += w.bonusFirstWeapon;
    for (let i = 0; i < n; i++) {
      const name = items[i]; sum += baseItemValue(name, w);
      for (let j = 0; j < i; j++) if (items[j] === name) { sum -= w.duplicateWeaponPenalty; break; }
    }
  } else {
    let hasRope = false, hasShoe = false;
    for (let i = 0; i < n; i++) { const name = items[i]; sum += baseItemValue(name, w); if (name === 'ロープ') hasRope = true; else if (name === '靴') hasShoe = true; }
    if (hasRope) sum += w.bonusFirstRope; if (hasShoe) sum += w.bonusFirstShoe;
  }
  return sum;
}

function pickBestDiscardIndexStatic(bag, kind, protectedName, w) {
  let protCount = 0;
  if (protectedName) for (let i = 0; i < bag.length; i++) if (bag[i] === protectedName) protCount++;
  let bestIdx = -1, bestRemVal = -1e18;
  for (let i = 0; i < bag.length; i++) {
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    const rem = []; for (let j = 0; j < bag.length; j++) if (j !== i) rem.push(bag[j]);
    const val = bagValue(rem, kind, w);
    if (val > bestRemVal) { bestRemVal = val; bestIdx = i; }
  }
  return bestIdx >= 0 ? bestIdx : bag.length - 1;
}

function evalAddOrReplace(bag, newName, kind, cap, protectedName, w) {
  const beforeVal = bagValue(bag, kind, w);
  if (bag.length < cap) { const nextBag = bag.slice(); nextBag.push(newName); return { gain: bagValue(nextBag, kind, w) - beforeVal, nextBag, discarded: null }; }
  let protCount = 0; if (protectedName) for (let i = 0; i < bag.length; i++) if (bag[i] === protectedName) protCount++;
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
  const beforeVal = bagValue(baseBag, kind, w), merged = baseBag.concat(lootBag);
  while (merged.length > cap) merged.splice(pickBestDiscardIndexStatic(merged, kind, null, w), 1);
  return Math.max(0, bagValue(merged, kind, w) - beforeVal);
}

function expectedResourceValue(res, k, w) {
  if (res[k] >= 8) return 0;
  let v = w.resBase + (8 - res[k]) * w.resScarcity;
  for (let i = 0; i < CRAFT_PRIORITY.length; i++) {
    const name = CRAFT_PRIORITY[i], r = RECIPES[name], needK = r.cost[k]; if (!needK) continue;
    let missing = 0; for (const ck in r.cost) { const diff = r.cost[ck] - res[ck]; if (diff > 0) missing += diff; }
    if (missing > 0) {
      const isHigh = (name === '魔法の杖' || name === '剣' || name === '銃砲');
      v += needK * (isHigh ? w.resHighTierNeed : w.resLowTierNeed);
      if (isHigh && missing <= 2 && res[k] < needK) v += w.highTierReachBonus / missing;
    }
  }
  return v;
}

function resourceStrategicWeight(k) {
  switch (k) { case 'crystal': return 1.85; case 'iron': return 1.35; case 'powder': return 1.25; case 'wood': return 0.92; case 'squirrel': return 0.90; default: return 1.0; }
}

function expectedSquareGainFast(player, cell, ctx, w) {
  const tid = CELL_TYPE_ID[cell];
  if (tid === 2) {
    const ovW = player.res.wood > 6 ? player.res.wood - 6 : 0, ovS = player.res.squirrel > 6 ? player.res.squirrel - 6 : 0;
    return w.forestGainMult * (ctx.resEV[1] + ctx.resEV[0]) * 0.5 - (ovW + ovS) * 0.5 * w.overflowPenalty;
  }
  if (tid === 3) {
    const rIdx = MOUNTAIN_RES_IDX[cell], amt = player.res[R[rIdx]], ov = amt > 6 ? amt - 6 : 0;
    return w.mountainGainMult * ctx.resEV[rIdx] - ov * w.overflowPenalty;
  }
  return 0;
}

function recipeResourceCost(cost, res, w) {
  let sum = 0; for (const ck in cost) sum += cost[ck] * Math.max(w.resBase, expectedResourceValue(res, ck, w));
  return sum * w.craftResCostWeight;
}

function canAfford(res, cost) { for (const ck in cost) if (res[ck] < cost[ck]) return false; return true; }

function greedyCraftFrom(initRes, initWeapons, initTools, w, protectedWeapon = null) {
  const res = { squirrel: initRes.squirrel, wood: initRes.wood, iron: initRes.iron, powder: initRes.powder, crystal: initRes.crystal };
  let weapons = initWeapons.slice(), tools = initTools.slice();
  const made = [], discardWeapons = [], discardTools = [];
  let netScore = 0, spentResVal = 0;
  for (let g = 0; g < 5; g++) {
    let bestChoice = null, bestNet = 0, bestCost = 0, bestRes = null;
    for (let i = 0; i < CRAFT_PRIORITY.length; i++) {
      const name = CRAFT_PRIORITY[i], r = RECIPES[name]; if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon';
      const evalRes = evalAddOrReplace(isW ? weapons : tools, name, r.kind, isW ? 3 : 2, isW ? protectedWeapon : null, w);
      if (evalRes.gain <= 0) continue;
      const cost = recipeResourceCost(r.cost, res, w), net = evalRes.gain - cost;
      if (net > bestNet) { bestNet = net; bestCost = cost; bestChoice = name; bestRes = evalRes; }
    }
    if (!bestChoice) break;
    const r = RECIPES[bestChoice]; for (const ck in r.cost) res[ck] -= r.cost[ck];
    if (r.kind === 'weapon') { weapons = bestRes.nextBag; if (bestRes.discarded) discardWeapons.push(bestRes.discarded); }
    else { tools = bestRes.nextBag; if (bestRes.discarded) discardTools.push(bestRes.discarded); }
    made.push(bestChoice); netScore += bestNet; spentResVal += bestCost;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}

function craftSingleOnly(initRes, initWeapons, initTools, seedName, w) {
  const r = RECIPES[seedName]; if (!r || !canAfford(initRes, r.cost)) return null;
  const isW = r.kind === 'weapon';
  const add1 = evalAddOrReplace(isW ? initWeapons : initTools, seedName, r.kind, isW ? 3 : 2, null, w);
  if (add1.gain <= -1e17) return null;
  const res1 = { squirrel: initRes.squirrel, wood: initRes.wood, iron: initRes.iron, powder: initRes.powder, crystal: initRes.crystal };
  const cost1 = recipeResourceCost(r.cost, res1, w);
  for (const ck in r.cost) res1[ck] -= r.cost[ck];
  return {
    res: res1, weapons: isW ? add1.nextBag : initWeapons.slice(), tools: isW ? initTools.slice() : add1.nextBag,
    made: [seedName], discardWeapons: (isW && add1.discarded) ? [add1.discarded] : [],
    discardTools: (!isW && add1.discarded) ? [add1.discarded] : [],
    netScore: add1.gain - cost1, spentResVal: cost1
  };
}

function craftWithSeedItem(initRes, initWeapons, initTools, seedName, w, protectSeed = false) {
  const r = RECIPES[seedName]; if (!r || !canAfford(initRes, r.cost)) return null;
  const isW = r.kind === 'weapon';
  const add1 = evalAddOrReplace(isW ? initWeapons : initTools, seedName, r.kind, isW ? 3 : 2, null, w);
  if (add1.gain <= -1e17) return null;
  const res1 = { squirrel: initRes.squirrel, wood: initRes.wood, iron: initRes.iron, powder: initRes.powder, crystal: initRes.crystal };
  const cost1 = recipeResourceCost(r.cost, res1, w);
  for (const ck in r.cost) res1[ck] -= r.cost[ck];
  const rest = greedyCraftFrom(res1, isW ? add1.nextBag : initWeapons.slice(), isW ? initTools.slice() : add1.nextBag, w, (isW && protectSeed) ? seedName : null);
  return {
    res: rest.res, weapons: rest.weapons, tools: rest.tools, made: [seedName, ...rest.made],
    discardWeapons: (isW && add1.discarded) ? [add1.discarded, ...rest.discardWeapons] : rest.discardWeapons,
    discardTools: (!isW && add1.discarded) ? [add1.discarded, ...rest.discardTools] : rest.discardTools,
    netScore: add1.gain - cost1 + rest.netScore, spentResVal: cost1 + rest.spentResVal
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
      const name = CRAFT_PRIORITY[i], r = RECIPES[name]; if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon';
      const evalRes = evalAddOrReplace(isW ? weapons : tools, name, r.kind, isW ? 3 : 2, null, w);
      if (evalRes.gain < -0.5) continue;
      let dumpSaved = 0; for (const ck in r.cost) dumpSaved += r.cost[ck] * resourceStrategicWeight(ck) * (res[ck] >= 2 ? 1.8 : 1.0);
      const cost = recipeResourceCost(r.cost, res, w), metric = evalRes.gain + dumpSaved * 1.4;
      if (metric > bestMetric) { bestMetric = metric; bestNet = evalRes.gain - cost; bestCost = cost; bestChoice = name; bestRes = evalRes; }
    }
    if (!bestChoice) break;
    const r = RECIPES[bestChoice]; for (const ck in r.cost) res[ck] -= r.cost[ck];
    if (r.kind === 'weapon') { weapons = bestRes.nextBag; if (bestRes.discarded) discardWeapons.push(bestRes.discarded); }
    else { tools = bestRes.nextBag; if (bestRes.discarded) discardTools.push(bestRes.discarded); }
    made.push(bestChoice); netScore += bestNet; spentResVal += bestCost;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}

function weaponsToRangeBits(weapons) {
  let b1 = 0, b2 = 0;
  for (let i = 0; i < weapons.length; i++) { const m = WEAPON_META[weapons[i]]; if (!m) continue; const bit = 1 << m.rid; b1 |= bit; if (m.dmg >= 2) b2 |= bit; }
  return b1 | (b2 << 6);
}
function buildWeaponRangeList(weapons) {
  const bestByRange = new Int8Array(6);
  for (let i = 0; i < weapons.length; i++) { const m = WEAPON_META[weapons[i]]; if (m && m.dmg > bestByRange[m.rid]) bestByRange[m.rid] = m.dmg; }
  const list = []; for (let rid = 0; rid < 6; rid++) if (bestByRange[rid] > 0) list.push({ rid, dmg: bestByRange[rid] });
  list.sort((a, b) => b.dmg - a.dmg); return list;
}
function buildCraftableWeaponRangeList(enemy, heldByRange) {
  const bestByRange = new Int8Array(6);
  for (let i = 0; i < WEAPON_RECIPES.length; i++) {
    const m = WEAPON_META[WEAPON_RECIPES[i]]; if (!canAfford(enemy.res, m.cost)) continue;
    if (m.dmg > heldByRange[m.rid] && m.dmg > bestByRange[m.rid]) bestByRange[m.rid] = m.dmg;
  }
  const list = []; for (let rid = 0; rid < 6; rid++) if (bestByRange[rid] > 0) list.push({ rid, dmg: bestByRange[rid] });
  list.sort((a, b) => b.dmg - a.dmg); return list;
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

function calcR4CrownProspect(posCell, ropes, hasShoe, ctx, killedMask, knockIdx, knockPos) {
  const rc = ropes > 2 ? 2 : ropes;
  const myNext = hasShoe ? (AVG_NEXT_CENTER_DIST_NO_SHOE[posCell*3+rc]*0.45 + AVG_NEXT_CENTER_DIST_SHOE[posCell*3+rc]*0.55) : AVG_NEXT_CENTER_DIST_NO_SHOE[posCell*3+rc];
  let prod = 1.0;
  for (let ei = 0; ei < ctx.enemies.length; ei++) {
    const ec = ctx.enemies[ei]; if (killedMask & (1 << ec.index)) continue;
    let enemyExpDist = ec.r4ExpectedR5Dist;
    if (ec.index === knockIdx && knockPos) {
      const kCell = knockPos[1]*C + knockPos[0], erc = ec.ropes > 2 ? 2 : ec.ropes;
      const baseNext = ec.hasShoe ? (AVG_NEXT_CENTER_DIST_NO_SHOE[kCell*3+erc]*0.55 + AVG_NEXT_CENTER_DIST_SHOE[kCell*3+erc]*0.45) : AVG_NEXT_CENTER_DIST_NO_SHOE[kCell*3+erc];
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
    const q = state.players[i]; if (!q.alive) continue; aliveCount++;
    if (i !== playerIndex) {
      const dc = CENTER_DIST[q.pos[1]*C + q.pos[0]];
      if (dc < minEnemyCenterDist) { minEnemyCenterDist = dc; crownTieCount = 1; } else if (dc === minEnemyCenterDist) crownTieCount++;
      if (i > playerIndex) enemiesLeftThisRound++;
    }
  }
  const turnsUntil = [0, 0, 0, 0]; let step = 0;
  for (let off = 1; off <= 3; off++) { const idx = (playerIndex + off) % 4; if (state.players[idx].alive) turnsUntil[idx] = ++step; }
  const resEV = new Float32Array(5); let topNeedRes = null, topNeedVal = 0;
  for (let i = 0; i < 5; i++) { const k = R[i], ev = expectedResourceValue(me.res, k, w); resEV[i] = ev; if (me.res[k] < 8 && ev > topNeedVal) { topNeedVal = ev; topNeedRes = k; } }
  const myCrownGain = calcMyCrownGain(me.res, state, playerIndex, w), myCrownLossRisk = calcMyCrownLossRisk(me.res, state, playerIndex);
  const crownSwingValue = cp.crownBaseValue + myCrownGain * cp.crownGainScale + myCrownLossRisk * cp.crownDefenseScale;
  const myHeldBits = weaponsToRangeBits(me.weapons), myHeldR1 = myHeldBits & 63;
  SCRATCH_MY_HIT_MASK.fill(0);
  if (++baseThreatStamp >= 0x7ffffff0) { SCRATCH_BASE_THREAT_STAMP.fill(0); baseThreatStamp = 1; }
  const threatCacheStamp = baseThreatStamp;

  const enemies = [];
  for (let i = 0; i < 4; i++) {
    if (i === playerIndex) continue;
    const e = state.players[i]; if (!e.alive) continue;
    const eCell = e.pos[1]*C + e.pos[0]; let ropes = 0, hasShoe = 0;
    for (let ti = 0; ti < e.tools.length; ti++) { if (e.tools[ti] === 'ロープ') ropes++; else if (e.tools[ti] === '靴') hasShoe = 1; }
    const reachBuf = SCRATCH_REACH[i]; fillReachMasks(reachBuf, eCell, ropes, hasShoe);
    const heldRanges = buildWeaponRangeList(e.weapons), heldByRange = new Int8Array(6); let hBits1 = 0, hBits2 = 0;
    for (let hi = 0; hi < heldRanges.length; hi++) { const hr = heldRanges[hi]; heldByRange[hr.rid] = hr.dmg; if (hr.dmg >= 2) hBits2 |= (1 << hr.rid); else hBits1 |= (1 << hr.rid); }
    const craftRanges = buildCraftableWeaponRangeList(e, heldByRange); let cBits1 = 0, cBits2 = 0;
    for (let ci = 0; ci < craftRanges.length; ci++) { const cr = craftRanges[ci]; if (cr.dmg >= 2) cBits2 |= (1 << cr.rid); else cBits1 |= (1 << cr.rid); }
    const vReachBuf = SCRATCH_VREACH[i], dmg2Buf = SCRATCH_E_DMG2[i], dmg1Buf = SCRATCH_E_DMG1[i], cDmg2Buf = SCRATCH_E_CDMG2[i], cDmg1Buf = SCRATCH_E_CDMG1[i];
    const hasCraft = craftRanges.length > 0, hasHeld = heldRanges.length > 0;
    if (hasHeld || hasCraft) {
      for (let r = 0; r < 6; r++) {
        const o = r * MASK_WORDS;
        if (hasHeld) { buildThreatMaskFromReach(reachBuf, o, hBits2, dmg2Buf, o); buildThreatMaskFromReach(reachBuf, o, hBits1, dmg1Buf, o); }
        if (hasCraft) {
          let anyV = 0; for (let k = 0; k < 6; k++) { const v = reachBuf[o+k] & VILLAGE_MASK[k]; vReachBuf[o+k] = v; anyV |= v; }
          if (anyV !== 0) { buildThreatMaskFromReach(vReachBuf, o, cBits2, cDmg2Buf, o); buildThreatMaskFromReach(vReachBuf, o, cBits1, cDmg1Buf, o); }
          else { for (let k = 0; k < 6; k++) { cDmg2Buf[o+k] = 0; cDmg1Buf[o+k] = 0; } }
        }
      }
    }
    const st2 = SCRATCH_E_STATIC2[i], st1 = SCRATCH_E_STATIC1[i]; st2.fill(0); st1.fill(0);
    for (let rb = hBits2; rb !== 0; ) { const l = rb & -rb, off = ((31 - Math.clz32(l))*CELL_COUNT + eCell)*MASK_WORDS; for (let k = 0; k < 6; k++) st2[k] |= VICTIMS_MASK[off+k]; rb ^= l; }
    for (let rb = hBits1; rb !== 0; ) { const l = rb & -rb, off = ((31 - Math.clz32(l))*CELL_COUNT + eCell)*MASK_WORDS; for (let k = 0; k < 6; k++) st1[k] |= VICTIMS_MASK[off+k]; rb ^= l; }
    for (let rb = myHeldR1; rb !== 0; ) { const l = rb & -rb, off = ((31 - Math.clz32(l))*CELL_COUNT + eCell)*MASK_WORDS; for (let k = 0; k < 6; k++) SCRATCH_MY_HIT_MASK[k] |= ATTACKERS_MASK[off+k]; rb ^= l; }
    let wSum = 0; for (let wi = 0; wi < e.weapons.length; wi++) wSum += baseItemValue(e.weapons[wi], w);
    const resTotal = e.res.squirrel + e.res.wood + e.res.iron + e.res.powder + e.res.crystal;
    const threatScore = e.heart * 2.0 + wSum * 0.5 + resTotal * 0.25 + (CENTER_DIST[eCell] === minEnemyCenterDist ? 1.5 : 0);
    const alreadyMoved = (i < playerIndex), erc = ropes > 2 ? 2 : ropes;
    const nextDist = hasShoe ? (AVG_NEXT_CENTER_DIST_NO_SHOE[eCell*3+erc]*0.55 + AVG_NEXT_CENTER_DIST_SHOE[eCell*3+erc]*0.45) : AVG_NEXT_CENTER_DIST_NO_SHOE[eCell*3+erc];
    enemies.push({ index: i, player: e, cell: eCell, ropes, hasShoe, reachBuf, heldRanges, craftRanges, hasHeld, hasCraft, dmg2Buf, dmg1Buf, cDmg2Buf, cDmg1Buf, st2, st1, turnsUntil: turnsUntil[i], turnMult: Math.pow(w.threatTurnDecay, turnsUntil[i] - 1), threatScore, resTotal, alreadyMoved, r4ExpectedR5Dist: alreadyMoved ? nextDist : Math.max(0.5, nextDist - 1.8) });
  }
  const r5CrownProbs = new Float32Array(13);
  if ((5 - (state.round % 5)) === 5) fillR5CrownWinProbs(enemies, 0, -1, null, cp, r5CrownProbs);
  return { aliveCount, minEnemyCenterDist, crownTieCount, enemiesLeftThisRound, myCrownGain, myCrownLossRisk, crownSwingValue, r5CrownProbs, enemies, topNeedRes, topNeedVal, resEV, myHeldBits, myHitMask: SCRATCH_MY_HIT_MASK, threatCacheStamp };
}

function hammerLandingPos(attPos, targetPos, overrideDir = null) {
  let sx, sy;
  if (overrideDir) { sx = overrideDir.dx; sy = overrideDir.dy; }
  else { const dx = targetPos[0] - attPos[0], dy = targetPos[1] - attPos[1]; sx = dx > 0 ? 1 : dx < 0 ? -1 : 0; sy = dy > 0 ? 1 : dy < 0 ? -1 : 0; }
  return (sx === 0 && sy === 0) ? [targetPos[0], targetPos[1]] : hammerKnockDest(targetPos, sx, sy);
}
function smartHammerDirSim(simState, target) {
  let best = CARDINAL_DIRS[0], bestScore = -1e9;
  for (let i = 0; i < 4; i++) {
    const d = CARDINAL_DIRS[i], [x, y] = hammerKnockDest(target.pos, d.dx, d.dy);
    let nearest = 99;
    for (let j = 0; j < 4; j++) { const p = simState.players[j]; if (p.alive && p !== target) { const md = Math.abs(p.pos[0]-x)+Math.abs(p.pos[1]-y); if (md < nearest) nearest = md; } }
    const sc = nearest * 2 + Math.abs(x - 6) + Math.abs(y - 6);
    if (sc > bestScore) { bestScore = sc; best = d; }
  }
  return best;
}
function computePoachProb(ctx, targetIdx, targetCell) {
  const tw = targetCell >>> 5, tb = 1 << (targetCell & 31); let maxP = 0;
  for (let i = 0; i < ctx.enemies.length; i++) {
    const o = ctx.enemies[i]; if (o.index === targetIdx || !o.hasHeld) continue;
    let hits = 0; for (let r = 0; r < 6; r++) { const idx = r*MASK_WORDS + tw; if (((o.dmg2Buf[idx] | o.dmg1Buf[idx]) & tb) !== 0) hits++; }
    const p = (hits / 6) * o.turnMult; if (p > maxP) maxP = p;
  }
  return maxP;
}

function scoreSingleTargetHit(meRes, remWeapons, curTools, targetCtx, meta, isDuel, isCrownSoon, attPos, ctx, w, overrideDir = null) {
  const t = targetCtx.player, kill = t.heart <= meta.dmg, leaveOne = !kill && (t.heart - meta.dmg === 1);
  const aggro = isDuel ? w.duelAggroMult : 1.0;
  let s = meta.dmg * w.atkDmgWeight;
  if (kill) {
    s += w.atkKillBonus;
    for (let ri = 0; ri < 5; ri++) { const k = R[ri], g = Math.min(8 - meRes[k], t.res[k]); if (g > 0) s += g * Math.max(0.5, expectedResourceValue(meRes, k, w) * 0.4) * w.atkLootResWeight; }
    s += (mergedBagUpgradeGain(remWeapons, t.weapons, 'weapon', 3, w) + mergedBagUpgradeGain(curTools, t.tools, 'tool', 2, w) * 0.8) * w.atkLootWeaponWeight;
  } else if (leaveOne) {
    if (isDuel) s += w.atkDuelLeaveOneBonus;
    else s -= computePoachProb(ctx, targetCtx.index, targetCtx.cell) * w.atkPoachRiskPenalty * (1 + targetCtx.resTotal * 0.08);
  }
  s += targetCtx.threatScore * w.atkTargetThreatWeight * (kill ? 1.4 : 0.45 * meta.dmg);
  let knockPos = null;
  if (meta.knock && !kill) {
    knockPos = hammerLandingPos(attPos, t.pos, overrideDir);
    const cp2 = manhattan(knockPos, CENTER) - manhattan(t.pos, CENTER), sp2 = manhattan(knockPos, attPos) - manhattan(t.pos, attPos);
    if (cp2 > 0) s += cp2 * w.hammerKnockCenterWeight * (isCrownSoon ? 2.8 : 1.0);
    if (sp2 > 0) s += sp2 * w.hammerKnockSelfDistWeight;
  }
  return { score: s * aggro, kill, knockPos };
}

function bestAttackAtFast(pos, posCell, curRes, weapons, tools, ctx, isCrownSoon, w, useHeldMask) {
  if (weapons.length === 0) return null;
  if (useHeldMask && (ctx.myHitMask[posCell >>> 5] & (1 << (posCell & 31))) === 0) return null;
  let best = null, seenMask = 0; const isDuel = ctx.aliveCount === 2;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi], meta = WEAPON_META[wName]; if (!meta) continue;
    const wb = 1 << (meta.rid + (meta.knock ? 6 : 0)); if (seenMask & wb) continue; seenMask |= wb;
    const wCost = baseItemValue(wName, w) * w.atkWeaponCostWeight;
    let rem = null; const getRem = () => { if (rem) return rem; rem = []; for (let j = 0; j < weapons.length; j++) if (j !== wi) rem.push(weapons[j]); return rem; };
    if (meta.isBomb) {
      for (let di = 0; di < 4; di++) {
        const d = CARDINAL_DIRS[di], cx = pos[0] + d.dx*3, cy = pos[1] + d.dy*3; if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hit = 0, score = -wCost, firstT = -1, km = 0;
        for (let ei = 0; ei < ctx.enemies.length; ei++) {
          const ec = ctx.enemies[ei], t = ec.player;
          if (Math.abs(t.pos[0]-cx) + Math.abs(t.pos[1]-cy) <= 1) {
            hit++; if (firstT === -1) firstT = ec.index;
            const res = scoreSingleTargetHit(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, w, null);
            score += res.score; if (res.kill) km |= (1 << ec.index);
          }
        }
        if (hit > 0 && score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: firstT, dir: d, score, killedMask: km, knockEnemyIdx: -1, knockPos: null };
      }
    } else {
      for (let ei = 0; ei < ctx.enemies.length; ei++) {
        const ec = ctx.enemies[ei]; if (!canHitCellFast(posCell, ec.cell, meta.rid)) continue;
        if (meta.knock && posCell === ec.cell && ec.player.heart > meta.dmg) {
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
    const wb = 1 << (meta.rid + (meta.knock ? 6 : 0)); if (seenMask & wb) continue; seenMask |= wb;
    const wCost = baseItemValue(wName, w) * w.atkWeaponCostWeight;
    const rem = []; for (let j = 0; j < weapons.length; j++) if (j !== wi) rem.push(weapons[j]);
    if (meta.isBomb) {
      for (let di = 0; di < 4; di++) {
        const d = CARDINAL_DIRS[di], cx = pos[0] + d.dx*3, cy = pos[1] + d.dy*3; if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hit = 0, score = -wCost, firstT = -1, km = 0;
        for (let ei = 0; ei < ctx.enemies.length; ei++) {
          const ec = ctx.enemies[ei], t = ec.player;
          if (Math.abs(t.pos[0]-cx) + Math.abs(t.pos[1]-cy) <= 1) {
            hit++; if (firstT === -1) firstT = ec.index;
            const res = scoreSingleTargetHit(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, w, null);
            score += res.score; if (res.kill) km |= (1 << ec.index);
          }
        }
        if (hit > 0) list.push({ weapon: wName, weaponIndex: wi, targetIndex: firstT, dir: d, score, killedMask: km, knockEnemyIdx: -1, knockPos: null });
      }
    } else {
      for (let ei = 0; ei < ctx.enemies.length; ei++) {
        const ec = ctx.enemies[ei]; if (!canHitCellFast(posCell, ec.cell, meta.rid)) continue;
        if (meta.knock && posCell === ec.cell && ec.player.heart > meta.dmg) {
          const seenDest = new Set();
          for (let di = 0; di < 4; di++) {
            const d = CARDINAL_DIRS[di], res = scoreSingleTargetHit(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, w, d);
            const dk = res.knockPos[0]*16 + res.knockPos[1]; if (seenDest.has(dk)) continue; seenDest.add(dk);
            list.push({ weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: d, score: res.score - wCost, killedMask: 0, knockEnemyIdx: ec.index, knockPos: res.knockPos });
          }
        } else {
          const res = scoreSingleTargetHit(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, w, null);
          list.push({ weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: (meta.knock && posCell === ec.cell) ? CARDINAL_DIRS[0] : null, score: res.score - wCost, killedMask: res.kill ? (1 << ec.index) : 0, knockEnemyIdx: res.knockPos ? ec.index : -1, knockPos: res.knockPos });
        }
      }
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

function evaluateThreatFast(meHeart, pos, posCell, ctx, attack, w) {
  const km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  if (km === 0 && ki < 0 && SCRATCH_BASE_THREAT_STAMP[posCell] === ctx.threatCacheStamp) return SCRATCH_BASE_THREAT[posCell];
  const caution = ctx.aliveCount >= 3 ? w.multiplayerCautionMult : 1.0, pw = posCell >>> 5, pb = 1 << (posCell & 31), disc = w.enemyCraftThreatDiscount;
  let penalty = 0, totalWeightedExpDmg = 0;
  for (let ei = 0; ei < ctx.enemies.length; ei++) {
    const ec = ctx.enemies[ei]; if (km & (1 << ec.index)) continue;
    const isK = (ec.index === ki && kp), ePos = isK ? kp : ec.player.pos;
    let expDmg = 0, lethalProb = 0;
    if (isK) {
      if (ec.hasHeld) {
        const kc = ePos[1]*C + ePos[0], rc = ec.ropes > 2 ? 2 : ec.ropes, base = (kc*3 + rc)*10, hr = ec.heldRanges;
        for (let r = 1; r <= 6; r++) {
          let maxD = 0; const s1 = (base + r)*MASK_WORDS, s2 = ec.hasShoe ? (base + r + 3)*MASK_WORDS : -1;
          for (let hi = 0; hi < hr.length; hi++) { if (hr[hi].dmg <= maxD) break; const aOff = (hr[hi].rid*CELL_COUNT + posCell)*MASK_WORDS; if (masksIntersect(STOP_MASK, s1, ATTACKERS_MASK, aOff) || (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) maxD = hr[hi].dmg; }
          if (maxD > 0) { expDmg += maxD; if (maxD >= meHeart) lethalProb += 1.0; }
        }
        expDmg /= 6; lethalProb /= 6;
      }
      let ms = 0; const kc = ePos[1]*C + ePos[0];
      for (let hi = 0; hi < ec.heldRanges.length; hi++) { if (ec.heldRanges[hi].dmg <= ms) break; if (canHitCellFast(kc, posCell, ec.heldRanges[hi].rid)) ms = ec.heldRanges[hi].dmg; }
      if (ms > 0) penalty += ms * w.enemyStaticDmgPenalty * ec.turnMult;
    } else {
      if (ec.hasHeld || ec.hasCraft) {
        const d2 = ec.dmg2Buf, d1 = ec.dmg1Buf, cd2 = ec.cDmg2Buf, cd1 = ec.cDmg1Buf;
        for (let r = 0; r < 6; r++) {
          const idx = r*MASK_WORDS + pw; let maxD = 0;
          if (ec.hasHeld) { if ((d2[idx] & pb) !== 0) maxD = 2; else if ((d1[idx] & pb) !== 0) maxD = 1; }
          let rd = maxD, rl = maxD >= meHeart ? 1.0 : 0.0;
          if (ec.hasCraft) {
            let cd = 0; if ((cd2[idx] & pb) !== 0) cd = 2; else if ((cd1[idx] & pb) !== 0) cd = 1;
            if (cd > maxD) { const eff = maxD + (cd - maxD)*disc; if (eff > rd) rd = eff; if (cd >= meHeart && rl < disc) rl = disc; }
          }
          if (rd > 0) expDmg += rd; if (rl > 0) lethalProb += rl;
        }
        expDmg /= 6; lethalProb /= 6;
      }
      let ms = 0; if ((ec.st2[pw] & pb) !== 0) ms = 2; else if ((ec.st1[pw] & pb) !== 0) ms = 1;
      if (ms > 0) penalty += ms * w.enemyStaticDmgPenalty * ec.turnMult;
    }
    if (expDmg > 0 || lethalProb > 0) { penalty += (expDmg * w.enemyMoveDmgPenalty + lethalProb * w.enemyMoveLethalPenalty) * ec.turnMult; totalWeightedExpDmg += expDmg * ec.turnMult; }
    if (meHeart === 1) { const ed = Math.abs(pos[0]-ePos[0]) + Math.abs(pos[1]-ePos[1]); if (ed <= 3) penalty += Math.max(0, w.enemyNearHp1Penalty - ed*0.8) * ec.turnMult; }
  }
  if (totalWeightedExpDmg >= meHeart * 0.75) penalty += (totalWeightedExpDmg - meHeart*0.75) * w.enemyMoveLethalPenalty * 0.5;
  const out = penalty * caution;
  if (km === 0 && ki < 0) { SCRATCH_BASE_THREAT[posCell] = out; SCRATCH_BASE_THREAT_STAMP[posCell] = ctx.threatCacheStamp; }
  return out;
}

function evaluateNextTurnKillSetupFast(posCell, remWeapons, remTools, ctx, attack, w, preBits = -1) {
  if (remWeapons.length === 0) return 0;
  const bits = preBits >= 0 ? preBits : weaponsToRangeBits(remWeapons);
  const r2Bits = bits >>> 6, r1Only = (bits & 63) & ~r2Bits;
  if (r2Bits === 0 && r1Only === 0) return 0;
  const km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  let ropes = 0, hasShoe = 0; for (let i = 0; i < remTools.length; i++) { if (remTools[i] === 'ロープ') ropes++; else if (remTools[i] === '靴') hasShoe = 1; }
  const baseStop = (posCell * 3 + (ropes > 2 ? 2 : ropes)) * 10;
  let bestVal = 0;
  for (let ei = 0; ei < ctx.enemies.length; ei++) {
    const ec = ctx.enemies[ei]; if (km & (1 << ec.index)) continue;
    const eCell = (ec.index === ki && kp) ? (kp[1]*C + kp[0]) : ec.cell, eh = ec.player.heart;
    let a2_0=0,a2_1=0,a2_2=0,a2_3=0,a2_4=0,a2_5=0, a1_0=0,a1_1=0,a1_2=0,a1_3=0,a1_4=0,a1_5=0;
    for (let rb = r2Bits; rb; ) { const l = rb & -rb, off = ((31 - Math.clz32(l))*CELL_COUNT + eCell)*MASK_WORDS; a2_0|=ATTACKERS_MASK[off]; a2_1|=ATTACKERS_MASK[off+1]; a2_2|=ATTACKERS_MASK[off+2]; a2_3|=ATTACKERS_MASK[off+3]; a2_4|=ATTACKERS_MASK[off+4]; a2_5|=ATTACKERS_MASK[off+5]; rb^=l; }
    for (let rb = r1Only; rb; ) { const l = rb & -rb, off = ((31 - Math.clz32(l))*CELL_COUNT + eCell)*MASK_WORDS; a1_0|=ATTACKERS_MASK[off]; a1_1|=ATTACKERS_MASK[off+1]; a1_2|=ATTACKERS_MASK[off+2]; a1_3|=ATTACKERS_MASK[off+3]; a1_4|=ATTACKERS_MASK[off+4]; a1_5|=ATTACKERS_MASK[off+5]; rb^=l; }
    const v2 = (2 >= eh) ? 1.5 : 1.3, v1 = (1 >= eh) ? 1.5 : 0.65; let ps = 0;
    for (let r = 1; r <= 6; r++) {
      const s1 = (baseStop + r)*MASK_WORDS;
      let m0=STOP_MASK[s1],m1=STOP_MASK[s1+1],m2=STOP_MASK[s1+2],m3=STOP_MASK[s1+3],m4=STOP_MASK[s1+4],m5=STOP_MASK[s1+5];
      if (hasShoe) { const s2 = (baseStop + r + 3)*MASK_WORDS; m0|=STOP_MASK[s2]; m1|=STOP_MASK[s2+1]; m2|=STOP_MASK[s2+2]; m3|=STOP_MASK[s2+3]; m4|=STOP_MASK[s2+4]; m5|=STOP_MASK[s2+5]; }
      if (r2Bits && ((m0&a2_0)|(m1&a2_1)|(m2&a2_2)|(m3&a2_3)|(m4&a2_4)|(m5&a2_5))) ps += v2;
      else if (r1Only && ((m0&a1_0)|(m1&a1_1)|(m2&a1_2)|(m3&a1_3)|(m4&a1_4)|(m5&a1_5))) ps += v1;
    }
    const ev = ps / 6; if (ev > bestVal) bestVal = ev;
  }
  return bestVal * w.nextTurnKillSetupWeight * (ctx.aliveCount === 2 ? w.duelAggroMult : 1.0);
}

function scorePlanComponents(state, playerIndex, node, ctx, readyCraftVal, crafted, attack, w, cp, isVariant = false, isUnchW = false) {
  const player = state.players[playerIndex], pos = [node.x, node.y], posCell = node.cell !== undefined ? node.cell : (node.y*C + node.x);
  const tid = CELL_TYPE_ID[posCell], isV = (tid === 4);
  const su = node.shoeUses !== undefined ? node.shoeUses : (node.shoe ? 1 : 0);
  const ru = node.ropeUses !== undefined ? node.ropeUses : (node.rope ? 1 : 0);
  const tc = 5 - (state.round % 5), isR5 = (tc === 5), isR4 = (tc === 1), isR3 = (tc === 2);

  let score = expectedSquareGainFast(player, posCell, ctx, w);
  if (isV) score += crafted.netScore + w.villageBase;
  if (attack) score += attack.score;
  const threat = evaluateThreatFast(player.heart, pos, posCell, ctx, attack, w);
  score -= threat;

  const dCenter = CENTER_DIST[posCell], km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  let remR = 0, remS = 0; for (let i = 0; i < crafted.tools.length; i++) { if (crafted.tools[i] === 'ロープ') remR++; else if (crafted.tools[i] === '靴') remS = 1; }

  let crownWinProb = 0, crownScore = 0, shoeCostMult = 1.0;
  if (isR5) {
    if (km !== 0 || ki >= 0) { fillR5CrownWinProbs(ctx.enemies, km, ki, kp, cp, tmpCrownProbs); crownWinProb = tmpCrownProbs[dCenter]; }
    else crownWinProb = ctx.r5CrownProbs[dCenter];
    let sw = ctx.crownSwingValue, pl = ctx.myCrownLossRisk;
    if (isV && crafted.made.length > 0) { pl = calcMyCrownLossRisk(crafted.res, state, playerIndex); sw = cp.crownBaseValue + ctx.myCrownGain * cp.crownGainScale + pl * cp.crownDefenseScale; }
    crownScore = crownWinProb * sw * cp.crownR5Scale;
    if (crownWinProb > 0.75) crownScore += Math.min(dCenter, 4) * cp.crownR5SafetyBonus;
    if (isV && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - pl) * cp.crownSpendDefenseMult;
    if (su > 0 && crownWinProb >= 0.55) shoeCostMult = Math.max(0.45, 1.0 - cp.crownShoeRelief * crownWinProb);
  } else if (isR4) {
    crownWinProb = calcR4CrownProspect(posCell, remR, remS, ctx, km, ki, kp);
    let pl = ctx.myCrownLossRisk; if (isV && crafted.made.length > 0) pl = calcMyCrownLossRisk(crafted.res, state, playerIndex);
    crownScore = crownWinProb * ctx.crownSwingValue * cp.crownR4Scale + (14 - Math.min(14, DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14)) * 0.08;
    if (isV && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - pl) * cp.crownSpendDefenseMult * 0.55;
  } else if (isR3) {
    crownScore = (14 - Math.min(14, DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14)) * cp.crownR3Scale * Math.min(2.0, 0.5 + ctx.crownSwingValue / 14.0);
  } else crownScore = (12 - dCenter) * w.crownNormalWeight;
  score += crownScore;

  if (!isV && readyCraftVal > 0 && DIST_TO_VILLAGE[posCell] < 255) score += readyCraftVal * w.villageApproachWeight / (1 + DIST_TO_VILLAGE[posCell] * 0.45);
  if (ctx.topNeedRes && !isV && DIST_TO_RES[ctx.topNeedRes][posCell] < 255) score += ctx.topNeedVal * w.resApproachWeight / (1 + DIST_TO_RES[ctx.topNeedRes][posCell] * 0.5);
  let remW = crafted.weapons, preBits = (isUnchW && !attack) ? ctx.myHeldBits : -1;
  if (attack) { remW = []; for (let i = 0; i < crafted.weapons.length; i++) if (i !== attack.weaponIndex) remW.push(crafted.weapons[i]); }
  if (remW.length > 0 && w.nextTurnKillSetupWeight > 0) score += evaluateNextTurnKillSetupFast(posCell, remW, crafted.tools, ctx, attack, w, preBits);
  score += MOBILITY_SCORE[posCell] * w.mobilityWeight;
  score -= su * w.costShoe * shoeCostMult + ru * w.costRope + (node.estimatedDistance || 0) * w.distPenalty;

  return {
    x: node.x, y: node.y, cell: posCell, shoe: su > 0, shoeUses: su, rope: ru > 0, ropeUses: ru,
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
    const name = WEAPON_RECIPES[i], meta = WEAPON_META[name]; if (!canAfford(player.res, meta.cost)) continue;
    let canHitAny = false; for (let ei = 0; ei < ctx.enemies.length; ei++) if (canHitCellFast(posCell, ctx.enemies[ei].cell, meta.rid)) { canHitAny = true; break; }
    if (!canHitAny) continue;
    const craftObj = craftWithSeedItem(player.res, player.weapons, curTools, name, w, true); if (!craftObj) continue;
    const atk = bestAttackAtFast(pos, posCell, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, w, false);
    const threat = evaluateThreatFast(player.heart, pos, posCell, ctx, atk, w);
    const cs = craftObj.netScore + (atk ? atk.score : 0) - threat;
    if (cs > bestPlan.comboScore) bestPlan = { craft: craftObj, attack: atk, threat, comboScore: cs };
  }
  return bestPlan;
}

function getToolsAfterMove(player, node) {
  const su = node.shoeUses !== undefined ? node.shoeUses : (node.shoe ? 1 : 0);
  const ru = node.ropeUses !== undefined ? node.ropeUses : (node.rope ? 1 : 0);
  if (su === 0 && ru === 0) return player.tools;
  const ct = player.tools.slice();
  for (let s = 0; s < su; s++) { const i = ct.indexOf('靴'); if (i >= 0) ct.splice(i, 1); }
  for (let r = 0; r < ru; r++) { const i = ct.indexOf('ロープ'); if (i >= 0) ct.splice(i, 1); }
  return ct;
}

function evaluateBasePlan(state, playerIndex, node, ctx, readyCraftVal, w, cp) {
  const player = state.players[playerIndex], pos = [node.x, node.y], posCell = node.cell !== undefined ? node.cell : (node.y*C + node.x);
  const curTools = getToolsAfterMove(player, node), tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc === 1);
  if (CELL_TYPE_ID[posCell] === 4) {
    const vp = chooseBestVillagePlan(pos, posCell, player, curTools, ctx, isCrownSoon, w);
    return scorePlanComponents(state, playerIndex, node, ctx, readyCraftVal, vp.craft, vp.attack, w, cp, false, false);
  }
  const crafted = { res: player.res, weapons: player.weapons, tools: curTools, made: EMPTY_MADE, discardWeapons: EMPTY_MADE, discardTools: EMPTY_MADE, netScore: 0, spentResVal: 0 };
  const attack = bestAttackAtFast(pos, posCell, player.res, player.weapons, curTools, ctx, isCrownSoon, w, true);
  return scorePlanComponents(state, playerIndex, node, ctx, readyCraftVal, crafted, attack, w, cp, false, true);
}

// =========================================================================
// シミュレーション & 厳密期待値評価
// =========================================================================
function addResCapped(p, k, n) { const nv = p.res[k] + n; p.res[k] = nv > 8 ? 8 : nv; }

function staticCrownScore(state, winnerIndex, k, w, cp) {
  const winner = state.players[winnerIndex]; let available = 0, leaderHeld = 0;
  for (let j = 0; j < 4; j++) { const p = state.players[j]; if (j !== winnerIndex && p.alive) { available += p.res[k]; if (p.res[k] > leaderHeld) leaderHeld = p.res[k]; } }
  const cap = 8 - winner.res[k], take = Math.min(cap, available), waste = Math.max(0, available - cap);
  const ev = expectedResourceValue(winner.res, k, w), sw = resourceStrategicWeight(k);
  return { available, score: take * cp.crownChoiceTakeBoost * sw * (0.7 + ev * 0.16) + available * w.crownDenialWeight * cp.crownChoiceDenialMult * sw + leaderHeld * 0.28 * w.crownDenialWeight * sw - waste * w.crownWastePenalty };
}
function chooseCrownStatic(state, winnerIndex, w, cp) {
  let bestK = R[0], bestS = -1e18;
  for (let i = 0; i < 5; i++) { const s = staticCrownScore(state, winnerIndex, R[i], w, cp).score; if (s > bestS) { bestS = s; bestK = R[i]; } }
  return bestK;
}
function chooseCrownValueNet(state, winnerIndex, w, cp, valueNet, cfg) {
  let firstAlive = -1; for (let i = 0; i < 4; i++) if (state.players[i].alive) { firstAlive = i; break; }
  if (firstAlive < 0) return R[0];
  const sim = SIM_POOL[14]; let anyAvail = false, bestK = R[0], bestVal = -1e18;
  for (let i = 0; i < 5; i++) {
    const k = R[i], stInfo = staticCrownScore(state, winnerIndex, k, w, cp);
    if (stInfo.available <= 0) continue; anyAvail = true;
    copyStateInto(sim, state); const winP = sim.players[winnerIndex]; let got = 0;
    for (let j = 0; j < 4; j++) if (j !== winnerIndex && sim.players[j].alive) { got += sim.players[j].res[k]; sim.players[j].res[k] = 0; }
    addResCapped(winP, k, got); sim.round = state.round + 1; sim.current = firstAlive;
    predictWinProbsAny(valueNet, sim, tmpVnProbs);
    const val = tmpVnProbs[winnerIndex] * 100.0 + stInfo.score * cfg.crownStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestK = k; }
  }
  return anyAvail ? bestK : chooseCrownStatic(state, winnerIndex, w, cp);
}

function chooseDiscardValueNet(state, playerIndex, kind, protectedName, w, valueNet, cfg) {
  const p = state.players[playerIndex], bag = kind === 'weapon' ? p.weapons : p.tools;
  if (bag.length <= 1) return 0;
  let protCount = 0; if (protectedName) for (let i = 0; i < bag.length; i++) if (bag[i] === protectedName) protCount++;
  const candIndices = [], seenNames = new Set();
  for (let i = 0; i < bag.length; i++) {
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    if (seenNames.has(bag[i])) continue; seenNames.add(bag[i]); candIndices.push(i);
  }
  if (candIndices.length === 0) return bag.length - 1;
  if (candIndices.length === 1) return candIndices[0];
  let nextCur = playerIndex, nextRound = state.round;
  if (!protectedName) {
    let nxt = playerIndex; do { nxt = (nxt + 1) % 4; } while (!state.players[nxt].alive && nxt !== playerIndex);
    if (nxt !== playerIndex) { nextCur = nxt; if (nxt <= playerIndex) nextRound = state.round + 1; }
  }
  const sim = SIM_POOL[15]; let bestIdx = candIndices[0], bestVal = -1e18;
  for (let ci = 0; ci < candIndices.length; ci++) {
    const idx = candIndices[ci]; copyStateInto(sim, state);
    const sp = sim.players[playerIndex], sBag = kind === 'weapon' ? sp.weapons : sp.tools;
    sBag.splice(idx, 1); sim.current = nextCur; sim.round = nextRound;
    predictWinProbsAny(valueNet, sim, tmpVnProbs);
    const val = tmpVnProbs[playerIndex] * 100.0 + bagValue(sBag, kind, w) * cfg.discardStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestIdx = idx; }
  }
  return bestIdx;
}

function trimInvSim(p, w, protW) {
  while (p.weapons.length > 3) p.weapons.splice(pickBestDiscardIndexStatic(p.weapons, 'weapon', protW || null, w), 1);
  while (p.tools.length > 2) p.tools.splice(pickBestDiscardIndexStatic(p.tools, 'tool', null, w), 1);
}

function applyDamageSim(simState, targetIdx, dmg, attacker, w) {
  const q = simState.players[targetIdx]; if (!q.alive) return; q.heart -= dmg;
  if (q.heart <= 0) {
    q.heart = 0; q.alive = false;
    for (let i = 0; i < 5; i++) { const k = R[i]; addResCapped(attacker, k, q.res[k]); q.res[k] = 0; }
    for (let i = 0; i < q.weapons.length; i++) attacker.weapons.push(q.weapons[i]);
    for (let i = 0; i < q.tools.length; i++) attacker.tools.push(q.tools[i]);
    q.weapons.length = 0; q.tools.length = 0;
    trimInvSim(attacker, w, null);
  }
}

function runCrownEventSim(simState, w, cp, valueNet, cfg, tiePickIndex) {
  let minD = 99; const alive = [];
  for (let i = 0; i < 4; i++) { const p = simState.players[i]; if (!p.alive) continue; alive.push(p); const d = CENTER_DIST[p.pos[1]*C + p.pos[0]]; if (d < minD) minD = d; }
  if (alive.length <= 1) return;
  const cands = alive.filter(p => CENTER_DIST[p.pos[1]*C + p.pos[0]] === minD);
  const winner = cands.length === 1 ? cands[0] : cands[tiePickIndex % cands.length];
  const k = (cfg.useVnCrownInSearch && valueNet)
    ? chooseCrownValueNet(simState, winner.index, w, cp, valueNet, cfg)
    : chooseCrownStatic(simState, winner.index, w, cp);
  let got = 0;
  for (let i = 0; i < 4; i++) { const p = simState.players[i]; if (p !== winner && p.alive) { got += p.res[k]; p.res[k] = 0; } }
  addResCapped(winner, k, got);
}

/**
 * 移動・クラフト・攻撃を適用し、採取やR5王冠同着の確率イベントを制御可能に実行する
 * gatherRoll:
 *   - 1..6: 指定出目で森/山を採取（層化サンプリング用）
 *   - 0   : 採取をスキップ（後段で厳密分岐する場合）
 *   - -1  : 期待値近似（森 +1/+1, 山 +2/+1 を別途外で扱うかデフォルト+1/+2）
 */
function applyPlanCore(simState, cur, plan, w, cp, valueNet, cfg, gatherRoll, tiePickIndex, skipCrown) {
  const p = simState.players[cur];
  let gatherType = 0; // 0:none, 2:forest, 3:mountain
  let mountainK = null;
  if (plan) {
    const su = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
    for (let s = 0; s < su; s++) { const i = p.tools.indexOf('靴'); if (i >= 0) p.tools.splice(i, 1); }
    const ru = plan.ropeUses !== undefined ? plan.ropeUses : (plan.rope ? 1 : 0);
    for (let r = 0; r < ru; r++) { const i = p.tools.indexOf('ロープ'); if (i >= 0) p.tools.splice(i, 1); }
    p.pos[0] = plan.x; p.pos[1] = plan.y;

    const pCell = plan.y * C + plan.x, tid = CELL_TYPE_ID[pCell];
    if (tid === 2) {
      gatherType = 2;
      if (gatherRoll >= 1) addResCapped(p, (gatherRoll & 1) ? 'squirrel' : 'wood', Math.ceil(gatherRoll / 2));
      else if (gatherRoll < 0) { addResCapped(p, 'squirrel', 1); addResCapped(p, 'wood', 1); }
    } else if (tid === 3) {
      gatherType = 3; mountainK = R[MOUNTAIN_RES_IDX[pCell]];
      if (gatherRoll >= 1) { const amt = MOUNTAIN_STRAT[gatherRoll - 1]; if (amt > 0) addResCapped(p, mountainK, amt); }
      else if (gatherRoll < 0) addResCapped(p, mountainK, 1);
    } else if (tid === 4 && plan.craft && plan.craft.length) {
      for (let ci = 0; ci < plan.craft.length; ci++) {
        const name = plan.craft[ci], r = RECIPES[name]; if (!r || !canAfford(p.res, r.cost)) continue;
        for (const ck in r.cost) p.res[ck] -= r.cost[ck];
        (r.kind === 'weapon' ? p.weapons : p.tools).push(name);
      }
      if (plan.discardWeapons && plan.discardWeapons.length) for (let di = 0; di < plan.discardWeapons.length && p.weapons.length > 3; di++) { const i = p.weapons.indexOf(plan.discardWeapons[di]); if (i >= 0) p.weapons.splice(i, 1); }
      if (plan.discardTools && plan.discardTools.length) for (let di = 0; di < plan.discardTools.length && p.tools.length > 2; di++) { const i = p.tools.indexOf(plan.discardTools[di]); if (i >= 0) p.tools.splice(i, 1); }
      trimInvSim(p, w, plan.attack ? plan.attack.weapon : null);
    }
    if (plan.attack) {
      const atk = plan.attack; let wi = atk.weaponIndex;
      if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
      if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
        const meta = WEAPON_META[atk.weapon]; p.weapons.splice(wi, 1);
        if (meta.isBomb) {
          const dir = atk.dir || CARDINAL_DIRS[0], bx = p.pos[0] + dir.dx*3, by = p.pos[1] + dir.dy*3;
          if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) {
            for (let j = 0; j < 4; j++) { if (j === cur) continue; const q = simState.players[j]; if (q.alive && Math.abs(q.pos[0]-bx)+Math.abs(q.pos[1]-by) <= 1) applyDamageSim(simState, j, meta.dmg, p, w); }
          }
        } else {
          const ti = atk.targetIndex, t = simState.players[ti];
          if (t && t.alive && canHitCellFast(pCell, t.pos[1]*C + t.pos[0], meta.rid)) {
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
  if (aliveCount === 1) { simState.winner = lastAlive; return { gatherType: 0, mountainK: null, triggersCrown: false }; }

  let next = cur;
  do { next = (next + 1) % 4; } while (!simState.players[next].alive && next !== cur);
  const triggersCrown = (next <= cur) && (simState.round % 5 === 0);
  if (next <= cur) {
    if (triggersCrown && !skipCrown) runCrownEventSim(simState, w, cp, valueNet, cfg, tiePickIndex);
    simState.round++;
  }
  simState.current = next;
  return { gatherType, mountainK, triggersCrown };
}

function evaluateStateProbsVec(simState, valueNet, outVec) {
  if (simState.winner !== null && simState.winner !== undefined) {
    outVec[0] = 0; outVec[1] = 0; outVec[2] = 0; outVec[3] = 0;
    outVec[simState.winner] = 1.0; return outVec;
  }
  predictWinProbsAny(valueNet, simState, outVec);
  return outVec;
}

/**
 * 1-ply 厳密期待値 ValueNet 評価（山マス4分岐・森マス6分岐・王冠同着均等平均に対応！）
 */
function evalPlanExact1PlyVN(state, playerIndex, plan, w, cp, valueNet, cfg) {
  const sBase = SIM_POOL[8];
  const sWork = SIM_POOL[9];
  const posCell = plan.cell !== undefined ? plan.cell : (plan.y * C + plan.x);
  const tid = CELL_TYPE_ID[posCell];
  const exactG = !!(cfg.exactGatherAtRoot && (tid === 2 || tid === 3));

  copyStateInto(sBase, state);
  const info = applyPlanCore(sBase, playerIndex, plan, w, cp, valueNet, cfg, exactG ? 0 : -1, 0, true);
  if (sBase.winner === playerIndex) return 100.5;
  if (!sBase.players[playerIndex].alive) return -0.5;

  // R5王冠が今ターンの終了で発動する場合、同着候補全員の平均を取る
  const evalWithCrownAvg = (st) => {
    if (!info.triggersCrown) {
      predictWinProbsAny(valueNet, st, tmpVnProbs);
      return tmpVnProbs[playerIndex] * 100.0;
    }
    let minD = 99; const cands = [];
    for (let i = 0; i < 4; i++) { const q = st.players[i]; if (!q.alive) continue; const d = CENTER_DIST[q.pos[1]*C + q.pos[0]]; if (d < minD) minD = d; }
    for (let i = 0; i < 4; i++) { const q = st.players[i]; if (q.alive && CENTER_DIST[q.pos[1]*C + q.pos[0]] === minD) cands.push(i); }
    const nC = Math.max(1, cands.length);
    let sum = 0;
    for (let ci = 0; ci < nC; ci++) {
      copyStateInto(sWork, st);
      sWork.round--; // runCrownEventSim 用に一時戻し
      runCrownEventSim(sWork, w, cp, valueNet, cfg, ci);
      sWork.round++;
      predictWinProbsAny(valueNet, sWork, tmpVnProbs);
      sum += tmpVnProbs[playerIndex] * 100.0;
    }
    return sum / nC;
  };

  if (!exactG) return evalWithCrownAvg(sBase);

  if (tid === 3) {
    // 山: 0(1/6), 1(2/6), 2(2/6), 3(1/6) の厳密期待値（4回評価）
    const mk = info.mountainK;
    const wts = [1, 2, 2, 1];
    let sum = 0;
    const sM = SIM_POOL[10];
    for (let amt = 0; amt <= 3; amt++) {
      copyStateInto(sM, sBase);
      if (amt > 0) addResCapped(sM.players[playerIndex], mk, amt);
      sum += wts[amt] * evalWithCrownAvg(sM);
    }
    return sum / 6.0;
  }
  // 森: d=1..6 (1s, 1w, 2s, 2w, 3s, 3w) の厳密期待値（6回評価）
  let sum = 0;
  const sF = SIM_POOL[10];
  for (let d = 1; d <= 6; d++) {
    copyStateInto(sF, sBase);
    addResCapped(sF.players[playerIndex], (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2));
    sum += evalWithCrownAvg(sF);
  }
  return sum / 6.0;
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
  // 1) クラフトなし温存
  tryCraft({ res: { squirrel: player.res.squirrel, wood: player.res.wood, iron: player.res.iron, powder: player.res.powder, crystal: player.res.crystal }, weapons: player.weapons.slice(), tools: curTools.slice(), made: [], discardWeapons: [], discardTools: [], netScore: 0, spentResVal: 0 });
  // 2) v10 新規: 単独1品のみクラフト（残り素材を温存する選択！）
  for (let i = 0; i < SINGLE_CRAFT_ORDER.length; i++) {
    const nm = SINGLE_CRAFT_ORDER[i];
    if (canAfford(player.res, RECIPES[nm].cost)) tryCraft(craftSingleOnly(player.res, player.weapons, curTools, nm, w));
  }
  // 3) シード付き複合クラフト
  if (canAfford(player.res, RECIPES['靴'].cost)) tryCraft(craftWithSeedItem(player.res, player.weapons, curTools, '靴', w, false));
  if (canAfford(player.res, RECIPES['ロープ'].cost)) tryCraft(craftWithSeedItem(player.res, player.weapons, curTools, 'ロープ', w, false));
  for (let i = 0; i < ALT_WEAPON_ORDER.length; i++) {
    const wn = ALT_WEAPON_ORDER[i];
    if (!canAfford(player.res, RECIPES[wn].cost)) continue;
    tryCraft(craftWithSeedItem(player.res, player.weapons, curTools, wn, w, false));
  }
  // 4) 王冠没収回避ダンプ
  if (isCrownSoon && (base.crownWinProb || 0) < 0.45 && resSum >= 2) tryCraft(craftCrownDump(player.res, player.weapons, curTools, w));
}

function selectCandidatesV10(state, playerIndex, roll, w, cp, valueNet, cfg) {
  const player = state.players[playerIndex];
  const ctx = buildTurnContext(state, playerIndex, w, cp);
  const stops = fastEnumerateStops(player, roll);
  if (!stops.length) return { candidates: [], ranked: [], instantWin: false };
  const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, w, null).netScore;
  const ranked = new Array(stops.length);
  for (let i = 0; i < stops.length; i++) ranked[i] = evaluateBasePlan(state, playerIndex, stops[i], ctx, readyCraftVal, w, cp);
  ranked.sort((a, b) => b.score - a.score);

  const aliveCount = ctx.aliveCount;
  const scanN = Math.min(ranked.length, cfg.rootVnScanMax || 36);

  // ★ v10 核心: 全停止マス(最大36)を 1-ply 厳密期待値 ValueNet で直接スキャンし、静的足切り盲点(20〜22%)を根絶！
  let bestBaseVn = -1e18;
  for (let i = 0; i < scanN; i++) {
    const v = evalPlanExact1PlyVN(state, playerIndex, ranked[i], w, cp, valueNet, cfg);
    ranked[i]._vn1 = v;
    if (v >= 100.4) return { candidates: [ranked[i]], ranked, instantWin: true };
    if (v > bestBaseVn) bestBaseVn = v;
  }

  // VN上位 + 静的上位 の和集合を構築
  const vnOrder = [];
  for (let i = 0; i < scanN; i++) vnOrder.push(ranked[i]);
  vnOrder.sort((a, b) => b._vn1 - a._vn1);

  const selected = [];
  const pickedSig = new Set();
  const addCand = (pl) => { const sig = planSignature(pl); if (pickedSig.has(sig)) return false; pickedSig.add(sig); selected.push(pl); return true; };

  const vnK = aliveCount === 2 ? cfg.rootVnTopKDuel : cfg.rootVnTopKMulti;
  const stK = aliveCount === 2 ? cfg.rootStaticTopKDuel : cfg.rootStaticTopKMulti;
  for (let i = 0; i < vnOrder.length && i < vnK; i++) addCand(vnOrder[i]);
  for (let i = 0; i < ranked.length && i < stK; i++) addCand(ranked[i]);

  // 王冠・追跡の戦術枠（未採用分があれば補充）
  if (scanN < ranked.length) {
    const rest = ranked.slice(scanN);
    if (aliveCount >= 3) {
      const crownRem = (5 - (state.round % 5)) % 5;
      if ((crownRem === 0 || crownRem === 1) && cfg.crownExtraK > 0) {
        const scored = [];
        for (let i = 0; i < rest.length; i++) {
          const c = rest[i]; if ((c.crownWinProb || 0) < 0.2) continue;
          scored.push({ c, s: (c.crownWinProb || 0) * 26.0 - (c.threat || 0) * 0.45 });
        }
        scored.sort((a, b) => b.s - a.s);
        for (let i = 0, added = 0; i < scored.length && added < cfg.crownExtraK; i++) {
          const c = scored[i].c;
          c._vn1 = evalPlanExact1PlyVN(state, playerIndex, c, w, cp, valueNet, cfg);
          if (c._vn1 >= 100.4) return { candidates: [c], ranked, instantWin: true };
          if (addCand(c)) added++;
        }
      }
    }
  }

  if (!cfg.enableVariants || selected.length === 0) return { candidates: selected, ranked, instantWin: false };

  // 複線候補注入（VN上位＋村停止マスを優先スキャン）
  const tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc === 1);
  const variantPool = [], variantSigs = new Set(pickedSig);
  const pushVariant = (pl) => { if (!pl) return; const sig = planSignature(pl); if (variantSigs.has(sig)) return; variantSigs.add(sig); variantPool.push(pl); };

  const scanCount = Math.min(selected.length, cfg.variantStopScanK);
  let villageScanned = false;
  for (let si = 0; si < scanCount; si++) {
    const base = selected[si], crafted = base._crafted, pos = [base.x, base.y], posCell = base.cell;
    if (base.attack && (!base.attack.killedMask || (player.heart <= 2 && base.threat >= 8.0))) {
      pushVariant(scorePlanComponents(state, playerIndex, base, ctx, readyCraftVal, crafted, null, w, cp, true, false));
    }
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
    for (let si = 0; si < ranked.length; si++) {
      if (CELL_TYPE_ID[ranked[si].cell] === 4) { generateVillageCraftVariants(state, playerIndex, ranked[si], ctx, readyCraftVal, isCrownSoon, w, cp, pushVariant); break; }
    }
  }

  if (variantPool.length > 0) {
    const scoredVariants = [];
    for (let i = 0; i < variantPool.length; i++) {
      const vp = variantPool[i];
      const v = evalPlanExact1PlyVN(state, playerIndex, vp, w, cp, valueNet, cfg);
      vp._vn1 = v;
      if (v >= 100.4) return { candidates: [vp], ranked, instantWin: true };
      if (v >= bestBaseVn - cfg.variantVnMargin) scoredVariants.push({ vp, v });
    }
    scoredVariants.sort((a, b) => b.v - a.v);
    const maxExtras = aliveCount === 2 ? cfg.maxVariantExtrasDuel : cfg.maxVariantExtrasMulti;
    for (let i = 0; i < scoredVariants.length && i < maxExtras; i++) selected.push(scoredVariants[i].vp);
  }

  selected.sort((a, b) => (b._vn1 || 0) - (a._vn1 || 0));
  return { candidates: selected, ranked, instantWin: false };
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
    const v10Path = path.join(__dirname, 'v10_valuenet.json');
    const v9Path = path.join(__dirname, 'v9_valuenet.json');
    net = fs.existsSync(v10Path) ? VN10.loadBundleJson(v10Path) : VN9.loadBundleJson(v9Path);
  }
  if (isV10Bundle(net)) VN10.attachRuntime(net);
  const hasPolicy = !!(net && net.policy);
  const cfg = { ...DEFAULT_SEARCH_CONFIG, ...customSearchConfig };

  function pickInternalPlansV10(sim, cur, roll, aliveCount, depth) {
    const p = sim.players[cur];
    const ctx = buildTurnContext(sim, cur, w, cp);
    const stops = fastEnumerateStops(p, roll);
    if (!stops.length) return [];
    const readyCraftVal = greedyCraftFrom(p.res, p.weapons, p.tools, w, null).netScore;

    const isDuel = aliveCount === 2;
    const topM = isDuel ? cfg.mctsInternalMDuel : cfg.mctsInternalMMulti;
    const useVnRerank = (depth === 1) && ((isDuel && cfg.duelPly1VnRerank) || (!isDuel && cfg.multiPly1VnRerank));
    const usePolInt = !useVnRerank && !!(cfg.usePolicyNetInternal && hasPolicy && isV10Bundle(net));
    const poolM = (useVnRerank || usePolInt) ? (isDuel ? cfg.mctsInternalPoolDuel : cfg.mctsInternalPoolMulti) : topM;

    const top = [];
    let bestKill = null;
    for (let i = 0; i < stops.length; i++) {
      const pl = evaluateBasePlan(sim, cur, stops[i], ctx, readyCraftVal, w, cp);
      if (pl.attack && pl.attack.killedMask && (!bestKill || pl.score > bestKill.score)) bestKill = pl;
      if (top.length < poolM) {
        top.push(pl);
        let j = top.length - 1;
        while (j > 0 && top[j].score > top[j - 1].score) { const tmp = top[j]; top[j] = top[j - 1]; top[j - 1] = tmp; j--; }
      } else if (pl.score > top[poolM - 1].score) {
        top[poolM - 1] = pl;
        let j = poolM - 1;
        while (j > 0 && top[j].score > top[j - 1].score) { const tmp = top[j]; top[j] = top[j - 1]; top[j - 1] = tmp; j--; }
      }
    }
    if (bestKill && !top.includes(bestKill)) top.push(bestKill);

    // 攻撃温存候補をプールに含めてから再ランク
    if (cfg.mctsInternalHold && top.length > 0 && top[0].attack && !top[0].attack.killedMask) {
      top.push(scorePlanComponents(sim, cur, top[0], ctx, readyCraftVal, top[0]._crafted, null, w, cp, true, false));
    }

    if (useVnRerank && top.length > topM) {
      const sTmp = SIM_POOL[11];
      const scored = new Array(top.length);
      for (let i = 0; i < top.length; i++) {
        copyStateInto(sTmp, sim);
        applyPlanCore(sTmp, cur, top[i], w, cp, net, cfg, -1, 0, false);
        let v;
        if (sTmp.winner === cur) v = 1.05;
        else if (!sTmp.players[cur].alive) v = -0.05;
        else { predictWinProbsAny(net, sTmp, tmpVnProbs); v = tmpVnProbs[cur]; }
        top[i]._vn1 = v * 100.0;
        scored[i] = { pl: top[i], v };
      }
      scored.sort((a, b) => b.v - a.v);
      const out = [];
      for (let i = 0; i < topM; i++) out.push(scored[i].pl);
      if (!out.includes(top[0])) out.push(top[0]); // 静的1位も保険で残す
      return out;
    }

    if (usePolInt && top.length > topM) {
      scorePolicyAny(net, top, sim, cur, tmpPolLogits);
      const scored = top.map((pl, idx) => ({ pl, s: tmpPolLogits[idx] }));
      scored.sort((a, b) => b.s - a.s);
      const out = [];
      for (let i = 0; i < topM; i++) out.push(scored[i].pl);
      if (!out.includes(top[0])) out.push(top[0]);
      return out;
    }

    return top.length > topM + 1 ? top.slice(0, topM + 1) : top;
  }

  function computeActionPriors(plans, sim, cur, isRoot, rng) {
    const M = plans.length;
    const priors = new Float32Array(M);
    if (M === 1) { priors[0] = 1.0; return priors; }

    const polP = new Float32Array(M);
    if (cfg.usePolicyNetPrior && hasPolicy) {
      scorePolicyAny(net, plans, sim, cur, tmpPolLogits);
      const invT = 1.0 / Math.max(0.1, cfg.mctsPolicyTemp);
      let maxZ = -1e30;
      for (let i = 0; i < M; i++) { const z = tmpPolLogits[i] * invT; polP[i] = z; if (z > maxZ) maxZ = z; }
      let eSum = 0; for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-16, polP[i] - maxZ)); polP[i] = e; eSum += e; }
      for (let i = 0; i < M; i++) polP[i] /= eSum;
    } else {
      const invT = 1.0 / Math.max(0.5, cfg.mctsStaticTemp);
      let maxS = -1e30; for (let i = 0; i < M; i++) if (plans[i].score > maxS) maxS = plans[i].score;
      let eSum = 0; for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-12, (plans[i].score - maxS) * invT)); polP[i] = e; eSum += e; }
      for (let i = 0; i < M; i++) polP[i] /= eSum;
    }

    if (plans[0]._vn1 !== undefined) {
      const vnP = new Float32Array(M), invTvn = 1.0 / Math.max(0.01, cfg.mctsRootTemp);
      let maxV = -1e30; for (let i = 0; i < M; i++) { const v = (plans[i]._vn1 || 0) * 0.01; if (v > maxV) maxV = v; }
      let eSum = 0; for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-14, ((plans[i]._vn1 || 0) * 0.01 - maxV) * invTvn)); vnP[i] = e; eSum += e; }
      for (let i = 0; i < M; i++) vnP[i] /= eSum;
      const wV = cfg.mctsRootVnPriorWeight, wP = cfg.mctsRootPolPriorWeight, wSum = wV + wP;
      for (let i = 0; i < M; i++) priors[i] = (wV * vnP[i] + wP * polP[i]) / wSum;
    } else {
      for (let i = 0; i < M; i++) priors[i] = polP[i];
    }

    // 自己対局時のみ Dirichlet ノイズをルートに注入
    if (isRoot && cfg.rootDirichletAlpha > 0 && cfg.rootDirichletEps > 0 && rng) {
      const noise = new Float32Array(M);
      let nSum = 0;
      for (let i = 0; i < M; i++) {
        // Gamma(alpha, 1) approximation for alpha <= 1 (Johnk/Marsaglia simplified)
        const u = Math.max(1e-7, rng());
        const g = Math.pow(u, 1.0 / cfg.rootDirichletAlpha) * (-Math.log(Math.max(1e-7, rng())));
        noise[i] = g; nSum += g;
      }
      if (nSum > 0) {
        const eps = cfg.rootDirichletEps;
        for (let i = 0; i < M; i++) priors[i] = (1.0 - eps) * priors[i] + eps * (noise[i] / nSum);
      }
    }
    return priors;
  }

  // =========================================================================
  // 統一 MaxN / Zero-Sum Chance-MCTS v10
  // =========================================================================
  function searchMaxNMCTSV10(state, playerIndex, aliveCount, candidates, rng, budgetMs) {
    const t0 = Date.now();
    const K = candidates.length;
    const isDuel = aliveCount === 2;
    const baseSeed = Math.floor((rng ? rng() : Math.random()) * 0x7fffffff) ^ (state.round * 2654435761);
    const mRng = createRng(baseSeed);

    const crownRem = (5 - (state.round % 5)) % 5;
    const totalSims = isDuel
      ? cfg.mctsDuelSimulations
      : ((crownRem <= 1) ? cfg.mctsCrownSimulations : cfg.mctsSimulations);
    const cpuct = isDuel ? cfg.mctsDuelCpuct : cfg.mctsCpuct;
    const maxDepth = isDuel ? cfg.mctsDuelMaxDepth : cfg.mctsMaxDepth;
    const fpuBase = isDuel ? cfg.mctsDuelFpuReduction : cfg.mctsFpuReduction;
    const leafProbs = new Float32Array(4);

    function makeShuffled6() {
      const a = [1, 2, 3, 4, 5, 6];
      for (let i = 5; i > 0; i--) { const j = Math.floor(mRng() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
      return a;
    }

    function createChanceNode(basePreStochState, actCur, gatherType, mountainK, triggersCrown) {
      const term = (basePreStochState.winner !== null && basePreStochState.winner !== undefined);
      let termProbs = null;
      if (term) { termProbs = new Float32Array(4); termProbs[basePreStochState.winner] = 1.0; }
      return {
        baseState: basePreStochState,
        actCur,
        gatherType,     // 0:none, 2:forest, 3:mountain
        mountainK,
        triggersCrown,
        terminal: term,
        termProbs,
        visits: 0,
        dieOrder: term ? null : makeShuffled6(),
        gatherOrder: (!term && gatherType > 0) ? makeShuffled6() : null,
        dieNodes: term ? null : [null, null, null, null, null, null]
      };
    }

    function materializeChanceChildState(cNode, slotIdx, roll) {
      const st = cloneStateFast(cNode.baseState);
      if (cNode.gatherType === 2) {
        const gd = cNode.gatherOrder[slotIdx];
        addResCapped(st.players[cNode.actCur], (gd & 1) ? 'squirrel' : 'wood', Math.ceil(gd / 2));
      } else if (cNode.gatherType === 3) {
        const gd = cNode.gatherOrder[slotIdx];
        const amt = MOUNTAIN_STRAT[gd - 1];
        if (amt > 0) addResCapped(st.players[cNode.actCur], cNode.mountainK, amt);
      }
      if (cNode.triggersCrown) {
        st.round--;
        runCrownEventSim(st, w, cp, net, cfg, slotIdx);
        st.round++;
      }
      if (roll === 1) {
        addResCapped(st.players[st.current], RESCUE_CYCLE[slotIdx % 3], 1);
      }
      return st;
    }

    function evalChanceNodeInitial(cNode) {
      if (cNode.terminal) return cNode.termProbs;
      if (cNode.gatherType === 0 && !cNode.triggersCrown) {
        return evaluateStateProbsVec(cNode.baseState, net, leafProbs);
      }
      // 採取や王冠が絡む初回評価は中位代表（山:+1/+2平均の2点平均, 森:+1s/+1w, 王冠:slot0）
      if (cNode.gatherType === 3 && !cNode.triggersCrown) {
        const s1 = copyStateInto(SIM_POOL[12], cNode.baseState);
        addResCapped(s1.players[cNode.actCur], cNode.mountainK, 1);
        evaluateStateProbsVec(s1, net, leafProbs);
        const p0 = leafProbs[0], p1 = leafProbs[1], p2 = leafProbs[2], p3 = leafProbs[3];
        const s2 = copyStateInto(SIM_POOL[12], cNode.baseState);
        addResCapped(s2.players[cNode.actCur], cNode.mountainK, 2);
        evaluateStateProbsVec(s2, net, leafProbs);
        leafProbs[0] = 0.5 * (p0 + leafProbs[0]); leafProbs[1] = 0.5 * (p1 + leafProbs[1]);
        leafProbs[2] = 0.5 * (p2 + leafProbs[2]); leafProbs[3] = 0.5 * (p3 + leafProbs[3]);
        return leafProbs;
      }
      const sTmp = copyStateInto(SIM_POOL[12], cNode.baseState);
      if (cNode.gatherType === 2) { addResCapped(sTmp.players[cNode.actCur], 'squirrel', 1); addResCapped(sTmp.players[cNode.actCur], 'wood', 1); }
      else if (cNode.gatherType === 3) addResCapped(sTmp.players[cNode.actCur], cNode.mountainK, 2);
      if (cNode.triggersCrown) { sTmp.round--; runCrownEventSim(sTmp, w, cp, net, cfg, 0); sTmp.round++; }
      return evaluateStateProbsVec(sTmp, net, leafProbs);
    }

    function createDecisionNode(simState, cur, roll, actions, isRoot, parentValVec) {
      const M = actions.length;
      const pQ = new Float32Array(4);
      if (parentValVec) { pQ[0] = parentValVec[0]; pQ[1] = parentValVec[1]; pQ[2] = parentValVec[2]; pQ[3] = parentValVec[3]; }
      else evaluateStateProbsVec(simState, net, pQ);
      return {
        simState, cur, roll, actions,
        priors: computeActionPriors(actions, simState, cur, isRoot, mRng),
        children: new Array(M).fill(null),
        childN: new Int32Array(M),
        childW: new Float64Array(M * 4),
        totalN: 0,
        parentQ: pQ,
        visitedPrior: 0.0,
        isRoot
      };
    }

    // ルートの parentQ は候補群の最良 1-ply VN 相当
    const rootPriorVec = new Float32Array(4);
    evaluateStateProbsVec(state, net, rootPriorVec);
    const rootNode = createDecisionNode(state, playerIndex, 0, candidates, true, rootPriorVec);

    const pathNodes = [], pathActs = [];

    for (let simIdx = 0; simIdx < totalSims; simIdx++) {
      if ((simIdx & 15) === 0 && simIdx >= K && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
      pathNodes.length = 0; pathActs.length = 0;
      let dNode = rootNode, depth = 0, leafVal = null;

      while (true) {
        const cur = dNode.cur, M = dNode.actions.length;
        const sqrtN = Math.sqrt(dNode.totalN + 1);
        const fpuRed = dNode.isRoot ? cfg.mctsRootFpuReduction : fpuBase;
        const fpuVal = dNode.parentQ[cur] - fpuRed * Math.sqrt(dNode.visitedPrior);
        let bestA = 0, bestScore = -1e18;
        for (let a = 0; a < M; a++) {
          const n = dNode.childN[a];
          const q = n > 0 ? (dNode.childW[a * 4 + cur] / n) : fpuVal;
          const sc = q + cpuct * dNode.priors[a] * sqrtN / (1 + n);
          if (sc > bestScore) { bestScore = sc; bestA = a; }
        }
        pathNodes.push(dNode); pathActs.push(bestA);

        let cNode = dNode.children[bestA];
        if (!cNode) {
          const nextSim = cloneStateFast(dNode.simState);
          const info = applyPlanCore(nextSim, cur, dNode.actions[bestA], w, cp, net, cfg, 0, 0, true);
          cNode = createChanceNode(nextSim, cur, info.gatherType, info.mountainK, info.triggersCrown);
          dNode.children[bestA] = cNode;
          cNode.visits = 1;
          leafVal = evalChanceNodeInitial(cNode);
          break;
        }

        cNode.visits++;
        if (cNode.terminal) { leafVal = cNode.termProbs; break; }
        depth++;
        if (depth >= maxDepth) {
          const slotIdx = (cNode.visits - 2) % 6;
          const roll = cNode.dieOrder[slotIdx];
          const st = materializeChanceChildState(cNode, slotIdx, roll);
          leafVal = evaluateStateProbsVec(st, net, leafProbs);
          break;
        }

        const slotIdx = (cNode.visits - 2) % 6;
        const roll = cNode.dieOrder[slotIdx];
        let nextDNode = cNode.dieNodes[slotIdx];
        if (!nextDNode) {
          const rolledSim = materializeChanceChildState(cNode, slotIdx, roll);
          const nextCur = rolledSim.current;
          let acNow = 0; for (let i = 0; i < 4; i++) if (rolledSim.players[i].alive) acNow++;
          const subPlans = pickInternalPlansV10(rolledSim, nextCur, roll, acNow, depth);
          if (subPlans.length === 0) { leafVal = evaluateStateProbsVec(rolledSim, net, leafProbs); break; }
          evaluateStateProbsVec(rolledSim, net, leafProbs);
          nextDNode = createDecisionNode(rolledSim, nextCur, roll, subPlans, false, leafProbs);
          cNode.dieNodes[slotIdx] = nextDNode;
        }
        dNode = nextDNode;
      }

      const v0 = leafVal[0], v1 = leafVal[1], v2 = leafVal[2], v3 = leafVal[3];
      for (let pi = 0; pi < pathNodes.length; pi++) {
        const dn = pathNodes[pi], a = pathActs[pi];
        if (dn.childN[a] === 0) dn.visitedPrior += dn.priors[a];
        dn.totalN++; dn.childN[a]++;
        const wo = a * 4;
        dn.childW[wo] += v0; dn.childW[wo + 1] += v1; dn.childW[wo + 2] += v2; dn.childW[wo + 3] += v3;
      }
    }

    // PolicyNet 学習用ソフト訪問分布 (policyTarget)
    const policyTarget = new Float32Array(K);
    if (rootNode.totalN > 0) {
      let pSum = 0;
      for (let a = 0; a < K; a++) {
        const n = rootNode.childN[a];
        if (n <= 0) continue;
        // 訪問数 × LCB 勝率ブーストによるクリーンなソフトターゲット
        const q = rootNode.childW[a * 4 + playerIndex] / n;
        const wt = n * Math.exp((q - rootPriorVec[playerIndex]) * 6.0);
        policyTarget[a] = wt; pSum += wt;
      }
      if (pSum > 0) for (let a = 0; a < K; a++) policyTarget[a] /= pSum;
      else policyTarget[0] = 1.0;
    } else policyTarget[0] = 1.0;

    // 最終手選択
    let bestIdx = 0;
    if (cfg.selectTemp > 0 && rng) {
      let sum = 0; const probs = new Float64Array(K);
      for (let a = 0; a < K; a++) { const p = Math.pow(rootNode.childN[a], 1.0 / cfg.selectTemp); probs[a] = p; sum += p; }
      let r = rng() * sum;
      for (let a = 0; a < K; a++) { r -= probs[a]; if (r <= 0) { bestIdx = a; break; } }
    } else {
      let maxN = 0; for (let a = 0; a < K; a++) if (rootNode.childN[a] > maxN) maxN = rootNode.childN[a];
      const minReqN = Math.max(1, Math.floor(maxN * cfg.mctsMinVisitsRatio));
      let bestVal = -1e18;
      for (let a = 0; a < K; a++) {
        const n = rootNode.childN[a]; if (n < minReqN) continue;
        const q = rootNode.childW[a * 4 + playerIndex] / n;
        const sc = q - cfg.mctsLcbBeta / Math.sqrt(n);
        if (sc > bestVal) { bestVal = sc; bestIdx = a; }
      }
    }

    const searchProbs = new Float32Array(4);
    const bn = rootNode.childN[bestIdx];
    if (bn > 0) {
      let s = 0;
      for (let i = 0; i < 4; i++) { searchProbs[i] = rootNode.childW[bestIdx * 4 + i] / bn; s += searchProbs[i]; }
      if (s > 0) for (let i = 0; i < 4; i++) searchProbs[i] /= s;
    }
    return { plan: candidates[bestIdx], chosenIdx: bestIdx, searchProbs, policyTarget, simsDone: rootNode.totalN, bestVisits: bn };
  }

  function choosePlanWithMeta(state, playerIndex, roll, verifyPath = false, rng = null) {
    const player = state.players[playerIndex];
    let aliveCount = 0; for (let i = 0; i < 4; i++) if (state.players[i].alive) aliveCount++;
    const { candidates, ranked, instantWin } = selectCandidatesV10(state, playerIndex, roll, w, cp, net, cfg);
    if (!candidates.length) return { plan: null, candidates: [], chosenIdx: -1, searchProbs: null, policyTarget: null };

    let res;
    if (candidates.length === 1 || instantWin) {
      const sp = new Float32Array(4);
      if (instantWin) sp[playerIndex] = 1.0; else predictWinProbsAny(net, state, sp);
      const pt = new Float32Array([1.0]);
      res = { plan: candidates[0], chosenIdx: 0, searchProbs: sp, policyTarget: pt, simsDone: 0, bestVisits: 1 };
    } else {
      const useRng = rng || Math.random;
      res = searchMaxNMCTSV10(state, playerIndex, aliveCount, candidates, useRng, cfg.timeBudgetMs || 0);
    }

    let chosen = res.plan;
    if (noiseScale > 0 && rng) chosen = { ...chosen, score: chosen.score + rng() * noiseScale };
    if (verifyPath) {
      const ordered = [chosen, ...ranked.filter(c => c !== chosen)];
      let verified = null;
      for (let i = 0; i < ordered.length; i++) {
        const pl = ordered[i], su = pl.shoeUses !== undefined ? pl.shoeUses : (pl.shoe ? 1 : 0);
        const pathArr = findExactPath(player.pos, pl, roll + su * 3);
        if (pathArr) { verified = { ...pl, path: pathArr }; break; }
      }
      chosen = verified;
    }
    return { plan: chosen, candidates, chosenIdx: res.chosenIdx, searchProbs: res.searchProbs, policyTarget: res.policyTarget, simsDone: res.simsDone || 0 };
  }

  function choosePlan(state, playerIndex, roll, verifyPath = false, rng = null) {
    return choosePlanWithMeta(state, playerIndex, roll, verifyPath, rng).plan;
  }
  function chooseDiscard(state, playerIndex, kind, protectedName = null) {
    if (cfg.useVnDiscard) return chooseDiscardValueNet(state, playerIndex, kind, protectedName, w, net, cfg);
    const p = state.players[playerIndex], bag = kind === 'weapon' ? p.weapons : p.tools;
    return pickBestDiscardIndexStatic(bag, kind, protectedName, w);
  }
  function crownChoice(state, winnerIndex) {
    if (cfg.useVnCrownChoice) return chooseCrownValueNet(state, winnerIndex, w, cp, net, cfg);
    return chooseCrownStatic(state, winnerIndex, w, cp);
  }

  return {
    weights: w, crownParams: cp, valueNet: net, searchConfig: cfg,
    choosePlan, choosePlanWithMeta, chooseDiscard, crownChoice,
    predictWinProbs: (st, out) => predictWinProbsAny(net, st, out)
  };
}

// =========================================================================
// ブラウザ版スタンドアロンJS (cpu_ai_v10.js) 出力
// =========================================================================
function exportBrowserAI(weights, crownParams, valueNetBundle, searchConfig = DEFAULT_SEARCH_CONFIG) {
  const baseSrc = BaseV81.exportBrowserBase(weights, crownParams);
  const cfgJson = JSON.stringify({ ...DEFAULT_SEARCH_CONFIG, ...searchConfig }, null, 2);
  const vnCode = VN10.getBrowserValueNetCode(valueNetBundle);

  const marker = '// === V8_1_MARKER ===';
  const idx = baseSrc.lastIndexOf(marker);
  if (idx < 0) throw new Error('exportBrowserBase marker not found');

  const prefix = baseSrc.slice(0, idx)
    .replace(
      '/* 素材サバイバル CPU v8.1 (厳密王冠勝率・防衛スイング + 動的ホライゾンUCB探索 + ValueNet v8.1) */',
      '/* 素材サバイバル CPU v10.0 (WASM SIMD Slot-Shared ValueNet v10 + 軟蒸留PolicyNet v10 + 全停止VN選定 + 統一深化MaxN-MCTS) */'
    )
    .replace(
      "id: 'v8.1', label: 'v8.1 王冠戦略・ValueNet (最強)', version: '8.1.0-crown-valuenet', delay: 280, weights: W, crownParams: CP, nextBombDir: null",
      "id: 'v10.0', label: 'v10.0 WASM-SIMD・深化MCTS (最強)', version: '10.0.0-wasm-simd-mcts', delay: 280, weights: W, crownParams: CP, nextBombDir: null, nextHammerDir: null"
    );

  const v10Addition = `
// === v10.0 エンジン: WASM SIMD ValueNet v10 + PolicyNet v10 + 全停止VN選定 + 統一深化MaxN-MCTS ===
const S = ${cfgJson};
const ALT_WEAPON_ORDER = ['魔法の杖', '銃砲', '剣', '爆弾', 'ハンマー', '弓矢'];
const SINGLE_CRAFT_ORDER = ['魔法の杖', '銃砲', '剣', '爆弾', '靴', 'ロープ'];
const MOUNTAIN_STRAT = [0, 1, 1, 2, 2, 3];
const RESCUE_CYCLE = ['squirrel', 'wood', 'iron'];
${vnCode}

const CELL_TYPE_ID = VN10_CELL_TID;
const MOUNTAIN_RES_IDX = VN10_MTN_RIDX;
const VICTIMS_MASK = new Uint32Array(6 * CELL_COUNT * MASK_WORDS);
for (let rid = 0; rid < 6; rid++) {
  for (let tc = 0; tc < CELL_COUNT; tc++) {
    const aOff = (rid * CELL_COUNT + tc) * MASK_WORDS, tw = tc >>> 5, tb = 1 << (tc & 31);
    for (let w = 0; w < MASK_WORDS; w++) {
      let bits = ATTACKERS_MASK[aOff + w];
      while (bits !== 0) { const l = bits & -bits, fc = (w << 5) + (31 - Math.clz32(l)); if (fc < CELL_COUNT) VICTIMS_MASK[(rid*CELL_COUNT+fc)*MASK_WORDS+tw] |= tb; bits ^= l; }
    }
  }
}
const WEAPON_META = {};
for (const name of WEAPON_RECIPES) { const r = recipes[name]; WEAPON_META[name] = { name, rid: RANGE_TO_ID[r.range], dmg: r.dmg, knock: !!r.knock, isBomb: r.range === 'bomb', cost: r.cost }; }
function canHitCellFast(fc, tc, rid) { return (ATTACKERS_MASK[(rid * CELL_COUNT + tc) * MASK_WORDS + (fc >>> 5)] & (1 << (fc & 31))) !== 0; }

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
const SCRATCH_TMP_STOP0 = new Uint32Array(MASK_WORDS), SCRATCH_TMP_STOP1 = new Uint32Array(MASK_WORDS), SCRATCH_TMP_STOP2 = new Uint32Array(MASK_WORDS);
const tmpPolLogitsB = new Float32Array(64), tmpVnProbsB = new Float32Array(4), EMPTY_MADE = [];

function createBlankSimState() {
  return { players: [0,1,2,3].map(i => ({ index: i, pos: [0,0], heart: 3, res: { squirrel:0, wood:0, iron:0, powder:0, crystal:0 }, weapons: [], tools: [], alive: true })), current: 0, round: 1, winner: null };
}
function copyStateInto(dst, src) {
  for (let i = 0; i < 4; i++) {
    const sp = src.players[i], dp = dst.players[i];
    dp.pos[0] = sp.pos[0]; dp.pos[1] = sp.pos[1]; dp.heart = sp.heart; dp.alive = sp.alive;
    dp.res.squirrel = sp.res.squirrel; dp.res.wood = sp.res.wood; dp.res.iron = sp.res.iron; dp.res.powder = sp.res.powder; dp.res.crystal = sp.res.crystal;
    dp.weapons.length = sp.weapons.length; for (let j = 0; j < sp.weapons.length; j++) dp.weapons[j] = sp.weapons[j];
    dp.tools.length = sp.tools.length; for (let j = 0; j < sp.tools.length; j++) dp.tools[j] = sp.tools[j];
  }
  dst.current = src.current; dst.round = src.round; dst.winner = (src.winner !== undefined && src.winner !== null) ? src.winner : null;
  return dst;
}
function cloneStateFast(src) { return copyStateInto(createBlankSimState(), src); }
const SIM_POOL = Array.from({ length: 16 }, createBlankSimState);

function createRng(seed) {
  let a = seed >>> 0;
  return function() { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function fastEnumerateStops(player, roll) {
  const sx = player.pos[0], sy = player.pos[1], startIdx = sy * C + sx;
  let hasShoe = 0, ropeCount = 0;
  for (const t of player.tools) { if (t === '靴') hasShoe = 1; else if (t === 'ロープ') ropeCount++; }
  const rcMax = ropeCount > 2 ? 2 : ropeCount, results = [], base0 = (startIdx * 3) * 10;
  const off0_0 = (base0 + roll) * MASK_WORDS;
  for (let w = 0; w < MASK_WORDS; w++) {
    const m0 = STOP_MASK[off0_0 + w]; SCRATCH_TMP_STOP0[w] = m0; let bits = m0;
    while (bits !== 0) { const l = bits & -bits, c = (w<<5)+(31-Math.clz32(l)), x = c%C, y = (c/C)|0; results.push({ x, y, cell: c, shoe: false, shoeUses: 0, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x-sx)+Math.abs(y-sy) }); bits ^= l; }
  }
  if (rcMax >= 1) {
    const off0_1 = (base0 + 10 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) { const m1 = STOP_MASK[off0_1+w]; SCRATCH_TMP_STOP1[w] = m1; let bits = m1 & ~SCRATCH_TMP_STOP0[w]; while (bits) { const l = bits&-bits, c=(w<<5)+(31-Math.clz32(l)), x=c%C, y=(c/C)|0; results.push({ x, y, cell: c, shoe: false, shoeUses: 0, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x-sx)+Math.abs(y-sy) }); bits^=l; } }
  }
  if (rcMax >= 2) {
    const off0_2 = (base0 + 20 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) { const m2 = STOP_MASK[off0_2+w]; SCRATCH_TMP_STOP2[w] = m2; let bits = m2 & ~SCRATCH_TMP_STOP1[w]; while (bits) { const l = bits&-bits, c=(w<<5)+(31-Math.clz32(l)), x=c%C, y=(c/C)|0; results.push({ x, y, cell: c, shoe: false, shoeUses: 0, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x-sx)+Math.abs(y-sy) }); bits^=l; } }
  }
  if (hasShoe) {
    const mv1 = roll + 3, off1_0 = (base0 + mv1) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) { const m0 = STOP_MASK[off1_0+w]; let bits = m0 & ~SCRATCH_TMP_STOP0[w]; while (bits) { const l = bits&-bits, c=(w<<5)+(31-Math.clz32(l)), x=c%C, y=(c/C)|0; results.push({ x, y, cell: c, shoe: true, shoeUses: 1, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x-sx)+Math.abs(y-sy) }); bits^=l; } SCRATCH_TMP_STOP0[w] |= m0; }
    if (rcMax >= 1) {
      const off1_1 = (base0 + 10 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) { const m1 = STOP_MASK[off1_1+w]; let bits = m1 & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w]; while (bits) { const l = bits&-bits, c=(w<<5)+(31-Math.clz32(l)), x=c%C, y=(c/C)|0; results.push({ x, y, cell: c, shoe: true, shoeUses: 1, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x-sx)+Math.abs(y-sy) }); bits^=l; } SCRATCH_TMP_STOP1[w] |= m1; }
    }
    if (rcMax >= 2) {
      const off1_2 = (base0 + 20 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) { const m2 = STOP_MASK[off1_2+w]; let bits = m2 & ~SCRATCH_TMP_STOP2[w] & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w]; while (bits) { const l = bits&-bits, c=(w<<5)+(31-Math.clz32(l)), x=c%C, y=(c/C)|0; results.push({ x, y, cell: c, shoe: true, shoeUses: 1, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x-sx)+Math.abs(y-sy) }); bits^=l; } }
    }
  }
  return results;
}

function weaponsToRangeBits(weapons) { let b1=0,b2=0; for (let i=0;i<weapons.length;i++){ const m=WEAPON_META[weapons[i]]; if(!m) continue; const bit=1<<m.rid; b1|=bit; if(m.dmg>=2) b2|=bit; } return b1|(b2<<6); }
function buildThreatMaskFromReach(reachBuf, rOff, rangeBits, outMask, outOff) {
  outMask[outOff]=0; outMask[outOff+1]=0; outMask[outOff+2]=0; outMask[outOff+3]=0; outMask[outOff+4]=0; outMask[outOff+5]=0;
  if (!rangeBits) return;
  for (let w = 0; w < MASK_WORDS; w++) {
    let bits = reachBuf[rOff + w];
    while (bits) {
      const l = bits & -bits, c = (w<<5)+(31-Math.clz32(l));
      if (c < CELL_COUNT) { for (let rb = rangeBits; rb; ) { const rl=rb&-rb, vOff=((31-Math.clz32(rl))*CELL_COUNT+c)*MASK_WORDS; outMask[outOff]|=VICTIMS_MASK[vOff]; outMask[outOff+1]|=VICTIMS_MASK[vOff+1]; outMask[outOff+2]|=VICTIMS_MASK[vOff+2]; outMask[outOff+3]|=VICTIMS_MASK[vOff+3]; outMask[outOff+4]|=VICTIMS_MASK[vOff+4]; outMask[outOff+5]|=VICTIMS_MASK[vOff+5]; rb^=rl; } }
      bits ^= l;
    }
  }
}

function buildTurnContextSimB(sim, playerIndex) {
  const me = sim.players[playerIndex];
  let aliveCount = 0, minED = 99, enemiesLeft = 0, crownTie = 0;
  for (let i = 0; i < 4; i++) {
    const q = sim.players[i]; if (!q.alive) continue; aliveCount++;
    if (i !== playerIndex) { const dc = CENTER_DIST[q.pos[1]*C+q.pos[0]]; if (dc < minED) { minED = dc; crownTie = 1; } else if (dc === minED) crownTie++; if (i > playerIndex) enemiesLeft++; }
  }
  const turnsUntil = [0,0,0,0]; let step = 0;
  for (let off = 1; off <= 3; off++) { const idx = (playerIndex + off) % 4; if (sim.players[idx].alive) turnsUntil[idx] = ++step; }
  const resEV = new Float32Array(5); let topNeedRes = null, topNeedVal = 0;
  for (let i = 0; i < 5; i++) { const k = R[i], ev = expectedResourceValue(me.res, k); resEV[i] = ev; if (me.res[k] < 8 && ev > topNeedVal) { topNeedVal = ev; topNeedRes = k; } }
  const savedState = state; state = sim;
  const myCrownGain = calcMyCrownGain(me.res, playerIndex), myCrownLossRisk = calcMyCrownLossRisk(me.res);
  state = savedState;
  const crownSwingValue = CP.crownBaseValue + myCrownGain * CP.crownGainScale + myCrownLossRisk * CP.crownDefenseScale;
  const myHeldBits = weaponsToRangeBits(me.weapons), myHeldR1 = myHeldBits & 63;
  SCRATCH_MY_HIT_MASK.fill(0);
  if (++baseThreatStamp >= 0x7ffffff0) { SCRATCH_BASE_THREAT_STAMP.fill(0); baseThreatStamp = 1; }
  const threatCacheStamp = baseThreatStamp;
  const enemies = [];
  for (let i = 0; i < 4; i++) {
    if (i === playerIndex) continue; const e = sim.players[i]; if (!e.alive) continue;
    const eCell = e.pos[1]*C + e.pos[0]; let ropes = 0, hasShoe = 0;
    for (const t of e.tools) { if (t === 'ロープ') ropes++; else if (t === '靴') hasShoe = 1; }
    const reachBuf = SCRATCH_REACH[i]; fillReachMasks(reachBuf, eCell, ropes, hasShoe);
    const heldRanges = buildWeaponRangeList(e.weapons), heldByRange = new Int8Array(6); let hB1=0, hB2=0;
    for (const hr of heldRanges) { heldByRange[hr.rid] = hr.dmg; if (hr.dmg >= 2) hB2 |= (1<<hr.rid); else hB1 |= (1<<hr.rid); }
    const craftRanges = buildCraftableWeaponRangeList(e, heldByRange); let cB1=0, cB2=0;
    for (const cr of craftRanges) { if (cr.dmg >= 2) cB2 |= (1<<cr.rid); else cB1 |= (1<<cr.rid); }
    const vR = SCRATCH_VREACH[i], d2 = SCRATCH_E_DMG2[i], d1 = SCRATCH_E_DMG1[i], cd2 = SCRATCH_E_CDMG2[i], cd1 = SCRATCH_E_CDMG1[i];
    const hasHeld = heldRanges.length > 0, hasCraft = craftRanges.length > 0;
    if (hasHeld || hasCraft) {
      for (let r = 0; r < 6; r++) {
        const o = r * MASK_WORDS;
        if (hasHeld) { buildThreatMaskFromReach(reachBuf, o, hB2, d2, o); buildThreatMaskFromReach(reachBuf, o, hB1, d1, o); }
        if (hasCraft) {
          let anyV = 0; for (let k = 0; k < 6; k++) { const v = reachBuf[o+k] & VILLAGE_MASK[k]; vR[o+k] = v; anyV |= v; }
          if (anyV) { buildThreatMaskFromReach(vR, o, cB2, cd2, o); buildThreatMaskFromReach(vR, o, cB1, cd1, o); }
          else { for (let k = 0; k < 6; k++) { cd2[o+k] = 0; cd1[o+k] = 0; } }
        }
      }
    }
    const st2 = SCRATCH_E_STATIC2[i], st1 = SCRATCH_E_STATIC1[i]; st2.fill(0); st1.fill(0);
    for (let rb = hB2; rb; ) { const l=rb&-rb, off=((31-Math.clz32(l))*CELL_COUNT+eCell)*MASK_WORDS; for (let k=0;k<6;k++) st2[k]|=VICTIMS_MASK[off+k]; rb^=l; }
    for (let rb = hB1; rb; ) { const l=rb&-rb, off=((31-Math.clz32(l))*CELL_COUNT+eCell)*MASK_WORDS; for (let k=0;k<6;k++) st1[k]|=VICTIMS_MASK[off+k]; rb^=l; }
    for (let rb = myHeldR1; rb; ) { const l=rb&-rb, off=((31-Math.clz32(l))*CELL_COUNT+eCell)*MASK_WORDS; for (let k=0;k<6;k++) SCRATCH_MY_HIT_MASK[k]|=ATTACKERS_MASK[off+k]; rb^=l; }
    let wSum = 0; for (const wn of e.weapons) wSum += baseItemValue(wn);
    const resTotal = e.res.squirrel + e.res.wood + e.res.iron + e.res.powder + e.res.crystal;
    const threatScore = e.heart*2 + wSum*0.5 + resTotal*0.25 + (CENTER_DIST[eCell]===minED?1.5:0);
    const alreadyMoved = (i < playerIndex), erc = ropes > 2 ? 2 : ropes;
    const nd = hasShoe ? (AVG_NEXT_CENTER_DIST_NO_SHOE[eCell*3+erc]*0.55 + AVG_NEXT_CENTER_DIST_SHOE[eCell*3+erc]*0.45) : AVG_NEXT_CENTER_DIST_NO_SHOE[eCell*3+erc];
    enemies.push({ index: i, player: e, cell: eCell, ropes, hasShoe, reachBuf, heldRanges, craftRanges, hasHeld, hasCraft, dmg2Buf: d2, dmg1Buf: d1, cDmg2Buf: cd2, cDmg1Buf: cd1, st2, st1, turnsUntil: turnsUntil[i], turnMult: Math.pow(W.threatTurnDecay, turnsUntil[i]-1), threatScore, resTotal, alreadyMoved, r4ExpectedR5Dist: alreadyMoved ? nd : Math.max(0.5, nd - 1.8) });
  }
  const r5CrownProbs = new Float32Array(13);
  if ((5 - (sim.round % 5)) === 5) fillR5CrownWinProbs(enemies, 0, -1, null, r5CrownProbs);
  return { aliveCount, minEnemyCenterDist: minED, crownTieCount: crownTie, enemiesLeftThisRound: enemiesLeft, myCrownGain, myCrownLossRisk, crownSwingValue, r5CrownProbs, enemies, topNeedRes, topNeedVal, resEV, myHeldBits, myHitMask: SCRATCH_MY_HIT_MASK, threatCacheStamp };
}

function addResCap(p, k, n) { const v = p.res[k] + n; p.res[k] = v > 8 ? 8 : v; }
function trimSimInv(p, protW) { while (p.weapons.length > 3) p.weapons.splice(pickBestDiscardIndex(p.weapons, 'weapon', protW || null), 1); while (p.tools.length > 2) p.tools.splice(pickBestDiscardIndex(p.tools, 'tool', null), 1); }
function hammerLandingPosDir(attPos, targetPos, overrideDir) {
  let sx, sy;
  if (overrideDir) { sx = overrideDir.dx; sy = overrideDir.dy; }
  else { const dx = targetPos[0]-attPos[0], dy = targetPos[1]-attPos[1]; sx = dx>0?1:dx<0?-1:0; sy = dy>0?1:dy<0?-1:0; }
  if (!sx && !sy) return [targetPos[0], targetPos[1]];
  let x = targetPos[0], y = targetPos[1];
  while (true) { const nx = x+sx, ny = y+sy; if (nx<0||nx>=C||ny<0||ny>=C||cellType(nx,ny)==='water') break; x=nx; y=ny; }
  return [x, y];
}
function smartHammerDirSim(sim, target) {
  let best = cardinalDirs[0], bs = -1e9;
  for (const d of cardinalDirs) { const [x, y] = hammerLandingPosDir(target.pos, target.pos, d); let nr = 99; for (const p of sim.players) if (p.alive && p !== target) { const md = Math.abs(p.pos[0]-x)+Math.abs(p.pos[1]-y); if (md < nr) nr = md; } const sc = nr*2 + Math.abs(x-6) + Math.abs(y-6); if (sc > bs) { bs = sc; best = d; } }
  return best;
}
function computePoachProbFast(ctx, targetIdx, targetCell) {
  const tw = targetCell >>> 5, tb = 1 << (targetCell & 31); let mp = 0;
  for (const o of ctx.enemies) { if (o.index === targetIdx || !o.hasHeld) continue; let h = 0; for (let r = 0; r < 6; r++) { const idx = r*MASK_WORDS+tw; if (((o.dmg2Buf[idx]|o.dmg1Buf[idx])&tb)!==0) h++; } const p = (h/6)*o.turnMult; if (p > mp) mp = p; }
  return mp;
}
function scoreSingleTargetHitV10(meRes, remW, curT, ec, meta, isDuel, isCS, attPos, ctx, ovDir) {
  const t = ec.player, kill = t.heart <= meta.dmg, l1 = !kill && (t.heart - meta.dmg === 1), aggro = isDuel ? W.duelAggroMult : 1;
  let s = meta.dmg * W.atkDmgWeight;
  if (kill) { s += W.atkKillBonus; for (const k of R) { const g = Math.min(8-meRes[k], t.res[k]); if (g > 0) s += g*Math.max(0.5, expectedResourceValue(meRes, k)*0.4)*W.atkLootResWeight; } s += (mergedBagUpgradeGain(remW, t.weapons, 'weapon', 3) + mergedBagUpgradeGain(curT, t.tools, 'tool', 2)*0.8)*W.atkLootWeaponWeight; }
  else if (l1) { if (isDuel) s += W.atkDuelLeaveOneBonus; else s -= computePoachProbFast(ctx, ec.index, ec.cell)*W.atkPoachRiskPenalty*(1+ec.resTotal*0.08); }
  s += ec.threatScore * W.atkTargetThreatWeight * (kill ? 1.4 : 0.45*meta.dmg);
  let kp = null;
  if (meta.knock && !kill) { kp = hammerLandingPosDir(attPos, t.pos, ovDir); const cp2 = manhattan(kp, center)-manhattan(t.pos, center), sp2 = manhattan(kp, attPos)-manhattan(t.pos, attPos); if (cp2 > 0) s += cp2*W.hammerKnockCenterWeight*(isCS?2.8:1); if (sp2 > 0) s += sp2*W.hammerKnockSelfDistWeight; }
  return { score: s * aggro, kill, knockPos: kp };
}
function bestAttackAtV10(pos, posCell, curRes, weapons, tools, ctx, isCS, useHeldMask) {
  if (!weapons.length) return null;
  if (useHeldMask && (ctx.myHitMask[posCell >>> 5] & (1 << (posCell & 31))) === 0) return null;
  let best = null, seen = 0; const isD = ctx.aliveCount === 2;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wn = weapons[wi], meta = WEAPON_META[wn]; if (!meta) continue;
    const wb = 1 << (meta.rid + (meta.knock ? 6 : 0)); if (seen & wb) continue; seen |= wb;
    const wc = baseItemValue(wn) * W.atkWeaponCostWeight; let rem = null; const getRem = () => rem || (rem = weapons.filter((_, j) => j !== wi));
    if (meta.isBomb) {
      for (const d of cardinalDirs) { const cx = pos[0]+d.dx*3, cy = pos[1]+d.dy*3; if (cx<0||cx>12||cy<0||cy>12) continue; let h=0, sc=-wc, ft=-1, km=0; for (const ec of ctx.enemies) if (Math.abs(ec.player.pos[0]-cx)+Math.abs(ec.player.pos[1]-cy)<=1) { h++; if(ft===-1) ft=ec.index; const r=scoreSingleTargetHitV10(curRes, getRem(), tools, ec, meta, isD, isCS, pos, ctx, null); sc+=r.score; if(r.kill) km|=(1<<ec.index); } if (h>0&&sc>0&&(!best||sc>best.score)) best={weapon:wn,weaponIndex:wi,targetIndex:ft,dir:d,score:sc,killedMask:km,knockEnemyIdx:-1,knockPos:null}; }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitCellFast(posCell, ec.cell, meta.rid)) continue;
        if (meta.knock && posCell === ec.cell && ec.player.heart > meta.dmg) {
          for (const d of cardinalDirs) { const r=scoreSingleTargetHitV10(curRes,getRem(),tools,ec,meta,isD,isCS,pos,ctx,d), sc=r.score-wc; if(sc>0&&(!best||sc>best.score)) best={weapon:wn,weaponIndex:wi,targetIndex:ec.index,dir:d,score:sc,killedMask:0,knockEnemyIdx:ec.index,knockPos:r.knockPos}; }
        } else {
          const r=scoreSingleTargetHitV10(curRes,getRem(),tools,ec,meta,isD,isCS,pos,ctx,null), sc=r.score-wc; if(sc>0&&(!best||sc>best.score)) best={weapon:wn,weaponIndex:wi,targetIndex:ec.index,dir:(meta.knock&&posCell===ec.cell)?cardinalDirs[0]:null,score:sc,killedMask:r.kill?(1<<ec.index):0,knockEnemyIdx:r.knockPos?ec.index:-1,knockPos:r.knockPos};
        }
      }
    }
  }
  return best;
}
function enumerateAttacksAtV10(pos, posCell, curRes, weapons, tools, ctx, isCS) {
  const list = []; if (!weapons.length) return list; const isD = ctx.aliveCount === 2; let seen = 0;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wn = weapons[wi], meta = WEAPON_META[wn]; if (!meta) continue;
    const wb = 1 << (meta.rid + (meta.knock ? 6 : 0)); if (seen & wb) continue; seen |= wb;
    const wc = baseItemValue(wn) * W.atkWeaponCostWeight, rem = weapons.filter((_, j) => j !== wi);
    if (meta.isBomb) {
      for (const d of cardinalDirs) { const cx=pos[0]+d.dx*3, cy=pos[1]+d.dy*3; if(cx<0||cx>12||cy<0||cy>12) continue; let h=0,sc=-wc,ft=-1,km=0; for(const ec of ctx.enemies) if(Math.abs(ec.player.pos[0]-cx)+Math.abs(ec.player.pos[1]-cy)<=1){ h++; if(ft===-1) ft=ec.index; const r=scoreSingleTargetHitV10(curRes,rem,tools,ec,meta,isD,isCS,pos,ctx,null); sc+=r.score; if(r.kill) km|=(1<<ec.index); } if(h>0) list.push({weapon:wn,weaponIndex:wi,targetIndex:ft,dir:d,score:sc,killedMask:km,knockEnemyIdx:-1,knockPos:null}); }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitCellFast(posCell, ec.cell, meta.rid)) continue;
        if (meta.knock && posCell === ec.cell && ec.player.heart > meta.dmg) {
          const sd = new Set(); for (const d of cardinalDirs) { const r=scoreSingleTargetHitV10(curRes,rem,tools,ec,meta,isD,isCS,pos,ctx,d), dk=r.knockPos[0]*16+r.knockPos[1]; if(sd.has(dk)) continue; sd.add(dk); list.push({weapon:wn,weaponIndex:wi,targetIndex:ec.index,dir:d,score:r.score-wc,killedMask:0,knockEnemyIdx:ec.index,knockPos:r.knockPos}); }
        } else { const r=scoreSingleTargetHitV10(curRes,rem,tools,ec,meta,isD,isCS,pos,ctx,null); list.push({weapon:wn,weaponIndex:wi,targetIndex:ec.index,dir:(meta.knock&&posCell===ec.cell)?cardinalDirs[0]:null,score:r.score-wc,killedMask:r.kill?(1<<ec.index):0,knockEnemyIdx:r.knockPos?ec.index:-1,knockPos:r.knockPos}); }
      }
    }
  }
  list.sort((a, b) => b.score - a.score); return list;
}
function evaluateThreatFastB(meHeart, pos, posCell, ctx, attack) {
  const km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  if (km === 0 && ki < 0 && SCRATCH_BASE_THREAT_STAMP[posCell] === ctx.threatCacheStamp) return SCRATCH_BASE_THREAT[posCell];
  const caution = ctx.aliveCount >= 3 ? W.multiplayerCautionMult : 1, pw = posCell >>> 5, pb = 1 << (posCell & 31), disc = W.enemyCraftThreatDiscount;
  let pen = 0, twd = 0;
  for (const ec of ctx.enemies) {
    if (km & (1 << ec.index)) continue; const isK = (ec.index === ki && kp), ePos = isK ? kp : ec.player.pos; let ed = 0, lp = 0;
    if (isK) {
      if (ec.hasHeld) { const kc=ePos[1]*C+ePos[0], base=(kc*3+(ec.ropes>2?2:ec.ropes))*10; for(let r=1;r<=6;r++){ let md=0; const s1=(base+r)*MASK_WORDS, s2=ec.hasShoe?(base+r+3)*MASK_WORDS:-1; for(const hr of ec.heldRanges){ if(hr.dmg<=md) break; const ao=(hr.rid*CELL_COUNT+posCell)*MASK_WORDS; if(masksIntersect(STOP_MASK,s1,ATTACKERS_MASK,ao)||(s2>=0&&masksIntersect(STOP_MASK,s2,ATTACKERS_MASK,ao))) md=hr.dmg; } if(md>0){ ed+=md; if(md>=meHeart) lp+=1; } } ed/=6; lp/=6; }
      let ms=0; const kc=ePos[1]*C+ePos[0]; for(const hr of ec.heldRanges){ if(hr.dmg<=ms) break; if(canHitCellFast(kc,posCell,hr.rid)) ms=hr.dmg; } if(ms>0) pen += ms*W.enemyStaticDmgPenalty*ec.turnMult;
    } else {
      if (ec.hasHeld || ec.hasCraft) {
        for (let r = 0; r < 6; r++) {
          const idx = r*MASK_WORDS + pw; let md = 0; if (ec.hasHeld) { if ((ec.dmg2Buf[idx]&pb)!==0) md=2; else if ((ec.dmg1Buf[idx]&pb)!==0) md=1; }
          let rd = md, rl = md >= meHeart ? 1 : 0;
          if (ec.hasCraft) { let cd = 0; if ((ec.cDmg2Buf[idx]&pb)!==0) cd=2; else if ((ec.cDmg1Buf[idx]&pb)!==0) cd=1; if (cd > md) { const eff = md+(cd-md)*disc; if (eff > rd) rd = eff; if (cd >= meHeart && rl < disc) rl = disc; } }
          if (rd > 0) ed += rd; if (rl > 0) lp += rl;
        }
        ed /= 6; lp /= 6;
      }
      let ms = 0; if ((ec.st2[pw]&pb)!==0) ms=2; else if ((ec.st1[pw]&pb)!==0) ms=1; if (ms>0) pen += ms*W.enemyStaticDmgPenalty*ec.turnMult;
    }
    if (ed > 0 || lp > 0) { pen += (ed*W.enemyMoveDmgPenalty + lp*W.enemyMoveLethalPenalty)*ec.turnMult; twd += ed*ec.turnMult; }
    if (meHeart === 1) { const d = Math.abs(pos[0]-ePos[0])+Math.abs(pos[1]-ePos[1]); if (d <= 3) pen += Math.max(0, W.enemyNearHp1Penalty - d*0.8)*ec.turnMult; }
  }
  if (twd >= meHeart*0.75) pen += (twd - meHeart*0.75)*W.enemyMoveLethalPenalty*0.5;
  const out = pen * caution; if (km === 0 && ki < 0) { SCRATCH_BASE_THREAT[posCell] = out; SCRATCH_BASE_THREAT_STAMP[posCell] = ctx.threatCacheStamp; }
  return out;
}
function evaluateNextTurnKillSetupFastB(posCell, remW, remT, ctx, attack, preBits) {
  if (!remW.length) return 0; const bits = preBits >= 0 ? preBits : weaponsToRangeBits(remW);
  const r2 = bits >>> 6, r1 = (bits & 63) & ~r2; if (!r2 && !r1) return 0;
  const km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  let ropes=0, hasShoe=0; for (const t of remT) { if (t === 'ロープ') ropes++; else if (t === '靴') hasShoe = 1; }
  const baseStop = (posCell*3 + (ropes>2?2:ropes))*10; let bv = 0;
  for (const ec of ctx.enemies) {
    if (km & (1<<ec.index)) continue; const ec2 = (ec.index===ki&&kp)?(kp[1]*C+kp[0]):ec.cell, eh = ec.player.heart;
    let a20=0,a21=0,a22=0,a23=0,a24=0,a25=0, a10=0,a11=0,a12=0,a13=0,a14=0,a15=0;
    for (let rb=r2; rb; ) { const l=rb&-rb, o=((31-Math.clz32(l))*CELL_COUNT+ec2)*MASK_WORDS; a20|=ATTACKERS_MASK[o];a21|=ATTACKERS_MASK[o+1];a22|=ATTACKERS_MASK[o+2];a23|=ATTACKERS_MASK[o+3];a24|=ATTACKERS_MASK[o+4];a25|=ATTACKERS_MASK[o+5]; rb^=l; }
    for (let rb=r1; rb; ) { const l=rb&-rb, o=((31-Math.clz32(l))*CELL_COUNT+ec2)*MASK_WORDS; a10|=ATTACKERS_MASK[o];a11|=ATTACKERS_MASK[o+1];a12|=ATTACKERS_MASK[o+2];a13|=ATTACKERS_MASK[o+3];a14|=ATTACKERS_MASK[o+4];a15|=ATTACKERS_MASK[o+5]; rb^=l; }
    const v2=2>=eh?1.5:1.3, v1=1>=eh?1.5:0.65; let ps=0;
    for (let r=1;r<=6;r++){ const s1=(baseStop+r)*MASK_WORDS; let m0=STOP_MASK[s1],m1=STOP_MASK[s1+1],m2=STOP_MASK[s1+2],m3=STOP_MASK[s1+3],m4=STOP_MASK[s1+4],m5=STOP_MASK[s1+5]; if(hasShoe){const s2=(baseStop+r+3)*MASK_WORDS; m0|=STOP_MASK[s2];m1|=STOP_MASK[s2+1];m2|=STOP_MASK[s2+2];m3|=STOP_MASK[s2+3];m4|=STOP_MASK[s2+4];m5|=STOP_MASK[s2+5];} if(r2&&((m0&a20)|(m1&a21)|(m2&a22)|(m3&a23)|(m4&a24)|(m5&a25))) ps+=v2; else if(r1&&((m0&a10)|(m1&a11)|(m2&a12)|(m3&a13)|(m4&a14)|(m5&a15))) ps+=v1; }
    if (ps/6 > bv) bv = ps/6;
  }
  return bv * W.nextTurnKillSetupWeight * (ctx.aliveCount === 2 ? W.duelAggroMult : 1);
}
function craftSingleOnlyB(initRes, initW, initT, name) {
  const r = recipes[name]; if (!r || !canAfford(initRes, r.cost)) return null;
  const isW = r.kind === 'weapon', add1 = evalAddOrReplace(isW ? initW : initT, name, r.kind, isW ? 3 : 2, null);
  if (add1.gain <= -1e17) return null;
  const res1 = { ...initRes }, c1 = recipeResourceCost(r.cost, res1); for (const ck in r.cost) res1[ck] -= r.cost[ck];
  return { res: res1, weapons: isW ? add1.nextBag : initW.slice(), tools: isW ? initT.slice() : add1.nextBag, made: [name], discardWeapons: (isW && add1.discarded)?[add1.discarded]:[], discardTools: (!isW && add1.discarded)?[add1.discarded]:[], netScore: add1.gain - c1, spentResVal: c1 };
}
function craftWithSeedItemB(initRes, initW, initT, name, prot) {
  const r = recipes[name]; if (!r || !canAfford(initRes, r.cost)) return null;
  const isW = r.kind === 'weapon', add1 = evalAddOrReplace(isW ? initW : initT, name, r.kind, isW ? 3 : 2, null);
  if (add1.gain <= -1e17) return null;
  const res1 = { ...initRes }, c1 = recipeResourceCost(r.cost, res1); for (const ck in r.cost) res1[ck] -= r.cost[ck];
  const rest = greedyCraftFrom(res1, isW ? add1.nextBag : initW.slice(), isW ? initT.slice() : add1.nextBag, (isW && prot) ? name : null);
  return { res: rest.res, weapons: rest.weapons, tools: rest.tools, made: [name, ...rest.made], discardWeapons: (isW&&add1.discarded)?[add1.discarded,...rest.discardWeapons]:rest.discardWeapons, discardTools: (!isW&&add1.discarded)?[add1.discarded,...rest.discardTools]:rest.discardTools, netScore: add1.gain-c1+rest.netScore, spentResVal: c1+rest.spentResVal };
}
function craftCrownDumpB(initRes, initW, initT) {
  const res = { ...initRes }; let weapons = initW.slice(), tools = initT.slice(); const made=[], dw=[], dt=[]; let ns=0, sv=0;
  for (let g = 0; g < 5; g++) {
    let bc=null, bm=0, bn=0, bco=0, br=null;
    for (const name of CRAFT_PRIORITY) { const r=recipes[name]; if(!canAfford(res,r.cost)) continue; const isW=r.kind==='weapon', ev=evalAddOrReplace(isW?weapons:tools,name,r.kind,isW?3:2,null); if(ev.gain<-0.5) continue; let ds=0; for(const ck in r.cost) ds+=r.cost[ck]*resourceStrategicWeight(ck)*(res[ck]>=2?1.8:1); const co=recipeResourceCost(r.cost,res), m=ev.gain+ds*1.4; if(m>bm){bm=m;bn=ev.gain-co;bco=co;bc=name;br=ev;} }
    if (!bc) break; const r=recipes[bc]; for(const ck in r.cost) res[ck]-=r.cost[ck]; if(r.kind==='weapon'){weapons=br.nextBag;if(br.discarded)dw.push(br.discarded);} else {tools=br.nextBag;if(br.discarded)dt.push(br.discarded);} made.push(bc); ns+=bn; sv+=bco;
  }
  return { res, weapons, tools, made, discardWeapons: dw, discardTools: dt, netScore: ns, spentResVal: sv };
}
function getToolsAfterMoveB(player, node) {
  const su = node.shoeUses || 0, ru = node.ropeUses || 0; if (!su && !ru) return player.tools;
  const ct = player.tools.slice(); for (let s=0;s<su;s++){const i=ct.indexOf('靴');if(i>=0)ct.splice(i,1);} for (let r=0;r<ru;r++){const i=ct.indexOf('ロープ');if(i>=0)ct.splice(i,1);} return ct;
}
function scorePlanComponentsSimB(sim, playerIndex, node, ctx, readyCraftVal, crafted, attack, isVar, isUnchW) {
  const player = sim.players[playerIndex], pos = [node.x, node.y], posCell = node.cell !== undefined ? node.cell : (node.y*C+node.x);
  const tid = CELL_TYPE_ID[posCell], isV = tid === 4, su = node.shoeUses||0, ru = node.ropeUses||0, tc = 5-(sim.round%5), isR5 = tc===5, isR4 = tc===1, isR3 = tc===2;
  let score = 0;
  if (tid === 2) score = W.forestGainMult*(ctx.resEV[1]+ctx.resEV[0])*0.5 - ((player.res.wood>6?player.res.wood-6:0)+(player.res.squirrel>6?player.res.squirrel-6:0))*0.5*W.overflowPenalty;
  else if (tid === 3) { const ri = MOUNTAIN_RES_IDX[posCell], am = player.res[R[ri]]; score = W.mountainGainMult*ctx.resEV[ri] - (am>6?am-6:0)*W.overflowPenalty; }
  if (isV) score += crafted.netScore + W.villageBase; if (attack) score += attack.score;
  const threat = evaluateThreatFastB(player.heart, pos, posCell, ctx, attack); score -= threat;
  const dCenter = CENTER_DIST[posCell], km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  let remR = 0, remS = 0; for (const t of crafted.tools) { if (t==='ロープ') remR++; else if (t==='靴') remS=1; }
  let cwp = 0, cs = 0, scm = 1;
  if (isR5) {
    if (km!==0||ki>=0) { fillR5CrownWinProbs(ctx.enemies, km, ki, kp, tmpCrownProbs); cwp = tmpCrownProbs[dCenter]; } else cwp = ctx.r5CrownProbs[dCenter];
    let sw = ctx.crownSwingValue, pl = ctx.myCrownLossRisk;
    if (isV && crafted.made.length > 0) { const ss=state; state=sim; pl = calcMyCrownLossRisk(crafted.res); state=ss; sw = CP.crownBaseValue + ctx.myCrownGain*CP.crownGainScale + pl*CP.crownDefenseScale; }
    cs = cwp * sw * CP.crownR5Scale; if (cwp > 0.75) cs += Math.min(dCenter, 4)*CP.crownR5SafetyBonus;
    if (isV && crafted.made.length > 0) cs += (1-cwp)*Math.max(0, ctx.myCrownLossRisk-pl)*CP.crownSpendDefenseMult;
    if (su > 0 && cwp >= 0.55) scm = Math.max(0.45, 1 - CP.crownShoeRelief*cwp);
  } else if (isR4) {
    cwp = calcR4CrownProspect(posCell, remR, remS, ctx, km, ki, kp);
    let pl = ctx.myCrownLossRisk; if (isV && crafted.made.length > 0) { const ss=state; state=sim; pl=calcMyCrownLossRisk(crafted.res); state=ss; }
    cs = cwp*ctx.crownSwingValue*CP.crownR4Scale + (14-Math.min(14, DIST_COST_TO_CENTER[posCell]<255?DIST_COST_TO_CENTER[posCell]:14))*0.08;
    if (isV && crafted.made.length > 0) cs += (1-cwp)*Math.max(0, ctx.myCrownLossRisk-pl)*CP.crownSpendDefenseMult*0.55;
  } else if (isR3) cs = (14-Math.min(14, DIST_COST_TO_CENTER[posCell]<255?DIST_COST_TO_CENTER[posCell]:14))*CP.crownR3Scale*Math.min(2, 0.5+ctx.crownSwingValue/14);
  else cs = (12 - dCenter)*W.crownNormalWeight;
  score += cs;
  if (!isV && readyCraftVal > 0 && DIST_TO_VILLAGE[posCell] < 255) score += readyCraftVal*W.villageApproachWeight/(1+DIST_TO_VILLAGE[posCell]*0.45);
  if (ctx.topNeedRes && !isV && DIST_TO_RES[ctx.topNeedRes][posCell] < 255) score += ctx.topNeedVal*W.resApproachWeight/(1+DIST_TO_RES[ctx.topNeedRes][posCell]*0.5);
  const remW = attack ? crafted.weapons.filter((_, idx) => idx !== attack.weaponIndex) : crafted.weapons;
  if (remW.length && W.nextTurnKillSetupWeight > 0) score += evaluateNextTurnKillSetupFastB(posCell, remW, crafted.tools, ctx, attack, (isUnchW&&!attack)?ctx.myHeldBits:-1);
  score += MOBILITY_SCORE[posCell]*W.mobilityWeight - (su*W.costShoe*scm + ru*W.costRope + (node.estimatedDistance||0)*W.distPenalty);
  return { x: node.x, y: node.y, cell: posCell, shoe: su>0, shoeUses: su, rope: ru>0, ropeUses: ru, estimatedDistance: node.estimatedDistance, score, crownWinProb: cwp, crownScore: cs, threat, craft: crafted.made, discardWeapons: crafted.discardWeapons, discardTools: crafted.discardTools, attack, _crafted: crafted, _isVariant: !!isVar };
}
function evaluateBasePlanSimB(sim, playerIndex, node, ctx, readyCraftVal) {
  const player = sim.players[playerIndex], pos = [node.x, node.y], posCell = node.cell !== undefined ? node.cell : (node.y*C+node.x);
  const curTools = getToolsAfterMoveB(player, node), tc = 5-(sim.round%5), isCS = tc===5||tc===1;
  if (CELL_TYPE_ID[posCell] === 4) {
    const bc = greedyCraftFrom(player.res, player.weapons, curTools, null), ba = bestAttackAtV10(pos, posCell, bc.res, bc.weapons, bc.tools, ctx, isCS, false), bt = evaluateThreatFastB(player.heart, pos, posCell, ctx, ba);
    let bp = { craft: bc, attack: ba, cs: bc.netScore + (ba?ba.score:0) - bt };
    for (const wn of WEAPON_RECIPES) {
      const m = WEAPON_META[wn]; if (!canAfford(player.res, m.cost)) continue; if (!ctx.enemies.some(ec => canHitCellFast(posCell, ec.cell, m.rid))) continue;
      const co = craftWithSeedItemB(player.res, player.weapons, curTools, wn, true); if (!co) continue;
      const a = bestAttackAtV10(pos, posCell, co.res, co.weapons, co.tools, ctx, isCS, false), th = evaluateThreatFastB(player.heart, pos, posCell, ctx, a), sc = co.netScore+(a?a.score:0)-th;
      if (sc > bp.cs) bp = { craft: co, attack: a, cs: sc };
    }
    return scorePlanComponentsSimB(sim, playerIndex, node, ctx, readyCraftVal, bp.craft, bp.attack, false, false);
  }
  const crafted = { res: player.res, weapons: player.weapons, tools: curTools, made: EMPTY_MADE, discardWeapons: EMPTY_MADE, discardTools: EMPTY_MADE, netScore: 0, spentResVal: 0 };
  const atk = bestAttackAtV10(pos, posCell, player.res, player.weapons, curTools, ctx, isCS, true);
  return scorePlanComponentsSimB(sim, playerIndex, node, ctx, readyCraftVal, crafted, atk, false, true);
}

function applyDamageSimB(sim, ti, dmg, att) {
  const q = sim.players[ti]; if (!q.alive) return; q.heart -= dmg;
  if (q.heart <= 0) { q.heart=0; q.alive=false; for(const k of R){addResCap(att,k,q.res[k]);q.res[k]=0;} for(const wn of q.weapons)att.weapons.push(wn); for(const tn of q.tools)att.tools.push(tn); q.weapons.length=0; q.tools.length=0; trimSimInv(att, null); }
}
function staticCrownScoreSimB(sim, winIdx, k) {
  const win = sim.players[winIdx]; let avail=0, lh=0; for(let j=0;j<4;j++){const p=sim.players[j]; if(j!==winIdx&&p.alive){avail+=p.res[k]; if(p.res[k]>lh)lh=p.res[k];}}
  const cap=8-win.res[k], take=Math.min(cap,avail), waste=Math.max(0,avail-cap), ev=expectedResourceValue(win.res,k), sw=resourceStrategicWeight(k);
  return { available: avail, score: take*CP.crownChoiceTakeBoost*sw*(0.7+ev*0.16) + avail*W.crownDenialWeight*CP.crownChoiceDenialMult*sw + lh*0.28*W.crownDenialWeight*sw - waste*W.crownWastePenalty };
}
function crownChoiceStaticSimB(sim, winIdx) { let bk=R[0], bs=-1e18; for(const k of R){const s=staticCrownScoreSimB(sim,winIdx,k).score; if(s>bs){bs=s;bk=k;}} return bk; }
function crownChoiceValueNetSimB(simSrc, winIdx) {
  let fa=-1; for(let i=0;i<4;i++) if(simSrc.players[i].alive){fa=i;break;} if(fa<0) return R[0];
  const sim = SIM_POOL[14]; let any=false, bk=R[0], bv=-1e18;
  for (const k of R) {
    const si = staticCrownScoreSimB(simSrc, winIdx, k); if (si.available <= 0) continue; any=true;
    copyStateInto(sim, simSrc); const wp=sim.players[winIdx]; let got=0;
    for(let j=0;j<4;j++) if(j!==winIdx&&sim.players[j].alive){got+=sim.players[j].res[k]; sim.players[j].res[k]=0;}
    addResCap(wp, k, got); sim.round=simSrc.round+1; sim.current=fa;
    const val = predictWinProbs(sim, tmpVnProbsB)[winIdx]*100 + si.score*S.crownStaticTieBreak;
    if (val > bv) { bv = val; bk = k; }
  }
  return any ? bk : crownChoiceStaticSimB(simSrc, winIdx);
}
function crownChoiceV10(winner) {
  const wi = state.players.indexOf(winner); if (wi < 0) return R[0];
  return S.useVnCrownChoice ? crownChoiceValueNetSimB(state, wi) : crownChoiceStaticSimB(state, wi);
}
function chooseDiscardV10(player, kind, protName) {
  const bag = kind === 'weapon' ? player.weapons : player.tools;
  if (!S.useVnDiscard || bag.length <= 1) return pickBestDiscardIndex(bag, kind, protName || null);
  const pi = state.players.indexOf(player); if (pi < 0) return pickBestDiscardIndex(bag, kind, protName || null);
  let pc = 0; if (protName) for (const x of bag) if (x === protName) pc++;
  const ci = [], seen = new Set();
  for (let i = 0; i < bag.length; i++) { if (protName && bag[i] === protName && pc <= 1) continue; if (seen.has(bag[i])) continue; seen.add(bag[i]); ci.push(i); }
  if (!ci.length) return bag.length - 1; if (ci.length === 1) return ci[0];
  let nc = pi, nr = state.round;
  if (!protName) { let n=pi; do{n=(n+1)%4;}while(!state.players[n].alive&&n!==pi); if(n!==pi){nc=n; if(n<=pi) nr=state.round+1;} }
  const sim = SIM_POOL[15]; let bi=ci[0], bv=-1e18;
  for (const idx of ci) {
    copyStateInto(sim, state); const sp=sim.players[pi], sb=kind==='weapon'?sp.weapons:sp.tools;
    sb.splice(idx, 1); sim.current=nc; sim.round=nr;
    const v = predictWinProbs(sim, tmpVnProbsB)[pi]*100 + bagValue(sb, kind)*S.discardStaticTieBreak;
    if (v > bv) { bv = v; bi = idx; }
  }
  return bi;
}
function runCrownEventSimB(sim, tieIdx) {
  let md=99; const alive=[]; for(let i=0;i<4;i++){const p=sim.players[i]; if(!p.alive) continue; alive.push(p); const d=CENTER_DIST[p.pos[1]*C+p.pos[0]]; if(d<md) md=d;}
  if (alive.length <= 1) return;
  const cands = alive.filter(p => CENTER_DIST[p.pos[1]*C+p.pos[0]] === md);
  const win = cands.length === 1 ? cands[0] : cands[tieIdx % cands.length];
  const k = S.useVnCrownInSearch ? crownChoiceValueNetSimB(sim, win.index) : crownChoiceStaticSimB(sim, win.index);
  let got=0; for(let i=0;i<4;i++){const p=sim.players[i]; if(p!==win&&p.alive){got+=p.res[k]; p.res[k]=0;}} addResCap(win, k, got);
}
function applyPlanCoreB(sim, cur, plan, gRoll, tieIdx, skipCrown) {
  const p = sim.players[cur]; let gType=0, mK=null;
  if (plan) {
    const su=plan.shoeUses||0, ru=plan.ropeUses||0;
    for(let s=0;s<su;s++){const i=p.tools.indexOf('靴');if(i>=0)p.tools.splice(i,1);}
    for(let r=0;r<ru;r++){const i=p.tools.indexOf('ロープ');if(i>=0)p.tools.splice(i,1);}
    p.pos[0]=plan.x; p.pos[1]=plan.y;
    const pc=plan.y*C+plan.x, tid=CELL_TYPE_ID[pc];
    if (tid===2){ gType=2; if(gRoll>=1) addResCap(p,(gRoll&1)?'squirrel':'wood',Math.ceil(gRoll/2)); else if(gRoll<0){addResCap(p,'squirrel',1);addResCap(p,'wood',1);} }
    else if (tid===3){ gType=3; mK=R[MOUNTAIN_RES_IDX[pc]]; if(gRoll>=1){const a=MOUNTAIN_STRAT[gRoll-1];if(a>0)addResCap(p,mK,a);} else if(gRoll<0) addResCap(p,mK,1); }
    else if (tid===4 && plan.craft && plan.craft.length) {
      for(const nm of plan.craft){const r=recipes[nm]; if(!r||!canAfford(p.res,r.cost)) continue; for(const ck in r.cost) p.res[ck]-=r.cost[ck]; (r.kind==='weapon'?p.weapons:p.tools).push(nm);}
      if(plan.discardWeapons) for(const dn of plan.discardWeapons){if(p.weapons.length<=3)break; const i=p.weapons.indexOf(dn);if(i>=0)p.weapons.splice(i,1);}
      if(plan.discardTools) for(const dn of plan.discardTools){if(p.tools.length<=2)break; const i=p.tools.indexOf(dn);if(i>=0)p.tools.splice(i,1);}
      trimSimInv(p, plan.attack?plan.attack.weapon:null);
    }
    if (plan.attack) {
      const atk=plan.attack; let wi=atk.weaponIndex; if(wi<0||wi>=p.weapons.length||p.weapons[wi]!==atk.weapon) wi=p.weapons.indexOf(atk.weapon);
      if (wi>=0&&wi<p.weapons.length&&p.weapons[wi]===atk.weapon) {
        const meta=WEAPON_META[atk.weapon]; p.weapons.splice(wi,1);
        if (meta.isBomb) { const d=atk.dir||cardinalDirs[0], bx=p.pos[0]+d.dx*3, by=p.pos[1]+d.dy*3; if(bx>=0&&bx<=12&&by>=0&&by<=12) for(let j=0;j<4;j++){if(j===cur)continue; const q=sim.players[j]; if(q.alive&&Math.abs(q.pos[0]-bx)+Math.abs(q.pos[1]-by)<=1) applyDamageSimB(sim,j,meta.dmg,p);} }
        else { const ti=atk.targetIndex, t=sim.players[ti]; if(t&&t.alive&&canHitCellFast(pc,t.pos[1]*C+t.pos[0],meta.rid)){ const dx=t.pos[0]-p.pos[0], dy=t.pos[1]-p.pos[1]; applyDamageSimB(sim,ti,meta.dmg,p); if(meta.knock&&t.alive){ let sx=dx>0?1:dx<0?-1:0, sy=dy>0?1:dy<0?-1:0; if(!sx&&!sy){const d=atk.dir||smartHammerDirSim(sim,t);sx=d.dx;sy=d.dy;} const dest=hammerLandingPosDir(p.pos,t.pos,{dx:sx,dy:sy}); t.pos[0]=dest[0]; t.pos[1]=dest[1]; } } }
      }
    }
  }
  let ac=0, la=-1; for(let i=0;i<4;i++) if(sim.players[i].alive){ac++;la=i;}
  if(ac===1){ sim.winner=la; return { gatherType:0, mountainK:null, triggersCrown:false }; }
  let nxt=cur; do{nxt=(nxt+1)%4;}while(!sim.players[nxt].alive&&nxt!==cur);
  const tc = (nxt <= cur) && (sim.round % 5 === 0);
  if (nxt <= cur) { if (tc && !skipCrown) runCrownEventSimB(sim, tieIdx); sim.round++; }
  sim.current = nxt;
  return { gatherType: gType, mountainK: mK, triggersCrown: tc };
}
function evalPlanExact1PlyVNB(rootSim, pi, plan) {
  const sB = SIM_POOL[8], sW = SIM_POOL[9], pc = plan.cell!==undefined?plan.cell:(plan.y*C+plan.x), tid = CELL_TYPE_ID[pc];
  const exG = !!(S.exactGatherAtRoot && (tid === 2 || tid === 3));
  copyStateInto(sB, rootSim);
  const info = applyPlanCoreB(sB, pi, plan, exG ? 0 : -1, 0, true);
  if (sB.winner === pi) return 100.5; if (!sB.players[pi].alive) return -0.5;
  const evalCA = (st) => {
    if (!info.triggersCrown) return predictWinProbs(st, tmpVnProbsB)[pi]*100;
    let md=99; const cands=[]; for(let i=0;i<4;i++){const q=st.players[i];if(!q.alive)continue;const d=CENTER_DIST[q.pos[1]*C+q.pos[0]];if(d<md)md=d;}
    for(let i=0;i<4;i++){const q=st.players[i];if(q.alive&&CENTER_DIST[q.pos[1]*C+q.pos[0]]===md)cands.push(i);}
    const nC=Math.max(1,cands.length); let sum=0;
    for(let ci=0;ci<nC;ci++){ copyStateInto(sW,st); sW.round--; runCrownEventSimB(sW,ci); sW.round++; sum+=predictWinProbs(sW,tmpVnProbsB)[pi]*100; }
    return sum / nC;
  };
  if (!exG) return evalCA(sB);
  const sM = SIM_POOL[10];
  if (tid === 3) { const wts=[1,2,2,1]; let sum=0; for(let a=0;a<=3;a++){ copyStateInto(sM,sB); if(a>0) addResCap(sM.players[pi], info.mountainK, a); sum+=wts[a]*evalCA(sM); } return sum/6; }
  let sum=0; for(let d=1;d<=6;d++){ copyStateInto(sM,sB); addResCap(sM.players[pi],(d&1)?'squirrel':'wood',Math.ceil(d/2)); sum+=evalCA(sM); } return sum/6;
}
function planSigB(pl) { return pl.x+','+pl.y+','+(pl.shoeUses||0)+','+(pl.ropeUses||0)+'|'+(pl.craft?pl.craft.join(','):'')+'|'+(pl.attack?(pl.attack.weapon+':'+pl.attack.targetIndex+':'+(pl.attack.dir?pl.attack.dir.n:'')):'NONE'); }

function selectCandidatesV10B(rootSim, pi, roll) {
  const player = rootSim.players[pi], ctx = buildTurnContextSimB(rootSim, pi);
  const stops = fastEnumerateStops(player, roll); if (!stops.length) return { candidates: [], ranked: [], instantWin: false, aliveCount: ctx.aliveCount };
  const readyCV = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
  const ranked = stops.map(n => evaluateBasePlanSimB(rootSim, pi, n, ctx, readyCV)).sort((a, b) => b.score - a.score);
  const scanN = Math.min(ranked.length, S.rootVnScanMax || 36);
  let bestVn = -1e18;
  for (let i = 0; i < scanN; i++) {
    const v = evalPlanExact1PlyVNB(rootSim, pi, ranked[i]); ranked[i]._vn1 = v;
    if (v >= 100.4) return { candidates: [ranked[i]], ranked, instantWin: true, aliveCount: ctx.aliveCount };
    if (v > bestVn) bestVn = v;
  }
  const vnOrd = ranked.slice(0, scanN).sort((a, b) => b._vn1 - a._vn1);
  const selected = [], picked = new Set();
  const addC = pl => { const sg = planSigB(pl); if (picked.has(sg)) return false; picked.add(sg); selected.push(pl); return true; };
  const vnK = ctx.aliveCount === 2 ? S.rootVnTopKDuel : S.rootVnTopKMulti;
  const stK = ctx.aliveCount === 2 ? S.rootStaticTopKDuel : S.rootStaticTopKMulti;
  for (let i = 0; i < vnOrd.length && i < vnK; i++) addC(vnOrd[i]);
  for (let i = 0; i < ranked.length && i < stK; i++) addC(ranked[i]);
  if (!S.enableVariants || !selected.length) return { candidates: selected, ranked, instantWin: false, aliveCount: ctx.aliveCount };

  const tc = 5-(rootSim.round%5), isCS = tc===5||tc===1, vPool = [], vSigs = new Set(picked);
  const pushV = pl => { if(!pl) return; const sg=planSigB(pl); if(vSigs.has(sg)) return; vSigs.add(sg); vPool.push(pl); };
  const genVV = (base) => {
    const rs = player.res.squirrel+player.res.wood+player.res.iron+player.res.powder+player.res.crystal; if (rs <= 0) return;
    const pos = [base.x, base.y], pc = base.cell, ct = getToolsAfterMoveB(player, base), sc = new Set([(base.craft||[]).join(',')]);
    const tryC = co => { if(!co) return; const ck=co.made.join(','); if(sc.has(ck)) return; sc.add(ck); const a=bestAttackAtV10(pos,pc,co.res,co.weapons,co.tools,ctx,isCS,false); pushV(scorePlanComponentsSimB(rootSim,pi,base,ctx,readyCV,co,a,true,false)); if(a&&!a.killedMask) pushV(scorePlanComponentsSimB(rootSim,pi,base,ctx,readyCV,co,null,true,false)); };
    tryC({ res:{...player.res}, weapons:player.weapons.slice(), tools:ct.slice(), made:[], discardWeapons:[], discardTools:[], netScore:0, spentResVal:0 });
    for (const nm of SINGLE_CRAFT_ORDER) if (canAfford(player.res, recipes[nm].cost)) tryC(craftSingleOnlyB(player.res, player.weapons, ct, nm));
    if (canAfford(player.res, recipes['靴'].cost)) tryC(craftWithSeedItemB(player.res, player.weapons, ct, '靴', false));
    if (canAfford(player.res, recipes['ロープ'].cost)) tryC(craftWithSeedItemB(player.res, player.weapons, ct, 'ロープ', false));
    for (const wn of ALT_WEAPON_ORDER) if (canAfford(player.res, recipes[wn].cost)) tryC(craftWithSeedItemB(player.res, player.weapons, ct, wn, false));
    if (isCS && (base.crownWinProb||0) < 0.45 && rs >= 2) tryC(craftCrownDumpB(player.res, player.weapons, ct));
  };
  let vScanned = false;
  for (let si = 0; si < Math.min(selected.length, S.variantStopScanK); si++) {
    const base = selected[si], cr = base._crafted, pos = [base.x, base.y], pc = base.cell;
    if (base.attack && (!base.attack.killedMask || (player.heart <= 2 && base.threat >= 8))) pushV(scorePlanComponentsSimB(rootSim, pi, base, ctx, readyCV, cr, null, true, false));
    const aa = enumerateAttacksAtV10(pos, pc, cr.res, cr.weapons, cr.tools, ctx, isCS);
    if (aa.length) {
      const ba = base.attack;
      if (!ba) pushV(scorePlanComponentsSimB(rootSim, pi, base, ctx, readyCV, cr, aa[0], true, false));
      else {
        const at = new Set([ba.targetIndex]); let aw = false, ad = false;
        for (const a of aa) {
          if (a.weapon===ba.weapon&&a.targetIndex===ba.targetIndex&&((a.dir?a.dir.n:'')===(ba.dir?ba.dir.n:''))) continue;
          if (!at.has(a.targetIndex)) { at.add(a.targetIndex); pushV(scorePlanComponentsSimB(rootSim, pi, base, ctx, readyCV, cr, a, true, false)); }
          else if (a.targetIndex===ba.targetIndex&&a.weapon!==ba.weapon&&!aw) { aw=true; pushV(scorePlanComponentsSimB(rootSim, pi, base, ctx, readyCV, cr, a, true, false)); }
          else if (a.weapon===ba.weapon&&a.dir&&(!ba.dir||a.dir.n!==ba.dir.n)&&!ad) { ad=true; pushV(scorePlanComponentsSimB(rootSim, pi, base, ctx, readyCV, cr, a, true, false)); }
        }
      }
    }
    if (CELL_TYPE_ID[pc] === 4) { vScanned = true; genVV(base); }
  }
  if (!vScanned) for (const r of ranked) if (CELL_TYPE_ID[r.cell] === 4) { genVV(r); break; }
  if (vPool.length) {
    const sv = [];
    for (const vp of vPool) { const v = evalPlanExact1PlyVNB(rootSim, pi, vp); vp._vn1 = v; if (v >= 100.4) return { candidates: [vp], ranked, instantWin: true, aliveCount: ctx.aliveCount }; if (v >= bestVn - S.variantVnMargin) sv.push({ vp, v }); }
    sv.sort((a, b) => b.v - a.v);
    const me = ctx.aliveCount === 2 ? S.maxVariantExtrasDuel : S.maxVariantExtrasMulti;
    for (let i = 0; i < sv.length && i < me; i++) selected.push(sv[i].vp);
  }
  selected.sort((a, b) => (b._vn1 || 0) - (a._vn1 || 0));
  return { candidates: selected, ranked, instantWin: false, aliveCount: ctx.aliveCount };
}

function pickInternalPlansV10B(sim, cur, roll, aliveCount, depth) {
  const p = sim.players[cur], ctx = buildTurnContextSimB(sim, cur), stops = fastEnumerateStops(p, roll);
  if (!stops.length) return [];
  const rcv = greedyCraftFrom(p.res, p.weapons, p.tools, null).netScore;
  const isD = aliveCount === 2, topM = isD ? S.mctsInternalMDuel : S.mctsInternalMMulti;
  const useVn = (depth === 1) && ((isD && S.duelPly1VnRerank) || (!isD && S.multiPly1VnRerank));
  const usePol = !useVn && !!(S.usePolicyNetInternal && VN10_BUNDLE.policy);
  const poolM = (useVn || usePol) ? (isD ? S.mctsInternalPoolDuel : S.mctsInternalPoolMulti) : topM;
  const top = []; let bestKill = null;
  for (let i = 0; i < stops.length; i++) {
    const pl = evaluateBasePlanSimB(sim, cur, stops[i], ctx, rcv);
    if (pl.attack && pl.attack.killedMask && (!bestKill || pl.score > bestKill.score)) bestKill = pl;
    if (top.length < poolM) { top.push(pl); for (let j=top.length-1; j>0&&top[j].score>top[j-1].score; j--) { const t=top[j]; top[j]=top[j-1]; top[j-1]=t; } }
    else if (pl.score > top[poolM-1].score) { top[poolM-1] = pl; for (let j=poolM-1; j>0&&top[j].score>top[j-1].score; j--) { const t=top[j]; top[j]=top[j-1]; top[j-1]=t; } }
  }
  if (bestKill && !top.includes(bestKill)) top.push(bestKill);
  if (S.mctsInternalHold && top.length && top[0].attack && !top[0].attack.killedMask) top.push(scorePlanComponentsSimB(sim, cur, top[0], ctx, rcv, top[0]._crafted, null, true, false));
  if (useVn && top.length > topM) {
    const sTmp = SIM_POOL[11], sc = [];
    for (const pl of top) { copyStateInto(sTmp, sim); applyPlanCoreB(sTmp, cur, pl, -1, 0, false); const v = sTmp.winner===cur?1.05:(!sTmp.players[cur].alive?-0.05:predictWinProbs(sTmp,tmpVnProbsB)[cur]); pl._vn1=v*100; sc.push({pl,v}); }
    sc.sort((a,b)=>b.v-a.v); const out=sc.slice(0,topM).map(x=>x.pl); if(!out.includes(top[0])) out.push(top[0]); return out;
  }
  if (usePol && top.length > topM) {
    vn10ScorePlansWithPolicyNet(top, sim, cur, tmpPolLogitsB);
    const sc = top.map((pl, idx) => ({ pl, s: tmpPolLogitsB[idx] })).sort((a, b) => b.s - a.s);
    const out = sc.slice(0, topM).map(x => x.pl); if (!out.includes(top[0])) out.push(top[0]); return out;
  }
  return top.length > topM + 1 ? top.slice(0, topM + 1) : top;
}

function computeActionPriorsV10B(plans, sim, cur) {
  const M = plans.length, priors = new Float32Array(M);
  if (M === 1) { priors[0] = 1; return priors; }
  const polP = new Float32Array(M);
  if (S.usePolicyNetPrior && VN10_BUNDLE.policy) {
    vn10ScorePlansWithPolicyNet(plans, sim, cur, tmpPolLogitsB);
    const invT = 1 / Math.max(0.1, S.mctsPolicyTemp); let mz = -1e30;
    for (let i = 0; i < M; i++) { const z = tmpPolLogitsB[i]*invT; polP[i]=z; if(z>mz) mz=z; }
    let es = 0; for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-16, polP[i]-mz)); polP[i]=e; es+=e; }
    for (let i = 0; i < M; i++) polP[i] /= es;
  } else {
    const invT = 1 / Math.max(0.5, S.mctsStaticTemp); let ms = -1e30; for (let i = 0; i < M; i++) if (plans[i].score > ms) ms = plans[i].score;
    let es = 0; for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-12, (plans[i].score-ms)*invT)); polP[i]=e; es+=e; }
    for (let i = 0; i < M; i++) polP[i] /= es;
  }
  if (plans[0]._vn1 !== undefined) {
    const vnP = new Float32Array(M), invT = 1 / Math.max(0.01, S.mctsRootTemp); let mv = -1e30;
    for (let i = 0; i < M; i++) { const v = (plans[i]._vn1||0)*0.01; if (v > mv) mv = v; }
    let es = 0; for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-14, ((plans[i]._vn1||0)*0.01 - mv)*invT)); vnP[i]=e; es+=e; }
    for (let i = 0; i < M; i++) vnP[i] /= es;
    const wV = S.mctsRootVnPriorWeight, wP = S.mctsRootPolPriorWeight, ws = wV + wP;
    for (let i = 0; i < M; i++) priors[i] = (wV*vnP[i] + wP*polP[i]) / ws;
  } else for (let i = 0; i < M; i++) priors[i] = polP[i];
  return priors;
}

function searchMaxNMCTSV10B(rootSim, pi, aliveCount, candidates, budgetMs) {
  const t0 = Date.now(), K = candidates.length, isD = aliveCount === 2;
  const mRng = createRng(((Date.now() & 0xffffff) ^ (rootSim.round * 2654435761) ^ (pi * 97)) >>> 0);
  const crRem = (5 - (rootSim.round % 5)) % 5;
  const totalSims = isD ? S.mctsDuelSimulations : ((crRem <= 1) ? S.mctsCrownSimulations : S.mctsSimulations);
  const cpuct = isD ? S.mctsDuelCpuct : S.mctsCpuct, maxD = isD ? S.mctsDuelMaxDepth : S.mctsMaxDepth;
  const fpuBase = isD ? S.mctsDuelFpuReduction : S.mctsFpuReduction, leafP = new Float32Array(4);

  const mk6 = () => { const a=[1,2,3,4,5,6]; for(let i=5;i>0;i--){const j=Math.floor(mRng()*(i+1)),t=a[i];a[i]=a[j];a[j]=t;} return a; };
  const evalVec = (st) => { if(st.winner!==null&&st.winner!==undefined){leafP.fill(0);leafP[st.winner]=1;return leafP;} return predictWinProbs(st, leafP); };
  const matChild = (cn, sl, roll) => {
    const st = cloneStateFast(cn.baseState);
    if (cn.gatherType === 2) { const gd = cn.gatherOrder[sl]; addResCap(st.players[cn.actCur], (gd&1)?'squirrel':'wood', Math.ceil(gd/2)); }
    else if (cn.gatherType === 3) { const a = MOUNTAIN_STRAT[cn.gatherOrder[sl]-1]; if (a > 0) addResCap(st.players[cn.actCur], cn.mountainK, a); }
    if (cn.triggersCrown) { st.round--; runCrownEventSimB(st, sl); st.round++; }
    if (roll === 1) addResCap(st.players[st.current], RESCUE_CYCLE[sl % 3], 1);
    return st;
  };
  const evalInit = (cn) => {
    if (cn.terminal) return cn.termProbs;
    if (cn.gatherType === 0 && !cn.triggersCrown) return evalVec(cn.baseState);
    if (cn.gatherType === 3 && !cn.triggersCrown) {
      const s1=copyStateInto(SIM_POOL[12],cn.baseState); addResCap(s1.players[cn.actCur],cn.mountainK,1); evalVec(s1);
      const p0=leafP[0],p1=leafP[1],p2=leafP[2],p3=leafP[3];
      const s2=copyStateInto(SIM_POOL[12],cn.baseState); addResCap(s2.players[cn.actCur],cn.mountainK,2); evalVec(s2);
      leafP[0]=0.5*(p0+leafP[0]); leafP[1]=0.5*(p1+leafP[1]); leafP[2]=0.5*(p2+leafP[2]); leafP[3]=0.5*(p3+leafP[3]); return leafP;
    }
    const sT = copyStateInto(SIM_POOL[12], cn.baseState);
    if (cn.gatherType===2){addResCap(sT.players[cn.actCur],'squirrel',1);addResCap(sT.players[cn.actCur],'wood',1);} else if (cn.gatherType===3) addResCap(sT.players[cn.actCur],cn.mountainK,2);
    if (cn.triggersCrown) { sT.round--; runCrownEventSimB(sT, 0); sT.round++; }
    return evalVec(sT);
  };
  const mkDN = (sim, cur, roll, acts, isR, pv) => {
    const M = acts.length, pq = new Float32Array(4);
    if (pv) { pq[0]=pv[0]; pq[1]=pv[1]; pq[2]=pv[2]; pq[3]=pv[3]; } else evalVec(sim), pq.set(leafP);
    return { simState: sim, cur, roll, actions: acts, priors: computeActionPriorsV10B(acts, sim, cur), children: new Array(M).fill(null), childN: new Int32Array(M), childW: new Float64Array(M*4), totalN: 0, parentQ: pq, visitedPrior: 0, isRoot: isR };
  };

  const rootNode = mkDN(rootSim, pi, 0, candidates, true, null);
  const pNodes = [], pActs = [];
  for (let si = 0; si < totalSims; si++) {
    if ((si & 15) === 0 && si >= K && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    pNodes.length = 0; pActs.length = 0;
    let dn = rootNode, depth = 0, lv = null;
    while (true) {
      const cur = dn.cur, M = dn.actions.length, sqN = Math.sqrt(dn.totalN + 1);
      const fpuV = dn.parentQ[cur] - (dn.isRoot ? S.mctsRootFpuReduction : fpuBase) * Math.sqrt(dn.visitedPrior);
      let ba = 0, bs = -1e18;
      for (let a = 0; a < M; a++) { const n = dn.childN[a], q = n > 0 ? (dn.childW[a*4+cur]/n) : fpuV, sc = q + cpuct*dn.priors[a]*sqN/(1+n); if (sc > bs) { bs=sc; ba=a; } }
      pNodes.push(dn); pActs.push(ba);
      let cn = dn.children[ba];
      if (!cn) {
        const ns = cloneStateFast(dn.simState), info = applyPlanCoreB(ns, cur, dn.actions[ba], 0, 0, true);
        const term = ns.winner !== null && ns.winner !== undefined;
        let tp = null; if (term) { tp = new Float32Array(4); tp[ns.winner] = 1; }
        cn = { baseState: ns, actCur: cur, gatherType: info.gatherType, mountainK: info.mountainK, triggersCrown: info.triggersCrown, terminal: term, termProbs: tp, visits: 1, dieOrder: term?null:mk6(), gatherOrder: (!term&&info.gatherType>0)?mk6():null, dieNodes: term?null:[null,null,null,null,null,null] };
        dn.children[ba] = cn; lv = evalInit(cn); break;
      }
      cn.visits++; if (cn.terminal) { lv = cn.termProbs; break; }
      depth++; const sl = (cn.visits - 2) % 6, roll = cn.dieOrder[sl];
      if (depth >= maxD) { lv = evalVec(matChild(cn, sl, roll)); break; }
      let ndn = cn.dieNodes[sl];
      if (!ndn) {
        const rs = matChild(cn, sl, roll), ncur = rs.current;
        let ac2 = 0; for (let i=0;i<4;i++) if (rs.players[i].alive) ac2++;
        const sp = pickInternalPlansV10B(rs, ncur, roll, ac2, depth);
        if (!sp.length) { lv = evalVec(rs); break; }
        evalVec(rs); ndn = mkDN(rs, ncur, roll, sp, false, leafP); cn.dieNodes[sl] = ndn;
      }
      dn = ndn;
    }
    const v0=lv[0],v1=lv[1],v2=lv[2],v3=lv[3];
    for (let k = 0; k < pNodes.length; k++) { const d = pNodes[k], a = pActs[k], wo = a*4; if (d.childN[a] === 0) d.visitedPrior += d.priors[a]; d.totalN++; d.childN[a]++; d.childW[wo]+=v0; d.childW[wo+1]+=v1; d.childW[wo+2]+=v2; d.childW[wo+3]+=v3; }
  }
  let maxN = 0; for (let a = 0; a < K; a++) if (rootNode.childN[a] > maxN) maxN = rootNode.childN[a];
  const minR = Math.max(1, Math.floor(maxN * S.mctsMinVisitsRatio)); let bi = 0, bv = -1e18;
  for (let a = 0; a < K; a++) { const n = rootNode.childN[a]; if (n < minR) continue; const sc = (rootNode.childW[a*4+pi]/n) - S.mctsLcbBeta/Math.sqrt(n); if (sc > bv) { bv=sc; bi=a; } }
  const bn = rootNode.childN[bi], wp = bn > 0 ? Math.max(0, Math.min(100, (rootNode.childW[bi*4+pi]/bn)*100)) : 25;
  return { best: candidates[bi], winPct: wp, mode: (isD?'VN10-DuelMCTS×':'VN10-MCTS×') + rootNode.totalN + (VN10_BUNDLE.rt?'(SIMD)':'') };
}

function choosePlanV10(player, roll) {
  const pi = state.players.indexOf(player), rootSim = copyStateInto(SIM_POOL[7], state);
  const { candidates, ranked, instantWin, aliveCount } = selectCandidatesV10B(rootSim, pi, roll);
  if (!candidates.length) return null;
  let chosen = candidates[0], searchMeta = '';
  if (instantWin) searchMeta = ' [VN10即勝]';
  else if (candidates.length > 1) {
    const res = searchMaxNMCTSV10B(rootSim, pi, aliveCount, candidates, S.timeBudgetMs);
    chosen = res.best; searchMeta = ' [' + res.mode + ' 勝率' + res.winPct.toFixed(1) + '%]';
  }
  const ordered = [chosen, ...ranked.filter(c => c !== chosen)];
  for (const plan of ordered) { const path = findExactPath(player.pos, plan, roll + (plan.shoeUses||0)*3); if (path) return { ...plan, path, searchMeta }; }
  return null;
}

async function trimPlayerOverflowV10(p, plan) {
  if (plan && plan.discardWeapons) for (const nm of plan.discardWeapons) { if (p.weapons.length <= 3) break; const i = p.weapons.indexOf(nm); if (i >= 0) { discardItem('weapon', i, true); await wait(100); } }
  if (plan && plan.discardTools) for (const nm of plan.discardTools) { if (p.tools.length <= 2) break; const i = p.tools.indexOf(nm); if (i >= 0) { discardItem('tool', i, true); await wait(100); } }
  const protW = (plan && plan.attack) ? plan.attack.weapon : null;
  while (p.weapons.length > 3) { discardItem('weapon', chooseDiscardV10(p, 'weapon', protW), true); await wait(100); }
  while (p.tools.length > 2) { discardItem('tool', chooseDiscardV10(p, 'tool', null), true); await wait(100); }
}

async function executePlanV10(plan) {
  const p = state.players[state.current], su = plan.shoeUses || 0;
  for (let s = 0; s < su; s++) if (p.tools.includes('靴')) { selectTool('靴'); await wait(160); }
  for (const step of plan.path) {
    if (state.phase !== 'move') break;
    if (step.rope) { if (!p.tools.includes('ロープ')) break; state.tool = 'ロープ'; } else state.tool = null;
    await moveTo(step.x, step.y); await wait(AI.delay);
  }
  if (state.phase === 'move' && (cellType(...p.pos) === 'village' || (isEdgeStop(...p.pos) && state.moves === 1))) await stopMoving();
  if (state.phase !== 'action') return;
  if (cellType(...p.pos) === 'village') {
    for (const nm of plan.craft) { const r = recipes[nm]; if (!r || !Object.entries(r.cost).every(([k, v]) => p.res[k] >= v)) break; makeItem(nm); await wait(120); }
    if (p.weapons.length > 3 || p.tools.length > 2) await trimPlayerOverflowV10(p, plan);
  }
  const atk = plan.attack;
  if (atk) {
    let wi = atk.weaponIndex; if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
    if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
      const r = recipes[atk.weapon]; let valid = false;
      if (r && r.range === 'bomb') { const d=atk.dir||cardinalDirs[0], bx=p.pos[0]+d.dx*3, by=p.pos[1]+d.dy*3; valid=(bx>=0&&bx<=12&&by>=0&&by<=12); }
      else if (r) { const t=state.players[atk.targetIndex]; valid=!!(t&&t.alive&&canHitAt(p.pos,t.pos,atk.weapon)); }
      if (valid) {
        AI.nextBombDir = (r.range === 'bomb') ? (atk.dir || null) : null;
        AI.nextHammerDir = (r.knock) ? (atk.dir || null) : null;
        weaponSel.value = wi; targetSel.value = atk.targetIndex;
        window.attack(r.knock ? (atk.dir || null) : null);
        AI.nextBombDir = null; AI.nextHammerDir = null;
        await wait(AI.delay);
        if (!state.winner && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowV10(p, null);
      }
    }
  }
}

async function takeTurnV10() {
  if (cpuBusy || state.winner) return;
  const p = state.players[state.current]; if (!p || !p.isCPU) return;
  cpuBusy = true;
  try {
    if (state.phase === 'roll') await rollDice();
    await wait(15);
    const plan = choosePlanV10(p, state.moves);
    if (plan) { log(p.name + 'のv10.0探索 ' + plan.score.toFixed(2) + (plan.searchMeta || '') + '：' + key(plan.x, plan.y) + 'へ移動'); await executePlanV10(plan); }
    else { log(p.name + 'は停止可能マスを見つけられませんでした。'); if (state.phase === 'move') { state.moves = 0; state.phase = 'action'; await resolveSquare(); } }
    if (!state.winner && state.players[state.current] === p && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowV10(p, null);
    if (!state.winner && state.players[state.current] === p && state.phase === 'action') await endTurn();
  } catch (e) {
    console.error(e); log('CPUエラー：' + e.message);
    if (state.players[state.current] === p) await endTurn();
  } finally { cpuBusy = false; queueCPU(); }
}

AI.enumerateStops = fastEnumerateStops; AI.choosePlan = choosePlanV10; AI.chooseDiscard = chooseDiscardV10;
AI.takeTurn = takeTurnV10; AI.crownChoice = crownChoiceV10; AI.findExactPath = findExactPath;
AI.predictWinProbs = predictWinProbs; AI.searchConfig = S;
window.MaterialSurvivalAIs = window.MaterialSurvivalAIs || {};
window.MaterialSurvivalAIs['v10.0'] = AI;
window.MaterialSurvivalAI = AI;
})();
`;
  return prefix + v10Addition;
}

module.exports = {
  DEFAULT_SEARCH_CONFIG,
  createPolicy,
  exportBrowserAI
};

/* 素材サバイバル CPU v10.0 ValueNet (Slot-Shared Encoder + Residual MLP) + PolicyNet v10 + WASM SIMD 推論
 *
 * v9 からの主要進化:
 *  1) 欠落特徴量の完全補完 (PLAYER_DIM: 46 -> 60):
 *     - 鉄/火薬/森への実移動コスト距離 + 次ターン各資源到達確率(ビットマスク厳密計算)
 *     - 上位武器(杖/銃砲/剣)不足素材の次ターン採取確率 (neededHighResRolls)
 *     - 手番順考慮の「自分の手番が来る前の被致死確率・被期待ダメージ」
 *     - キル時略奪価値 (lootValue) および次ターン期待キル略奪価値
 *  2) Slot-Shared Player Encoder + Residual Interaction Trunk:
 *     - MultiNet: 共有Encoder(60->48) × 4 + Global(16) + Pairwise(48) = 256 -> 160 -> 160R -> 80 -> 4
 *     - DuelNet : 共有Encoder(60->48) × 2 + (e0-e1)(48) + Global(12) + PairDiff(24) = 180 -> 128 -> 128R -> 64 -> 1
 *     - PolicyNet: 44 -> 64 -> 32 -> 1 (MCTS訪問分布ソフト蒸留対応)
 *  3) 364バイト純JS生成 WebAssembly SIMD (f32x4) カーネル内蔵:
 *     - 90k MACs の推論を ~10us で完了（v9 JS比 10倍以上高速化、非対応環境は自動JSフォールバック）
 */
'use strict';

const fs = require('fs');
const Sim = require('./sim_engine.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');

const {
  C, CELL_COUNT, R,
  MASK_WORDS, STOP_MASK, ATTACKERS_MASK,
  DIST_COST, DIST_TO_VILLAGE, DIST_TO_RES, MOBILITY_SCORE,
  cellType, mountainResource
} = Sim;

const {
  CENTER_DIST,
  DIST_COST_TO_CENTER,
  MIN_CENTER_DIST_STOP,
  AVG_NEXT_CENTER_DIST_NO_SHOE,
  AVG_NEXT_CENTER_DIST_SHOE
} = BaseV81;

// === ネットワーク次元定義（全層 inDim は 4 の倍数で WASM SIMD 最適化） ===
const PLAYER_DIM = 60;
const ENC_DIM = 48;

const MULTI_GLOBAL_DIM = 16;
const MULTI_PAIR_DIM = 48; // 6*2 + 12*3
const MULTI_TRUNK_IN = MULTI_GLOBAL_DIM + 4 * ENC_DIM + MULTI_PAIR_DIM; // 256
const MULTI_H1 = 160;
const MULTI_H2 = 160; // Residual
const MULTI_H3 = 80;
const MULTI_OUT = 4;
// 学習・シリアライズ用のフラット特徴量長 (Global 16 + 4*Player 240 + Pair 48 = 304)
const MULTI_RAW_DIM = MULTI_GLOBAL_DIM + 4 * PLAYER_DIM + MULTI_PAIR_DIM; // 304

const DUEL_GLOBAL_DIM = 12;
const DUEL_PAIR_DIM = 24;
const DUEL_TRUNK_IN = DUEL_GLOBAL_DIM + 3 * ENC_DIM + DUEL_PAIR_DIM; // 180 (e0, e1, e0-e1)
const DUEL_H1 = 128;
const DUEL_H2 = 128; // Residual
const DUEL_H3 = 64;
const DUEL_OUT = 1;
// フラット特徴量長 (Global 12 + 2*Player 120 + Pair 24 = 156)
const DUEL_RAW_DIM = DUEL_GLOBAL_DIM + 2 * PLAYER_DIM + DUEL_PAIR_DIM; // 156

const POLICY_IN_DIM = 44;
const POLICY_H1 = 64;
const POLICY_H2 = 32;

const LEAKY_ALPHA = 0.05;

// =========================================================================
// 事前計算ビットマスク & 距離テーブル
// =========================================================================
const VILLAGE_CELLS = [];
const FOREST_MASK = new Uint32Array(MASK_WORDS);
const IRON_MASK = new Uint32Array(MASK_WORDS);
const POWDER_MASK = new Uint32Array(MASK_WORDS);
const CRYSTAL_MASK = new Uint32Array(MASK_WORDS);
const CELL_TYPE_ID = new Uint8Array(CELL_COUNT);
const MOUNTAIN_RES_IDX = new Int8Array(CELL_COUNT).fill(-1);
const RES_TO_IDX = { squirrel: 0, wood: 1, iron: 2, powder: 3, crystal: 4 };

for (let c = 0; c < CELL_COUNT; c++) {
  const x = c % C, y = (c / C) | 0;
  const t = cellType(x, y);
  const w = c >>> 5, bit = 1 << (c & 31);
  if (t === 'water') CELL_TYPE_ID[c] = 1;
  else if (t === 'forest') { CELL_TYPE_ID[c] = 2; FOREST_MASK[w] |= bit; }
  else if (t === 'mountain') {
    CELL_TYPE_ID[c] = 3;
    const mk = mountainResource(x, y);
    MOUNTAIN_RES_IDX[c] = RES_TO_IDX[mk];
    if (mk === 'iron') IRON_MASK[w] |= bit;
    else if (mk === 'powder') POWDER_MASK[w] |= bit;
    else if (mk === 'crystal') CRYSTAL_MASK[w] |= bit;
  } else if (t === 'village') { CELL_TYPE_ID[c] = 4; VILLAGE_CELLS.push(c); }
  else if (t === 'crown') CELL_TYPE_ID[c] = 5;
}
const NUM_VILLAGES = VILLAGE_CELLS.length;

const DIST_COST_FLAT = new Uint8Array(CELL_COUNT * CELL_COUNT);
for (let s = 0; s < CELL_COUNT; s++) {
  const row = DIST_COST[s];
  const off = s * CELL_COUNT;
  for (let t = 0; t < CELL_COUNT; t++) DIST_COST_FLAT[off + t] = row[t];
}

const RES_SW = new Float32Array([0.90, 0.92, 1.35, 1.25, 1.85]);

// =========================================================================
// WebAssembly SIMD (f32x4) カーネル生成
// =========================================================================
function uleb(v) {
  const out = [];
  do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
  return out;
}
function sleb(v) {
  const out = [];
  let more = true;
  while (more) {
    let b = v & 0x7f; v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) more = false;
    else b |= 0x80;
    out.push(b);
  }
  return out;
}
function wasmSec(id, payload) { return [id, ...uleb(payload.length), ...payload]; }
function wasmStr(s) { const b = [...s].map(c => c.charCodeAt(0)); return [...uleb(b.length), ...b]; }

function buildSimdWasmBytes(memPages = 24) {
  const I32 = 0x7f, F32 = 0x7d, V128 = 0x7b;
  const typeSec = wasmSec(1, [1, 0x60, 8, I32, I32, I32, I32, I32, I32, F32, I32, 0]);
  const funcSec = wasmSec(3, [1, 0]);
  const memSec = wasmSec(5, [1, 0x00, ...uleb(memPages)]);
  const exportSec = wasmSec(7, [2, ...wasmStr('mem'), 0x02, 0, ...wasmStr('linear'), 0x00, 0]);
  const body = [
    4, 4, I32, 2, V128, 1, F32, 1, I32,
    0x20, 5, 0x41, 2, 0x74, 0x21, 11,
    0x20, 5, 0x41, ...sleb(-8), 0x71, 0x41, 2, 0x74, 0x21, 15,
    0x20, 0, 0x21, 10,
    0x41, 0, 0x21, 8,
    0x02, 0x40,
      0x03, 0x40,
        0x20, 8, 0x20, 4, 0x4e, 0x0d, 1,
        0x43, 0, 0, 0, 0, 0xfd, 0x13, 0x21, 12,
        0x43, 0, 0, 0, 0, 0xfd, 0x13, 0x21, 13,
        0x41, 0, 0x21, 9,
        0x02, 0x40,
          0x03, 0x40,
            0x20, 9, 0x20, 15, 0x4e, 0x0d, 1,
            0x20, 12,
            0x20, 10, 0x20, 9, 0x6a, 0xfd, 0x00, 2, 0,
            0x20, 2,  0x20, 9, 0x6a, 0xfd, 0x00, 2, 0,
            0xfd, ...uleb(0xe6), 0xfd, ...uleb(0xe4), 0x21, 12,
            0x20, 13,
            0x20, 10, 0x20, 9, 0x6a, 0xfd, 0x00, 2, 16,
            0x20, 2,  0x20, 9, 0x6a, 0xfd, 0x00, 2, 16,
            0xfd, ...uleb(0xe6), 0xfd, ...uleb(0xe4), 0x21, 13,
            0x20, 9, 0x41, 32, 0x6a, 0x21, 9,
            0x0c, 0,
          0x0b,
        0x0b,
        0x20, 9, 0x20, 11, 0x48,
        0x04, 0x40,
          0x20, 12,
          0x20, 10, 0x20, 9, 0x6a, 0xfd, 0x00, 2, 0,
          0x20, 2,  0x20, 9, 0x6a, 0xfd, 0x00, 2, 0,
          0xfd, ...uleb(0xe6), 0xfd, ...uleb(0xe4), 0x21, 12,
        0x0b,
        0x20, 12, 0x20, 13, 0xfd, ...uleb(0xe4), 0x21, 12,
        0x20, 1, 0x20, 8, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0,
        0x20, 12, 0xfd, 0x1f, 0, 0x92,
        0x20, 12, 0xfd, 0x1f, 1, 0x92,
        0x20, 12, 0xfd, 0x1f, 2, 0x92,
        0x20, 12, 0xfd, 0x1f, 3, 0x92,
        0x21, 14,
        0x20, 7, 0x41, 2, 0x47,
        0x04, 0x40,
          0x20, 14, 0x43, 0, 0, 0, 0, 0x5d,
          0x04, 0x40,
            0x20, 14, 0x20, 6, 0x94, 0x21, 14,
          0x0b,
          0x20, 7, 0x41, 1, 0x46,
          0x04, 0x40,
            0x20, 14,
            0x20, 2, 0x20, 8, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0,
            0x92, 0x21, 14,
          0x0b,
        0x0b,
        0x20, 3, 0x20, 8, 0x41, 2, 0x74, 0x6a,
        0x20, 14, 0x38, 2, 0,
        0x20, 10, 0x20, 11, 0x6a, 0x21, 10,
        0x20, 8, 0x41, 1, 0x6a, 0x21, 8,
        0x0c, 0,
      0x0b,
    0x0b,
    0x0b
  ];
  const codeSec = wasmSec(10, [1, ...uleb(body.length), ...body]);
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...typeSec, ...funcSec, ...memSec, ...exportSec, ...codeSec]);
}

const WASM_SIMD_BYTES = buildSimdWasmBytes(24);
let WASM_SIMD_MODULE = null;
try {
  if (typeof WebAssembly === 'object' && WebAssembly.validate(WASM_SIMD_BYTES)) {
    WASM_SIMD_MODULE = new WebAssembly.Module(WASM_SIMD_BYTES);
  }
} catch (_) { WASM_SIMD_MODULE = null; }

function createWasmRuntime(bundle) {
  if (!WASM_SIMD_MODULE || !bundle || !bundle.duel || !bundle.multi) return null;
  const inst = new WebAssembly.Instance(WASM_SIMD_MODULE);
  const f32 = new Float32Array(inst.exports.mem.buffer);
  const linear = inst.exports.linear;
  let ptr = 0;
  function alloc(n) { const p = ptr; ptr += ((n + 3) & ~3); return p; }
  function put(arr) { const p = alloc(arr.length); f32.set(arr, p); return p; }

  const m = bundle.multi;
  const mWEnc = put(m.WEnc), mBEnc = put(m.bEnc);
  const mW1 = put(m.W1), mB1 = put(m.b1);
  const mW2 = put(m.W2), mB2 = put(m.b2);
  const mW3 = put(m.W3), mB3 = put(m.b3);
  const mW4 = put(m.W4), mB4 = put(m.b4);

  const d = bundle.duel;
  const dWEnc = put(d.WEnc), dBEnc = put(d.bEnc);
  const dW1 = put(d.W1), dB1 = put(d.b1);
  const dW2 = put(d.W2), dB2 = put(d.b2);
  const dW3 = put(d.W3), dB3 = put(d.b3);
  const dW4 = put(d.W4), dB4 = put(d.b4);

  let pW1 = 0, pB1 = 0, pW2 = 0, pB2 = 0, pW3 = 0, pB3 = 0;
  if (bundle.policy) {
    const p = bundle.policy;
    pW1 = put(p.W1); pB1 = put(p.b1);
    pW2 = put(p.W2); pB2 = put(p.b2);
    pW3 = put(p.W3); pB3 = put(p.b3);
  }

  // Scratch buffers inside WASM memory
  const sPlayers = alloc(4 * PLAYER_DIM);
  const sMTrunk = alloc(MULTI_TRUNK_IN);
  const sMH1 = alloc(MULTI_H1), sMH2 = alloc(MULTI_H2), sMH3 = alloc(MULTI_H3), sMOut = alloc(MULTI_OUT);
  const sDTrunk = alloc(DUEL_TRUNK_IN);
  const sDH1 = alloc(DUEL_H1), sDH2 = alloc(DUEL_H2), sDH3 = alloc(DUEL_H3), sDOut = alloc(4);
  const sPIn = alloc(POLICY_IN_DIM), sPH1 = alloc(POLICY_H1), sPH2 = alloc(POLICY_H2), sPOut = alloc(4);

  return {
    f32, linear,
    mWEnc: mWEnc * 4, mBEnc: mBEnc * 4, mW1: mW1 * 4, mB1: mB1 * 4, mW2: mW2 * 4, mB2: mB2 * 4, mW3: mW3 * 4, mB3: mB3 * 4, mW4: mW4 * 4, mB4: mB4 * 4,
    dWEnc: dWEnc * 4, dBEnc: dBEnc * 4, dW1: dW1 * 4, dB1: dB1 * 4, dW2: dW2 * 4, dB2: dB2 * 4, dW3: dW3 * 4, dB3: dB3 * 4, dW4: dW4 * 4, dB4: dB4 * 4,
    pW1: pW1 * 4, pB1: pB1 * 4, pW2: pW2 * 4, pB2: pB2 * 4, pW3: pW3 * 4, pB3: pB3 * 4,
    sPlayers, sMTrunk, sMH1, sMH2, sMH3, sMOut,
    sDTrunk, sDH1, sDH2, sDH3, sDOut,
    sPIn, sPH1, sPH2, sPOut
  };
}

function attachRuntime(bundle) {
  if (!bundle._rt && WASM_SIMD_MODULE) {
    bundle._rt = createWasmRuntime(bundle);
  }
  return bundle._rt;
}

// =========================================================================
// 推論用スクラッチバッファ（ゼロGC）
// =========================================================================
const vnReachBuf = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const vnCells = new Int16Array(4);
const vnPosX = new Int8Array(4);
const vnPosY = new Int8Array(4);
const vnHearts = new Int8Array(4);
const vnWMask = new Uint8Array(4);
const vnCraftMask2 = new Uint8Array(4);
const vnCraftMask1 = new Uint8Array(4);
const vnDistCenter = new Int8Array(4);
const vnRopes = new Uint8Array(4);
const vnHasShoe = new Uint8Array(4);
const vnAlreadyMoved = new Uint8Array(4);
const vnNextCenterDist = new Float32Array(4);
const vnVillageRolls = new Uint8Array(4);
const vnForestRolls = new Uint8Array(4);
const vnIronRolls = new Uint8Array(4);
const vnPowderRolls = new Uint8Array(4);
const vnCrystalRolls = new Uint8Array(4);
const vnNeededResRolls = new Uint8Array(4);
const vnResArr = new Int8Array(20);
const vnSumResAll = new Int16Array(5);
const vnCrownBestGain = new Float32Array(4);
const vnCrownBestK = new Int8Array(4);
const vnCrownExpLoss = new Float32Array(4);
const vnCrownLossIfLose = new Float32Array(4);
const vnCrownNetSwing = new Float32Array(4);
const vnLootVal = new Float32Array(4);
const vnOutKillLoot = new Float32Array(4);

const vnPairDmgSum = new Float32Array(16);
const vnPairKillRolls = new Uint8Array(16);
const vnPairCraftExtraDmg = new Float32Array(16);
const vnPairCombKillRolls = new Uint8Array(16);
const vnOutDmgSum = new Float32Array(4);
const vnOutKillRolls = new Uint8Array(4);
const vnOutCraftKillRolls = new Uint8Array(4);

const vnDistEq = new Float32Array(4 * 13);
const vnDistGt = new Float32Array(4 * 13);
const vnCrownProb = new Float32Array(4);

const vnSharedPlayerFeats = new Float32Array(4 * PLAYER_DIM);
const vnSharedDmgPot = new Float32Array(4);
const vnSharedWLen = new Uint8Array(4);
const vnSharedShoe = new Uint8Array(4);
const vnSharedRope = new Uint8Array(4);
const vnSharedSumRes = new Uint8Array(4);

const vnInferMultiFeats = new Float32Array(MULTI_RAW_DIM);
const vnInferDuelFeats = new Float32Array(DUEL_RAW_DIM);
const vnInferSlots = new Int8Array(4);
const vnTmpSlotProbs = new Float32Array(4);

// JS fallback scratch
const jsMTrunk = new Float32Array(MULTI_TRUNK_IN);
const jsMH1 = new Float32Array(MULTI_H1), jsMH2 = new Float32Array(MULTI_H2), jsMH3 = new Float32Array(MULTI_H3), jsMLogits = new Float32Array(MULTI_OUT);
const jsDTrunk = new Float32Array(DUEL_TRUNK_IN);
const jsDH1 = new Float32Array(DUEL_H1), jsDH2 = new Float32Array(DUEL_H2), jsDH3 = new Float32Array(DUEL_H3);
const jsPH1 = new Float32Array(POLICY_H1), jsPH2 = new Float32Array(POLICY_H2);

function masksIntersect(a, oa, b, ob) {
  return (
    (a[oa] & b[ob]) | (a[oa + 1] & b[ob + 1]) | (a[oa + 2] & b[ob + 2]) |
    (a[oa + 3] & b[ob + 3]) | (a[oa + 4] & b[ob + 4]) | (a[oa + 5] & b[ob + 5])
  ) !== 0;
}

function canHitCellBit(fromCell, targetCell, rid) {
  return (ATTACKERS_MASK[(rid * CELL_COUNT + targetCell) * MASK_WORDS + (fromCell >>> 5)] & (1 << (fromCell & 31))) !== 0;
}

function fillReachMasks(out, cell, rc, hasShoe) {
  const r2 = rc > 2 ? 2 : rc;
  const base = (cell * 3 + r2) * 10;
  for (let r = 1; r <= 6; r++) {
    const o = (r - 1) * MASK_WORDS;
    const s1 = (base + r) * MASK_WORDS;
    if (!hasShoe) {
      out[o] = STOP_MASK[s1]; out[o + 1] = STOP_MASK[s1 + 1]; out[o + 2] = STOP_MASK[s1 + 2];
      out[o + 3] = STOP_MASK[s1 + 3]; out[o + 4] = STOP_MASK[s1 + 4]; out[o + 5] = STOP_MASK[s1 + 5];
    } else {
      const s2 = (base + r + 3) * MASK_WORDS;
      out[o] = STOP_MASK[s1] | STOP_MASK[s2]; out[o + 1] = STOP_MASK[s1 + 1] | STOP_MASK[s2 + 1];
      out[o + 2] = STOP_MASK[s1 + 2] | STOP_MASK[s2 + 2]; out[o + 3] = STOP_MASK[s1 + 3] | STOP_MASK[s2 + 3];
      out[o + 4] = STOP_MASK[s1 + 4] | STOP_MASK[s2 + 4]; out[o + 5] = STOP_MASK[s1 + 5] | STOP_MASK[s2 + 5];
    }
  }
}

function approxLootValue(p) {
  let v = p.res.squirrel * 0.7 + p.res.wood * 0.75 + p.res.iron * 1.15 + p.res.powder * 1.05 + p.res.crystal * 1.65;
  for (let i = 0; i < p.weapons.length; i++) {
    const w = p.weapons[i];
    if (w === '魔法の杖') v += 4.5;
    else if (w === '銃砲' || w === '爆弾') v += 3.5;
    else if (w === '剣') v += 3.0;
    else if (w === '弓矢' || w === 'ハンマー') v += 1.8;
    else v += 0.6;
  }
  for (let i = 0; i < p.tools.length; i++) v += (p.tools[i] === '靴' ? 2.2 : 1.0);
  return v;
}

function computeSharedStateAnalysis(state, outSlots) {
  const cur = state.current & 3;
  let aliveCount = 0;
  for (let k = 0; k < 4; k++) { const idx = (cur + k) & 3; if (state.players[idx].alive) outSlots[aliveCount++] = idx; }
  let deadPos = aliveCount;
  for (let k = 0; k < 4; k++) { const idx = (cur + k) & 3; if (!state.players[idx].alive) outSlots[deadPos++] = idx; }
  if (aliveCount <= 1) return { aliveCount };

  let totalResAll = 0, minCenterDist = 99, secCenterDist = 99, doneCount = 0, remInThisRound = 0;
  vnSumResAll.fill(0);

  for (let s = 0; s < aliveCount; s++) {
    const pIdx = outSlots[s], p = state.players[pIdx];
    const px = p.pos[0], py = p.pos[1], cell = py * C + px;
    vnPosX[s] = px; vnPosY[s] = py; vnCells[s] = cell; vnHearts[s] = p.heart;

    const dc = CENTER_DIST[cell];
    vnDistCenter[s] = dc;
    if (dc < minCenterDist) { secCenterDist = minCenterDist; minCenterDist = dc; }
    else if (dc < secCenterDist) { secCenterDist = dc; }

    const moved = pIdx < cur ? 1 : 0;
    vnAlreadyMoved[s] = moved;
    if (moved) doneCount++; else remInThisRound++;

    const rSq = p.res.squirrel, rWd = p.res.wood, rIr = p.res.iron, rPw = p.res.powder, rCr = p.res.crystal;
    const ro = s * 5;
    vnResArr[ro] = rSq; vnResArr[ro + 1] = rWd; vnResArr[ro + 2] = rIr; vnResArr[ro + 3] = rPw; vnResArr[ro + 4] = rCr;
    vnSumResAll[0] += rSq; vnSumResAll[1] += rWd; vnSumResAll[2] += rIr; vnSumResAll[3] += rPw; vnSumResAll[4] += rCr;
    const sRes = rSq + rWd + rIr + rPw + rCr;
    vnSharedSumRes[s] = sRes;
    totalResAll += sRes;
    vnLootVal[s] = approxLootValue(p);

    let shoeCnt = 0, ropeCnt = 0;
    for (let i = 0; i < p.tools.length; i++) {
      const t = p.tools[i];
      if (t === '靴') shoeCnt++; else if (t === 'ロープ') ropeCnt++;
    }
    const rc = ropeCnt > 2 ? 2 : ropeCnt;
    vnRopes[s] = rc; vnHasShoe[s] = shoeCnt > 0 ? 1 : 0;
    vnSharedShoe[s] = shoeCnt; vnSharedRope[s] = ropeCnt;
    vnNextCenterDist[s] = shoeCnt > 0
      ? (AVG_NEXT_CENTER_DIST_NO_SHOE[cell * 3 + rc] * 0.5 + AVG_NEXT_CENTER_DIST_SHOE[cell * 3 + rc] * 0.5)
      : AVG_NEXT_CENTER_DIST_NO_SHOE[cell * 3 + rc];

    fillReachMasks(vnReachBuf[s], cell, ropeCnt, shoeCnt > 0);

    let wm = 0;
    for (let i = 0; i < p.weapons.length; i++) {
      const w = p.weapons[i];
      if (w === '剣') wm |= 1;
      else if (w === '棍棒' || w === 'ハンマー') wm |= 2;
      else if (w === '弓矢') wm |= 4;
      else if (w === '魔法の杖') wm |= 8;
      else if (w === '銃砲') wm |= 16;
      else if (w === '爆弾') wm |= 32;
    }
    vnWMask[s] = wm;

    let cm2 = 0, cm1 = 0;
    if (rIr >= 1 && rWd >= 1 && rSq >= 1) cm2 |= 1;
    if (rCr >= 2 && rIr >= 1) cm2 |= 8;
    if (rCr >= 1 && rPw >= 1 && rIr >= 1) cm2 |= 16;
    if (rWd >= 1 || rIr >= 2) cm1 |= 2;
    if (rWd >= 1 && rSq >= 1) cm1 |= 4;
    if (rPw >= 2 && rWd >= 1) cm1 |= 32;
    vnCraftMask2[s] = cm2; vnCraftMask1[s] = cm1;
  }

  let crownLeaderCount = 0;
  for (let s = 0; s < aliveCount; s++) if (vnDistCenter[s] === minCenterDist) crownLeaderCount++;

  const crownRem = (5 - (state.round % 5)) % 5;
  const pliesToCrown = crownRem * aliveCount + remInThisRound;
  let maxCrownPool = vnSumResAll[0];
  for (let k = 1; k < 5; k++) if (vnSumResAll[k] > maxCrownPool) maxCrownPool = vnSumResAll[k];

  if (crownRem === 0) {
    vnDistEq.fill(0);
    for (let s = 0; s < aliveCount; s++) {
      const off = s * 13;
      if (vnAlreadyMoved[s]) {
        const d = vnDistCenter[s] <= 12 ? vnDistCenter[s] : 12;
        vnDistEq[off + d] = 1.0;
      } else {
        const base = (vnCells[s] * 3 + vnRopes[s]) * 10, sh = vnHasShoe[s];
        for (let r = 1; r <= 6; r++) {
          let dNo = MIN_CENTER_DIST_STOP[base + r];
          if (dNo > 12) dNo = vnDistCenter[s] <= 12 ? vnDistCenter[s] : 12;
          if (!sh) vnDistEq[off + dNo] += 1.0 / 6.0;
          else {
            let dSh = MIN_CENTER_DIST_STOP[base + r + 3];
            if (dSh > dNo) dSh = dNo;
            vnDistEq[off + dNo] += 0.5 / 6.0;
            vnDistEq[off + dSh] += 0.5 / 6.0;
          }
        }
      }
      let gt = 0;
      for (let d = 12; d >= 0; d--) { vnDistGt[off + d] = gt; gt += vnDistEq[off + d]; }
    }
    for (let s = 0; s < aliveCount; s++) {
      let winP = 0; const sOff = s * 13;
      for (let d = 0; d <= 12; d++) {
        const pMe = vnDistEq[sOff + d]; if (pMe <= 1e-7) continue;
        let dp0 = 1.0, dp1 = 0, dp2 = 0, dp3 = 0;
        for (let e = 0; e < aliveCount; e++) {
          if (e === s) continue;
          const eOff = e * 13, pBeat = vnDistGt[eOff + d], pTie = vnDistEq[eOff + d];
          const nd0 = dp0 * pBeat, nd1 = dp1 * pBeat + dp0 * pTie, nd2 = dp2 * pBeat + dp1 * pTie, nd3 = dp3 * pBeat + dp2 * pTie;
          dp0 = nd0; dp1 = nd1; dp2 = nd2; dp3 = nd3;
        }
        winP += pMe * (dp0 + dp1 * 0.5 + dp2 * (1.0 / 3.0) + dp3 * 0.25);
      }
      vnCrownProb[s] = winP;
    }
  } else {
    let maxNeg = -1e9;
    for (let s = 0; s < aliveCount; s++) {
      const adjD = vnNextCenterDist[s] - (vnAlreadyMoved[s] ? 0.0 : 0.75);
      const v = -adjD * (crownRem === 1 ? 0.72 : 0.35);
      vnCrownProb[s] = v; if (v > maxNeg) maxNeg = v;
    }
    let eSum = 0;
    for (let s = 0; s < aliveCount; s++) { const e = Math.exp(vnCrownProb[s] - maxNeg); vnCrownProb[s] = e; eSum += e; }
    const inv = eSum > 0 ? 1.0 / eSum : 1.0 / aliveCount;
    for (let s = 0; s < aliveCount; s++) vnCrownProb[s] *= inv;
  }

  for (let s = 0; s < aliveCount; s++) {
    const ro = s * 5;
    let bestGain = 0, bestK = 0;
    for (let k = 0; k < 5; k++) {
      const myAmt = vnResArr[ro + k], otherSum = vnSumResAll[k] - myAmt;
      if (otherSum <= 0) continue;
      const take = (8 - myAmt) < otherSum ? (8 - myAmt) : otherSum;
      const val = (take * 1.1 + otherSum * 0.55) * RES_SW[k];
      if (val > bestGain) { bestGain = val; bestK = k; }
    }
    vnCrownBestGain[s] = bestGain; vnCrownBestK[s] = bestK;
  }
  for (let s = 0; s < aliveCount; s++) {
    const ro = s * 5; let expLoss = 0;
    for (let e = 0; e < aliveCount; e++) {
      if (e === s || vnCrownBestGain[e] <= 0) continue;
      const k = vnCrownBestK[e];
      expLoss += vnCrownProb[e] * vnResArr[ro + k] * RES_SW[k];
    }
    const loseProb = 1.0 - vnCrownProb[s];
    vnCrownExpLoss[s] = expLoss;
    vnCrownLossIfLose[s] = loseProb > 1e-4 ? (expLoss / loseProb) : 0;
    vnCrownNetSwing[s] = vnCrownProb[s] * vnCrownBestGain[s] - expLoss;
  }

  vnPairDmgSum.fill(0); vnPairKillRolls.fill(0); vnPairCraftExtraDmg.fill(0); vnPairCombKillRolls.fill(0);
  vnOutDmgSum.fill(0); vnOutKillRolls.fill(0); vnOutCraftKillRolls.fill(0); vnOutKillLoot.fill(0);
  vnVillageRolls.fill(0); vnForestRolls.fill(0); vnIronRolls.fill(0); vnPowderRolls.fill(0); vnCrystalRolls.fill(0); vnNeededResRolls.fill(0);

  for (let a = 0; a < aliveCount; a++) {
    const wm = vnWMask[a], cm2 = vnCraftMask2[a], cm1 = vnCraftMask1[a], hasCraftW = (cm2 | cm1) !== 0;
    const reachA = vnReachBuf[a];
    const ro = a * 5;
    const rSq = vnResArr[ro], rWd = vnResArr[ro + 1], rIr = vnResArr[ro + 2], rPw = vnResArr[ro + 3], rCr = vnResArr[ro + 4];
    const needForest = (rSq < 1 || rWd < 1);
    const needIron = (rIr < 1);
    const needPowder = (rPw < 1 && rCr >= 1);
    const needCrystal = (rCr < 2);

    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      let bestDmgRoll = 0, canKillRoll = 0, canCombKillRoll = 0, bestKillLootRoll = 0;

      // 村＆各資源マスへの次ターン到達ビット判定（O(1)）
      let reachVBits = 0;
      for (let vi = 0; vi < NUM_VILLAGES; vi++) {
        const vc = VILLAGE_CELLS[vi];
        if ((reachA[rOff + (vc >>> 5)] & (1 << (vc & 31))) !== 0) reachVBits |= (1 << vi);
      }
      if (reachVBits !== 0) vnVillageRolls[a]++;

      const hitF = masksIntersect(reachA, rOff, FOREST_MASK, 0);
      const hitI = masksIntersect(reachA, rOff, IRON_MASK, 0);
      const hitP = masksIntersect(reachA, rOff, POWDER_MASK, 0);
      const hitC = masksIntersect(reachA, rOff, CRYSTAL_MASK, 0);
      if (hitF) vnForestRolls[a]++;
      if (hitI) vnIronRolls[a]++;
      if (hitP) vnPowderRolls[a]++;
      if (hitC) vnCrystalRolls[a]++;
      if ((needCrystal && hitC) || (needIron && hitI) || (needPowder && hitP) || (needForest && hitF)) vnNeededResRolls[a]++;

      if (wm === 0 && (!hasCraftW || reachVBits === 0)) continue;

      for (let t = 0; t < aliveCount; t++) {
        if (t === a) continue;
        const tCell = vnCells[t];
        let dmgVsT = 0;
        if (wm !== 0) {
          if (wm & 25) {
            if ((wm & 1) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (0 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 2;
            else if ((wm & 8) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (3 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 2;
            else if ((wm & 16) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (4 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 2;
          }
          if (dmgVsT === 0 && (wm & 38)) {
            if ((wm & 2) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (1 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 1;
            else if ((wm & 4) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (2 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 1;
            else if ((wm & 32) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (5 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 1;
          }
        }
        let combDmgVsT = dmgVsT;
        if (hasCraftW && reachVBits !== 0 && dmgVsT < 2) {
          for (let vi = 0; vi < NUM_VILLAGES; vi++) {
            if ((reachVBits & (1 << vi)) === 0) continue;
            const vc = VILLAGE_CELLS[vi];
            if (cm2 !== 0 && combDmgVsT < 2) {
              if (((cm2 & 1) && canHitCellBit(vc, tCell, 0)) ||
                  ((cm2 & 8) && canHitCellBit(vc, tCell, 3)) ||
                  ((cm2 & 16) && canHitCellBit(vc, tCell, 4))) { combDmgVsT = 2; break; }
            }
            if (cm1 !== 0 && combDmgVsT === 0) {
              if (((cm1 & 2) && canHitCellBit(vc, tCell, 1)) ||
                  ((cm1 & 4) && canHitCellBit(vc, tCell, 2)) ||
                  ((cm1 & 32) && canHitCellBit(vc, tCell, 5))) combDmgVsT = 1;
            }
          }
        }
        const pi = a * 4 + t;
        if (dmgVsT > 0) {
          vnPairDmgSum[pi] += dmgVsT;
          if (dmgVsT >= vnHearts[t]) {
            vnPairKillRolls[pi]++; canKillRoll = 1;
            if (vnLootVal[t] > bestKillLootRoll) bestKillLootRoll = vnLootVal[t];
          }
          if (dmgVsT > bestDmgRoll) bestDmgRoll = dmgVsT;
        }
        if (combDmgVsT > dmgVsT) vnPairCraftExtraDmg[pi] += (combDmgVsT - dmgVsT);
        if (combDmgVsT > 0 && combDmgVsT >= vnHearts[t]) {
          vnPairCombKillRolls[pi]++; canCombKillRoll = 1;
          if (vnLootVal[t] * 0.85 > bestKillLootRoll) bestKillLootRoll = vnLootVal[t] * 0.85;
        }
      }
      vnOutDmgSum[a] += bestDmgRoll;
      vnOutKillRolls[a] += canKillRoll;
      vnOutCraftKillRolls[a] += canCombKillRoll;
      vnOutKillLoot[a] += bestKillLootRoll;
    }
  }

  vnSharedPlayerFeats.fill(0);
  let maxThreatAny = 0;
  for (let s = 0; s < aliveCount; s++) {
    const p = state.players[outSlots[s]], cell = vnCells[s], base = s * PLAYER_DIM;
    let cClub = 0, cBow = 0, cHammer = 0, cSword = 0, cBomb = 0, cStaff = 0, cGun = 0;
    for (let i = 0; i < p.weapons.length; i++) {
      switch (p.weapons[i]) {
        case '棍棒': cClub++; break; case '弓矢': cBow++; break; case 'ハンマー': cHammer++; break;
        case '剣': cSword++; break; case '爆弾': cBomb++; break; case '魔法の杖': cStaff++; break; case '銃砲': cGun++; break;
      }
    }
    const dmg2Cnt = cSword + cStaff + cGun, dmg1Cnt = cClub + cBow + cHammer + cBomb;
    const dmgPot = dmg2Cnt * 2 + dmg1Cnt;
    vnSharedDmgPot[s] = dmgPot; vnSharedWLen[s] = p.weapons.length;

    const ro = s * 5;
    const rSq = vnResArr[ro], rWd = vnResArr[ro + 1], rIr = vnResArr[ro + 2], rPw = vnResArr[ro + 3], rCr = vnResArr[ro + 4];
    const sumRes = vnSharedSumRes[s];
    const canCraft2 = (rCr >= 2 && rIr >= 1) || (rCr >= 1 && rPw >= 1 && rIr >= 1) || (rIr >= 1 && rWd >= 1 && rSq >= 1);
    const canCraftTool = (rSq >= 1 && p.tools.length < 2) || (rSq >= 2 && vnSharedShoe[s] === 0);

    const missStaff = (rCr < 2 ? 2 - rCr : 0) + (rIr < 1 ? 1 : 0);
    const missGun = (rCr < 1 ? 1 : 0) + (rPw < 1 ? 1 : 0) + (rIr < 1 ? 1 : 0);
    const missSword = (rIr < 1 ? 1 : 0) + (rWd < 1 ? 1 : 0) + (rSq < 1 ? 1 : 0);

    let minEnemyDist = 24, survProb = 1.0, combSurvProb = 1.0, inDmgSum = 0.0;
    let beforeSurvProb = 1.0, beforeInDmg = 0.0;
    for (let e = 0; e < aliveCount; e++) {
      if (e === s) continue;
      const md = Math.abs(vnPosX[s] - vnPosX[e]) + Math.abs(vnPosY[s] - vnPosY[e]);
      if (md < minEnemyDist) minEnemyDist = md;
      const pi = e * 4 + s;
      const kp = vnPairKillRolls[pi] / 6.0;
      const ckp = vnPairCombKillRolls[pi] / 6.0;
      const edmg = vnPairDmgSum[pi] / 6.0;
      survProb *= (1.0 - kp);
      combSurvProb *= (1.0 - ckp);
      inDmgSum += edmg;
      // スロット e < s は、スロット s の次の手番が来る前に行動する敵！
      if (e < s) {
        beforeSurvProb *= (1.0 - ckp);
        beforeInDmg += edmg;
      }
    }
    if (1.0 - combSurvProb > maxThreatAny) maxThreatAny = 1.0 - combSurvProb;

    const dv = DIST_TO_VILLAGE[cell], dcry = DIST_TO_RES.crystal[cell];
    const dir = DIST_TO_RES.iron[cell], dpw = DIST_TO_RES.powder[cell], dwd = DIST_TO_RES.wood[cell];
    const rcCost = DIST_COST_TO_CENTER[cell] < 14 ? DIST_COST_TO_CENTER[cell] : 14;
    const lossExp = Math.max(rCr * 1.85, rIr * 1.35, rPw * 1.25, rWd * 0.92, rSq * 0.90);

    vnSharedPlayerFeats[base + 0] = 1.0;
    vnSharedPlayerFeats[base + 1] = p.heart === 1 ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 2] = p.heart === 2 ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 3] = p.heart >= 3 ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 4] = cClub / 3.0;
    vnSharedPlayerFeats[base + 5] = cBow / 3.0;
    vnSharedPlayerFeats[base + 6] = cHammer / 3.0;
    vnSharedPlayerFeats[base + 7] = cSword / 3.0;
    vnSharedPlayerFeats[base + 8] = cBomb / 3.0;
    vnSharedPlayerFeats[base + 9] = cStaff / 3.0;
    vnSharedPlayerFeats[base + 10] = cGun / 3.0;
    vnSharedPlayerFeats[base + 11] = p.weapons.length / 3.0;
    vnSharedPlayerFeats[base + 12] = dmg2Cnt > 0 ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 13] = vnSharedShoe[s] / 2.0;
    vnSharedPlayerFeats[base + 14] = vnSharedRope[s] / 2.0;
    vnSharedPlayerFeats[base + 15] = rSq / 8.0;
    vnSharedPlayerFeats[base + 16] = rWd / 8.0;
    vnSharedPlayerFeats[base + 17] = rIr / 8.0;
    vnSharedPlayerFeats[base + 18] = rPw / 8.0;
    vnSharedPlayerFeats[base + 19] = rCr / 8.0;
    vnSharedPlayerFeats[base + 20] = canCraft2 ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 21] = Math.min(sumRes, 16) / 16.0;
    vnSharedPlayerFeats[base + 22] = vnDistCenter[s] / 12.0;
    vnSharedPlayerFeats[base + 23] = vnDistCenter[s] === minCenterDist ? (1.0 / crownLeaderCount) : 0.0;
    vnSharedPlayerFeats[base + 24] = (dv < 15 ? dv : 15) / 15.0;
    vnSharedPlayerFeats[base + 25] = MOBILITY_SCORE[cell];
    vnSharedPlayerFeats[base + 26] = (dcry < 15 ? dcry : 15) / 15.0;
    vnSharedPlayerFeats[base + 27] = (minEnemyDist < 16 ? minEnemyDist : 16) / 16.0;
    vnSharedPlayerFeats[base + 28] = vnOutKillRolls[s] / 6.0;
    vnSharedPlayerFeats[base + 29] = (vnOutDmgSum[s] / 6.0) / 2.0;
    vnSharedPlayerFeats[base + 30] = 1.0 - survProb;
    vnSharedPlayerFeats[base + 31] = (inDmgSum < 4.0 ? inDmgSum : 4.0) / 4.0;
    vnSharedPlayerFeats[base + 32] = vnAlreadyMoved[s] ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 33] = rcCost / 14.0;
    vnSharedPlayerFeats[base + 34] = Math.min(vnNextCenterDist[s], 12.0) / 12.0;
    vnSharedPlayerFeats[base + 35] = vnCrownProb[s];
    vnSharedPlayerFeats[base + 36] = Math.min(lossExp, 12.0) / 12.0;
    vnSharedPlayerFeats[base + 37] = 1.0 - missStaff / 3.0;
    vnSharedPlayerFeats[base + 38] = 1.0 - missGun / 3.0;
    vnSharedPlayerFeats[base + 39] = 1.0 - missSword / 3.0;
    vnSharedPlayerFeats[base + 40] = vnVillageRolls[s] / 6.0;
    vnSharedPlayerFeats[base + 41] = vnOutCraftKillRolls[s] / 6.0;
    vnSharedPlayerFeats[base + 42] = 1.0 - combSurvProb;
    vnSharedPlayerFeats[base + 43] = Math.min(vnCrownBestGain[s], 16.0) / 16.0;
    vnSharedPlayerFeats[base + 44] = Math.min(vnCrownLossIfLose[s], 12.0) / 12.0;
    vnSharedPlayerFeats[base + 45] = Math.max(-1.0, Math.min(1.33, vnCrownNetSwing[s] / 12.0));
    // v10 新特徴量 (+14)
    vnSharedPlayerFeats[base + 46] = (dir < 15 ? dir : 15) / 15.0;
    vnSharedPlayerFeats[base + 47] = (dpw < 15 ? dpw : 15) / 15.0;
    vnSharedPlayerFeats[base + 48] = (dwd < 15 ? dwd : 15) / 15.0;
    vnSharedPlayerFeats[base + 49] = vnForestRolls[s] / 6.0;
    vnSharedPlayerFeats[base + 50] = vnIronRolls[s] / 6.0;
    vnSharedPlayerFeats[base + 51] = vnPowderRolls[s] / 6.0;
    vnSharedPlayerFeats[base + 52] = vnCrystalRolls[s] / 6.0;
    vnSharedPlayerFeats[base + 53] = vnNeededResRolls[s] / 6.0;
    vnSharedPlayerFeats[base + 54] = 1.0 - beforeSurvProb;
    vnSharedPlayerFeats[base + 55] = (beforeInDmg < 4.0 ? beforeInDmg : 4.0) / 4.0;
    vnSharedPlayerFeats[base + 56] = Math.min(vnLootVal[s], 20.0) / 20.0;
    vnSharedPlayerFeats[base + 57] = Math.min(vnOutKillLoot[s] / 6.0, 20.0) / 20.0;
    vnSharedPlayerFeats[base + 58] = canCraftTool ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 59] = Math.min(dmgPot, 6.0) / 6.0;
  }

  return { aliveCount, totalResAll, crownRem, pliesToCrown, maxCrownPool, doneCount, crownGap: secCenterDist < 90 ? Math.min(6, secCenterDist - minCenterDist) / 6.0 : 0, maxThreatAny };
}

function extractFeatures(state, outFeats, outSlots) {
  const info = computeSharedStateAnalysis(state, outSlots);
  const aliveCount = info.aliveCount;
  if (aliveCount <= 1) return aliveCount;

  const { totalResAll, crownRem, pliesToCrown, maxCrownPool, doneCount, crownGap, maxThreatAny } = info;

  if (aliveCount === 2) {
    outFeats.fill(0, 0, DUEL_RAW_DIM);
    outFeats[0] = Math.min(state.round, 60) / 60.0;
    outFeats[1] = crownRem === 0 ? 1.0 : 0.0;
    outFeats[2] = crownRem / 4.0;
    outFeats[3] = Math.min(totalResAll, 40) / 40.0;
    outFeats[4] = crownRem === 1 ? 1.0 : 0.0;
    outFeats[5] = Math.min(pliesToCrown, 16) / 16.0;
    outFeats[6] = Math.min(maxCrownPool, 16) / 16.0;
    outFeats[7] = doneCount * 0.5;
    outFeats[8] = Math.min(vnSumResAll[4], 12) / 12.0;
    outFeats[9] = Math.min(vnSumResAll[2], 16) / 16.0;
    outFeats[10] = Math.min(vnSumResAll[3], 12) / 12.0;
    outFeats[11] = crownGap;

    outFeats.set(vnSharedPlayerFeats.subarray(0, 2 * PLAYER_DIM), DUEL_GLOBAL_DIM);

    const b = DUEL_GLOBAL_DIM + 2 * PLAYER_DIM;
    const md = Math.abs(vnPosX[0] - vnPosX[1]) + Math.abs(vnPosY[0] - vnPosY[1]);
    const rc = DIST_COST_FLAT[vnCells[0] * CELL_COUNT + vnCells[1]];
    outFeats[b + 0] = (md < 24 ? md : 24) / 24.0;
    outFeats[b + 1] = (rc < 24 ? rc : 24) / 24.0;
    outFeats[b + 2] = vnPairKillRolls[1] / 6.0;
    outFeats[b + 3] = vnPairDmgSum[1] / 12.0;
    outFeats[b + 4] = vnPairCombKillRolls[1] / 6.0;
    outFeats[b + 5] = vnPairCraftExtraDmg[1] / 12.0;
    outFeats[b + 6] = vnPairKillRolls[4] / 6.0;
    outFeats[b + 7] = vnPairDmgSum[4] / 12.0;
    outFeats[b + 8] = vnPairCombKillRolls[4] / 6.0;
    outFeats[b + 9] = vnPairCraftExtraDmg[4] / 12.0;
    outFeats[b + 10] = (vnHearts[0] - vnHearts[1]) * 0.5;
    outFeats[b + 11] = (vnSharedWLen[0] - vnSharedWLen[1]) / 3.0;
    outFeats[b + 12] = (vnSharedDmgPot[0] - vnSharedDmgPot[1]) / 6.0;
    outFeats[b + 13] = (vnSharedShoe[0] - vnSharedShoe[1]) * 0.5;
    outFeats[b + 14] = (vnSharedRope[0] - vnSharedRope[1]) * 0.5;
    outFeats[b + 15] = (vnSharedSumRes[0] - vnSharedSumRes[1]) / 16.0;
    outFeats[b + 16] = vnCrownProb[0] - vnCrownProb[1];
    outFeats[b + 17] = (vnDistCenter[0] - vnDistCenter[1]) / 12.0;
    outFeats[b + 18] = (vnNextCenterDist[0] - vnNextCenterDist[1]) / 12.0;
    outFeats[b + 19] = Math.max(-1.5, Math.min(1.5, (vnCrownNetSwing[0] - vnCrownNetSwing[1]) / 12.0));
    outFeats[b + 20] = (vnNeededResRolls[0] - vnNeededResRolls[1]) / 6.0;
    outFeats[b + 21] = (vnVillageRolls[0] - vnVillageRolls[1]) / 6.0;
    outFeats[b + 22] = Math.max(-1.5, Math.min(1.5, (vnLootVal[0] - vnLootVal[1]) / 12.0));
    outFeats[b + 23] = (vnPairCombKillRolls[1] - vnPairCombKillRolls[4]) / 6.0;
    return 2;
  }

  outFeats.fill(0, 0, MULTI_RAW_DIM);
  outFeats[0] = 0.0;
  outFeats[1] = aliveCount === 3 ? 1.0 : 0.0;
  outFeats[2] = aliveCount === 4 ? 1.0 : 0.0;
  outFeats[3] = Math.min(state.round, 60) / 60.0;
  outFeats[4] = crownRem === 0 ? 1.0 : 0.0;
  outFeats[5] = crownRem / 4.0;
  outFeats[6] = Math.min(totalResAll, 40) / 40.0;
  outFeats[7] = crownRem === 1 ? 1.0 : 0.0;
  outFeats[8] = Math.min(pliesToCrown, 16) / 16.0;
  outFeats[9] = Math.min(maxCrownPool, 16) / 16.0;
  outFeats[10] = doneCount / aliveCount;
  outFeats[11] = Math.min(vnSumResAll[4], 12) / 12.0;
  outFeats[12] = Math.min(vnSumResAll[2], 16) / 16.0;
  outFeats[13] = Math.min(vnSumResAll[3], 12) / 12.0;
  outFeats[14] = crownGap;
  outFeats[15] = maxThreatAny;

  outFeats.set(vnSharedPlayerFeats.subarray(0, aliveCount * PLAYER_DIM), MULTI_GLOBAL_DIM);

  let pOff = MULTI_GLOBAL_DIM + 4 * PLAYER_DIM;
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      if (i < aliveCount && j < aliveCount) {
        const md = Math.abs(vnPosX[i] - vnPosX[j]) + Math.abs(vnPosY[i] - vnPosY[j]);
        const rc = DIST_COST_FLAT[vnCells[i] * CELL_COUNT + vnCells[j]];
        outFeats[pOff] = (md < 24 ? md : 24) / 24.0;
        outFeats[pOff + 1] = (rc < 24 ? rc : 24) / 24.0;
      }
      pOff += 2;
    }
  }
  for (let a = 0; a < 4; a++) {
    for (let t = 0; t < 4; t++) {
      if (a === t) continue;
      if (a < aliveCount && t < aliveCount) {
        const pi = a * 4 + t;
        outFeats[pOff] = vnPairKillRolls[pi] / 6.0;
        outFeats[pOff + 1] = vnPairDmgSum[pi] / 12.0;
        outFeats[pOff + 2] = vnPairCraftExtraDmg[pi] / 12.0;
      }
      pOff += 3;
    }
  }
  return aliveCount;
}

// =========================================================================
// ネットワーク初期化
// =========================================================================
function makeRandn(seed) {
  const rng = Sim.createRng(seed);
  return () => {
    let u = 0, v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  };
}
function initWeights(rows, cols, randn, scaleMult = 1.0) {
  const arr = new Float32Array(rows * cols);
  const scale = Math.sqrt(2.0 / cols) * scaleMult;
  for (let i = 0; i < arr.length; i++) arr[i] = randn() * scale;
  return arr;
}

function createRandomMultiNet(seed = 20261201) {
  const randn = makeRandn(seed);
  return {
    kind: 'multi_v10',
    playerDim: PLAYER_DIM, encDim: ENC_DIM, trunkIn: MULTI_TRUNK_IN,
    h1Dim: MULTI_H1, h2Dim: MULTI_H2, h3Dim: MULTI_H3, outDim: MULTI_OUT, alpha: LEAKY_ALPHA,
    WEnc: initWeights(ENC_DIM, PLAYER_DIM, randn), bEnc: new Float32Array(ENC_DIM),
    W1: initWeights(MULTI_H1, MULTI_TRUNK_IN, randn), b1: new Float32Array(MULTI_H1),
    W2: initWeights(MULTI_H2, MULTI_H1, randn, 0.7), b2: new Float32Array(MULTI_H2),
    W3: initWeights(MULTI_H3, MULTI_H2, randn), b3: new Float32Array(MULTI_H3),
    W4: initWeights(MULTI_OUT, MULTI_H3, randn, 0.5), b4: new Float32Array(MULTI_OUT)
  };
}

function createRandomDuelNet(seed = 20261202) {
  const randn = makeRandn(seed);
  return {
    kind: 'duel_v10',
    playerDim: PLAYER_DIM, encDim: ENC_DIM, trunkIn: DUEL_TRUNK_IN,
    h1Dim: DUEL_H1, h2Dim: DUEL_H2, h3Dim: DUEL_H3, outDim: DUEL_OUT, alpha: LEAKY_ALPHA,
    WEnc: initWeights(ENC_DIM, PLAYER_DIM, randn), bEnc: new Float32Array(ENC_DIM),
    W1: initWeights(DUEL_H1, DUEL_TRUNK_IN, randn), b1: new Float32Array(DUEL_H1),
    W2: initWeights(DUEL_H2, DUEL_H1, randn, 0.7), b2: new Float32Array(DUEL_H2),
    W3: initWeights(DUEL_H3, DUEL_H2, randn), b3: new Float32Array(DUEL_H3),
    W4: initWeights(DUEL_OUT, DUEL_H3, randn, 0.5), b4: new Float32Array(DUEL_OUT)
  };
}

function createRandomPolicyNet(seed = 20261203) {
  const randn = makeRandn(seed);
  return {
    kind: 'policy_v10',
    inDim: POLICY_IN_DIM, h1Dim: POLICY_H1, h2Dim: POLICY_H2, alpha: LEAKY_ALPHA,
    W1: initWeights(POLICY_H1, POLICY_IN_DIM, randn), b1: new Float32Array(POLICY_H1),
    W2: initWeights(POLICY_H2, POLICY_H1, randn), b2: new Float32Array(POLICY_H2),
    W3: initWeights(1, POLICY_H2, randn, 0.5), b3: new Float32Array(1)
  };
}

// =========================================================================
// 推論エンジン（WASM SIMD 高速パス + 4-way unrolled JS フォールバック）
// =========================================================================
function jsLinear(W, b, x, xOff, y, yOff, outDim, inDim, mode) {
  for (let i = 0; i < outDim; i++) {
    const off = i * inDim;
    let s0 = b[i], s1 = 0, s2 = 0, s3 = 0;
    for (let j = 0; j < inDim; j += 4) {
      s0 += W[off + j] * x[xOff + j];
      s1 += W[off + j + 1] * x[xOff + j + 1];
      s2 += W[off + j + 2] * x[xOff + j + 2];
      s3 += W[off + j + 3] * x[xOff + j + 3];
    }
    let s = s0 + s1 + s2 + s3;
    if (mode !== 2) {
      if (s < 0) s *= LEAKY_ALPHA;
      if (mode === 1) s += x[xOff + i];
    }
    y[yOff + i] = s;
  }
}

function forwardDuelProb(duelNet, rawFeats, rt = null) {
  if (rt) {
    const f32 = rt.f32, lin = rt.linear;
    // Copy player 0 & 1 into sPlayers
    f32.set(rawFeats.subarray(DUEL_GLOBAL_DIM, DUEL_GLOBAL_DIM + 2 * PLAYER_DIM), rt.sPlayers);
    // Global -> sDTrunk[0..11]
    for (let i = 0; i < DUEL_GLOBAL_DIM; i++) f32[rt.sDTrunk + i] = rawFeats[i];
    // Encode P0 -> sDTrunk[12..59], P1 -> sDTrunk[60..107]
    const e0Off = rt.sDTrunk + DUEL_GLOBAL_DIM;
    const e1Off = e0Off + ENC_DIM;
    const edOff = e1Off + ENC_DIM;
    lin(rt.dWEnc, rt.dBEnc, rt.sPlayers * 4, e0Off * 4, ENC_DIM, PLAYER_DIM, LEAKY_ALPHA, 0);
    lin(rt.dWEnc, rt.dBEnc, (rt.sPlayers + PLAYER_DIM) * 4, e1Off * 4, ENC_DIM, PLAYER_DIM, LEAKY_ALPHA, 0);
    for (let i = 0; i < ENC_DIM; i++) f32[edOff + i] = f32[e0Off + i] - f32[e1Off + i];
    // Pair -> sDTrunk[156..179]
    const pSrc = DUEL_GLOBAL_DIM + 2 * PLAYER_DIM, pDst = edOff + ENC_DIM;
    for (let i = 0; i < DUEL_PAIR_DIM; i++) f32[pDst + i] = rawFeats[pSrc + i];

    lin(rt.dW1, rt.dB1, rt.sDTrunk * 4, rt.sDH1 * 4, DUEL_H1, DUEL_TRUNK_IN, LEAKY_ALPHA, 0);
    lin(rt.dW2, rt.dB2, rt.sDH1 * 4, rt.sDH2 * 4, DUEL_H2, DUEL_H1, LEAKY_ALPHA, 1);
    lin(rt.dW3, rt.dB3, rt.sDH2 * 4, rt.sDH3 * 4, DUEL_H3, DUEL_H2, LEAKY_ALPHA, 0);
    lin(rt.dW4, rt.dB4, rt.sDH3 * 4, rt.sDOut * 4, 1, DUEL_H3, LEAKY_ALPHA, 2);
    const z = f32[rt.sDOut];
    return 1.0 / (1.0 + Math.exp(-Math.max(-20, Math.min(20, z))));
  }

  for (let i = 0; i < DUEL_GLOBAL_DIM; i++) jsDTrunk[i] = rawFeats[i];
  const e0Off = DUEL_GLOBAL_DIM, e1Off = e0Off + ENC_DIM, edOff = e1Off + ENC_DIM;
  jsLinear(duelNet.WEnc, duelNet.bEnc, rawFeats, DUEL_GLOBAL_DIM, jsDTrunk, e0Off, ENC_DIM, PLAYER_DIM, 0);
  jsLinear(duelNet.WEnc, duelNet.bEnc, rawFeats, DUEL_GLOBAL_DIM + PLAYER_DIM, jsDTrunk, e1Off, ENC_DIM, PLAYER_DIM, 0);
  for (let i = 0; i < ENC_DIM; i++) jsDTrunk[edOff + i] = jsDTrunk[e0Off + i] - jsDTrunk[e1Off + i];
  const pSrc = DUEL_GLOBAL_DIM + 2 * PLAYER_DIM, pDst = edOff + ENC_DIM;
  for (let i = 0; i < DUEL_PAIR_DIM; i++) jsDTrunk[pDst + i] = rawFeats[pSrc + i];

  jsLinear(duelNet.W1, duelNet.b1, jsDTrunk, 0, jsDH1, 0, DUEL_H1, DUEL_TRUNK_IN, 0);
  jsLinear(duelNet.W2, duelNet.b2, jsDH1, 0, jsDH2, 0, DUEL_H2, DUEL_H1, 1);
  jsLinear(duelNet.W3, duelNet.b3, jsDH2, 0, jsDH3, 0, DUEL_H3, DUEL_H2, 0);
  let z = duelNet.b4[0];
  for (let j = 0; j < DUEL_H3; j++) z += duelNet.W4[j] * jsDH3[j];
  return 1.0 / (1.0 + Math.exp(-Math.max(-20, Math.min(20, z))));
}

function forwardMultiSlotProbs(multiNet, rawFeats, aliveCount, outSlotProbs, rt = null) {
  let logits;
  if (rt) {
    const f32 = rt.f32, lin = rt.linear;
    for (let i = 0; i < MULTI_GLOBAL_DIM; i++) f32[rt.sMTrunk + i] = rawFeats[i];
    f32.set(rawFeats.subarray(MULTI_GLOBAL_DIM, MULTI_GLOBAL_DIM + aliveCount * PLAYER_DIM), rt.sPlayers);
    const encBase = rt.sMTrunk + MULTI_GLOBAL_DIM;
    for (let s = 0; s < aliveCount; s++) {
      lin(rt.mWEnc, rt.mBEnc, (rt.sPlayers + s * PLAYER_DIM) * 4, (encBase + s * ENC_DIM) * 4, ENC_DIM, PLAYER_DIM, LEAKY_ALPHA, 0);
    }
    for (let s = aliveCount; s < 4; s++) {
      f32.fill(0, encBase + s * ENC_DIM, encBase + (s + 1) * ENC_DIM);
    }
    const pSrc = MULTI_GLOBAL_DIM + 4 * PLAYER_DIM, pDst = encBase + 4 * ENC_DIM;
    for (let i = 0; i < MULTI_PAIR_DIM; i++) f32[pDst + i] = rawFeats[pSrc + i];

    lin(rt.mW1, rt.mB1, rt.sMTrunk * 4, rt.sMH1 * 4, MULTI_H1, MULTI_TRUNK_IN, LEAKY_ALPHA, 0);
    lin(rt.mW2, rt.mB2, rt.sMH1 * 4, rt.sMH2 * 4, MULTI_H2, MULTI_H1, LEAKY_ALPHA, 1);
    lin(rt.mW3, rt.mB3, rt.sMH2 * 4, rt.sMH3 * 4, MULTI_H3, MULTI_H2, LEAKY_ALPHA, 0);
    lin(rt.mW4, rt.mB4, rt.sMH3 * 4, rt.sMOut * 4, aliveCount, MULTI_H3, LEAKY_ALPHA, 2);
    logits = f32;
    const oBase = rt.sMOut;
    let maxZ = -1e30;
    for (let i = 0; i < aliveCount; i++) if (logits[oBase + i] > maxZ) maxZ = logits[oBase + i];
    let eSum = 0;
    for (let i = 0; i < aliveCount; i++) { const e = Math.exp(logits[oBase + i] - maxZ); outSlotProbs[i] = e; eSum += e; }
    const inv = eSum > 0 ? 1.0 / eSum : 1.0 / aliveCount;
    for (let i = 0; i < aliveCount; i++) outSlotProbs[i] *= inv;
    for (let i = aliveCount; i < 4; i++) outSlotProbs[i] = 0.0;
    return;
  }

  for (let i = 0; i < MULTI_GLOBAL_DIM; i++) jsMTrunk[i] = rawFeats[i];
  const encBase = MULTI_GLOBAL_DIM;
  for (let s = 0; s < aliveCount; s++) {
    jsLinear(multiNet.WEnc, multiNet.bEnc, rawFeats, MULTI_GLOBAL_DIM + s * PLAYER_DIM, jsMTrunk, encBase + s * ENC_DIM, ENC_DIM, PLAYER_DIM, 0);
  }
  for (let s = aliveCount; s < 4; s++) jsMTrunk.fill(0, encBase + s * ENC_DIM, encBase + (s + 1) * ENC_DIM);
  const pSrc = MULTI_GLOBAL_DIM + 4 * PLAYER_DIM, pDst = encBase + 4 * ENC_DIM;
  for (let i = 0; i < MULTI_PAIR_DIM; i++) jsMTrunk[pDst + i] = rawFeats[pSrc + i];

  jsLinear(multiNet.W1, multiNet.b1, jsMTrunk, 0, jsMH1, 0, MULTI_H1, MULTI_TRUNK_IN, 0);
  jsLinear(multiNet.W2, multiNet.b2, jsMH1, 0, jsMH2, 0, MULTI_H2, MULTI_H1, 1);
  jsLinear(multiNet.W3, multiNet.b3, jsMH2, 0, jsMH3, 0, MULTI_H3, MULTI_H2, 0);
  jsLinear(multiNet.W4, multiNet.b4, jsMH3, 0, jsMLogits, 0, aliveCount, MULTI_H3, 2);
  let maxZ = -1e30;
  for (let i = 0; i < aliveCount; i++) if (jsMLogits[i] > maxZ) maxZ = jsMLogits[i];
  let eSum = 0;
  for (let i = 0; i < aliveCount; i++) { const e = Math.exp(jsMLogits[i] - maxZ); outSlotProbs[i] = e; eSum += e; }
  const inv = eSum > 0 ? 1.0 / eSum : 1.0 / aliveCount;
  for (let i = 0; i < aliveCount; i++) outSlotProbs[i] *= inv;
  for (let i = aliveCount; i < 4; i++) outSlotProbs[i] = 0.0;
}

function predictWinProbs(bundle, state, outProbs = null) {
  const probs = outProbs || new Float32Array(4);
  probs[0] = 0; probs[1] = 0; probs[2] = 0; probs[3] = 0;
  if (state.winner !== null && state.winner !== undefined) { probs[state.winner] = 1.0; return probs; }
  let acQuick = 0, lastIdx = -1;
  for (let i = 0; i < 4; i++) if (state.players[i].alive) { acQuick++; lastIdx = i; }
  if (acQuick === 0) return probs;
  if (acQuick === 1) { probs[lastIdx] = 1.0; return probs; }

  const rt = attachRuntime(bundle);
  if (acQuick === 2) {
    extractFeatures(state, vnInferDuelFeats, vnInferSlots);
    const p0 = forwardDuelProb(bundle.duel, vnInferDuelFeats, rt);
    probs[vnInferSlots[0]] = p0;
    probs[vnInferSlots[1]] = 1.0 - p0;
    return probs;
  }
  extractFeatures(state, vnInferMultiFeats, vnInferSlots);
  forwardMultiSlotProbs(bundle.multi, vnInferMultiFeats, acQuick, vnTmpSlotProbs, rt);
  for (let s = 0; s < acQuick; s++) probs[vnInferSlots[s]] = vnTmpSlotProbs[s];
  return probs;
}

// =========================================================================
// PolicyNet v10 (44 -> 64 -> 32 -> 1)
// =========================================================================
function forwardPolicyLogit(policyNet, feats, featOff = 0, rt = null) {
  if (rt && rt.pW1) {
    const f32 = rt.f32, lin = rt.linear;
    for (let j = 0; j < POLICY_IN_DIM; j++) f32[rt.sPIn + j] = feats[featOff + j];
    lin(rt.pW1, rt.pB1, rt.sPIn * 4, rt.sPH1 * 4, POLICY_H1, POLICY_IN_DIM, LEAKY_ALPHA, 0);
    lin(rt.pW2, rt.pB2, rt.sPH1 * 4, rt.sPH2 * 4, POLICY_H2, POLICY_H1, LEAKY_ALPHA, 0);
    lin(rt.pW3, rt.pB3, rt.sPH2 * 4, rt.sPOut * 4, 1, POLICY_H2, LEAKY_ALPHA, 2);
    return f32[rt.sPOut];
  }
  jsLinear(policyNet.W1, policyNet.b1, feats, featOff, jsPH1, 0, POLICY_H1, POLICY_IN_DIM, 0);
  jsLinear(policyNet.W2, policyNet.b2, jsPH1, 0, jsPH2, 0, POLICY_H2, POLICY_H1, 0);
  let z = policyNet.b3[0];
  for (let j = 0; j < POLICY_H2; j++) z += policyNet.W3[j] * jsPH2[j];
  return z;
}

function extractActionFeatures(plans, state, playerIndex, outFlat) {
  const M = plans.length;
  if (M === 0) return;
  let topScore = -1e18, secScore = -1e18, topIdx = 0, minThreat = 1e18;
  for (let i = 0; i < M; i++) {
    const sc = plans[i].score;
    if (sc > topScore) { secScore = topScore; topScore = sc; topIdx = i; }
    else if (sc > secScore) { secScore = sc; }
    const th = plans[i].threat || 0;
    if (th < minThreat) minThreat = th;
  }
  if (secScore < -1e17) secScore = topScore;

  const me = state.players[playerIndex];
  const startCell = me.pos[1] * C + me.pos[0];
  const startDC = CENTER_DIST[startCell];
  const startDV = DIST_TO_VILLAGE[startCell] < 15 ? DIST_TO_VILLAGE[startCell] : 15;
  const rSq = me.res.squirrel, rWd = me.res.wood, rIr = me.res.iron, rPw = me.res.powder, rCr = me.res.crystal;
  const needCr = rCr < 2, needIr = rIr < 1, needPw = (rPw < 1 && rCr >= 1), needFo = (rSq < 1 || rWd < 1);
  let needResKey = 'crystal';
  if (rCr >= 2 && rIr < 1) needResKey = 'iron';
  else if (rCr >= 1 && rIr >= 1 && rPw < 1) needResKey = 'powder';
  else if (rIr >= 1 && (rWd < 1 || rSq < 1)) needResKey = 'wood';
  const startDN = DIST_TO_RES[needResKey][startCell] < 15 ? DIST_TO_RES[needResKey][startCell] : 15;

  let aliveCount = 0;
  const ex = [], ey = [];
  for (let i = 0; i < 4; i++) {
    const q = state.players[i]; if (!q.alive) continue;
    aliveCount++;
    if (i !== playerIndex) { ex.push(q.pos[0]); ey.push(q.pos[1]); }
  }
  const nE = ex.length;
  const crownRem = (5 - (state.round % 5)) % 5;
  const isCrownSoon = crownRem <= 1 ? 1.0 : 0.0;
  const isDuel = aliveCount === 2 ? 1.0 : 0.0;
  const meHp1 = me.heart === 1 ? 1.0 : 0.0;
  const meWLen = me.weapons.length / 3.0;
  const meResSum = Math.min(16, rSq + rWd + rIr + rPw + rCr) / 16.0;
  const myHas2 = me.weapons.some(wn => wn === '剣' || wn === '魔法の杖' || wn === '銃砲') ? 1.0 : 0.0;
  const canCraft2 = ((rCr >= 2 && rIr >= 1) || (rCr >= 1 && rPw >= 1 && rIr >= 1) || (rIr >= 1 && rWd >= 1 && rSq >= 1)) ? 1.0 : 0.0;
  const roundNorm = Math.min(state.round, 60) / 60.0;

  for (let i = 0; i < M; i++) {
    const pl = plans[i];
    const o = i * POLICY_IN_DIM;
    const cell = pl.cell !== undefined ? pl.cell : (pl.y * C + pl.x);
    const tid = CELL_TYPE_ID[cell];
    const mRes = tid === 3 ? MOUNTAIN_RES_IDX[cell] : -1;
    const th = pl.threat || 0;
    const atk = pl.attack;
    let atkDmg = 0, atkLeavesOne = 0, killLoot = 0;
    if (atk) {
      const wn = atk.weapon;
      atkDmg = (wn === '剣' || wn === '魔法の杖' || wn === '銃砲') ? 2 : 1;
      const tP = atk.targetIndex >= 0 ? state.players[atk.targetIndex] : null;
      if (tP) {
        if (atk.killedMask) killLoot = Math.min(20.0, approxLootValue(tP)) / 20.0;
        else if (tP.heart - atkDmg === 1) atkLeavesOne = 1.0;
      }
    }
    let minED = 16;
    for (let e = 0; e < nE; e++) { const d = Math.abs(pl.x - ex[e]) + Math.abs(pl.y - ey[e]); if (d < minED) minED = d; }

    let crafted2 = 0, craftedTool = 0;
    if (pl.craft && pl.craft.length) {
      for (let ci = 0; ci < pl.craft.length; ci++) {
        const cn = pl.craft[ci];
        if (cn === '魔法の杖' || cn === '剣' || cn === '銃砲') crafted2 = 1.0;
        else if (cn === '靴' || cn === 'ロープ') craftedTool = 1.0;
      }
    }
    const helpsHigh = (tid === 2 && needFo) || (mRes === 4 && needCr) || (mRes === 2 && needIr) || (mRes === 3 && needPw) ? 1.0 : 0.0;
    const destDV = DIST_TO_VILLAGE[cell] < 15 ? DIST_TO_VILLAGE[cell] : 15;
    const destDN = DIST_TO_RES[needResKey][cell] < 15 ? DIST_TO_RES[needResKey][cell] : 15;
    const marginRef = (i === topIdx) ? secScore : topScore;

    outFlat[o + 0] = Math.max(-2.0, (pl.score - topScore) / 20.0);
    outFlat[o + 1] = i === topIdx ? 1.0 : 0.0;
    outFlat[o + 2] = Math.max(-1.0, Math.min(1.0, (pl.score - marginRef) / 10.0));
    outFlat[o + 3] = Math.min(th, 30.0) / 15.0;
    outFlat[o + 4] = Math.min(th - minThreat, 30.0) / 15.0;
    outFlat[o + 5] = atk ? 1.0 : 0.0;
    outFlat[o + 6] = (atk && atk.killedMask) ? 1.0 : 0.0;
    outFlat[o + 7] = atkDmg * 0.5;
    outFlat[o + 8] = atk ? Math.max(-1.0, Math.min(3.0, atk.score / 20.0)) : 0.0;
    outFlat[o + 9] = (atk && atk.knockEnemyIdx >= 0) ? 1.0 : 0.0;
    outFlat[o + 10] = atkLeavesOne;
    outFlat[o + 11] = tid === 4 ? 1.0 : 0.0;
    outFlat[o + 12] = (pl._crafted && pl._crafted.netScore) ? Math.min(2.0, pl._crafted.netScore / 15.0) : 0.0;
    outFlat[o + 13] = (pl.craft ? pl.craft.length : 0) / 3.0;
    outFlat[o + 14] = tid === 2 ? 1.0 : 0.0;
    outFlat[o + 15] = tid === 3 ? 1.0 : 0.0;
    outFlat[o + 16] = pl.crownWinProb || 0.0;
    outFlat[o + 17] = Math.min(2.5, (pl.crownScore || 0) / 15.0);
    outFlat[o + 18] = pl.shoeUses !== undefined ? pl.shoeUses : (pl.shoe ? 1.0 : 0.0);
    outFlat[o + 19] = (pl.ropeUses !== undefined ? pl.ropeUses : (pl.rope ? 1.0 : 0.0)) * 0.5;
    outFlat[o + 20] = CENTER_DIST[cell] / 12.0;
    outFlat[o + 21] = minED / 16.0;
    outFlat[o + 22] = isDuel;
    outFlat[o + 23] = isCrownSoon;
    outFlat[o + 24] = meHp1;
    outFlat[o + 25] = meWLen;
    outFlat[o + 26] = pl._isVariant ? 1.0 : 0.0;
    outFlat[o + 27] = meResSum;
    // v10 追加行動特徴 (+16)
    outFlat[o + 28] = mRes === 4 ? 1.0 : 0.0;
    outFlat[o + 29] = mRes === 2 ? 1.0 : 0.0;
    outFlat[o + 30] = mRes === 3 ? 1.0 : 0.0;
    outFlat[o + 31] = helpsHigh;
    outFlat[o + 32] = Math.max(-1.0, Math.min(1.0, (startDC - CENTER_DIST[cell]) / 6.0));
    outFlat[o + 33] = Math.max(-1.0, Math.min(1.0, (startDV - destDV) / 6.0));
    outFlat[o + 34] = Math.max(-1.0, Math.min(1.0, (startDN - destDN) / 6.0));
    outFlat[o + 35] = crafted2;
    outFlat[o + 36] = craftedTool;
    outFlat[o + 37] = (!atk && pl._isVariant) ? 1.0 : 0.0;
    outFlat[o + 38] = killLoot;
    outFlat[o + 39] = Math.min(1.0, th / 25.0);
    outFlat[o + 40] = MOBILITY_SCORE[cell];
    outFlat[o + 41] = myHas2;
    outFlat[o + 42] = canCraft2;
    outFlat[o + 43] = roundNorm;
  }
}

const vnTmpActFeats = new Float32Array(64 * POLICY_IN_DIM);
function scorePlansWithPolicyNet(bundleOrPol, plans, state, playerIndex, outLogits) {
  const pol = bundleOrPol && bundleOrPol.policy ? bundleOrPol.policy : bundleOrPol;
  const rt = bundleOrPol && bundleOrPol.policy ? attachRuntime(bundleOrPol) : null;
  const M = plans.length;
  if (M === 0 || !pol) return;
  const buf = M <= 64 ? vnTmpActFeats : new Float32Array(M * POLICY_IN_DIM);
  extractActionFeatures(plans, state, playerIndex, buf);
  for (let i = 0; i < M; i++) outLogits[i] = forwardPolicyLogit(pol, buf, i * POLICY_IN_DIM, rt);
}

// =========================================================================
// Int16 量子化パッキング
// =========================================================================
function packTensorsInt16(weightArrs, biasArrs) {
  let bytes = 0;
  for (let i = 0; i < weightArrs.length; i++) bytes += 4 + weightArrs[i].length * 2;
  for (let i = 0; i < biasArrs.length; i++) bytes += biasArrs[i].length * 4;
  const buf = Buffer.allocUnsafe(bytes);
  let off = 0;
  for (let i = 0; i < weightArrs.length; i++) {
    const w = weightArrs[i];
    let maxAbs = 0;
    for (let j = 0; j < w.length; j++) { const a = Math.abs(w[j]); if (a > maxAbs) maxAbs = a; }
    const scale = maxAbs > 1e-12 ? maxAbs / 32767.0 : 1.0, inv = 1.0 / scale;
    buf.writeFloatLE(scale, off); off += 4;
    for (let j = 0; j < w.length; j++) {
      let q = Math.round(w[j] * inv);
      if (q > 32767) q = 32767; else if (q < -32767) q = -32767;
      buf.writeInt16LE(q, off); off += 2;
    }
  }
  for (let i = 0; i < biasArrs.length; i++) {
    const b = biasArrs[i];
    for (let j = 0; j < b.length; j++) { buf.writeFloatLE(b[j], off); off += 4; }
  }
  return buf.toString('base64');
}

function unpackTensorsInt16(b64, weightLens, biasLens) {
  const buf = Buffer.from(b64, 'base64');
  let off = 0;
  const weights = [];
  for (let i = 0; i < weightLens.length; i++) {
    const len = weightLens[i], scale = buf.readFloatLE(off); off += 4;
    const arr = new Float32Array(len);
    for (let j = 0; j < len; j++) { arr[j] = buf.readInt16LE(off) * scale; off += 2; }
    weights.push(arr);
  }
  const biases = [];
  for (let i = 0; i < biasLens.length; i++) {
    const len = biasLens[i], arr = new Float32Array(len);
    for (let j = 0; j < len; j++) { arr[j] = buf.readFloatLE(off); off += 4; }
    biases.push(arr);
  }
  return { weights, biases };
}

function packBundleInt16(bundle) {
  const d = bundle.duel, m = bundle.multi, p = bundle.policy;
  return {
    duelB64: packTensorsInt16([d.WEnc, d.W1, d.W2, d.W3, d.W4], [d.bEnc, d.b1, d.b2, d.b3, d.b4]),
    multiB64: packTensorsInt16([m.WEnc, m.W1, m.W2, m.W3, m.W4], [m.bEnc, m.b1, m.b2, m.b3, m.b4]),
    policyB64: p ? packTensorsInt16([p.W1, p.W2, p.W3], [p.b1, p.b2, p.b3]) : null
  };
}

function unpackBundleInt16(packed) {
  const d = unpackTensorsInt16(
    packed.duelB64,
    [ENC_DIM * PLAYER_DIM, DUEL_H1 * DUEL_TRUNK_IN, DUEL_H2 * DUEL_H1, DUEL_H3 * DUEL_H2, DUEL_OUT * DUEL_H3],
    [ENC_DIM, DUEL_H1, DUEL_H2, DUEL_H3, DUEL_OUT]
  );
  const m = unpackTensorsInt16(
    packed.multiB64,
    [ENC_DIM * PLAYER_DIM, MULTI_H1 * MULTI_TRUNK_IN, MULTI_H2 * MULTI_H1, MULTI_H3 * MULTI_H2, MULTI_OUT * MULTI_H3],
    [ENC_DIM, MULTI_H1, MULTI_H2, MULTI_H3, MULTI_OUT]
  );
  let policy = null;
  if (packed.policyB64) {
    const p = unpackTensorsInt16(packed.policyB64, [POLICY_H1 * POLICY_IN_DIM, POLICY_H2 * POLICY_H1, POLICY_H2], [POLICY_H1, POLICY_H2, 1]);
    policy = {
      kind: 'policy_v10', inDim: POLICY_IN_DIM, h1Dim: POLICY_H1, h2Dim: POLICY_H2, alpha: LEAKY_ALPHA,
      W1: p.weights[0], W2: p.weights[1], W3: p.weights[2],
      b1: p.biases[0], b2: p.biases[1], b3: p.biases[2]
    };
  }
  const bundle = {
    version: 'v10.0',
    duel: {
      kind: 'duel_v10', playerDim: PLAYER_DIM, encDim: ENC_DIM, trunkIn: DUEL_TRUNK_IN,
      h1Dim: DUEL_H1, h2Dim: DUEL_H2, h3Dim: DUEL_H3, outDim: DUEL_OUT, alpha: LEAKY_ALPHA,
      WEnc: d.weights[0], W1: d.weights[1], W2: d.weights[2], W3: d.weights[3], W4: d.weights[4],
      bEnc: d.biases[0], b1: d.biases[1], b2: d.biases[2], b3: d.biases[3], b4: d.biases[4]
    },
    multi: {
      kind: 'multi_v10', playerDim: PLAYER_DIM, encDim: ENC_DIM, trunkIn: MULTI_TRUNK_IN,
      h1Dim: MULTI_H1, h2Dim: MULTI_H2, h3Dim: MULTI_H3, outDim: MULTI_OUT, alpha: LEAKY_ALPHA,
      WEnc: m.weights[0], W1: m.weights[1], W2: m.weights[2], W3: m.weights[3], W4: m.weights[4],
      bEnc: m.biases[0], b1: m.biases[1], b2: m.biases[2], b3: m.biases[3], b4: m.biases[4]
    },
    policy
  };
  attachRuntime(bundle);
  return bundle;
}

function saveBundleJson(filePath, bundle, meta = {}) {
  const packed = packBundleInt16(bundle);
  const payload = {
    version: 'v10.0',
    quantization: 'int16_per_tensor',
    arch: {
      playerDim: PLAYER_DIM, encDim: ENC_DIM,
      duel: { rawDim: DUEL_RAW_DIM, trunkIn: DUEL_TRUNK_IN, h1: DUEL_H1, h2: DUEL_H2, h3: DUEL_H3, out: DUEL_OUT, residual: true },
      multi: { rawDim: MULTI_RAW_DIM, trunkIn: MULTI_TRUNK_IN, h1: MULTI_H1, h2: MULTI_H2, h3: MULTI_H3, out: MULTI_OUT, residual: true },
      policy: bundle.policy ? { inDim: POLICY_IN_DIM, h1: POLICY_H1, h2: POLICY_H2, out: 1 } : null,
      alpha: LEAKY_ALPHA
    },
    meta,
    ...packed
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
}

function loadBundleJson(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const bundle = unpackBundleInt16(raw);
  bundle.meta = raw.meta || {};
  return bundle;
}

// =========================================================================
// ブラウザ版スタンドアロンコード生成 (WASM SIMD 埋め込み + JSフォールバック)
// =========================================================================
function getBrowserValueNetCode(bundle) {
  const packed = packBundleInt16(bundle);
  const wasmB64 = Buffer.from(WASM_SIMD_BYTES).toString('base64');
  return `
// === v10.0 Slot-Shared Residual ValueNet + PolicyNet + WASM SIMD(f32x4) ===
const VN10_P_DIM = ${PLAYER_DIM}, VN10_ENC = ${ENC_DIM}, VN10_ALPHA = ${LEAKY_ALPHA};
const VN10_MG = ${MULTI_GLOBAL_DIM}, VN10_MP = ${MULTI_PAIR_DIM}, VN10_MT_IN = ${MULTI_TRUNK_IN}, VN10_MRAW = ${MULTI_RAW_DIM};
const VN10_MH1 = ${MULTI_H1}, VN10_MH2 = ${MULTI_H2}, VN10_MH3 = ${MULTI_H3}, VN10_MOUT = ${MULTI_OUT};
const VN10_DG = ${DUEL_GLOBAL_DIM}, VN10_DP = ${DUEL_PAIR_DIM}, VN10_DT_IN = ${DUEL_TRUNK_IN}, VN10_DRAW = ${DUEL_RAW_DIM};
const VN10_DH1 = ${DUEL_H1}, VN10_DH2 = ${DUEL_H2}, VN10_DH3 = ${DUEL_H3};
const VN10_PIN = ${POLICY_IN_DIM}, VN10_PH1 = ${POLICY_H1}, VN10_PH2 = ${POLICY_H2};

function vn10B64ToBytes(b64) {
  const bin = atob(b64), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function vn10UnpackInt16(b64, wLens, bLens) {
  const bytes = vn10B64ToBytes(b64), dv = new DataView(bytes.buffer);
  let off = 0; const weights = [], biases = [];
  for (let i = 0; i < wLens.length; i++) {
    const len = wLens[i], sc = dv.getFloat32(off, true); off += 4;
    const arr = new Float32Array(len);
    for (let j = 0; j < len; j++) { arr[j] = dv.getInt16(off, true) * sc; off += 2; }
    weights.push(arr);
  }
  for (let i = 0; i < bLens.length; i++) {
    const len = bLens[i], arr = new Float32Array(len);
    for (let j = 0; j < len; j++) { arr[j] = dv.getFloat32(off, true); off += 4; }
    biases.push(arr);
  }
  return { weights, biases };
}

const VN10_WASM_B64 = "${wasmB64}";
const VN10_DUEL_B64 = "${packed.duelB64}";
const VN10_MULTI_B64 = "${packed.multiB64}";
const VN10_POL_B64 = ${packed.policyB64 ? `"${packed.policyB64}"` : 'null'};

const VN10_BUNDLE = (function() {
  const d = vn10UnpackInt16(VN10_DUEL_B64, [VN10_ENC*VN10_P_DIM, VN10_DH1*VN10_DT_IN, VN10_DH2*VN10_DH1, VN10_DH3*VN10_DH2, VN10_DH3], [VN10_ENC, VN10_DH1, VN10_DH2, VN10_DH3, 1]);
  const m = vn10UnpackInt16(VN10_MULTI_B64, [VN10_ENC*VN10_P_DIM, VN10_MH1*VN10_MT_IN, VN10_MH2*VN10_MH1, VN10_MH3*VN10_MH2, VN10_MOUT*VN10_MH3], [VN10_ENC, VN10_MH1, VN10_MH2, VN10_MH3, VN10_MOUT]);
  let policy = null;
  if (VN10_POL_B64) {
    const p = vn10UnpackInt16(VN10_POL_B64, [VN10_PH1*VN10_PIN, VN10_PH2*VN10_PH1, VN10_PH2], [VN10_PH1, VN10_PH2, 1]);
    policy = { W1: p.weights[0], W2: p.weights[1], W3: p.weights[2], b1: p.biases[0], b2: p.biases[1], b3: p.biases[2] };
  }
  const bundle = {
    duel: { WEnc: d.weights[0], W1: d.weights[1], W2: d.weights[2], W3: d.weights[3], W4: d.weights[4], bEnc: d.biases[0], b1: d.biases[1], b2: d.biases[2], b3: d.biases[3], b4: d.biases[4] },
    multi: { WEnc: m.weights[0], W1: m.weights[1], W2: m.weights[2], W3: m.weights[3], W4: m.weights[4], bEnc: m.biases[0], b1: m.biases[1], b2: m.biases[2], b3: m.biases[3], b4: m.biases[4] },
    policy, rt: null
  };
  try {
    const wb = vn10B64ToBytes(VN10_WASM_B64);
    if (typeof WebAssembly === 'object' && WebAssembly.validate(wb)) {
      const inst = new WebAssembly.Instance(new WebAssembly.Module(wb));
      const f32 = new Float32Array(inst.exports.mem.buffer), linear = inst.exports.linear;
      let ptr = 0;
      const alloc = n => { const p = ptr; ptr += ((n + 3) & ~3); return p; };
      const put = arr => { const p = alloc(arr.length); f32.set(arr, p); return p; };
      const bm = bundle.multi, bd = bundle.duel, bp = bundle.policy;
      bundle.rt = {
        f32, linear,
        mWEnc: put(bm.WEnc)*4, mBEnc: put(bm.bEnc)*4, mW1: put(bm.W1)*4, mB1: put(bm.b1)*4, mW2: put(bm.W2)*4, mB2: put(bm.b2)*4, mW3: put(bm.W3)*4, mB3: put(bm.b3)*4, mW4: put(bm.W4)*4, mB4: put(bm.b4)*4,
        dWEnc: put(bd.WEnc)*4, dBEnc: put(bd.bEnc)*4, dW1: put(bd.W1)*4, dB1: put(bd.b1)*4, dW2: put(bd.W2)*4, dB2: put(bd.b2)*4, dW3: put(bd.W3)*4, dB3: put(bd.b3)*4, dW4: put(bd.W4)*4, dB4: put(bd.b4)*4,
        pW1: bp ? put(bp.W1)*4 : 0, pB1: bp ? put(bp.b1)*4 : 0, pW2: bp ? put(bp.W2)*4 : 0, pB2: bp ? put(bp.b2)*4 : 0, pW3: bp ? put(bp.W3)*4 : 0, pB3: bp ? put(bp.b3)*4 : 0,
        sPlayers: alloc(4*VN10_P_DIM), sMTrunk: alloc(VN10_MT_IN), sMH1: alloc(VN10_MH1), sMH2: alloc(VN10_MH2), sMH3: alloc(VN10_MH3), sMOut: alloc(VN10_MOUT),
        sDTrunk: alloc(VN10_DT_IN), sDH1: alloc(VN10_DH1), sDH2: alloc(VN10_DH2), sDH3: alloc(VN10_DH3), sDOut: alloc(4),
        sPIn: alloc(VN10_PIN), sPH1: alloc(VN10_PH1), sPH2: alloc(VN10_PH2), sPOut: alloc(4)
      };
    }
  } catch (_) {}
  return bundle;
})();

const VN10_FOREST_MASK = new Uint32Array(MASK_WORDS);
const VN10_IRON_MASK = new Uint32Array(MASK_WORDS);
const VN10_POWDER_MASK = new Uint32Array(MASK_WORDS);
const VN10_CRYSTAL_MASK = new Uint32Array(MASK_WORDS);
const VN10_VILLAGES = [];
const VN10_CELL_TID = new Uint8Array(CELL_COUNT);
const VN10_MTN_RIDX = new Int8Array(CELL_COUNT).fill(-1);
const VN10_RES_IDX = { squirrel: 0, wood: 1, iron: 2, powder: 3, crystal: 4 };
for (let c = 0; c < CELL_COUNT; c++) {
  const x = c % C, y = (c / C) | 0, t = cellType(x, y), w = c >>> 5, b = 1 << (c & 31);
  if (t === 'water') VN10_CELL_TID[c] = 1;
  else if (t === 'forest') { VN10_CELL_TID[c] = 2; VN10_FOREST_MASK[w] |= b; }
  else if (t === 'mountain') {
    VN10_CELL_TID[c] = 3; const mk = mountainResource(x, y); VN10_MTN_RIDX[c] = VN10_RES_IDX[mk];
    if (mk === 'iron') VN10_IRON_MASK[w] |= b; else if (mk === 'powder') VN10_POWDER_MASK[w] |= b; else if (mk === 'crystal') VN10_CRYSTAL_MASK[w] |= b;
  } else if (t === 'village') { VN10_CELL_TID[c] = 4; VN10_VILLAGES.push(c); }
  else if (t === 'crown') VN10_CELL_TID[c] = 5;
}
const VN10_DIST_FLAT = new Uint8Array(CELL_COUNT * CELL_COUNT).fill(255);
(function() {
  for (let s = 0; s < CELL_COUNT; s++) {
    if (VN10_CELL_TID[s] === 1) continue;
    const base = s * CELL_COUNT; VN10_DIST_FLAT[base + s] = 0;
    const buckets = Array.from({ length: 64 }, () => []); buckets[0].push(s);
    for (let d = 0; d < 64; d++) {
      const list = buckets[d];
      for (let i = 0; i < list.length; i++) {
        const u = list[i]; if (VN10_DIST_FLAT[base + u] < d) continue;
        const adj = ADJ_NORMAL[u];
        for (let j = 0; j < adj.length; j++) { const nd = d + adj[j].cost, v = adj[j].to; if (nd < VN10_DIST_FLAT[base + v] && nd < 64) { VN10_DIST_FLAT[base + v] = nd; buckets[nd].push(v); } }
      }
    }
  }
})();

const VN10_RES_SW = new Float32Array([0.90, 0.92, 1.35, 1.25, 1.85]);
const vnReachBuf = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const vnCells = new Int16Array(4), vnPosX = new Int8Array(4), vnPosY = new Int8Array(4), vnHearts = new Int8Array(4);
const vnWMask = new Uint8Array(4), vnCraftMask2 = new Uint8Array(4), vnCraftMask1 = new Uint8Array(4), vnDistCenter = new Int8Array(4);
const vnRopes = new Uint8Array(4), vnHasShoe = new Uint8Array(4), vnAlreadyMoved = new Uint8Array(4), vnNextCenterDist = new Float32Array(4);
const vnVillageRolls = new Uint8Array(4), vnForestRolls = new Uint8Array(4), vnIronRolls = new Uint8Array(4), vnPowderRolls = new Uint8Array(4), vnCrystalRolls = new Uint8Array(4), vnNeededResRolls = new Uint8Array(4);
const vnResArr = new Int8Array(20), vnSumResAll = new Int16Array(5);
const vnCrownBestGain = new Float32Array(4), vnCrownBestK = new Int8Array(4), vnCrownExpLoss = new Float32Array(4), vnCrownLossIfLose = new Float32Array(4), vnCrownNetSwing = new Float32Array(4);
const vnLootVal = new Float32Array(4), vnOutKillLoot = new Float32Array(4);
const vnPairDmgSum = new Float32Array(16), vnPairKillRolls = new Uint8Array(16), vnPairCraftExtraDmg = new Float32Array(16), vnPairCombKillRolls = new Uint8Array(16);
const vnOutDmgSum = new Float32Array(4), vnOutKillRolls = new Uint8Array(4), vnOutCraftKillRolls = new Uint8Array(4);
const vnDistEq = new Float32Array(4 * 13), vnDistGt = new Float32Array(4 * 13), vnCrownProb = new Float32Array(4);
const vnSharedPF = new Float32Array(4 * VN10_P_DIM), vnSharedDmgPot = new Float32Array(4), vnSharedWLen = new Uint8Array(4), vnSharedShoe = new Uint8Array(4), vnSharedRope = new Uint8Array(4), vnSharedSumRes = new Uint8Array(4);
const vnMultiFeats = new Float32Array(VN10_MRAW), vnDuelFeats = new Float32Array(VN10_DRAW), vnSlots = new Int8Array(4);
const vnSlotProbs = new Float32Array(4), vnOutProbs = new Float32Array(4);
const jsMTrunk = new Float32Array(VN10_MT_IN), jsMH1 = new Float32Array(VN10_MH1), jsMH2 = new Float32Array(VN10_MH2), jsMH3 = new Float32Array(VN10_MH3), jsMLogits = new Float32Array(VN10_MOUT);
const jsDTrunk = new Float32Array(VN10_DT_IN), jsDH1 = new Float32Array(VN10_DH1), jsDH2 = new Float32Array(VN10_DH2), jsDH3 = new Float32Array(VN10_DH3);
const jsPH1 = new Float32Array(VN10_PH1), jsPH2 = new Float32Array(VN10_PH2);
const vnTmpActFeats = new Float32Array(64 * VN10_PIN);

function vn10CanHitBit(fc, tc, rid) { return (ATTACKERS_MASK[(rid * CELL_COUNT + tc) * MASK_WORDS + (fc >>> 5)] & (1 << (fc & 31))) !== 0; }
function vn10ApproxLoot(p) {
  let v = p.res.squirrel * 0.7 + p.res.wood * 0.75 + p.res.iron * 1.15 + p.res.powder * 1.05 + p.res.crystal * 1.65;
  for (let i = 0; i < p.weapons.length; i++) { const w = p.weapons[i]; v += (w === '魔法の杖' ? 4.5 : (w === '銃砲' || w === '爆弾') ? 3.5 : w === '剣' ? 3.0 : (w === '弓矢' || w === 'ハンマー') ? 1.8 : 0.6); }
  for (let i = 0; i < p.tools.length; i++) v += (p.tools[i] === '靴' ? 2.2 : 1.0);
  return v;
}
function vn10JsLin(W, b, x, xOff, y, yOff, outDim, inDim, mode) {
  for (let i = 0; i < outDim; i++) {
    const off = i * inDim; let s0 = b[i], s1 = 0, s2 = 0, s3 = 0;
    for (let j = 0; j < inDim; j += 4) { s0 += W[off+j]*x[xOff+j]; s1 += W[off+j+1]*x[xOff+j+1]; s2 += W[off+j+2]*x[xOff+j+2]; s3 += W[off+j+3]*x[xOff+j+3]; }
    let s = s0 + s1 + s2 + s3;
    if (mode !== 2) { if (s < 0) s *= VN10_ALPHA; if (mode === 1) s += x[xOff+i]; }
    y[yOff + i] = s;
  }
}

function vn10ExtractFeatures(sim, outFeats, outSlots) {
  const cur = sim.current & 3;
  let aliveCount = 0;
  for (let k = 0; k < 4; k++) { const idx = (cur + k) & 3; if (sim.players[idx].alive) outSlots[aliveCount++] = idx; }
  let dp = aliveCount;
  for (let k = 0; k < 4; k++) { const idx = (cur + k) & 3; if (!sim.players[idx].alive) outSlots[dp++] = idx; }
  if (aliveCount <= 1) return aliveCount;

  let totalResAll = 0, minCD = 99, secCD = 99, doneCount = 0, remThis = 0;
  vnSumResAll.fill(0);
  for (let s = 0; s < aliveCount; s++) {
    const pIdx = outSlots[s], p = sim.players[pIdx], px = p.pos[0], py = p.pos[1], cell = py * C + px;
    vnPosX[s] = px; vnPosY[s] = py; vnCells[s] = cell; vnHearts[s] = p.heart;
    const dc = CENTER_DIST[cell]; vnDistCenter[s] = dc;
    if (dc < minCD) { secCD = minCD; minCD = dc; } else if (dc < secCD) secCD = dc;
    const moved = pIdx < cur ? 1 : 0; vnAlreadyMoved[s] = moved;
    if (moved) doneCount++; else remThis++;
    const rSq = p.res.squirrel, rWd = p.res.wood, rIr = p.res.iron, rPw = p.res.powder, rCr = p.res.crystal, ro = s * 5;
    vnResArr[ro] = rSq; vnResArr[ro+1] = rWd; vnResArr[ro+2] = rIr; vnResArr[ro+3] = rPw; vnResArr[ro+4] = rCr;
    vnSumResAll[0] += rSq; vnSumResAll[1] += rWd; vnSumResAll[2] += rIr; vnSumResAll[3] += rPw; vnSumResAll[4] += rCr;
    vnSharedSumRes[s] = rSq + rWd + rIr + rPw + rCr; totalResAll += vnSharedSumRes[s];
    vnLootVal[s] = vn10ApproxLoot(p);
    let sc = 0, rc0 = 0; for (let i = 0; i < p.tools.length; i++) { if (p.tools[i] === '靴') sc++; else if (p.tools[i] === 'ロープ') rc0++; }
    const rc = rc0 > 2 ? 2 : rc0; vnRopes[s] = rc; vnHasShoe[s] = sc > 0 ? 1 : 0; vnSharedShoe[s] = sc; vnSharedRope[s] = rc0;
    vnNextCenterDist[s] = sc > 0 ? (AVG_NEXT_CENTER_DIST_NO_SHOE[cell*3+rc]*0.5 + AVG_NEXT_CENTER_DIST_SHOE[cell*3+rc]*0.5) : AVG_NEXT_CENTER_DIST_NO_SHOE[cell*3+rc];
    fillReachMasks(vnReachBuf[s], cell, rc0, sc > 0);
    let wm = 0;
    for (let i = 0; i < p.weapons.length; i++) {
      const w = p.weapons[i];
      if (w === '剣') wm |= 1; else if (w === '棍棒' || w === 'ハンマー') wm |= 2; else if (w === '弓矢') wm |= 4;
      else if (w === '魔法の杖') wm |= 8; else if (w === '銃砲') wm |= 16; else if (w === '爆弾') wm |= 32;
    }
    vnWMask[s] = wm;
    let cm2 = 0, cm1 = 0;
    if (rIr >= 1 && rWd >= 1 && rSq >= 1) cm2 |= 1;
    if (rCr >= 2 && rIr >= 1) cm2 |= 8;
    if (rCr >= 1 && rPw >= 1 && rIr >= 1) cm2 |= 16;
    if (rWd >= 1 || rIr >= 2) cm1 |= 2;
    if (rWd >= 1 && rSq >= 1) cm1 |= 4;
    if (rPw >= 2 && rWd >= 1) cm1 |= 32;
    vnCraftMask2[s] = cm2; vnCraftMask1[s] = cm1;
  }
  let crownLC = 0; for (let s = 0; s < aliveCount; s++) if (vnDistCenter[s] === minCD) crownLC++;
  const crownRem = (5 - (sim.round % 5)) % 5, pliesToCrown = crownRem * aliveCount + remThis;
  let maxCP = vnSumResAll[0]; for (let k = 1; k < 5; k++) if (vnSumResAll[k] > maxCP) maxCP = vnSumResAll[k];
  if (crownRem === 0) {
    vnDistEq.fill(0);
    for (let s = 0; s < aliveCount; s++) {
      const off = s * 13;
      if (vnAlreadyMoved[s]) vnDistEq[off + (vnDistCenter[s] <= 12 ? vnDistCenter[s] : 12)] = 1.0;
      else {
        const base = (vnCells[s] * 3 + vnRopes[s]) * 10, sh = vnHasShoe[s];
        for (let r = 1; r <= 6; r++) {
          let dNo = MIN_CENTER_DIST_STOP[base + r]; if (dNo > 12) dNo = vnDistCenter[s] <= 12 ? vnDistCenter[s] : 12;
          if (!sh) vnDistEq[off + dNo] += 1/6;
          else { let dSh = MIN_CENTER_DIST_STOP[base + r + 3]; if (dSh > dNo) dSh = dNo; vnDistEq[off + dNo] += 0.5/6; vnDistEq[off + dSh] += 0.5/6; }
        }
      }
      let gt = 0; for (let d = 12; d >= 0; d--) { vnDistGt[off + d] = gt; gt += vnDistEq[off + d]; }
    }
    for (let s = 0; s < aliveCount; s++) {
      let wp = 0; const sOff = s * 13;
      for (let d = 0; d <= 12; d++) {
        const pm = vnDistEq[sOff + d]; if (pm <= 1e-7) continue;
        let d0 = 1, d1 = 0, d2 = 0, d3 = 0;
        for (let e = 0; e < aliveCount; e++) {
          if (e === s) continue;
          const pb = vnDistGt[e*13+d], pt = vnDistEq[e*13+d];
          const n0 = d0*pb, n1 = d1*pb + d0*pt, n2 = d2*pb + d1*pt, n3 = d3*pb + d2*pt;
          d0 = n0; d1 = n1; d2 = n2; d3 = n3;
        }
        wp += pm * (d0 + d1*0.5 + d2/3 + d3*0.25);
      }
      vnCrownProb[s] = wp;
    }
  } else {
    let mn = -1e9;
    for (let s = 0; s < aliveCount; s++) { const v = -(vnNextCenterDist[s] - (vnAlreadyMoved[s] ? 0 : 0.75)) * (crownRem === 1 ? 0.72 : 0.35); vnCrownProb[s] = v; if (v > mn) mn = v; }
    let es = 0; for (let s = 0; s < aliveCount; s++) { const e = Math.exp(vnCrownProb[s] - mn); vnCrownProb[s] = e; es += e; }
    const inv = es > 0 ? 1/es : 1/aliveCount; for (let s = 0; s < aliveCount; s++) vnCrownProb[s] *= inv;
  }
  for (let s = 0; s < aliveCount; s++) {
    const ro = s * 5; let bg = 0, bk = 0;
    for (let k = 0; k < 5; k++) {
      const ma = vnResArr[ro+k], os = vnSumResAll[k] - ma; if (os <= 0) continue;
      const val = (((8-ma) < os ? (8-ma) : os)*1.1 + os*0.55) * VN10_RES_SW[k];
      if (val > bg) { bg = val; bk = k; }
    }
    vnCrownBestGain[s] = bg; vnCrownBestK[s] = bk;
  }
  for (let s = 0; s < aliveCount; s++) {
    const ro = s * 5; let el = 0;
    for (let e = 0; e < aliveCount; e++) { if (e === s || vnCrownBestGain[e] <= 0) continue; const k = vnCrownBestK[e]; el += vnCrownProb[e] * vnResArr[ro+k] * VN10_RES_SW[k]; }
    const lp = 1 - vnCrownProb[s]; vnCrownExpLoss[s] = el; vnCrownLossIfLose[s] = lp > 1e-4 ? el/lp : 0; vnCrownNetSwing[s] = vnCrownProb[s]*vnCrownBestGain[s] - el;
  }

  vnPairDmgSum.fill(0); vnPairKillRolls.fill(0); vnPairCraftExtraDmg.fill(0); vnPairCombKillRolls.fill(0);
  vnOutDmgSum.fill(0); vnOutKillRolls.fill(0); vnOutCraftKillRolls.fill(0); vnOutKillLoot.fill(0);
  vnVillageRolls.fill(0); vnForestRolls.fill(0); vnIronRolls.fill(0); vnPowderRolls.fill(0); vnCrystalRolls.fill(0); vnNeededResRolls.fill(0);
  for (let a = 0; a < aliveCount; a++) {
    const wm = vnWMask[a], cm2 = vnCraftMask2[a], cm1 = vnCraftMask1[a], hc = (cm2|cm1) !== 0, reachA = vnReachBuf[a], ro = a * 5;
    const needF = (vnResArr[ro] < 1 || vnResArr[ro+1] < 1), needI = vnResArr[ro+2] < 1, needP = (vnResArr[ro+3] < 1 && vnResArr[ro+4] >= 1), needC = vnResArr[ro+4] < 2;
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS; let bd = 0, ck = 0, cck = 0, bkl = 0, rv = 0;
      for (let vi = 0; vi < VN10_VILLAGES.length; vi++) { const vc = VN10_VILLAGES[vi]; if ((reachA[rOff+(vc>>>5)] & (1<<(vc&31))) !== 0) rv |= (1<<vi); }
      if (rv) vnVillageRolls[a]++;
      const hf = masksIntersect(reachA, rOff, VN10_FOREST_MASK, 0), hi = masksIntersect(reachA, rOff, VN10_IRON_MASK, 0), hp = masksIntersect(reachA, rOff, VN10_POWDER_MASK, 0), hcr = masksIntersect(reachA, rOff, VN10_CRYSTAL_MASK, 0);
      if (hf) vnForestRolls[a]++; if (hi) vnIronRolls[a]++; if (hp) vnPowderRolls[a]++; if (hcr) vnCrystalRolls[a]++;
      if ((needC && hcr) || (needI && hi) || (needP && hp) || (needF && hf)) vnNeededResRolls[a]++;
      if (wm === 0 && (!hc || rv === 0)) continue;
      for (let t = 0; t < aliveCount; t++) {
        if (t === a) continue; const tc = vnCells[t]; let d = 0;
        if (wm) {
          if (wm & 25) {
            if ((wm&1) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (0*CELL_COUNT+tc)*MASK_WORDS)) d = 2;
            else if ((wm&8) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (3*CELL_COUNT+tc)*MASK_WORDS)) d = 2;
            else if ((wm&16) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (4*CELL_COUNT+tc)*MASK_WORDS)) d = 2;
          }
          if (d === 0 && (wm & 38)) {
            if ((wm&2) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (1*CELL_COUNT+tc)*MASK_WORDS)) d = 1;
            else if ((wm&4) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (2*CELL_COUNT+tc)*MASK_WORDS)) d = 1;
            else if ((wm&32) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (5*CELL_COUNT+tc)*MASK_WORDS)) d = 1;
          }
        }
        let cd = d;
        if (hc && rv && d < 2) {
          for (let vi = 0; vi < VN10_VILLAGES.length; vi++) {
            if ((rv & (1<<vi)) === 0) continue; const vc = VN10_VILLAGES[vi];
            if (cm2 && cd < 2 && (((cm2&1)&&vn10CanHitBit(vc,tc,0))||((cm2&8)&&vn10CanHitBit(vc,tc,3))||((cm2&16)&&vn10CanHitBit(vc,tc,4)))) { cd = 2; break; }
            if (cm1 && cd === 0 && (((cm1&2)&&vn10CanHitBit(vc,tc,1))||((cm1&4)&&vn10CanHitBit(vc,tc,2))||((cm1&32)&&vn10CanHitBit(vc,tc,5)))) cd = 1;
          }
        }
        const pi = a*4+t;
        if (d > 0) { vnPairDmgSum[pi] += d; if (d >= vnHearts[t]) { vnPairKillRolls[pi]++; ck = 1; if (vnLootVal[t] > bkl) bkl = vnLootVal[t]; } if (d > bd) bd = d; }
        if (cd > d) vnPairCraftExtraDmg[pi] += (cd - d);
        if (cd > 0 && cd >= vnHearts[t]) { vnPairCombKillRolls[pi]++; cck = 1; if (vnLootVal[t]*0.85 > bkl) bkl = vnLootVal[t]*0.85; }
      }
      vnOutDmgSum[a] += bd; vnOutKillRolls[a] += ck; vnOutCraftKillRolls[a] += cck; vnOutKillLoot[a] += bkl;
    }
  }

  vnSharedPF.fill(0); let maxThAny = 0;
  for (let s = 0; s < aliveCount; s++) {
    const p = sim.players[outSlots[s]], cell = vnCells[s], base = s * VN10_P_DIM;
    let cClub=0,cBow=0,cHam=0,cSw=0,cBm=0,cSt=0,cGn=0;
    for (let i = 0; i < p.weapons.length; i++) { const w = p.weapons[i]; if(w==='棍棒')cClub++; else if(w==='弓矢')cBow++; else if(w==='ハンマー')cHam++; else if(w==='剣')cSw++; else if(w==='爆弾')cBm++; else if(w==='魔法の杖')cSt++; else if(w==='銃砲')cGn++; }
    const d2 = cSw+cSt+cGn, dPot = d2*2 + cClub+cBow+cHam+cBm;
    vnSharedDmgPot[s] = dPot; vnSharedWLen[s] = p.weapons.length;
    const ro = s*5, rSq=vnResArr[ro], rWd=vnResArr[ro+1], rIr=vnResArr[ro+2], rPw=vnResArr[ro+3], rCr=vnResArr[ro+4];
    const can2 = (rCr>=2&&rIr>=1)||(rCr>=1&&rPw>=1&&rIr>=1)||(rIr>=1&&rWd>=1&&rSq>=1);
    const canT = (rSq>=1&&p.tools.length<2)||(rSq>=2&&vnSharedShoe[s]===0);
    const ms=(rCr<2?2-rCr:0)+(rIr<1?1:0), mg=(rCr<1?1:0)+(rPw<1?1:0)+(rIr<1?1:0), msw=(rIr<1?1:0)+(rWd<1?1:0)+(rSq<1?1:0);
    let med=24, sp=1, csp=1, idmg=0, bsp=1, bidmg=0;
    for (let e = 0; e < aliveCount; e++) {
      if (e === s) continue;
      const md = Math.abs(vnPosX[s]-vnPosX[e])+Math.abs(vnPosY[s]-vnPosY[e]); if (md < med) med = md;
      const pi = e*4+s, kp = vnPairKillRolls[pi]/6, ckp = vnPairCombKillRolls[pi]/6, ed = vnPairDmgSum[pi]/6;
      sp *= (1-kp); csp *= (1-ckp); idmg += ed;
      if (e < s) { bsp *= (1-ckp); bidmg += ed; }
    }
    if (1-csp > maxThAny) maxThAny = 1-csp;
    const dv=DIST_TO_VILLAGE[cell], dcry=DIST_TO_RES.crystal[cell], dir=DIST_TO_RES.iron[cell], dpw=DIST_TO_RES.powder[cell], dwd=DIST_TO_RES.wood[cell];
    const rcc = DIST_COST_TO_CENTER[cell] < 14 ? DIST_COST_TO_CENTER[cell] : 14;
    const le = Math.max(rCr*1.85, rIr*1.35, rPw*1.25, rWd*0.92, rSq*0.90);
    vnSharedPF[base+0]=1; vnSharedPF[base+1]=p.heart===1?1:0; vnSharedPF[base+2]=p.heart===2?1:0; vnSharedPF[base+3]=p.heart>=3?1:0;
    vnSharedPF[base+4]=cClub/3; vnSharedPF[base+5]=cBow/3; vnSharedPF[base+6]=cHam/3; vnSharedPF[base+7]=cSw/3; vnSharedPF[base+8]=cBm/3; vnSharedPF[base+9]=cSt/3; vnSharedPF[base+10]=cGn/3;
    vnSharedPF[base+11]=p.weapons.length/3; vnSharedPF[base+12]=d2>0?1:0; vnSharedPF[base+13]=vnSharedShoe[s]/2; vnSharedPF[base+14]=vnSharedRope[s]/2;
    vnSharedPF[base+15]=rSq/8; vnSharedPF[base+16]=rWd/8; vnSharedPF[base+17]=rIr/8; vnSharedPF[base+18]=rPw/8; vnSharedPF[base+19]=rCr/8;
    vnSharedPF[base+20]=can2?1:0; vnSharedPF[base+21]=Math.min(vnSharedSumRes[s],16)/16; vnSharedPF[base+22]=vnDistCenter[s]/12;
    vnSharedPF[base+23]=vnDistCenter[s]===minCD?(1/crownLC):0; vnSharedPF[base+24]=(dv<15?dv:15)/15; vnSharedPF[base+25]=MOBILITY_SCORE[cell];
    vnSharedPF[base+26]=(dcry<15?dcry:15)/15; vnSharedPF[base+27]=(med<16?med:16)/16; vnSharedPF[base+28]=vnOutKillRolls[s]/6;
    vnSharedPF[base+29]=vnOutDmgSum[s]/12; vnSharedPF[base+30]=1-sp; vnSharedPF[base+31]=(idmg<4?idmg:4)/4; vnSharedPF[base+32]=vnAlreadyMoved[s]?1:0;
    vnSharedPF[base+33]=rcc/14; vnSharedPF[base+34]=Math.min(vnNextCenterDist[s],12)/12; vnSharedPF[base+35]=vnCrownProb[s]; vnSharedPF[base+36]=Math.min(le,12)/12;
    vnSharedPF[base+37]=1-ms/3; vnSharedPF[base+38]=1-mg/3; vnSharedPF[base+39]=1-msw/3; vnSharedPF[base+40]=vnVillageRolls[s]/6;
    vnSharedPF[base+41]=vnOutCraftKillRolls[s]/6; vnSharedPF[base+42]=1-csp; vnSharedPF[base+43]=Math.min(vnCrownBestGain[s],16)/16;
    vnSharedPF[base+44]=Math.min(vnCrownLossIfLose[s],12)/12; vnSharedPF[base+45]=Math.max(-1,Math.min(1.33,vnCrownNetSwing[s]/12));
    vnSharedPF[base+46]=(dir<15?dir:15)/15; vnSharedPF[base+47]=(dpw<15?dpw:15)/15; vnSharedPF[base+48]=(dwd<15?dwd:15)/15;
    vnSharedPF[base+49]=vnForestRolls[s]/6; vnSharedPF[base+50]=vnIronRolls[s]/6; vnSharedPF[base+51]=vnPowderRolls[s]/6; vnSharedPF[base+52]=vnCrystalRolls[s]/6;
    vnSharedPF[base+53]=vnNeededResRolls[s]/6; vnSharedPF[base+54]=1-bsp; vnSharedPF[base+55]=(bidmg<4?bidmg:4)/4;
    vnSharedPF[base+56]=Math.min(vnLootVal[s],20)/20; vnSharedPF[base+57]=Math.min(vnOutKillLoot[s]/6,20)/20; vnSharedPF[base+58]=canT?1:0; vnSharedPF[base+59]=Math.min(dPot,6)/6;
  }
  const cGap = secCD < 90 ? Math.min(6, secCD - minCD) / 6 : 0;
  if (aliveCount === 2) {
    outFeats.fill(0, 0, VN10_DRAW);
    outFeats[0]=Math.min(sim.round,60)/60; outFeats[1]=crownRem===0?1:0; outFeats[2]=crownRem/4; outFeats[3]=Math.min(totalResAll,40)/40;
    outFeats[4]=crownRem===1?1:0; outFeats[5]=Math.min(pliesToCrown,16)/16; outFeats[6]=Math.min(maxCP,16)/16; outFeats[7]=doneCount*0.5;
    outFeats[8]=Math.min(vnSumResAll[4],12)/12; outFeats[9]=Math.min(vnSumResAll[2],16)/16; outFeats[10]=Math.min(vnSumResAll[3],12)/12; outFeats[11]=cGap;
    outFeats.set(vnSharedPF.subarray(0, 2*VN10_P_DIM), VN10_DG);
    const b = VN10_DG + 2*VN10_P_DIM, md = Math.abs(vnPosX[0]-vnPosX[1])+Math.abs(vnPosY[0]-vnPosY[1]), rc = VN10_DIST_FLAT[vnCells[0]*CELL_COUNT+vnCells[1]];
    outFeats[b+0]=(md<24?md:24)/24; outFeats[b+1]=(rc<24?rc:24)/24; outFeats[b+2]=vnPairKillRolls[1]/6; outFeats[b+3]=vnPairDmgSum[1]/12;
    outFeats[b+4]=vnPairCombKillRolls[1]/6; outFeats[b+5]=vnPairCraftExtraDmg[1]/12; outFeats[b+6]=vnPairKillRolls[4]/6; outFeats[b+7]=vnPairDmgSum[4]/12;
    outFeats[b+8]=vnPairCombKillRolls[4]/6; outFeats[b+9]=vnPairCraftExtraDmg[4]/12; outFeats[b+10]=(vnHearts[0]-vnHearts[1])*0.5;
    outFeats[b+11]=(vnSharedWLen[0]-vnSharedWLen[1])/3; outFeats[b+12]=(vnSharedDmgPot[0]-vnSharedDmgPot[1])/6; outFeats[b+13]=(vnSharedShoe[0]-vnSharedShoe[1])*0.5;
    outFeats[b+14]=(vnSharedRope[0]-vnSharedRope[1])*0.5; outFeats[b+15]=(vnSharedSumRes[0]-vnSharedSumRes[1])/16; outFeats[b+16]=vnCrownProb[0]-vnCrownProb[1];
    outFeats[b+17]=(vnDistCenter[0]-vnDistCenter[1])/12; outFeats[b+18]=(vnNextCenterDist[0]-vnNextCenterDist[1])/12;
    outFeats[b+19]=Math.max(-1.5,Math.min(1.5,(vnCrownNetSwing[0]-vnCrownNetSwing[1])/12)); outFeats[b+20]=(vnNeededResRolls[0]-vnNeededResRolls[1])/6;
    outFeats[b+21]=(vnVillageRolls[0]-vnVillageRolls[1])/6; outFeats[b+22]=Math.max(-1.5,Math.min(1.5,(vnLootVal[0]-vnLootVal[1])/12));
    outFeats[b+23]=(vnPairCombKillRolls[1]-vnPairCombKillRolls[4])/6;
    return 2;
  }
  outFeats.fill(0, 0, VN10_MRAW);
  outFeats[0]=0; outFeats[1]=aliveCount===3?1:0; outFeats[2]=aliveCount===4?1:0; outFeats[3]=Math.min(sim.round,60)/60;
  outFeats[4]=crownRem===0?1:0; outFeats[5]=crownRem/4; outFeats[6]=Math.min(totalResAll,40)/40; outFeats[7]=crownRem===1?1:0;
  outFeats[8]=Math.min(pliesToCrown,16)/16; outFeats[9]=Math.min(maxCP,16)/16; outFeats[10]=doneCount/aliveCount;
  outFeats[11]=Math.min(vnSumResAll[4],12)/12; outFeats[12]=Math.min(vnSumResAll[2],16)/16; outFeats[13]=Math.min(vnSumResAll[3],12)/12;
  outFeats[14]=cGap; outFeats[15]=maxThAny;
  outFeats.set(vnSharedPF.subarray(0, aliveCount*VN10_P_DIM), VN10_MG);
  let pOff = VN10_MG + 4*VN10_P_DIM;
  for (let i = 0; i < 4; i++) for (let j = i+1; j < 4; j++) {
    if (i < aliveCount && j < aliveCount) {
      const md = Math.abs(vnPosX[i]-vnPosX[j])+Math.abs(vnPosY[i]-vnPosY[j]), rc = VN10_DIST_FLAT[vnCells[i]*CELL_COUNT+vnCells[j]];
      outFeats[pOff]=(md<24?md:24)/24; outFeats[pOff+1]=(rc<24?rc:24)/24;
    }
    pOff += 2;
  }
  for (let a = 0; a < 4; a++) for (let t = 0; t < 4; t++) {
    if (a === t) continue;
    if (a < aliveCount && t < aliveCount) { const pi = a*4+t; outFeats[pOff]=vnPairKillRolls[pi]/6; outFeats[pOff+1]=vnPairDmgSum[pi]/12; outFeats[pOff+2]=vnPairCraftExtraDmg[pi]/12; }
    pOff += 3;
  }
  return aliveCount;
}

function predictWinProbs(sim, outProbs) {
  const probs = outProbs || vnOutProbs; probs[0]=0; probs[1]=0; probs[2]=0; probs[3]=0;
  if (sim.winner !== null && sim.winner !== undefined) { probs[sim.winner] = 1; return probs; }
  let ac = 0, last = -1; for (let i = 0; i < 4; i++) if (sim.players[i].alive) { ac++; last = i; }
  if (ac === 0) return probs; if (ac === 1) { probs[last] = 1; return probs; }
  const rt = VN10_BUNDLE.rt;
  if (ac === 2) {
    vn10ExtractFeatures(sim, vnDuelFeats, vnSlots);
    let z;
    if (rt) {
      const f32 = rt.f32, lin = rt.linear;
      f32.set(vnDuelFeats.subarray(VN10_DG, VN10_DG + 2*VN10_P_DIM), rt.sPlayers);
      for (let i = 0; i < VN10_DG; i++) f32[rt.sDTrunk+i] = vnDuelFeats[i];
      const e0 = rt.sDTrunk + VN10_DG, e1 = e0 + VN10_ENC, ed = e1 + VN10_ENC;
      lin(rt.dWEnc, rt.dBEnc, rt.sPlayers*4, e0*4, VN10_ENC, VN10_P_DIM, VN10_ALPHA, 0);
      lin(rt.dWEnc, rt.dBEnc, (rt.sPlayers+VN10_P_DIM)*4, e1*4, VN10_ENC, VN10_P_DIM, VN10_ALPHA, 0);
      for (let i = 0; i < VN10_ENC; i++) f32[ed+i] = f32[e0+i] - f32[e1+i];
      const ps = VN10_DG + 2*VN10_P_DIM, pd = ed + VN10_ENC;
      for (let i = 0; i < VN10_DP; i++) f32[pd+i] = vnDuelFeats[ps+i];
      lin(rt.dW1, rt.dB1, rt.sDTrunk*4, rt.sDH1*4, VN10_DH1, VN10_DT_IN, VN10_ALPHA, 0);
      lin(rt.dW2, rt.dB2, rt.sDH1*4, rt.sDH2*4, VN10_DH2, VN10_DH1, VN10_ALPHA, 1);
      lin(rt.dW3, rt.dB3, rt.sDH2*4, rt.sDH3*4, VN10_DH3, VN10_DH2, VN10_ALPHA, 0);
      lin(rt.dW4, rt.dB4, rt.sDH3*4, rt.sDOut*4, 1, VN10_DH3, VN10_ALPHA, 2);
      z = f32[rt.sDOut];
    } else {
      const dn = VN10_BUNDLE.duel;
      for (let i = 0; i < VN10_DG; i++) jsDTrunk[i] = vnDuelFeats[i];
      const e0 = VN10_DG, e1 = e0+VN10_ENC, ed = e1+VN10_ENC;
      vn10JsLin(dn.WEnc, dn.bEnc, vnDuelFeats, VN10_DG, jsDTrunk, e0, VN10_ENC, VN10_P_DIM, 0);
      vn10JsLin(dn.WEnc, dn.bEnc, vnDuelFeats, VN10_DG+VN10_P_DIM, jsDTrunk, e1, VN10_ENC, VN10_P_DIM, 0);
      for (let i = 0; i < VN10_ENC; i++) jsDTrunk[ed+i] = jsDTrunk[e0+i] - jsDTrunk[e1+i];
      const ps = VN10_DG + 2*VN10_P_DIM, pd = ed + VN10_ENC;
      for (let i = 0; i < VN10_DP; i++) jsDTrunk[pd+i] = vnDuelFeats[ps+i];
      vn10JsLin(dn.W1, dn.b1, jsDTrunk, 0, jsDH1, 0, VN10_DH1, VN10_DT_IN, 0);
      vn10JsLin(dn.W2, dn.b2, jsDH1, 0, jsDH2, 0, VN10_DH2, VN10_DH1, 1);
      vn10JsLin(dn.W3, dn.b3, jsDH2, 0, jsDH3, 0, VN10_DH3, VN10_DH2, 0);
      z = dn.b4[0]; for (let j = 0; j < VN10_DH3; j++) z += dn.W4[j] * jsDH3[j];
    }
    const p0 = 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
    probs[vnSlots[0]] = p0; probs[vnSlots[1]] = 1 - p0;
    return probs;
  }
  vn10ExtractFeatures(sim, vnMultiFeats, vnSlots);
  if (rt) {
    const f32 = rt.f32, lin = rt.linear;
    for (let i = 0; i < VN10_MG; i++) f32[rt.sMTrunk+i] = vnMultiFeats[i];
    f32.set(vnMultiFeats.subarray(VN10_MG, VN10_MG + ac*VN10_P_DIM), rt.sPlayers);
    const eb = rt.sMTrunk + VN10_MG;
    for (let s = 0; s < ac; s++) lin(rt.mWEnc, rt.mBEnc, (rt.sPlayers+s*VN10_P_DIM)*4, (eb+s*VN10_ENC)*4, VN10_ENC, VN10_P_DIM, VN10_ALPHA, 0);
    for (let s = ac; s < 4; s++) f32.fill(0, eb+s*VN10_ENC, eb+(s+1)*VN10_ENC);
    const ps = VN10_MG + 4*VN10_P_DIM, pd = eb + 4*VN10_ENC;
    for (let i = 0; i < VN10_MP; i++) f32[pd+i] = vnMultiFeats[ps+i];
    lin(rt.mW1, rt.mB1, rt.sMTrunk*4, rt.sMH1*4, VN10_MH1, VN10_MT_IN, VN10_ALPHA, 0);
    lin(rt.mW2, rt.mB2, rt.sMH1*4, rt.sMH2*4, VN10_MH2, VN10_MH1, VN10_ALPHA, 1);
    lin(rt.mW3, rt.mB3, rt.sMH2*4, rt.sMH3*4, VN10_MH3, VN10_MH2, VN10_ALPHA, 0);
    lin(rt.mW4, rt.mB4, rt.sMH3*4, rt.sMOut*4, ac, VN10_MH3, VN10_ALPHA, 2);
    const ob = rt.sMOut; let mz = -1e30; for (let i = 0; i < ac; i++) if (f32[ob+i] > mz) mz = f32[ob+i];
    let es = 0; for (let i = 0; i < ac; i++) { const e = Math.exp(f32[ob+i]-mz); vnSlotProbs[i] = e; es += e; }
    const inv = es > 0 ? 1/es : 1/ac; for (let s = 0; s < ac; s++) probs[vnSlots[s]] = vnSlotProbs[s] * inv;
    return probs;
  }
  const mn = VN10_BUNDLE.multi;
  for (let i = 0; i < VN10_MG; i++) jsMTrunk[i] = vnMultiFeats[i];
  const eb = VN10_MG;
  for (let s = 0; s < ac; s++) vn10JsLin(mn.WEnc, mn.bEnc, vnMultiFeats, VN10_MG+s*VN10_P_DIM, jsMTrunk, eb+s*VN10_ENC, VN10_ENC, VN10_P_DIM, 0);
  for (let s = ac; s < 4; s++) jsMTrunk.fill(0, eb+s*VN10_ENC, eb+(s+1)*VN10_ENC);
  const ps = VN10_MG + 4*VN10_P_DIM, pd = eb + 4*VN10_ENC;
  for (let i = 0; i < VN10_MP; i++) jsMTrunk[pd+i] = vnMultiFeats[ps+i];
  vn10JsLin(mn.W1, mn.b1, jsMTrunk, 0, jsMH1, 0, VN10_MH1, VN10_MT_IN, 0);
  vn10JsLin(mn.W2, mn.b2, jsMH1, 0, jsMH2, 0, VN10_MH2, VN10_MH1, 1);
  vn10JsLin(mn.W3, mn.b3, jsMH2, 0, jsMH3, 0, VN10_MH3, VN10_MH2, 0);
  vn10JsLin(mn.W4, mn.b4, jsMH3, 0, jsMLogits, 0, ac, VN10_MH3, 2);
  let mz = -1e30; for (let i = 0; i < ac; i++) if (jsMLogits[i] > mz) mz = jsMLogits[i];
  let es = 0; for (let i = 0; i < ac; i++) { const e = Math.exp(jsMLogits[i]-mz); vnSlotProbs[i] = e; es += e; }
  const inv = es > 0 ? 1/es : 1/ac; for (let s = 0; s < ac; s++) probs[vnSlots[s]] = vnSlotProbs[s] * inv;
  return probs;
}

function vn10ScorePlansWithPolicyNet(plans, sim, playerIndex, outLogits) {
  const pol = VN10_BUNDLE.policy, rt = VN10_BUNDLE.rt, M = plans.length;
  if (!M || !pol) return;
  const buf = M <= 64 ? vnTmpActFeats : new Float32Array(M * VN10_PIN);
  let topScore = -1e18, secScore = -1e18, topIdx = 0, minTh = 1e18;
  for (let i = 0; i < M; i++) { const sc = plans[i].score; if (sc > topScore) { secScore = topScore; topScore = sc; topIdx = i; } else if (sc > secScore) secScore = sc; const th = plans[i].threat || 0; if (th < minTh) minTh = th; }
  if (secScore < -1e17) secScore = topScore;
  const me = sim.players[playerIndex], scell = me.pos[1]*C+me.pos[0], sdc = CENTER_DIST[scell], sdv = DIST_TO_VILLAGE[scell]<15?DIST_TO_VILLAGE[scell]:15;
  const rSq=me.res.squirrel, rWd=me.res.wood, rIr=me.res.iron, rPw=me.res.powder, rCr=me.res.crystal;
  const needCr=rCr<2, needIr=rIr<1, needPw=(rPw<1&&rCr>=1), needFo=(rSq<1||rWd<1);
  let nrk = 'crystal'; if (rCr>=2&&rIr<1) nrk='iron'; else if (rCr>=1&&rIr>=1&&rPw<1) nrk='powder'; else if (rIr>=1&&(rWd<1||rSq<1)) nrk='wood';
  const sdn = DIST_TO_RES[nrk][scell]<15?DIST_TO_RES[nrk][scell]:15;
  let ac = 0; const ex = [], ey = [];
  for (let i = 0; i < 4; i++) { const q = sim.players[i]; if (!q.alive) continue; ac++; if (i !== playerIndex) { ex.push(q.pos[0]); ey.push(q.pos[1]); } }
  const crRem = (5-(sim.round%5))%5, isCS = crRem<=1?1:0, isD = ac===2?1:0, hp1 = me.heart===1?1:0, wl = me.weapons.length/3, rsum = Math.min(16,rSq+rWd+rIr+rPw+rCr)/16;
  const my2 = me.weapons.some(wn => wn==='剣'||wn==='魔法の杖'||wn==='銃砲')?1:0;
  const c2 = ((rCr>=2&&rIr>=1)||(rCr>=1&&rPw>=1&&rIr>=1)||(rIr>=1&&rWd>=1&&rSq>=1))?1:0;
  const rn = Math.min(sim.round,60)/60;
  for (let i = 0; i < M; i++) {
    const pl = plans[i], o = i*VN10_PIN, cell = pl.cell!==undefined?pl.cell:(pl.y*C+pl.x), tid = VN10_CELL_TID[cell], mRes = tid===3?VN10_MTN_RIDX[cell]:-1;
    const th = pl.threat||0, atk = pl.attack; let ad=0, al1=0, kl=0;
    if (atk) { const wn=atk.weapon; ad=(wn==='剣'||wn==='魔法の杖'||wn==='銃砲')?2:1; const tp=atk.targetIndex>=0?sim.players[atk.targetIndex]:null; if(tp){ if(atk.killedMask) kl=Math.min(20,vn10ApproxLoot(tp))/20; else if(tp.heart-ad===1) al1=1; } }
    let med=16; for (let e = 0; e < ex.length; e++) { const d = Math.abs(pl.x-ex[e])+Math.abs(pl.y-ey[e]); if (d < med) med = d; }
    let cr2=0, crT=0; if (pl.craft) for (let ci=0; ci<pl.craft.length; ci++) { const cn=pl.craft[ci]; if(cn==='魔法の杖'||cn==='剣'||cn==='銃砲') cr2=1; else if(cn==='靴'||cn==='ロープ') crT=1; }
    const hh = (tid===2&&needFo)||(mRes===4&&needCr)||(mRes===2&&needIr)||(mRes===3&&needPw)?1:0;
    const ddv = DIST_TO_VILLAGE[cell]<15?DIST_TO_VILLAGE[cell]:15, ddn = DIST_TO_RES[nrk][cell]<15?DIST_TO_RES[nrk][cell]:15;
    const mr = i===topIdx ? secScore : topScore;
    buf[o+0]=Math.max(-2,(pl.score-topScore)/20); buf[o+1]=i===topIdx?1:0; buf[o+2]=Math.max(-1,Math.min(1,(pl.score-mr)/10));
    buf[o+3]=Math.min(th,30)/15; buf[o+4]=Math.min(th-minTh,30)/15; buf[o+5]=atk?1:0; buf[o+6]=(atk&&atk.killedMask)?1:0;
    buf[o+7]=ad*0.5; buf[o+8]=atk?Math.max(-1,Math.min(3,atk.score/20)):0; buf[o+9]=(atk&&atk.knockEnemyIdx>=0)?1:0; buf[o+10]=al1;
    buf[o+11]=tid===4?1:0; buf[o+12]=(pl._crafted&&pl._crafted.netScore)?Math.min(2,pl._crafted.netScore/15):0; buf[o+13]=(pl.craft?pl.craft.length:0)/3;
    buf[o+14]=tid===2?1:0; buf[o+15]=tid===3?1:0; buf[o+16]=pl.crownWinProb||0; buf[o+17]=Math.min(2.5,(pl.crownScore||0)/15);
    buf[o+18]=pl.shoeUses!==undefined?pl.shoeUses:(pl.shoe?1:0); buf[o+19]=(pl.ropeUses!==undefined?pl.ropeUses:(pl.rope?1:0))*0.5;
    buf[o+20]=CENTER_DIST[cell]/12; buf[o+21]=med/16; buf[o+22]=isD; buf[o+23]=isCS; buf[o+24]=hp1; buf[o+25]=wl; buf[o+26]=pl._isVariant?1:0; buf[o+27]=rsum;
    buf[o+28]=mRes===4?1:0; buf[o+29]=mRes===2?1:0; buf[o+30]=mRes===3?1:0; buf[o+31]=hh;
    buf[o+32]=Math.max(-1,Math.min(1,(sdc-CENTER_DIST[cell])/6)); buf[o+33]=Math.max(-1,Math.min(1,(sdv-ddv)/6)); buf[o+34]=Math.max(-1,Math.min(1,(sdn-ddn)/6));
    buf[o+35]=cr2; buf[o+36]=crT; buf[o+37]=(!atk&&pl._isVariant)?1:0; buf[o+38]=kl; buf[o+39]=Math.min(1,th/25);
    buf[o+40]=MOBILITY_SCORE[cell]; buf[o+41]=my2; buf[o+42]=c2; buf[o+43]=rn;
  }
  for (let i = 0; i < M; i++) {
    const off = i * VN10_PIN;
    if (rt && rt.pW1) {
      const f32 = rt.f32, lin = rt.linear;
      for (let j = 0; j < VN10_PIN; j++) f32[rt.sPIn+j] = buf[off+j];
      lin(rt.pW1, rt.pB1, rt.sPIn*4, rt.sPH1*4, VN10_PH1, VN10_PIN, VN10_ALPHA, 0);
      lin(rt.pW2, rt.pB2, rt.sPH1*4, rt.sPH2*4, VN10_PH2, VN10_PH1, VN10_ALPHA, 0);
      lin(rt.pW3, rt.pB3, rt.sPH2*4, rt.sPOut*4, 1, VN10_PH2, VN10_ALPHA, 2);
      outLogits[i] = f32[rt.sPOut];
    } else {
      vn10JsLin(pol.W1, pol.b1, buf, off, jsPH1, 0, VN10_PH1, VN10_PIN, 0);
      vn10JsLin(pol.W2, pol.b2, jsPH1, 0, jsPH2, 0, VN10_PH2, VN10_PH1, 0);
      let z = pol.b3[0]; for (let j = 0; j < VN10_PH2; j++) z += pol.W3[j] * jsPH2[j];
      outLogits[i] = z;
    }
  }
}
`;
}

module.exports = {
  PLAYER_DIM, ENC_DIM,
  MULTI_GLOBAL_DIM, MULTI_PAIR_DIM, MULTI_TRUNK_IN, MULTI_RAW_DIM, MULTI_H1, MULTI_H2, MULTI_H3, MULTI_OUT,
  DUEL_GLOBAL_DIM, DUEL_PAIR_DIM, DUEL_TRUNK_IN, DUEL_RAW_DIM, DUEL_H1, DUEL_H2, DUEL_H3, DUEL_OUT,
  POLICY_IN_DIM, POLICY_H1, POLICY_H2, LEAKY_ALPHA,
  WASM_SIMD_BYTES,
  extractFeatures, extractActionFeatures,
  createRandomMultiNet, createRandomDuelNet, createRandomPolicyNet,
  forwardDuelProb, forwardMultiSlotProbs, forwardPolicyLogit,
  predictWinProbs, scorePlansWithPolicyNet, attachRuntime,
  packBundleInt16, unpackBundleInt16, saveBundleJson, loadBundleJson,
  getBrowserValueNetCode
};

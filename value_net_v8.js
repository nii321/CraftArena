/* 素材サバイバル CPU v8.0 超軽量 Value Network (MLP: 135 -> 64 -> 32 -> 4)
 *
 * 盤面状態から「4人それぞれの優勝確率 (p0, p1, p2, p3)」を予測する。
 * - 生存プレイヤーを手番順（次に動くプレイヤーをスロット0）に正規化（Alive-First Turn-Order Canonicalization）
 * - 死亡プレイヤーはゼロ埋め＆マスク付き Softmax により厳密に確率 0.0、生存者の確率和 1.0 を保証
 * - STOP_MASK / ATTACKERS_MASK を用いた厳密な次ターン攻撃・致死脅威特徴量を高速抽出
 */
'use strict';

const fs = require('fs');
const Sim = require('./sim_engine.js');

const {
  C, CELL_COUNT, CENTER,
  MASK_WORDS, STOP_MASK, ATTACKERS_MASK,
  DIST_TO_VILLAGE, DIST_TO_RES, MOBILITY_SCORE,
  manhattan
} = Sim;

const GLOBAL_DIM = 7;
const PLAYER_DIM = 32;
const INPUT_DIM = GLOBAL_DIM + 4 * PLAYER_DIM; // 135
const H1_DIM = 64;
const H2_DIM = 32;
const OUT_DIM = 4;
const LEAKY_ALPHA = 0.05;

// rangeId: 0=same(剣:2), 1=line1(棍棒/ハンマー:1), 2=line3(弓矢:1), 3=line4(杖:2), 4=diag(銃砲:2), 5=bomb(爆弾:1)
const RANGE_DMG = [2, 1, 1, 2, 2, 1];

// 推論用スクラッチバッファ（GC回避・高速化）
const vnReachBuf = [
  new Uint32Array(6 * MASK_WORDS),
  new Uint32Array(6 * MASK_WORDS),
  new Uint32Array(6 * MASK_WORDS),
  new Uint32Array(6 * MASK_WORDS)
];
const vnCells = new Int16Array(4);
const vnHearts = new Int8Array(4);
const vnWMask = new Uint8Array(4);
const vnDistCenter = new Int8Array(4);
const vnPairDmgSum = new Float32Array(16);
const vnPairKillRolls = new Uint8Array(16);
const vnOutDmgSum = new Float32Array(4);
const vnOutKillRolls = new Uint8Array(4);

const vnInferFeats = new Float32Array(INPUT_DIM);
const vnInferSlots = new Int8Array(4);
const vnInferH1 = new Float32Array(H1_DIM);
const vnInferH2 = new Float32Array(H2_DIM);
const vnInferLogits = new Float32Array(OUT_DIM);

function masksIntersect(a, oa, b, ob) {
  return (
    (a[oa] & b[ob]) |
    (a[oa + 1] & b[ob + 1]) |
    (a[oa + 2] & b[ob + 2]) |
    (a[oa + 3] & b[ob + 3]) |
    (a[oa + 4] & b[ob + 4]) |
    (a[oa + 5] & b[ob + 5])
  ) !== 0;
}

function fillReachMasks(out, cell, rc, hasShoe) {
  const r2 = rc > 2 ? 2 : rc;
  const base = (cell * 3 + r2) * 10;
  for (let r = 1; r <= 6; r++) {
    const o = (r - 1) * MASK_WORDS;
    const s1 = (base + r) * MASK_WORDS;
    if (!hasShoe) {
      out[o] = STOP_MASK[s1];
      out[o + 1] = STOP_MASK[s1 + 1];
      out[o + 2] = STOP_MASK[s1 + 2];
      out[o + 3] = STOP_MASK[s1 + 3];
      out[o + 4] = STOP_MASK[s1 + 4];
      out[o + 5] = STOP_MASK[s1 + 5];
    } else {
      const s2 = (base + r + 3) * MASK_WORDS;
      out[o] = STOP_MASK[s1] | STOP_MASK[s2];
      out[o + 1] = STOP_MASK[s1 + 1] | STOP_MASK[s2 + 1];
      out[o + 2] = STOP_MASK[s1 + 2] | STOP_MASK[s2 + 2];
      out[o + 3] = STOP_MASK[s1 + 3] | STOP_MASK[s2 + 3];
      out[o + 4] = STOP_MASK[s1 + 4] | STOP_MASK[s2 + 4];
      out[o + 5] = STOP_MASK[s1 + 5] | STOP_MASK[s2 + 5];
    }
  }
}

/**
 * 盤面状態から 135 次元の正規化特徴量とスロット対応表を抽出する
 * @param {Object} state
 * @param {Float32Array} outFeats 長さ INPUT_DIM (135)
 * @param {Int8Array} outSlots 長さ 4 (slot -> original player index)
 * @returns {number} aliveCount
 */
function extractFeatures(state, outFeats, outSlots) {
  outFeats.fill(0);

  const cur = state.current & 3;
  let aliveCount = 0;
  for (let k = 0; k < 4; k++) {
    const idx = (cur + k) & 3;
    if (state.players[idx].alive) outSlots[aliveCount++] = idx;
  }
  let deadPos = aliveCount;
  for (let k = 0; k < 4; k++) {
    const idx = (cur + k) & 3;
    if (!state.players[idx].alive) outSlots[deadPos++] = idx;
  }
  if (aliveCount === 0) return 0;

  let totalResAll = 0;
  let minCenterDist = 99;
  for (let s = 0; s < aliveCount; s++) {
    const p = state.players[outSlots[s]];
    const cell = p.pos[1] * C + p.pos[0];
    vnCells[s] = cell;
    vnHearts[s] = p.heart;

    const dc = manhattan(p.pos, CENTER);
    vnDistCenter[s] = dc;
    if (dc < minCenterDist) minCenterDist = dc;

    totalResAll += p.res.squirrel + p.res.wood + p.res.iron + p.res.powder + p.res.crystal;

    let shoeCnt = 0, ropeCnt = 0;
    for (let i = 0; i < p.tools.length; i++) {
      const t = p.tools[i];
      if (t === '靴') shoeCnt++;
      else if (t === 'ロープ') ropeCnt++;
    }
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
  }

  let crownLeaderCount = 0;
  for (let s = 0; s < aliveCount; s++) {
    if (vnDistCenter[s] === minCenterDist) crownLeaderCount++;
  }

  // 次ターン攻撃・致死確率の厳密ビットマスク計算
  vnPairDmgSum.fill(0);
  vnPairKillRolls.fill(0);
  vnOutDmgSum.fill(0);
  vnOutKillRolls.fill(0);

  for (let a = 0; a < aliveCount; a++) {
    const wm = vnWMask[a];
    if (wm === 0) continue;
    const reachA = vnReachBuf[a];
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      let bestDmgRoll = 0;
      let canKillRoll = 0;
      for (let t = 0; t < aliveCount; t++) {
        if (t === a) continue;
        const tCell = vnCells[t];
        let dmgVsT = 0;
        // まず2ダメージ武器 (range 0, 3, 4) を確認し、ヒットすれば1ダメージ武器はスキップ
        if (wm & 25) { // 1 | 8 | 16
          if ((wm & 1) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (0 * CELL_COUNT + tCell) * MASK_WORDS)) {
            dmgVsT = 2;
          } else if ((wm & 8) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (3 * CELL_COUNT + tCell) * MASK_WORDS)) {
            dmgVsT = 2;
          } else if ((wm & 16) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (4 * CELL_COUNT + tCell) * MASK_WORDS)) {
            dmgVsT = 2;
          }
        }
        if (dmgVsT === 0 && (wm & 38)) { // 2 | 4 | 32
          if ((wm & 2) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (1 * CELL_COUNT + tCell) * MASK_WORDS)) {
            dmgVsT = 1;
          } else if ((wm & 4) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (2 * CELL_COUNT + tCell) * MASK_WORDS)) {
            dmgVsT = 1;
          } else if ((wm & 32) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (5 * CELL_COUNT + tCell) * MASK_WORDS)) {
            dmgVsT = 1;
          }
        }
        if (dmgVsT > 0) {
          const pi = a * 4 + t;
          vnPairDmgSum[pi] += dmgVsT;
          if (dmgVsT >= vnHearts[t]) {
            vnPairKillRolls[pi]++;
            canKillRoll = 1;
          }
          if (dmgVsT > bestDmgRoll) bestDmgRoll = dmgVsT;
        }
      }
      vnOutDmgSum[a] += bestDmgRoll;
      vnOutKillRolls[a] += canKillRoll;
    }
  }

  // グローバル特徴量 (7)
  const crownRem = (5 - (state.round % 5)) % 5; // 0 = 今ラウンド終了時に王冠発生
  outFeats[0] = aliveCount === 2 ? 1.0 : 0.0;
  outFeats[1] = aliveCount === 3 ? 1.0 : 0.0;
  outFeats[2] = aliveCount === 4 ? 1.0 : 0.0;
  outFeats[3] = Math.min(state.round, 60) / 60.0;
  outFeats[4] = crownRem === 0 ? 1.0 : 0.0;
  outFeats[5] = crownRem / 4.0;
  outFeats[6] = Math.min(totalResAll, 40) / 40.0;

  // 各スロットのプレイヤー特徴量 (32 * 4)
  for (let s = 0; s < aliveCount; s++) {
    const p = state.players[outSlots[s]];
    const cell = vnCells[s];
    const base = GLOBAL_DIM + s * PLAYER_DIM;

    let cClub = 0, cBow = 0, cHammer = 0, cSword = 0, cBomb = 0, cStaff = 0, cGun = 0;
    for (let i = 0; i < p.weapons.length; i++) {
      switch (p.weapons[i]) {
        case '棍棒': cClub++; break;
        case '弓矢': cBow++; break;
        case 'ハンマー': cHammer++; break;
        case '剣': cSword++; break;
        case '爆弾': cBomb++; break;
        case '魔法の杖': cStaff++; break;
        case '銃砲': cGun++; break;
      }
    }
    let shoeCnt = 0, ropeCnt = 0;
    for (let i = 0; i < p.tools.length; i++) {
      if (p.tools[i] === '靴') shoeCnt++;
      else if (p.tools[i] === 'ロープ') ropeCnt++;
    }

    const rSq = p.res.squirrel;
    const rWd = p.res.wood;
    const rIr = p.res.iron;
    const rPw = p.res.powder;
    const rCr = p.res.crystal;
    const sumRes = rSq + rWd + rIr + rPw + rCr;
    const canCraft2 =
      (rCr >= 2 && rIr >= 1) ||
      (rCr >= 1 && rPw >= 1 && rIr >= 1) ||
      (rIr >= 1 && rWd >= 1 && rSq >= 1);

    let minEnemyDist = 24;
    let survProb = 1.0;
    let inDmgSum = 0.0;
    for (let e = 0; e < aliveCount; e++) {
      if (e === s) continue;
      const ep = state.players[outSlots[e]];
      const md = Math.abs(p.pos[0] - ep.pos[0]) + Math.abs(p.pos[1] - ep.pos[1]);
      if (md < minEnemyDist) minEnemyDist = md;
      const pi = e * 4 + s;
      const kp = vnPairKillRolls[pi] / 6.0;
      survProb *= (1.0 - kp);
      inDmgSum += vnPairDmgSum[pi] / 6.0;
    }

    const dv = DIST_TO_VILLAGE[cell];
    const dcry = DIST_TO_RES.crystal[cell];

    outFeats[base + 0] = 1.0;
    outFeats[base + 1] = p.heart === 1 ? 1.0 : 0.0;
    outFeats[base + 2] = p.heart === 2 ? 1.0 : 0.0;
    outFeats[base + 3] = p.heart >= 3 ? 1.0 : 0.0;
    outFeats[base + 4] = cClub / 3.0;
    outFeats[base + 5] = cBow / 3.0;
    outFeats[base + 6] = cHammer / 3.0;
    outFeats[base + 7] = cSword / 3.0;
    outFeats[base + 8] = cBomb / 3.0;
    outFeats[base + 9] = cStaff / 3.0;
    outFeats[base + 10] = cGun / 3.0;
    outFeats[base + 11] = p.weapons.length / 3.0;
    outFeats[base + 12] = (cSword + cStaff + cGun) > 0 ? 1.0 : 0.0;
    outFeats[base + 13] = shoeCnt / 2.0;
    outFeats[base + 14] = ropeCnt / 2.0;
    outFeats[base + 15] = rSq / 8.0;
    outFeats[base + 16] = rWd / 8.0;
    outFeats[base + 17] = rIr / 8.0;
    outFeats[base + 18] = rPw / 8.0;
    outFeats[base + 19] = rCr / 8.0;
    outFeats[base + 20] = canCraft2 ? 1.0 : 0.0;
    outFeats[base + 21] = Math.min(sumRes, 16) / 16.0;
    outFeats[base + 22] = vnDistCenter[s] / 12.0;
    outFeats[base + 23] = vnDistCenter[s] === minCenterDist ? (1.0 / crownLeaderCount) : 0.0;
    outFeats[base + 24] = (dv < 15 ? dv : 15) / 15.0;
    outFeats[base + 25] = MOBILITY_SCORE[cell];
    outFeats[base + 26] = (dcry < 15 ? dcry : 15) / 15.0;
    outFeats[base + 27] = (minEnemyDist < 16 ? minEnemyDist : 16) / 16.0;
    outFeats[base + 28] = vnOutKillRolls[s] / 6.0;
    outFeats[base + 29] = (vnOutDmgSum[s] / 6.0) / 2.0;
    outFeats[base + 30] = 1.0 - survProb;
    outFeats[base + 31] = (inDmgSum < 4.0 ? inDmgSum : 4.0) / 4.0;
  }

  return aliveCount;
}

/**
 * 新規ネットワークを He 初期化で作成
 */
function createRandomNet(seed = 20261121) {
  const rng = Sim.createRng(seed);
  const randn = () => {
    let u = 0, v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  };
  const initW = (rows, cols) => {
    const arr = new Float32Array(rows * cols);
    const scale = Math.sqrt(2.0 / cols);
    for (let i = 0; i < arr.length; i++) arr[i] = randn() * scale;
    return arr;
  };
  return {
    inDim: INPUT_DIM,
    h1Dim: H1_DIM,
    h2Dim: H2_DIM,
    outDim: OUT_DIM,
    alpha: LEAKY_ALPHA,
    W1: initW(H1_DIM, INPUT_DIM),
    b1: new Float32Array(H1_DIM),
    W2: initW(H2_DIM, H1_DIM),
    b2: new Float32Array(H2_DIM),
    W3: initW(OUT_DIM, H2_DIM),
    b3: new Float32Array(OUT_DIM)
  };
}

/**
 * 特徴量ベクトルからスロット順の優勝確率を推論
 */
function forwardSlotProbs(net, feats, aliveCount, outSlotProbs) {
  const { W1, b1, W2, b2, W3, b3 } = net;
  const h1 = vnInferH1;
  const h2 = vnInferH2;
  const logits = vnInferLogits;

  // Layer 1: 135 -> 64 (LeakyReLU)
  for (let i = 0; i < H1_DIM; i++) {
    const off = i * INPUT_DIM;
    let sum = b1[i];
    for (let j = 0; j < INPUT_DIM; j++) {
      const x = feats[j];
      if (x !== 0) sum += W1[off + j] * x;
    }
    h1[i] = sum > 0 ? sum : sum * LEAKY_ALPHA;
  }

  // Layer 2: 64 -> 32 (LeakyReLU)
  for (let i = 0; i < H2_DIM; i++) {
    const off = i * H1_DIM;
    let sum = b2[i];
    for (let j = 0; j < H1_DIM; j++) sum += W2[off + j] * h1[j];
    h2[i] = sum > 0 ? sum : sum * LEAKY_ALPHA;
  }

  // Layer 3: 32 -> 4 (Masked Softmax over 0..aliveCount-1)
  let maxZ = -1e30;
  for (let i = 0; i < aliveCount; i++) {
    const off = i * H2_DIM;
    let sum = b3[i];
    for (let j = 0; j < H2_DIM; j++) sum += W3[off + j] * h2[j];
    logits[i] = sum;
    if (sum > maxZ) maxZ = sum;
  }

  let expSum = 0;
  for (let i = 0; i < aliveCount; i++) {
    const e = Math.exp(logits[i] - maxZ);
    outSlotProbs[i] = e;
    expSum += e;
  }
  const invSum = expSum > 0 ? 1.0 / expSum : (1.0 / aliveCount);
  for (let i = 0; i < aliveCount; i++) outSlotProbs[i] *= invSum;
  for (let i = aliveCount; i < 4; i++) outSlotProbs[i] = 0.0;
}

const vnTmpSlotProbs = new Float32Array(4);

/**
 * 盤面状態から4人それぞれの優勝確率 [p0, p1, p2, p3] を予測
 * @param {Object} net
 * @param {Object} state
 * @param {Float32Array|Array} [outProbs]
 * @returns {Float32Array|Array} [p0, p1, p2, p3]
 */
function predictWinProbs(net, state, outProbs = null) {
  const probs = outProbs || new Float32Array(4);
  probs[0] = 0; probs[1] = 0; probs[2] = 0; probs[3] = 0;

  if (state.winner !== null && state.winner !== undefined) {
    probs[state.winner] = 1.0;
    return probs;
  }

  const aliveCount = extractFeatures(state, vnInferFeats, vnInferSlots);
  if (aliveCount === 0) return probs;
  if (aliveCount === 1) {
    probs[vnInferSlots[0]] = 1.0;
    return probs;
  }

  forwardSlotProbs(net, vnInferFeats, aliveCount, vnTmpSlotProbs);
  for (let s = 0; s < aliveCount; s++) {
    probs[vnInferSlots[s]] = vnTmpSlotProbs[s];
  }
  return probs;
}

function packNetFloat32(net) {
  const total =
    net.W1.length + net.b1.length +
    net.W2.length + net.b2.length +
    net.W3.length + net.b3.length;
  const flat = new Float32Array(total);
  let off = 0;
  flat.set(net.W1, off); off += net.W1.length;
  flat.set(net.b1, off); off += net.b1.length;
  flat.set(net.W2, off); off += net.W2.length;
  flat.set(net.b2, off); off += net.b2.length;
  flat.set(net.W3, off); off += net.W3.length;
  flat.set(net.b3, off);
  const buf = Buffer.allocUnsafe(total * 4);
  for (let i = 0; i < total; i++) buf.writeFloatLE(flat[i], i * 4);
  return buf.toString('base64');
}

function unpackNetFloat32(b64) {
  const buf = Buffer.from(b64, 'base64');
  const total = buf.length / 4;
  const flat = new Float32Array(total);
  for (let i = 0; i < total; i++) flat[i] = buf.readFloatLE(i * 4);
  let off = 0;
  const slice = (len) => { const a = flat.slice(off, off + len); off += len; return a; };
  return {
    inDim: INPUT_DIM,
    h1Dim: H1_DIM,
    h2Dim: H2_DIM,
    outDim: OUT_DIM,
    alpha: LEAKY_ALPHA,
    W1: slice(H1_DIM * INPUT_DIM),
    b1: slice(H1_DIM),
    W2: slice(H2_DIM * H1_DIM),
    b2: slice(H2_DIM),
    W3: slice(OUT_DIM * H2_DIM),
    b3: slice(OUT_DIM)
  };
}

function saveNetJson(filePath, net, meta = {}) {
  const payload = {
    arch: { inDim: INPUT_DIM, h1Dim: H1_DIM, h2Dim: H2_DIM, outDim: OUT_DIM, alpha: LEAKY_ALPHA },
    meta,
    weightsB64: packNetFloat32(net)
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
}

function loadNetJson(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const net = unpackNetFloat32(raw.weightsB64);
  net.meta = raw.meta || {};
  return net;
}

/**
 * ブラウザ版スタンドアロンJSに埋め込む Value Network コード片を生成
 * （Node.js版と完全に同一の特徴抽出・推論を行う）
 */
function getBrowserValueNetCode(net) {
  const b64 = packNetFloat32(net);
  return `
// === v8.0 超軽量 Value Network (135 -> 64 -> 32 -> 4, Masked Softmax) ===
const VN_GLOBAL_DIM = ${GLOBAL_DIM}, VN_PLAYER_DIM = ${PLAYER_DIM}, VN_IN_DIM = ${INPUT_DIM};
const VN_H1_DIM = ${H1_DIM}, VN_H2_DIM = ${H2_DIM}, VN_OUT_DIM = ${OUT_DIM}, VN_ALPHA = ${LEAKY_ALPHA};
const VN_B64 = "${b64}";
const VN_NET = (function() {
  const bin = atob(VN_B64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const dv = new DataView(bytes.buffer);
  const total = bytes.length >>> 2;
  const flat = new Float32Array(total);
  for (let i = 0; i < total; i++) flat[i] = dv.getFloat32(i * 4, true);
  let off = 0;
  const sl = n => { const a = flat.slice(off, off + n); off += n; return a; };
  return {
    W1: sl(VN_H1_DIM * VN_IN_DIM), b1: sl(VN_H1_DIM),
    W2: sl(VN_H2_DIM * VN_H1_DIM), b2: sl(VN_H2_DIM),
    W3: sl(VN_OUT_DIM * VN_H2_DIM), b3: sl(VN_OUT_DIM)
  };
})();

const vnReachBuf = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const vnCells = new Int16Array(4), vnHearts = new Int8Array(4), vnWMask = new Uint8Array(4), vnDistCenter = new Int8Array(4);
const vnPairDmgSum = new Float32Array(16), vnPairKillRolls = new Uint8Array(16);
const vnOutDmgSum = new Float32Array(4), vnOutKillRolls = new Uint8Array(4);
const vnFeats = new Float32Array(VN_IN_DIM), vnSlots = new Int8Array(4);
const vnH1 = new Float32Array(VN_H1_DIM), vnH2 = new Float32Array(VN_H2_DIM), vnLogits = new Float32Array(VN_OUT_DIM);
const vnSlotProbs = new Float32Array(4), vnOutProbs = new Float32Array(4);

function vnExtractFeatures(sim, outFeats, outSlots) {
  outFeats.fill(0);
  const cur = sim.current & 3;
  let aliveCount = 0;
  for (let k = 0; k < 4; k++) { const idx = (cur + k) & 3; if (sim.players[idx].alive) outSlots[aliveCount++] = idx; }
  let deadPos = aliveCount;
  for (let k = 0; k < 4; k++) { const idx = (cur + k) & 3; if (!sim.players[idx].alive) outSlots[deadPos++] = idx; }
  if (aliveCount === 0) return 0;

  let totalResAll = 0, minCenterDist = 99;
  for (let s = 0; s < aliveCount; s++) {
    const p = sim.players[outSlots[s]];
    const cell = p.pos[1] * C + p.pos[0];
    vnCells[s] = cell; vnHearts[s] = p.heart;
    const dc = manhattan(p.pos, center);
    vnDistCenter[s] = dc;
    if (dc < minCenterDist) minCenterDist = dc;
    totalResAll += p.res.squirrel + p.res.wood + p.res.iron + p.res.powder + p.res.crystal;
    let shoeCnt = 0, ropeCnt = 0;
    for (let i = 0; i < p.tools.length; i++) { if (p.tools[i] === '靴') shoeCnt++; else if (p.tools[i] === 'ロープ') ropeCnt++; }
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
  }
  let crownLeaderCount = 0;
  for (let s = 0; s < aliveCount; s++) if (vnDistCenter[s] === minCenterDist) crownLeaderCount++;

  vnPairDmgSum.fill(0); vnPairKillRolls.fill(0); vnOutDmgSum.fill(0); vnOutKillRolls.fill(0);
  for (let a = 0; a < aliveCount; a++) {
    const wm = vnWMask[a];
    if (wm === 0) continue;
    const reachA = vnReachBuf[a];
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      let bestDmgRoll = 0, canKillRoll = 0;
      for (let t = 0; t < aliveCount; t++) {
        if (t === a) continue;
        const tCell = vnCells[t];
        let dmgVsT = 0;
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
        if (dmgVsT > 0) {
          const pi = a * 4 + t;
          vnPairDmgSum[pi] += dmgVsT;
          if (dmgVsT >= vnHearts[t]) { vnPairKillRolls[pi]++; canKillRoll = 1; }
          if (dmgVsT > bestDmgRoll) bestDmgRoll = dmgVsT;
        }
      }
      vnOutDmgSum[a] += bestDmgRoll;
      vnOutKillRolls[a] += canKillRoll;
    }
  }

  const crownRem = (5 - (sim.round % 5)) % 5;
  outFeats[0] = aliveCount === 2 ? 1.0 : 0.0;
  outFeats[1] = aliveCount === 3 ? 1.0 : 0.0;
  outFeats[2] = aliveCount === 4 ? 1.0 : 0.0;
  outFeats[3] = Math.min(sim.round, 60) / 60.0;
  outFeats[4] = crownRem === 0 ? 1.0 : 0.0;
  outFeats[5] = crownRem / 4.0;
  outFeats[6] = Math.min(totalResAll, 40) / 40.0;

  for (let s = 0; s < aliveCount; s++) {
    const p = sim.players[outSlots[s]];
    const cell = vnCells[s], base = VN_GLOBAL_DIM + s * VN_PLAYER_DIM;
    let cClub = 0, cBow = 0, cHammer = 0, cSword = 0, cBomb = 0, cStaff = 0, cGun = 0;
    for (let i = 0; i < p.weapons.length; i++) {
      switch (p.weapons[i]) {
        case '棍棒': cClub++; break; case '弓矢': cBow++; break; case 'ハンマー': cHammer++; break;
        case '剣': cSword++; break; case '爆弾': cBomb++; break; case '魔法の杖': cStaff++; break; case '銃砲': cGun++; break;
      }
    }
    let shoeCnt = 0, ropeCnt = 0;
    for (let i = 0; i < p.tools.length; i++) { if (p.tools[i] === '靴') shoeCnt++; else if (p.tools[i] === 'ロープ') ropeCnt++; }
    const rSq = p.res.squirrel, rWd = p.res.wood, rIr = p.res.iron, rPw = p.res.powder, rCr = p.res.crystal;
    const sumRes = rSq + rWd + rIr + rPw + rCr;
    const canCraft2 = (rCr >= 2 && rIr >= 1) || (rCr >= 1 && rPw >= 1 && rIr >= 1) || (rIr >= 1 && rWd >= 1 && rSq >= 1);
    let minEnemyDist = 24, survProb = 1.0, inDmgSum = 0.0;
    for (let e = 0; e < aliveCount; e++) {
      if (e === s) continue;
      const ep = sim.players[outSlots[e]];
      const md = Math.abs(p.pos[0] - ep.pos[0]) + Math.abs(p.pos[1] - ep.pos[1]);
      if (md < minEnemyDist) minEnemyDist = md;
      const pi = e * 4 + s;
      survProb *= (1.0 - vnPairKillRolls[pi] / 6.0);
      inDmgSum += vnPairDmgSum[pi] / 6.0;
    }
    const dv = DIST_TO_VILLAGE[cell], dcry = DIST_TO_RES.crystal[cell];
    outFeats[base + 0] = 1.0;
    outFeats[base + 1] = p.heart === 1 ? 1.0 : 0.0;
    outFeats[base + 2] = p.heart === 2 ? 1.0 : 0.0;
    outFeats[base + 3] = p.heart >= 3 ? 1.0 : 0.0;
    outFeats[base + 4] = cClub / 3.0; outFeats[base + 5] = cBow / 3.0; outFeats[base + 6] = cHammer / 3.0;
    outFeats[base + 7] = cSword / 3.0; outFeats[base + 8] = cBomb / 3.0; outFeats[base + 9] = cStaff / 3.0; outFeats[base + 10] = cGun / 3.0;
    outFeats[base + 11] = p.weapons.length / 3.0;
    outFeats[base + 12] = (cSword + cStaff + cGun) > 0 ? 1.0 : 0.0;
    outFeats[base + 13] = shoeCnt / 2.0; outFeats[base + 14] = ropeCnt / 2.0;
    outFeats[base + 15] = rSq / 8.0; outFeats[base + 16] = rWd / 8.0; outFeats[base + 17] = rIr / 8.0; outFeats[base + 18] = rPw / 8.0; outFeats[base + 19] = rCr / 8.0;
    outFeats[base + 20] = canCraft2 ? 1.0 : 0.0;
    outFeats[base + 21] = Math.min(sumRes, 16) / 16.0;
    outFeats[base + 22] = vnDistCenter[s] / 12.0;
    outFeats[base + 23] = vnDistCenter[s] === minCenterDist ? (1.0 / crownLeaderCount) : 0.0;
    outFeats[base + 24] = (dv < 15 ? dv : 15) / 15.0;
    outFeats[base + 25] = MOBILITY_SCORE[cell];
    outFeats[base + 26] = (dcry < 15 ? dcry : 15) / 15.0;
    outFeats[base + 27] = (minEnemyDist < 16 ? minEnemyDist : 16) / 16.0;
    outFeats[base + 28] = vnOutKillRolls[s] / 6.0;
    outFeats[base + 29] = (vnOutDmgSum[s] / 6.0) / 2.0;
    outFeats[base + 30] = 1.0 - survProb;
    outFeats[base + 31] = (inDmgSum < 4.0 ? inDmgSum : 4.0) / 4.0;
  }
  return aliveCount;
}

function predictWinProbs(sim) {
  vnOutProbs[0] = 0; vnOutProbs[1] = 0; vnOutProbs[2] = 0; vnOutProbs[3] = 0;
  if (sim.winner !== null && sim.winner !== undefined) { vnOutProbs[sim.winner] = 1.0; return vnOutProbs; }
  const aliveCount = vnExtractFeatures(sim, vnFeats, vnSlots);
  if (aliveCount === 0) return vnOutProbs;
  if (aliveCount === 1) { vnOutProbs[vnSlots[0]] = 1.0; return vnOutProbs; }

  const { W1, b1, W2, b2, W3, b3 } = VN_NET;
  for (let i = 0; i < VN_H1_DIM; i++) {
    const off = i * VN_IN_DIM;
    let sum = b1[i];
    for (let j = 0; j < VN_IN_DIM; j++) { const x = vnFeats[j]; if (x !== 0) sum += W1[off + j] * x; }
    vnH1[i] = sum > 0 ? sum : sum * VN_ALPHA;
  }
  for (let i = 0; i < VN_H2_DIM; i++) {
    const off = i * VN_H1_DIM;
    let sum = b2[i];
    for (let j = 0; j < VN_H1_DIM; j++) sum += W2[off + j] * vnH1[j];
    vnH2[i] = sum > 0 ? sum : sum * VN_ALPHA;
  }
  let maxZ = -1e30;
  for (let i = 0; i < aliveCount; i++) {
    const off = i * VN_H2_DIM;
    let sum = b3[i];
    for (let j = 0; j < VN_H2_DIM; j++) sum += W3[off + j] * vnH2[j];
    vnLogits[i] = sum;
    if (sum > maxZ) maxZ = sum;
  }
  let expSum = 0;
  for (let i = 0; i < aliveCount; i++) { const e = Math.exp(vnLogits[i] - maxZ); vnSlotProbs[i] = e; expSum += e; }
  const invSum = expSum > 0 ? 1.0 / expSum : (1.0 / aliveCount);
  for (let s = 0; s < aliveCount; s++) vnOutProbs[vnSlots[s]] = vnSlotProbs[s] * invSum;
  return vnOutProbs;
}
`;
}

module.exports = {
  GLOBAL_DIM,
  PLAYER_DIM,
  INPUT_DIM,
  H1_DIM,
  H2_DIM,
  OUT_DIM,
  LEAKY_ALPHA,
  extractFeatures,
  createRandomNet,
  forwardSlotProbs,
  predictWinProbs,
  packNetFloat32,
  unpackNetFloat32,
  saveNetJson,
  loadNetJson,
  getBrowserValueNetCode
};

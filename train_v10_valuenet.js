/* 素材サバイバル CPU v10.0 ValueNet (Slot-Shared Residual MLP) + PolicyNet v10 学習スクリプト
 *
 * 特徴:
 *  1) 100%探索ベース自己対局 (mcts_multi + mcts_vs_v9 + duel_endgame + duel_balanced)
 *  2) 軌道 TD(λ) 教師信号 + MCTS ルート訪問ソフト分布による PolicyNet 軟蒸留 (KL)
 *  3) リプレイバッファ保存/読込 (--save-data / --replay) による多世代 Expert Iteration
 *  4) 同一ホールドアウト検証セット上で現行 v9.0 ValueNet との直接比較を毎回出力
 *
 * 使い方:
 *   node train_v10_valuenet.js --init-net=v9_valuenet.json --out=v10_valuenet_g1.json --save-data=v10_data_g1.bin
 *   node train_v10_valuenet.js --init-net=v10_valuenet_g1.json --replay=v10_data_g1.bin --out=v10_valuenet_g2.json --save-data=v10_data_g2.bin
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const Sim = require('./sim_engine.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');
const PolicyV9 = require('./cpu_policy_v9.js');
const PolicyV10 = require('./cpu_policy_v10.js');
const VN9 = require('./value_net_v9.js');
const VN10 = require('./value_net_v10.js');

const { R, CARDINAL_DIRS, RECIPES, cellType, mountainResource, canHitAt, hammerKnockDest, createRng } = Sim;

function addRes(p, k, n) { const v = p.res[k] + n; p.res[k] = v > 8 ? 8 : v; }
function trimInv(state, player, policy, protW) {
  while (player.weapons.length > 3) {
    let idx = policy && policy.chooseDiscard ? policy.chooseDiscard(state, player.index, 'weapon', protW) : -1;
    if (idx < 0 || idx >= player.weapons.length) idx = player.weapons.length - 1;
    player.weapons.splice(idx, 1);
  }
  while (player.tools.length > 2) {
    let idx = policy && policy.chooseDiscard ? policy.chooseDiscard(state, player.index, 'tool', null) : -1;
    if (idx < 0 || idx >= player.tools.length) idx = player.tools.length - 1;
    player.tools.splice(idx, 1);
  }
}
function applyDamageLocal(state, targetIdx, dmg, attacker, policies) {
  const q = state.players[targetIdx]; if (!q.alive) return; q.heart -= dmg;
  if (q.heart <= 0) {
    q.heart = 0; q.alive = false;
    for (let i = 0; i < 5; i++) { const k = R[i]; addRes(attacker, k, q.res[k]); q.res[k] = 0; }
    for (let i = 0; i < q.weapons.length; i++) attacker.weapons.push(q.weapons[i]);
    for (let i = 0; i < q.tools.length; i++) attacker.tools.push(q.tools[i]);
    q.weapons.length = 0; q.tools.length = 0;
    trimInv(state, attacker, policies[attacker.index], null);
  }
}
function smartHammerDirLocal(state, target) {
  let best = CARDINAL_DIRS[0], bestScore = -1e9;
  for (let i = 0; i < 4; i++) {
    const d = CARDINAL_DIRS[i], [x, y] = hammerKnockDest(target.pos, d.dx, d.dy);
    let nearest = 99;
    for (let j = 0; j < 4; j++) { const p = state.players[j]; if (p.alive && p !== target) { const md = Math.abs(p.pos[0]-x)+Math.abs(p.pos[1]-y); if (md < nearest) nearest = md; } }
    const sc = nearest * 2 + Math.abs(x - 6) + Math.abs(y - 6);
    if (sc > bestScore) { bestScore = sc; best = d; }
  }
  return best;
}
function runCrownLocal(state, policies, rng) {
  const alive = []; let minD = 99;
  for (let i = 0; i < 4; i++) { const p = state.players[i]; if (!p.alive) continue; alive.push(p); const d = Math.abs(p.pos[0]-6)+Math.abs(p.pos[1]-6); if (d < minD) minD = d; }
  if (alive.length <= 1) return;
  let cands = alive.filter(p => Math.abs(p.pos[0]-6)+Math.abs(p.pos[1]-6) === minD);
  while (cands.length > 1) {
    let maxR = 0; const rolls = cands.map(p => { const d = 1 + Math.floor(rng()*6); if (d > maxR) maxR = d; return { p, d }; });
    cands = rolls.filter(x => x.d === maxR).map(x => x.p);
  }
  const winner = cands[0], k = policies[winner.index].crownChoice(state, winner.index);
  let got = 0; for (let i = 0; i < 4; i++) { const p = state.players[i]; if (p !== winner && p.alive) { got += p.res[k]; p.res[k] = 0; } }
  addRes(winner, k, got);
}
function cloneStateLocal(src) {
  return {
    players: src.players.map((p, i) => ({
      index: i, pos: [p.pos[0], p.pos[1]], heart: p.heart,
      res: { squirrel: p.res.squirrel, wood: p.res.wood, iron: p.res.iron, powder: p.res.powder, crystal: p.res.crystal },
      weapons: p.weapons.slice(), tools: p.tools.slice(), alive: p.alive
    })),
    current: src.current, round: src.round, winner: src.winner
  };
}

function runRecordedGameV10(policies, seed, opts) {
  const { initialState = null, isVal = false, recordPolicy = true, maxRounds = 120, tdLambda = 0.72 } = opts;
  const rng = createRng(seed);
  const roll6 = () => 1 + Math.floor(rng() * 6);
  const state = initialState ? cloneStateLocal(initialState) : {
    players: [0, 1, 2, 3].map(i => ({
      index: i, pos: [Sim.STARTS[i][0], Sim.STARTS[i][1]], heart: 3,
      res: { squirrel: 0, wood: 0, iron: 0, powder: 0, crystal: 0 },
      weapons: ['棍棒'], tools: ['靴'], alive: true
    })),
    current: 0, round: 1, winner: null
  };

  const trajectory = []; // { snap, searchProbs4, aliveCount }
  const polGroups = [];

  while (state.winner === null && state.round <= maxRounds) {
    const cur = state.current, p = state.players[cur];
    if (p.alive) {
      let aliveCount = 0; for (let i = 0; i < 4; i++) if (state.players[i].alive) aliveCount++;
      const crownRem = (5 - (state.round % 5)) % 5;
      const crownMult = (crownRem <= 1) ? 1.25 : 1.0;
      const baseProb = aliveCount === 2 ? 1.0 : aliveCount === 3 ? 0.78 : 0.62;
      const shouldSample = (state.round >= 2 || initialState !== null) && aliveCount >= 2 && (rng() < Math.min(1.0, baseProb * crownMult));

      let preSnap = null;
      if (shouldSample) {
        const slots = new Int8Array(4);
        const feats = new Float32Array(aliveCount === 2 ? VN10.DUEL_RAW_DIM : VN10.MULTI_RAW_DIM);
        const ac = VN10.extractFeatures(state, feats, slots);
        let feats9 = null;
        if (isVal && ac >= 2) {
          feats9 = new Float32Array(ac === 2 ? VN9.DUEL_IN_DIM : VN9.MULTI_IN_DIM);
          VN9.extractFeatures(state, feats9, new Int8Array(4));
        }
        if (ac >= 2) preSnap = { feats, feats9, slots, aliveCount: ac, isCrownPhase: crownRem <= 1 ? 1 : 0 };
      }

      const roll = roll6();
      if (roll === 1) { const ex = roll6(); addRes(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }

      const pol = policies[cur];
      const meta = pol.choosePlanWithMeta(state, cur, roll, false, rng);
      const plan = meta.plan;
      const sp = meta.searchProbs;
      const spCopy = sp ? new Float32Array([sp[0], sp[1], sp[2], sp[3]]) : null;

      trajectory.push({ snap: preSnap, sp4: spCopy, aliveCount });

      // PolicyNet 軟蒸留サンプル記録 (MCTS policyTarget をそのまま使用！)
      if (recordPolicy && meta.candidates && meta.candidates.length >= 2 && meta.policyTarget && meta.chosenIdx >= 0 && rng() < 0.42) {
        const M = Math.min(meta.candidates.length, 16);
        if (meta.chosenIdx < M) {
          const slice = M === meta.candidates.length ? meta.candidates : meta.candidates.slice(0, M);
          const actFeats = new Float32Array(M * VN10.POLICY_IN_DIM);
          VN10.extractActionFeatures(slice, state, cur, actFeats);
          const tgtP = new Float32Array(M);
          let pSum = 0;
          for (let i = 0; i < M; i++) { tgtP[i] = meta.policyTarget[i] || 0; pSum += tgtP[i]; }
          if (pSum > 1e-6) for (let i = 0; i < M; i++) tgtP[i] /= pSum;
          else tgtP[meta.chosenIdx] = 1.0;
          polGroups.push({ m: M, chosen: meta.chosenIdx, feats: actFeats, targetP: tgtP });
        }
      }

      if (plan) {
        const su = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
        for (let s = 0; s < su; s++) { const i = p.tools.indexOf('靴'); if (i >= 0) p.tools.splice(i, 1); }
        const ru = plan.ropeUses !== undefined ? plan.ropeUses : (plan.rope ? 1 : 0);
        for (let r = 0; r < ru; r++) { const i = p.tools.indexOf('ロープ'); if (i >= 0) p.tools.splice(i, 1); }
        p.pos = [plan.x, plan.y];
      }
      const sq = cellType(p.pos[0], p.pos[1]);
      if (sq === 'forest') { const d = roll6(); addRes(p, (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2)); }
      else if (sq === 'mountain') { const d = roll6(); if (d > 1) addRes(p, mountainResource(p.pos[0], p.pos[1]), d <= 3 ? 1 : d <= 5 ? 2 : 3); }
      else if (sq === 'village' && plan && plan.craft && plan.craft.length) {
        for (let ci = 0; ci < plan.craft.length; ci++) {
          const name = plan.craft[ci], r = RECIPES[name]; if (!r) continue;
          let ok = true; for (const k in r.cost) if (p.res[k] < r.cost[k]) { ok = false; break; }
          if (!ok) continue;
          for (const k in r.cost) p.res[k] -= r.cost[k];
          (r.kind === 'weapon' ? p.weapons : p.tools).push(name);
        }
        if (plan.discardWeapons) for (let di = 0; di < plan.discardWeapons.length && p.weapons.length > 3; di++) { const i = p.weapons.indexOf(plan.discardWeapons[di]); if (i >= 0) p.weapons.splice(i, 1); }
        if (plan.discardTools) for (let di = 0; di < plan.discardTools.length && p.tools.length > 2; di++) { const i = p.tools.indexOf(plan.discardTools[di]); if (i >= 0) p.tools.splice(i, 1); }
        trimInv(state, p, policies[cur], plan.attack ? plan.attack.weapon : null);
      }
      if (plan && plan.attack) {
        const atk = plan.attack; let wi = atk.weaponIndex;
        if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
        if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
          const r = RECIPES[atk.weapon]; p.weapons.splice(wi, 1);
          if (r.range === 'bomb') {
            const d = atk.dir || CARDINAL_DIRS[0], bx = p.pos[0] + d.dx*3, by = p.pos[1] + d.dy*3;
            if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) for (let j = 0; j < 4; j++) { if (j === cur) continue; const q = state.players[j]; if (q.alive && Math.abs(q.pos[0]-bx)+Math.abs(q.pos[1]-by) <= 1) applyDamageLocal(state, j, r.dmg, p, policies); }
          } else {
            const ti = atk.targetIndex, t = state.players[ti];
            if (t && t.alive && canHitAt(p.pos, t.pos, atk.weapon)) {
              const dx = t.pos[0]-p.pos[0], dy = t.pos[1]-p.pos[1];
              applyDamageLocal(state, ti, r.dmg, p, policies);
              if (r.knock && t.alive) {
                let sx = dx>0?1:dx<0?-1:0, sy = dy>0?1:dy<0?-1:0;
                if (!sx && !sy) { const d = atk.dir || smartHammerDirLocal(state, t); sx = d.dx; sy = d.dy; }
                const dest = hammerKnockDest(t.pos, sx, sy); t.pos[0] = dest[0]; t.pos[1] = dest[1];
              }
            }
          }
        }
      }
      let ac = 0, last = -1; for (let i = 0; i < 4; i++) if (state.players[i].alive) { ac++; last = i; }
      if (ac === 1) { state.winner = last; break; }
    }
    let next = cur; do { next = (next + 1) % 4; } while (!state.players[next].alive && next !== cur);
    if (next <= cur) { if (state.round % 5 === 0) runCrownLocal(state, policies, rng); state.round++; }
    state.current = next;
  }

  if (state.winner === null) return null;
  const winnerIdx = state.winner;

  // 軌道 TD(λ) ターゲットを後ろ向きに計算！
  const G = new Float32Array([0, 0, 0, 0]);
  G[winnerIdx] = 1.0;
  const duelOut = [], multiOut = [];

  for (let t = trajectory.length - 1; t >= 0; t--) {
    const tr = trajectory[t];
    if (tr.sp4) {
      for (let i = 0; i < 4; i++) G[i] = (1.0 - tdLambda) * tr.sp4[i] + tdLambda * G[i];
    }
    if (!tr.snap) continue;
    const s = tr.snap;
    let winSlot = -1;
    for (let k = 0; k < s.aliveCount; k++) if (s.slots[k] === winnerIdx) { winSlot = k; break; }
    if (winSlot < 0) continue;

    const softSlots = new Float32Array(4);
    let sum = 0;
    for (let k = 0; k < s.aliveCount; k++) {
      const v = Math.max(0.002, G[s.slots[k]]);
      softSlots[k] = v; sum += v;
    }
    if (sum > 0) for (let k = 0; k < s.aliveCount; k++) softSlots[k] /= sum;

    const item = { feats: s.feats, feats9: s.feats9, aliveCount: s.aliveCount, winSlot, isCrownPhase: s.isCrownPhase, softSlots, hasSoft: 1 };
    if (s.aliveCount === 2) duelOut.push(item); else multiOut.push(item);
  }
  return { duel: duelOut, multi: multiOut, pol: polGroups };
}

// =========================================================================
// 学習・評価ロジック（Slot-Shared Encoder + Residual Trunk 厳密逆伝播）
// =========================================================================
function cloneNetV10(net) {
  return {
    ...net,
    WEnc: new Float32Array(net.WEnc), bEnc: new Float32Array(net.bEnc),
    W1: new Float32Array(net.W1), b1: new Float32Array(net.b1),
    W2: new Float32Array(net.W2), b2: new Float32Array(net.b2),
    W3: new Float32Array(net.W3), b3: new Float32Array(net.b3),
    W4: new Float32Array(net.W4), b4: new Float32Array(net.b4)
  };
}

function evalDuelV10(net, data) {
  const { n, X, target, crownPh } = data;
  if (n === 0) return { ce: 0, brier: 0, acc: 0, crown: { n: 0, ce: 0, acc: 0 } };
  const RAW = VN10.DUEL_RAW_DIM;
  let ceSum = 0, brierSum = 0, accHit = 0, cN = 0, cCe = 0, cAcc = 0;
  for (let idx = 0; idx < n; idx++) {
    const p0 = VN10.forwardDuelProb(net, X.subarray(idx * RAW, (idx + 1) * RAW), null);
    const y = target[idx], pWin = y === 0 ? p0 : (1.0 - p0);
    const ce = -Math.log(Math.max(1e-7, pWin)), pred = p0 >= 0.5 ? 0 : 1, d0 = p0 - (y === 0 ? 1.0 : 0.0);
    ceSum += ce; brierSum += 2.0 * d0 * d0; if (pred === y) accHit++;
    if (crownPh[idx]) { cN++; cCe += ce; if (pred === y) cAcc++; }
  }
  return { ce: ceSum / n, brier: brierSum / n, acc: accHit / n, crown: { n: cN, ce: cN ? cCe / cN : 0, acc: cN ? cAcc / cN : 0 } };
}

function trainDuelNetV10(trainData, valData, cfg) {
  const { lambdaSoft, seedOffset, epochs, batchSize, initLr, minLr, weightDecay, dropout = 0.0 } = cfg;
  const net = VN10.createRandomDuelNet(20261202 + seedOffset);
  const PD = VN10.PLAYER_DIM, ED = VN10.ENC_DIM, DG = VN10.DUEL_GLOBAL_DIM, DP = VN10.DUEL_PAIR_DIM;
  const TIN = VN10.DUEL_TRUNK_IN, H1 = VN10.DUEL_H1, H2 = VN10.DUEL_H2, H3 = VN10.DUEL_H3, RAW = VN10.DUEL_RAW_DIM, A = VN10.LEAKY_ALPHA;

  const params = [net.WEnc, net.bEnc, net.W1, net.b1, net.W2, net.b2, net.W3, net.b3, net.W4, net.b4];
  const isWeight = [true, false, true, false, true, false, true, false, true, false];
  const grads = params.map(p => new Float32Array(p.length));
  const adamM = params.map(p => new Float32Array(p.length));
  const adamV = params.map(p => new Float32Array(p.length));
  const [gWEnc, gbEnc, gW1, gb1, gW2, gb2, gW3, gb3, gW4, gb4] = grads;

  const e0Pre = new Float32Array(ED), e1Pre = new Float32Array(ED);
  const tIn = new Float32Array(TIN);
  const h1Pre = new Float32Array(H1), h1 = new Float32Array(H1), m1 = new Float32Array(H1);
  const h2Pre = new Float32Array(H2), h2 = new Float32Array(H2), m2 = new Float32Array(H2);
  const h3Pre = new Float32Array(H3), h3 = new Float32Array(H3);
  const dH3 = new Float32Array(H3), dH2 = new Float32Array(H2), dH1 = new Float32Array(H1), dTIn = new Float32Array(TIN);
  const keepProb = 1.0 - dropout, invKeep = dropout > 0 ? (1.0 / keepProb) : 1.0;

  const N = trainData.n, order = new Int32Array(N); for (let i = 0; i < N; i++) order[i] = i;
  const shufRng = createRng(777101 + seedOffset);
  let bestValCE = 1e9, bestNet = cloneNetV10(net), bestMetrics = null, step = 0;
  const logs = [];

  for (let epoch = 1; epoch <= epochs; epoch++) {
    for (let i = N - 1; i > 0; i--) { const j = Math.floor(shufRng() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }
    const prog = (epoch - 1) / Math.max(1, epochs - 1);
    const lr = minLr + 0.5 * (initLr - minLr) * (1.0 + Math.cos(Math.PI * prog));
    let trainLoss = 0;
    for (let start = 0; start < N; start += batchSize) {
      const end = Math.min(N, start + batchSize), bs = end - start;
      for (let pi = 0; pi < grads.length; pi++) grads[pi].fill(0);
      const { WEnc, bEnc, W1, b1, W2, b2, W3, b3, W4, b4 } = net;
      const X = trainData.X, targetArr = trainData.target, hasSoftArr = trainData.hasSoft, softArr = trainData.soft;
      for (let bi = start; bi < end; bi++) {
        const idx = order[bi], xOff = idx * RAW;
        const yHard0 = targetArr[idx] === 0 ? 1.0 : 0.0;
        const y0 = (lambdaSoft > 0 && hasSoftArr[idx]) ? ((1.0 - lambdaSoft) * yHard0 + lambdaSoft * softArr[idx * 4]) : yHard0;

        // Forward: Global + Shared Encoder(P0, P1, P0-P1) + Pair
        for (let i = 0; i < DG; i++) tIn[i] = X[xOff + i];
        const p0Off = xOff + DG, p1Off = p0Off + PD;
        const e0Off = DG, e1Off = e0Off + ED, edOff = e1Off + ED;
        for (let i = 0; i < ED; i++) {
          const wOff = i * PD; let s0 = bEnc[i], s1 = bEnc[i];
          for (let j = 0; j < PD; j++) { const wv = WEnc[wOff + j]; s0 += wv * X[p0Off + j]; s1 += wv * X[p1Off + j]; }
          e0Pre[i] = s0; e1Pre[i] = s1;
          const v0 = s0 > 0 ? s0 : s0 * A, v1 = s1 > 0 ? s1 : s1 * A;
          tIn[e0Off + i] = v0; tIn[e1Off + i] = v1; tIn[edOff + i] = v0 - v1;
        }
        const prSrc = xOff + DG + 2 * PD, prDst = edOff + ED;
        for (let i = 0; i < DP; i++) tIn[prDst + i] = X[prSrc + i];

        if (dropout > 0) {
          for (let i = 0; i < H1; i++) { const off = i * TIN; let s = b1[i]; for (let j = 0; j < TIN; j += 4) s += W1[off+j]*tIn[j]+W1[off+j+1]*tIn[j+1]+W1[off+j+2]*tIn[j+2]+W1[off+j+3]*tIn[j+3]; h1Pre[i] = s; const mk = shufRng() < keepProb ? invKeep : 0.0; m1[i] = mk; h1[i] = (s > 0 ? s : s * A) * mk; }
          for (let i = 0; i < H2; i++) { const off = i * H1; let s = b2[i]; for (let j = 0; j < H1; j += 4) s += W2[off+j]*h1[j]+W2[off+j+1]*h1[j+1]+W2[off+j+2]*h1[j+2]+W2[off+j+3]*h1[j+3]; h2Pre[i] = s; const mk = shufRng() < keepProb ? invKeep : 0.0; m2[i] = mk; h2[i] = ((s > 0 ? s : s * A) + h1[i]) * mk; }
        } else {
          for (let i = 0; i < H1; i++) { const off = i * TIN; let s = b1[i]; for (let j = 0; j < TIN; j += 4) s += W1[off+j]*tIn[j]+W1[off+j+1]*tIn[j+1]+W1[off+j+2]*tIn[j+2]+W1[off+j+3]*tIn[j+3]; h1Pre[i] = s; h1[i] = s > 0 ? s : s * A; }
          for (let i = 0; i < H2; i++) { const off = i * H1; let s = b2[i]; for (let j = 0; j < H1; j += 4) s += W2[off+j]*h1[j]+W2[off+j+1]*h1[j+1]+W2[off+j+2]*h1[j+2]+W2[off+j+3]*h1[j+3]; h2Pre[i] = s; h2[i] = (s > 0 ? s : s * A) + h1[i]; }
        }
        for (let i = 0; i < H3; i++) { const off = i * H2; let s = b3[i]; for (let j = 0; j < H2; j += 4) s += W3[off+j]*h2[j]+W3[off+j+1]*h2[j+1]+W3[off+j+2]*h2[j+2]+W3[off+j+3]*h2[j+3]; h3Pre[i] = s; h3[i] = s > 0 ? s : s * A; }
        let z = b4[0]; for (let j = 0; j < H3; j++) z += W4[j] * h3[j];
        const p0 = 1.0 / (1.0 + Math.exp(-Math.max(-20, Math.min(20, z))));
        trainLoss += -(y0 * Math.log(Math.max(1e-7, p0)) + (1.0 - y0) * Math.log(Math.max(1e-7, 1.0 - p0)));

        // Backward
        const dz = p0 - y0; gb4[0] += dz;
        for (let j = 0; j < H3; j++) { gW4[j] += dz * h3[j]; dH3[j] = dz * W4[j]; }
        dH2.fill(0);
        for (let i = 0; i < H3; i++) { const dh = dH3[i] * (h3Pre[i] > 0 ? 1.0 : A); gb3[i] += dh; const off = i * H2; for (let j = 0; j < H2; j++) { gW3[off+j] += dh * h2[j]; dH2[j] += dh * W3[off+j]; } }
        if (dropout > 0) for (let j = 0; j < H2; j++) dH2[j] *= m2[j];
        for (let j = 0; j < H1; j++) dH1[j] = dH2[j];
        for (let i = 0; i < H2; i++) { const dh = dH2[i] * (h2Pre[i] > 0 ? 1.0 : A); gb2[i] += dh; const off = i * H1; for (let j = 0; j < H1; j++) { gW2[off+j] += dh * h1[j]; dH1[j] += dh * W2[off+j]; } }
        if (dropout > 0) for (let j = 0; j < H1; j++) dH1[j] *= m1[j];
        dTIn.fill(0);
        for (let i = 0; i < H1; i++) { const dh = dH1[i] * (h1Pre[i] > 0 ? 1.0 : A); gb1[i] += dh; const off = i * TIN; for (let j = 0; j < TIN; j++) { gW1[off+j] += dh * tIn[j]; dTIn[j] += dh * W1[off+j]; } }
        // Shared Encoder backprop (e0 + (e0-e1) and e1 - (e0-e1))
        for (let i = 0; i < ED; i++) {
          const de0 = (dTIn[e0Off + i] + dTIn[edOff + i]) * (e0Pre[i] > 0 ? 1.0 : A);
          const de1 = (dTIn[e1Off + i] - dTIn[edOff + i]) * (e1Pre[i] > 0 ? 1.0 : A);
          gbEnc[i] += de0 + de1;
          const off = i * PD;
          for (let j = 0; j < PD; j++) gWEnc[off + j] += de0 * X[p0Off + j] + de1 * X[p1Off + j];
        }
      }
      step++;
      const invBs = 1.0 / bs, bc1 = 1.0 - Math.pow(0.9, step), bc2 = 1.0 - Math.pow(0.999, step), stepSize = lr / bc1;
      let gNormSq = 0;
      for (let pi = 0; pi < grads.length; pi++) { const G = grads[pi]; for (let i = 0; i < G.length; i++) { const v = G[i] * invBs; gNormSq += v * v; } }
      const clip = gNormSq > 25.0 ? (5.0 / Math.sqrt(gNormSq)) : 1.0;
      const scale = invBs * clip;
      for (let pi = 0; pi < params.length; pi++) {
        const P = params[pi], G = grads[pi], M = adamM[pi], V = adamV[pi], wd = isWeight[pi] ? weightDecay : 0.0;
        for (let i = 0; i < P.length; i++) { const g = G[i] * scale, m = 0.9 * M[i] + 0.1 * g, v = 0.999 * V[i] + 0.001 * g * g; M[i] = m; V[i] = v; P[i] = P[i] * (1.0 - lr * wd) - stepSize * (m / (Math.sqrt(v / bc2) + 1e-8)); }
      }
    }
    const val = evalDuelV10(net, valData);
    let star = '';
    if (val.ce < bestValCE) { bestValCE = val.ce; bestNet = cloneNetV10(net); bestMetrics = val; star = ' ★'; }
    if (epoch <= 2 || epoch % 4 === 0 || epoch === epochs || star) {
      logs.push(`  [Duel-v10 λ=${lambdaSoft.toFixed(2)}] Ep ${String(epoch).padStart(2, '0')}/${epochs} | Tr=${(trainLoss / N).toFixed(4)} | ValCE=${val.ce.toFixed(4)} | Acc=${(val.acc * 100).toFixed(2)}% | Brier=${val.brier.toFixed(4)}${star}`);
    }
  }
  return { bestNet, bestMetrics, logs };
}

function evalMultiV10(net, data) {
  const { n, X, alive, target, crownPh } = data;
  if (n === 0) return { ce: 0, brier: 0, acc: 0, crown: { n: 0, ce: 0, acc: 0 }, phase: {} };
  const RAW = VN10.MULTI_RAW_DIM, probs = new Float32Array(4);
  let ceSum = 0, brierSum = 0, accHit = 0, cN = 0, cCe = 0, cAcc = 0;
  const phase = { 3: { n: 0, ce: 0, acc: 0 }, 4: { n: 0, ce: 0, acc: 0 } };
  for (let idx = 0; idx < n; idx++) {
    const ac = alive[idx], y = target[idx];
    VN10.forwardMultiSlotProbs(net, X.subarray(idx * RAW, (idx + 1) * RAW), ac, probs, null);
    let bestI = 0, bestP = -1;
    for (let i = 0; i < ac; i++) { if (probs[i] > bestP) { bestP = probs[i]; bestI = i; } const diff = probs[i] - (i === y ? 1.0 : 0.0); brierSum += diff * diff; }
    const ce = -Math.log(Math.max(1e-7, probs[y]));
    ceSum += ce; if (bestI === y) accHit++;
    if (crownPh[idx]) { cN++; cCe += ce; if (bestI === y) cAcc++; }
    const ph = phase[ac]; if (ph) { ph.n++; ph.ce += ce; if (bestI === y) ph.acc++; }
  }
  return { ce: ceSum / n, brier: brierSum / n, acc: accHit / n, crown: { n: cN, ce: cN ? cCe / cN : 0, acc: cN ? cAcc / cN : 0 }, phase };
}

function trainMultiNetV10(trainData, valData, cfg) {
  const { lambdaSoft, seedOffset, epochs, batchSize, initLr, minLr, weightDecay, dropout = 0.0 } = cfg;
  const net = VN10.createRandomMultiNet(20261201 + seedOffset);
  const PD = VN10.PLAYER_DIM, ED = VN10.ENC_DIM, MG = VN10.MULTI_GLOBAL_DIM, MP = VN10.MULTI_PAIR_DIM;
  const TIN = VN10.MULTI_TRUNK_IN, H1 = VN10.MULTI_H1, H2 = VN10.MULTI_H2, H3 = VN10.MULTI_H3, OUT = VN10.MULTI_OUT, RAW = VN10.MULTI_RAW_DIM, A = VN10.LEAKY_ALPHA;

  const params = [net.WEnc, net.bEnc, net.W1, net.b1, net.W2, net.b2, net.W3, net.b3, net.W4, net.b4];
  const isWeight = [true, false, true, false, true, false, true, false, true, false];
  const grads = params.map(p => new Float32Array(p.length));
  const adamM = params.map(p => new Float32Array(p.length));
  const adamV = params.map(p => new Float32Array(p.length));
  const [gWEnc, gbEnc, gW1, gb1, gW2, gb2, gW3, gb3, gW4, gb4] = grads;

  const ePre = new Float32Array(4 * ED), tIn = new Float32Array(TIN);
  const h1Pre = new Float32Array(H1), h1 = new Float32Array(H1), m1 = new Float32Array(H1);
  const h2Pre = new Float32Array(H2), h2 = new Float32Array(H2), m2 = new Float32Array(H2);
  const h3Pre = new Float32Array(H3), h3 = new Float32Array(H3);
  const logits = new Float32Array(OUT), probs = new Float32Array(OUT);
  const dH3 = new Float32Array(H3), dH2 = new Float32Array(H2), dH1 = new Float32Array(H1), dTIn = new Float32Array(TIN);
  const keepProb = 1.0 - dropout, invKeep = dropout > 0 ? (1.0 / keepProb) : 1.0;

  const N = trainData.n, order = new Int32Array(N); for (let i = 0; i < N; i++) order[i] = i;
  const shufRng = createRng(888101 + seedOffset);
  let bestValCE = 1e9, bestNet = cloneNetV10(net), bestMetrics = null, step = 0;
  const logs = [];

  for (let epoch = 1; epoch <= epochs; epoch++) {
    for (let i = N - 1; i > 0; i--) { const j = Math.floor(shufRng() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }
    const prog = (epoch - 1) / Math.max(1, epochs - 1);
    const lr = minLr + 0.5 * (initLr - minLr) * (1.0 + Math.cos(Math.PI * prog));
    let trainLoss = 0;
    for (let start = 0; start < N; start += batchSize) {
      const end = Math.min(N, start + batchSize), bs = end - start;
      for (let pi = 0; pi < grads.length; pi++) grads[pi].fill(0);
      const { WEnc, bEnc, W1, b1, W2, b2, W3, b3, W4, b4 } = net;
      const X = trainData.X, aliveArr = trainData.alive, targetArr = trainData.target, hasSoftArr = trainData.hasSoft, softArr = trainData.soft;
      for (let bi = start; bi < end; bi++) {
        const idx = order[bi], xOff = idx * RAW, ac = aliveArr[idx], y = targetArr[idx];
        const useSoft = (lambdaSoft > 0 && hasSoftArr[idx]), sOff = idx * 4;

        for (let i = 0; i < MG; i++) tIn[i] = X[xOff + i];
        for (let s = 0; s < ac; s++) {
          const pOff = xOff + MG + s * PD, eo = s * ED, tEo = MG + eo;
          for (let i = 0; i < ED; i++) {
            const wOff = i * PD; let sum = bEnc[i];
            for (let j = 0; j < PD; j += 4) sum += WEnc[wOff+j]*X[pOff+j]+WEnc[wOff+j+1]*X[pOff+j+1]+WEnc[wOff+j+2]*X[pOff+j+2]+WEnc[wOff+j+3]*X[pOff+j+3];
            ePre[eo + i] = sum; tIn[tEo + i] = sum > 0 ? sum : sum * A;
          }
        }
        for (let s = ac; s < 4; s++) tIn.fill(0, MG + s * ED, MG + (s + 1) * ED);
        const prSrc = xOff + MG + 4 * PD, prDst = MG + 4 * ED;
        for (let i = 0; i < MP; i++) tIn[prDst + i] = X[prSrc + i];

        if (dropout > 0) {
          for (let i = 0; i < H1; i++) { const off = i * TIN; let s = b1[i]; for (let j = 0; j < TIN; j += 4) s += W1[off+j]*tIn[j]+W1[off+j+1]*tIn[j+1]+W1[off+j+2]*tIn[j+2]+W1[off+j+3]*tIn[j+3]; h1Pre[i] = s; const mk = shufRng() < keepProb ? invKeep : 0.0; m1[i] = mk; h1[i] = (s > 0 ? s : s * A) * mk; }
          for (let i = 0; i < H2; i++) { const off = i * H1; let s = b2[i]; for (let j = 0; j < H1; j += 4) s += W2[off+j]*h1[j]+W2[off+j+1]*h1[j+1]+W2[off+j+2]*h1[j+2]+W2[off+j+3]*h1[j+3]; h2Pre[i] = s; const mk = shufRng() < keepProb ? invKeep : 0.0; m2[i] = mk; h2[i] = ((s > 0 ? s : s * A) + h1[i]) * mk; }
        } else {
          for (let i = 0; i < H1; i++) { const off = i * TIN; let s = b1[i]; for (let j = 0; j < TIN; j += 4) s += W1[off+j]*tIn[j]+W1[off+j+1]*tIn[j+1]+W1[off+j+2]*tIn[j+2]+W1[off+j+3]*tIn[j+3]; h1Pre[i] = s; h1[i] = s > 0 ? s : s * A; }
          for (let i = 0; i < H2; i++) { const off = i * H1; let s = b2[i]; for (let j = 0; j < H1; j += 4) s += W2[off+j]*h1[j]+W2[off+j+1]*h1[j+1]+W2[off+j+2]*h1[j+2]+W2[off+j+3]*h1[j+3]; h2Pre[i] = s; h2[i] = (s > 0 ? s : s * A) + h1[i]; }
        }
        for (let i = 0; i < H3; i++) { const off = i * H2; let s = b3[i]; for (let j = 0; j < H2; j += 4) s += W3[off+j]*h2[j]+W3[off+j+1]*h2[j+1]+W3[off+j+2]*h2[j+2]+W3[off+j+3]*h2[j+3]; h3Pre[i] = s; h3[i] = s > 0 ? s : s * A; }
        let maxZ = -1e30;
        for (let i = 0; i < ac; i++) { const off = i * H3; let s = b4[i]; for (let j = 0; j < H3; j += 4) s += W4[off+j]*h3[j]+W4[off+j+1]*h3[j+1]+W4[off+j+2]*h3[j+2]+W4[off+j+3]*h3[j+3]; logits[i] = s; if (s > maxZ) maxZ = s; }
        let eSum = 0; for (let i = 0; i < ac; i++) { const e = Math.exp(logits[i] - maxZ); probs[i] = e; eSum += e; }
        for (let i = 0; i < ac; i++) probs[i] /= eSum;

        dH3.fill(0);
        for (let i = 0; i < ac; i++) {
          const yHard = i === y ? 1.0 : 0.0;
          const tVal = useSoft ? ((1.0 - lambdaSoft) * yHard + lambdaSoft * softArr[sOff + i]) : yHard;
          if (tVal > 0) trainLoss += -tVal * Math.log(Math.max(1e-7, probs[i]));
          const dz = probs[i] - tVal; gb4[i] += dz; const off = i * H3;
          for (let j = 0; j < H3; j++) { gW4[off+j] += dz * h3[j]; dH3[j] += dz * W4[off+j]; }
        }
        dH2.fill(0);
        for (let i = 0; i < H3; i++) { const dh = dH3[i] * (h3Pre[i] > 0 ? 1.0 : A); gb3[i] += dh; const off = i * H2; for (let j = 0; j < H2; j++) { gW3[off+j] += dh * h2[j]; dH2[j] += dh * W3[off+j]; } }
        if (dropout > 0) for (let j = 0; j < H2; j++) dH2[j] *= m2[j];
        for (let j = 0; j < H1; j++) dH1[j] = dH2[j];
        for (let i = 0; i < H2; i++) { const dh = dH2[i] * (h2Pre[i] > 0 ? 1.0 : A); gb2[i] += dh; const off = i * H1; for (let j = 0; j < H1; j++) { gW2[off+j] += dh * h1[j]; dH1[j] += dh * W2[off+j]; } }
        if (dropout > 0) for (let j = 0; j < H1; j++) dH1[j] *= m1[j];
        dTIn.fill(0);
        for (let i = 0; i < H1; i++) { const dh = dH1[i] * (h1Pre[i] > 0 ? 1.0 : A); gb1[i] += dh; const off = i * TIN; for (let j = 0; j < TIN; j++) { gW1[off+j] += dh * tIn[j]; dTIn[j] += dh * W1[off+j]; } }
        // Shared Encoder backprop across all alive slots
        for (let s = 0; s < ac; s++) {
          const pOff = xOff + MG + s * PD, eo = s * ED, tEo = MG + eo;
          for (let i = 0; i < ED; i++) {
            const de = dTIn[tEo + i] * (ePre[eo + i] > 0 ? 1.0 : A);
            gbEnc[i] += de;
            const wOff = i * PD;
            for (let j = 0; j < PD; j++) gWEnc[wOff + j] += de * X[pOff + j];
          }
        }
      }
      step++;
      const invBs = 1.0 / bs, bc1 = 1.0 - Math.pow(0.9, step), bc2 = 1.0 - Math.pow(0.999, step), stepSize = lr / bc1;
      let gNormSq = 0;
      for (let pi = 0; pi < grads.length; pi++) { const G = grads[pi]; for (let i = 0; i < G.length; i++) { const v = G[i] * invBs; gNormSq += v * v; } }
      const clip = gNormSq > 25.0 ? (5.0 / Math.sqrt(gNormSq)) : 1.0;
      const scale = invBs * clip;
      for (let pi = 0; pi < params.length; pi++) {
        const P = params[pi], G = grads[pi], M = adamM[pi], V = adamV[pi], wd = isWeight[pi] ? weightDecay : 0.0;
        for (let i = 0; i < P.length; i++) { const g = G[i] * scale, m = 0.9 * M[i] + 0.1 * g, v = 0.999 * V[i] + 0.001 * g * g; M[i] = m; V[i] = v; P[i] = P[i] * (1.0 - lr * wd) - stepSize * (m / (Math.sqrt(v / bc2) + 1e-8)); }
      }
    }
    const val = evalMultiV10(net, valData);
    let star = '';
    if (val.ce < bestValCE) { bestValCE = val.ce; bestNet = cloneNetV10(net); bestMetrics = val; star = ' ★'; }
    if (epoch <= 2 || epoch % 4 === 0 || epoch === epochs || star) {
      const p3 = val.phase[3], p4 = val.phase[4];
      logs.push(`  [Multi-v10 λ=${lambdaSoft.toFixed(2)}] Ep ${String(epoch).padStart(2, '0')}/${epochs} | Tr=${(trainLoss / N).toFixed(4)} | ValCE=${val.ce.toFixed(4)} | Acc=${(val.acc * 100).toFixed(2)}% (3p:${p3.n?(p3.acc/p3.n*100).toFixed(1):'-'}% 4p:${p4.n?(p4.acc/p4.n*100).toFixed(1):'-'}%) | Brier=${val.brier.toFixed(4)}${star}`);
    }
  }
  return { bestNet, bestMetrics, logs };
}

function evalPolicyV10(polNet, data) {
  const { g, counts, chosen, offsets, X, targetP } = data;
  if (g === 0) return { ce: 0, softCe: 0, top1: 0, top3: 0, staticTop1: 0 };
  const IN = VN10.POLICY_IN_DIM, logits = new Float32Array(32), probs = new Float32Array(32);
  let ceSum = 0, softCeSum = 0, top1 = 0, top3 = 0, staticTop1 = 0;
  for (let gi = 0; gi < g; gi++) {
    const m = counts[gi], y = chosen[gi], base = offsets[gi];
    let maxZ = -1e30, bestI = 0, bestStaticI = 0, bestStaticV = -1e30;
    for (let i = 0; i < m; i++) {
      const fOff = (base + i) * IN, z = VN10.forwardPolicyLogit(polNet, X, fOff, null);
      logits[i] = z; if (z > maxZ) { maxZ = z; bestI = i; }
      if (X[fOff + 0] > bestStaticV) { bestStaticV = X[fOff + 0]; bestStaticI = i; }
    }
    let eSum = 0; for (let i = 0; i < m; i++) { const e = Math.exp(logits[i] - maxZ); probs[i] = e; eSum += e; }
    ceSum += -Math.log(Math.max(1e-7, probs[y] / eSum));
    for (let i = 0; i < m; i++) { const tp = targetP[base + i]; if (tp > 0) softCeSum += -tp * Math.log(Math.max(1e-7, probs[i] / eSum)); }
    if (bestI === y) top1++; if (bestStaticI === y) staticTop1++;
    let better = 0; for (let i = 0; i < m; i++) if (logits[i] > logits[y]) better++;
    if (better < 3) top3++;
  }
  return { ce: ceSum / g, softCe: softCeSum / g, top1: top1 / g, top3: top3 / g, staticTop1: staticTop1 / g };
}

function trainPolicyNetV10(trainData, valData, epochs) {
  const net = VN10.createRandomPolicyNet(20261203);
  const IN = VN10.POLICY_IN_DIM, H1 = VN10.POLICY_H1, H2 = VN10.POLICY_H2, A = VN10.LEAKY_ALPHA;
  const params = [net.W1, net.b1, net.W2, net.b2, net.W3, net.b3], isWeight = [true, false, true, false, true, false];
  const grads = params.map(p => new Float32Array(p.length)), adamM = params.map(p => new Float32Array(p.length)), adamV = params.map(p => new Float32Array(p.length));
  const [gW1, gb1, gW2, gb2, gW3, gb3] = grads;
  const G = trainData.g, order = new Int32Array(G); for (let i = 0; i < G; i++) order[i] = i;
  const shufRng = createRng(999103);
  const h1PreA = new Float32Array(32 * H1), h1A = new Float32Array(32 * H1);
  const h2PreA = new Float32Array(32 * H2), h2A = new Float32Array(32 * H2);
  const dH1 = new Float32Array(H1), logits = new Float32Array(32), probs = new Float32Array(32);

  let bestValCE = 1e9, bestNet = { ...net, W1: new Float32Array(net.W1), b1: new Float32Array(net.b1), W2: new Float32Array(net.W2), b2: new Float32Array(net.b2), W3: new Float32Array(net.W3), b3: new Float32Array(net.b3) };
  let bestMetrics = null, step = 0;
  const polEpochs = Math.max(18, epochs), logs = [];

  for (let epoch = 1; epoch <= polEpochs; epoch++) {
    for (let i = G - 1; i > 0; i--) { const j = Math.floor(shufRng() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }
    const prog = (epoch - 1) / Math.max(1, polEpochs - 1);
    const lr = 0.0001 + 0.5 * (0.0024 - 0.0001) * (1.0 + Math.cos(Math.PI * prog));
    for (let start = 0; start < G; start += 128) {
      const end = Math.min(G, start + 128), bs = end - start;
      for (let pi = 0; pi < grads.length; pi++) grads[pi].fill(0);
      const { W1, b1, W2, b2, W3, b3 } = net, { counts, offsets, X, targetP } = trainData;
      for (let bi = start; bi < end; bi++) {
        const gi = order[bi], m = counts[gi], base = offsets[gi];
        let maxZ = -1e30;
        for (let ci = 0; ci < m; ci++) {
          const xOff = (base + ci) * IN, h1O = ci * H1, h2O = ci * H2;
          for (let i = 0; i < H1; i++) { const wo = i * IN; let s = b1[i]; for (let j = 0; j < IN; j += 4) s += W1[wo+j]*X[xOff+j]+W1[wo+j+1]*X[xOff+j+1]+W1[wo+j+2]*X[xOff+j+2]+W1[wo+j+3]*X[xOff+j+3]; h1PreA[h1O+i]=s; h1A[h1O+i]=s>0?s:s*A; }
          for (let i = 0; i < H2; i++) { const wo = i * H1; let s = b2[i]; for (let j = 0; j < H1; j += 4) s += W2[wo+j]*h1A[h1O+j]+W2[wo+j+1]*h1A[h1O+j+1]+W2[wo+j+2]*h1A[h1O+j+2]+W2[wo+j+3]*h1A[h1O+j+3]; h2PreA[h2O+i]=s; h2A[h2O+i]=s>0?s:s*A; }
          let z = b3[0]; for (let i = 0; i < H2; i++) z += W3[i] * h2A[h2O + i];
          logits[ci] = z; if (z > maxZ) maxZ = z;
        }
        let eSum = 0; for (let ci = 0; ci < m; ci++) { const e = Math.exp(logits[ci] - maxZ); probs[ci] = e; eSum += e; }
        for (let ci = 0; ci < m; ci++) {
          const dz = probs[ci] / eSum - targetP[base + ci];
          const xOff = (base + ci) * IN, h1O = ci * H1, h2O = ci * H2;
          gb3[0] += dz; dH1.fill(0);
          for (let i = 0; i < H2; i++) {
            gW3[i] += dz * h2A[h2O + i];
            const dh2 = dz * W3[i] * (h2PreA[h2O + i] > 0 ? 1.0 : A);
            gb2[i] += dh2; const wo2 = i * H1;
            for (let j = 0; j < H1; j++) { gW2[wo2 + j] += dh2 * h1A[h1O + j]; dH1[j] += dh2 * W2[wo2 + j]; }
          }
          for (let i = 0; i < H1; i++) {
            const dh1 = dH1[i] * (h1PreA[h1O + i] > 0 ? 1.0 : A);
            gb1[i] += dh1; const wo1 = i * IN;
            for (let j = 0; j < IN; j++) gW1[wo1 + j] += dh1 * X[xOff + j];
          }
        }
      }
      step++;
      const invBs = 1.0 / bs, bc1 = 1.0 - Math.pow(0.9, step), bc2 = 1.0 - Math.pow(0.999, step), stepSize = lr / bc1;
      for (let pi = 0; pi < params.length; pi++) {
        const P = params[pi], Gp = grads[pi], M = adamM[pi], V = adamV[pi], wd = isWeight[pi] ? 0.0006 : 0.0;
        for (let i = 0; i < P.length; i++) { const gVal = Gp[i] * invBs, mVal = 0.9 * M[i] + 0.1 * gVal, vVal = 0.999 * V[i] + 0.001 * gVal * gVal; M[i] = mVal; V[i] = vVal; P[i] = P[i] * (1.0 - lr * wd) - stepSize * (mVal / (Math.sqrt(vVal / bc2) + 1e-8)); }
      }
    }
    const val = evalPolicyV10(net, valData);
    if (val.softCe < bestValCE) { bestValCE = val.softCe; bestNet = { ...net, W1: new Float32Array(net.W1), b1: new Float32Array(net.b1), W2: new Float32Array(net.W2), b2: new Float32Array(net.b2), W3: new Float32Array(net.W3), b3: new Float32Array(net.b3) }; bestMetrics = val; }
    if (epoch === 1 || epoch % 5 === 0 || epoch === polEpochs) {
      logs.push(`  [Policy-v10] Ep ${String(epoch).padStart(2, '0')}/${polEpochs} | SoftCE=${val.softCe.toFixed(4)} | HardCE=${val.ce.toFixed(4)} | Top1=${(val.top1*100).toFixed(2)}% (Static:${(val.staticTop1*100).toFixed(2)}%) | Top3=${(val.top3*100).toFixed(2)}%`);
    }
  }
  return { bestNet, bestMetrics, logs };
}

// =========================================================================
// Worker スレッド
// =========================================================================
if (!isMainThread) {
  parentPort.on('message', (msg) => {
    if (msg.mode === 'train_duel') {
      const r = trainDuelNetV10(msg.tr, msg.va, msg.cfg);
      parentPort.postMessage({ mode: 'train_duel', lambdaSoft: msg.cfg.lambdaSoft, bestNet: r.bestNet, bestMetrics: r.bestMetrics, logs: r.logs });
      return;
    }
    if (msg.mode === 'train_multi') {
      const r = trainMultiNetV10(msg.tr, msg.va, msg.cfg);
      parentPort.postMessage({ mode: 'train_multi', lambdaSoft: msg.cfg.lambdaSoft, bestNet: r.bestNet, bestMetrics: r.bestMetrics, logs: r.logs });
      return;
    }
    if (msg.mode === 'train_policy') {
      const r = trainPolicyNetV10(msg.tr, msg.va, msg.epochs);
      parentPort.postMessage({ mode: 'train_policy', bestNet: r.bestNet, bestMetrics: r.bestMetrics, logs: r.logs });
      return;
    }

    const { taskId, v82Weights, v82CrownParams, v9Cfg, v9Packed, initNetKind, initNetData, mSims, dSims, jobs } = msg;
    const initNet = initNetKind === 'v10' ? VN10.unpackBundleInt16(initNetData) : VN9.unpackBundleInt16(initNetData);
    const net9 = VN9.unpackBundleInt16(v9Packed);

    const pBaseNoisy = BaseV81.createPolicy(v82Weights, v82CrownParams, 0.55);
    const pBaseClean = BaseV81.createPolicy(v82Weights, v82CrownParams, 0.0);
    const pV9Ref = PolicyV9.createPolicy(v82Weights, net9, { ...v9Cfg, mctsSimulations: 130, mctsCrownSimulations: 160, timeBudgetMs: 0 }, v82CrownParams, 0.0);

    const selfPlayCfg = {
      rootVnScanMax: 18,
      rootVnTopKMulti: 4,
      rootStaticTopKMulti: 8,
      rootVnTopKDuel: 6,
      rootStaticTopKDuel: 8,
      mctsSimulations: mSims,
      mctsCrownSimulations: Math.round(mSims * 1.25),
      mctsDuelSimulations: dSims,
      mctsMaxDepth: 6,
      mctsDuelMaxDepth: 8,
      mctsCpuct: 0.65,
      mctsDuelCpuct: 0.95,
      mctsFpuReduction: 0.01,
      mctsDuelFpuReduction: 0.03,
      mctsLcbBeta: 0.04,
      mctsInternalMMulti: 3,
      mctsInternalMDuel: 4,
      usePolicyNetInternal: 0,
      duelPly1VnRerank: 1,
      multiPly1VnRerank: 0,
      rootDirichletAlpha: 0.35,
      rootDirichletEps: 0.16,
      selectTemp: 0.0,
      timeBudgetMs: 0
    };
    const cleanEvalCfg = { ...selfPlayCfg, rootDirichletAlpha: 0.0, rootDirichletEps: 0.0 };

    const pSelfNoise = PolicyV10.createPolicy(v82Weights, initNet, selfPlayCfg, v82CrownParams, 0.0);
    const pSelfClean = PolicyV10.createPolicy(v82Weights, initNet, cleanEvalCfg, v82CrownParams, 0.0);

    const trDuel = [], vaDuel = [], trMulti = [], vaMulti = [], trPol = [], vaPol = [];
    let completedGames = 0, timedOutGames = 0;

    for (let ji = 0; ji < jobs.length; ji++) {
      const job = jobs[ji];
      const pUse = job.isVal ? pSelfClean : pSelfNoise;
      let res = null;

      if (job.kind === 'mcts_multi') {
        res = runRecordedGameV10([pUse, pUse, pUse, pUse], job.seed, { isVal: job.isVal, recordPolicy: true, maxRounds: 115 });
      } else if (job.kind === 'mcts_vs_v9') {
        const policies = (ji & 1) === 0 ? [pUse, pV9Ref, pUse, pV9Ref] : [pUse, pV9Ref, pV9Ref, pV9Ref];
        res = runRecordedGameV10(policies, job.seed, { isVal: job.isVal, recordPolicy: !job.isVal, maxRounds: 115 });
      } else if (job.kind === 'duel_endgame') {
        const genRng = createRng((job.seed ^ 0x9e3779b9) >>> 0);
        const prePol = (ji & 1) === 0 ? pBaseNoisy : pBaseClean;
        const pre = Sim.runGame([prePol, prePol, prePol, prePol], { maxRounds: 75, rng: genRng, verifyPath: false, stopAtAliveCount: 2 });
        if (!pre.finalState) { timedOutGames++; continue; }
        let ac = 0; for (let i = 0; i < 4; i++) if (pre.finalState.players[i].alive) ac++;
        if (ac !== 2) { timedOutGames++; continue; }
        res = runRecordedGameV10([pUse, pUse, pUse, pUse], job.seed, { initialState: pre.finalState, isVal: job.isVal, recordPolicy: true, maxRounds: pre.finalState.round + 80 });
      } else if (job.kind === 'duel_balanced') {
        const bRng = createRng((job.seed ^ 0xa5a5a5a5) >>> 0);
        const pA = Math.floor(bRng() * 4), pB = (pA + 2) % 4;
        const wPool = ['棍棒', '弓矢', 'ハンマー', '剣', '爆弾', '魔法の杖', '銃砲'];
        const initState = {
          players: [0, 1, 2, 3].map(i => ({
            index: i, pos: [Sim.STARTS[i][0], Sim.STARTS[i][1]], heart: 3,
            res: { squirrel: 0, wood: 0, iron: 0, powder: 0, crystal: 0 },
            weapons: ['棍棒'], tools: ['靴'], alive: (i === pA || i === pB)
          })),
          current: bRng() < 0.5 ? pA : pB, round: 1 + Math.floor(bRng() * 15), winner: null
        };
        if (bRng() < 0.72) {
          const hp = bRng() < 0.35 ? 2 : 3;
          const nRes = 1 + Math.floor(bRng() * 4);
          for (const idx of [pA, pB]) {
            const pl = initState.players[idx]; pl.heart = hp;
            pl.weapons = [wPool[Math.floor(bRng() * wPool.length)]];
            if (bRng() < 0.55) pl.weapons.push(wPool[Math.floor(bRng() * 5)]);
            pl.tools = bRng() < 0.5 ? ['靴', 'ロープ'] : ['靴'];
            for (let k = 0; k < nRes; k++) { const rk = R[Math.floor(bRng() * 5)]; pl.res[rk] = Math.min(8, pl.res[rk] + 1); }
          }
        }
        res = runRecordedGameV10([pUse, pUse, pUse, pUse], job.seed, { initialState: initState, isVal: job.isVal, recordPolicy: true, maxRounds: initState.round + 85 });
      }

      if (!res) { timedOutGames++; continue; }
      completedGames++;
      const dDst = job.isVal ? vaDuel : trDuel, mDst = job.isVal ? vaMulti : trMulti, pDst = job.isVal ? vaPol : trPol;
      for (let i = 0; i < res.duel.length; i++) dDst.push(res.duel[i]);
      for (let i = 0; i < res.multi.length; i++) mDst.push(res.multi[i]);
      for (let i = 0; i < res.pol.length; i++) pDst.push(res.pol[i]);
    }

    function packVal(list, inDim, inDim9) {
      const n = list.length;
      const X = new Float32Array(n * inDim);
      const X9 = inDim9 > 0 ? new Float32Array(n * inDim9) : new Float32Array(0);
      const alive = new Uint8Array(n), target = new Uint8Array(n), crownPh = new Uint8Array(n), hasSoft = new Uint8Array(n);
      const soft = new Float32Array(n * 4);
      for (let i = 0; i < n; i++) {
        const s = list[i]; X.set(s.feats, i * inDim);
        if (inDim9 > 0 && s.feats9) X9.set(s.feats9, i * inDim9);
        alive[i] = s.aliveCount; target[i] = s.winSlot; crownPh[i] = s.isCrownPhase; hasSoft[i] = s.hasSoft;
        soft.set(s.softSlots, i * 4);
      }
      return { n, X, X9, alive, target, crownPh, hasSoft, soft };
    }
    function packPol(list) {
      const g = list.length; let tc = 0; for (let i = 0; i < g; i++) tc += list[i].m;
      const counts = new Uint8Array(g), chosen = new Uint8Array(g);
      const X = new Float32Array(tc * VN10.POLICY_IN_DIM), targetP = new Float32Array(tc);
      let off = 0;
      for (let i = 0; i < g; i++) { counts[i] = list[i].m; chosen[i] = list[i].chosen; X.set(list[i].feats, off * VN10.POLICY_IN_DIM); targetP.set(list[i].targetP, off); off += list[i].m; }
      return { g, totalCands: tc, counts, chosen, X, targetP };
    }

    const pTrD = packVal(trDuel, VN10.DUEL_RAW_DIM, 0);
    const pVaD = packVal(vaDuel, VN10.DUEL_RAW_DIM, VN9.DUEL_IN_DIM);
    const pTrM = packVal(trMulti, VN10.MULTI_RAW_DIM, 0);
    const pVaM = packVal(vaMulti, VN10.MULTI_RAW_DIM, VN9.MULTI_IN_DIM);
    const pTrP = packPol(trPol);
    const pVaP = packPol(vaPol);

    parentPort.postMessage(
      { taskId, completedGames, timedOutGames, trD: pTrD, vaD: pVaD, trM: pTrM, vaM: pVaM, trP: pTrP, vaP: pVaP },
      [
        pTrD.X.buffer, pTrD.alive.buffer, pTrD.target.buffer, pTrD.crownPh.buffer, pTrD.hasSoft.buffer, pTrD.soft.buffer,
        pVaD.X.buffer, pVaD.X9.buffer, pVaD.alive.buffer, pVaD.target.buffer, pVaD.crownPh.buffer, pVaD.hasSoft.buffer, pVaD.soft.buffer,
        pTrM.X.buffer, pTrM.alive.buffer, pTrM.target.buffer, pTrM.crownPh.buffer, pTrM.hasSoft.buffer, pTrM.soft.buffer,
        pVaM.X.buffer, pVaM.X9.buffer, pVaM.alive.buffer, pVaM.target.buffer, pVaM.crownPh.buffer, pVaM.hasSoft.buffer, pVaM.soft.buffer,
        pTrP.counts.buffer, pTrP.chosen.buffer, pTrP.X.buffer, pTrP.targetP.buffer,
        pVaP.counts.buffer, pVaP.chosen.buffer, pVaP.X.buffer, pVaP.targetP.buffer
      ]
    );
  });
  return;
}

// =========================================================================
// Main スレッド & リプレイバッファ保存/読込
// =========================================================================
function getArgNum(name, def) { const p = `--${name}=`; const h = process.argv.find(a => a.startsWith(p)); return h ? Number(h.slice(p.length)) : def; }
function getArgStr(name, def) { const p = `--${name}=`; const h = process.argv.find(a => a.startsWith(p)); return h ? h.slice(p.length) : def; }

const MULTI_GAMES    = getArgNum('multi', 1800);
const VS9_GAMES      = getArgNum('vs9', 500);
const DUEL_END_GAMES = getArgNum('duel-end', 2500);
const DUEL_BAL_GAMES = getArgNum('duel-bal', 2200);
const M_SIMS         = getArgNum('msims', 160);
const D_SIMS         = getArgNum('dsims', 240);
const EPOCHS         = getArgNum('epochs', 20);
const BATCH_SIZE     = getArgNum('batch', 256);
const INIT_LR        = getArgNum('lr', 0.0016);
const MIN_LR         = getArgNum('minlr', 0.00006);
const WEIGHT_DECAY   = getArgNum('wd', 0.0020);
const MULTI_WD       = getArgNum('multi-wd', 0.0050);
const DUEL_DROP      = getArgNum('duel-drop', 0.08);
const MULTI_DROP     = getArgNum('multi-drop', 0.15);
const WORKERS        = getArgNum('workers', Math.min(14, Math.max(1, os.cpus().length - 2)));
const INIT_NET_PATH  = getArgStr('init-net', 'v9_valuenet.json');
const OUT_PATH       = getArgStr('out', 'v10_valuenet.json');
const SAVE_DATA_PATH = getArgStr('save-data', '');
const REPLAY_PATHS   = getArgStr('replay', '').split(',').filter(Boolean);
const LAMBDAS        = getArgStr('lambdas', '0.25,0.45,0.65').split(',').map(Number);
const SEED_BASE      = getArgNum('seed', 101000001);

function makeSharedTyped(Ctor, len) { return new Ctor(new SharedArrayBuffer(len * Ctor.BYTES_PER_ELEMENT)); }

function saveReplayBin(filePath, trD, trM, trP) {
  const parts = [];
  const pushU32 = (v) => { const b = Buffer.allocUnsafe(4); b.writeUInt32LE(v, 0); parts.push(b); };
  const pushArr = (arr) => { parts.push(Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength)); };
  pushU32(trD.n); pushArr(trD.X); pushArr(trD.alive); pushArr(trD.target); pushArr(trD.crownPh); pushArr(trD.hasSoft); pushArr(trD.soft);
  pushU32(trM.n); pushArr(trM.X); pushArr(trM.alive); pushArr(trM.target); pushArr(trM.crownPh); pushArr(trM.hasSoft); pushArr(trM.soft);
  pushU32(trP.g); pushU32(trP.totalCands); pushArr(trP.counts); pushArr(trP.chosen); pushArr(trP.X); pushArr(trP.targetP);
  fs.writeFileSync(filePath, Buffer.concat(parts));
}

function loadReplayBin(filePath) {
  const buf = fs.readFileSync(filePath);
  let off = 0;
  const readU32 = () => { const v = buf.readUInt32LE(off); off += 4; return v; };
  const readTyped = (Ctor, len) => {
    const bytes = len * Ctor.BYTES_PER_ELEMENT;
    const out = new Ctor(len);
    Buffer.from(out.buffer).set(buf.subarray(off, off + bytes));
    off += bytes;
    return out;
  };
  const dn = readU32();
  const trD = { n: dn, X: readTyped(Float32Array, dn * VN10.DUEL_RAW_DIM), alive: readTyped(Uint8Array, dn), target: readTyped(Uint8Array, dn), crownPh: readTyped(Uint8Array, dn), hasSoft: readTyped(Uint8Array, dn), soft: readTyped(Float32Array, dn * 4) };
  const mn = readU32();
  const trM = { n: mn, X: readTyped(Float32Array, mn * VN10.MULTI_RAW_DIM), alive: readTyped(Uint8Array, mn), target: readTyped(Uint8Array, mn), crownPh: readTyped(Uint8Array, mn), hasSoft: readTyped(Uint8Array, mn), soft: readTyped(Float32Array, mn * 4) };
  const pg = readU32(), ptc = readU32();
  const trP = { g: pg, totalCands: ptc, counts: readTyped(Uint8Array, pg), chosen: readTyped(Uint8Array, pg), X: readTyped(Float32Array, ptc * VN10.POLICY_IN_DIM), targetP: readTyped(Float32Array, ptc) };
  return { trD, trM, trP };
}

function mergeValShared(packs, inDim, inDim9) {
  let total = 0; for (const p of packs) total += p.n;
  const X = makeSharedTyped(Float32Array, total * inDim);
  const X9 = inDim9 > 0 ? new Float32Array(total * inDim9) : new Float32Array(0);
  const alive = makeSharedTyped(Uint8Array, total), target = makeSharedTyped(Uint8Array, total);
  const crownPh = makeSharedTyped(Uint8Array, total), hasSoft = makeSharedTyped(Uint8Array, total);
  const soft = makeSharedTyped(Float32Array, total * 4);
  let off = 0;
  for (const p of packs) {
    if (p.n === 0) continue;
    X.set(p.X, off * inDim);
    if (inDim9 > 0 && p.X9) X9.set(p.X9, off * inDim9);
    alive.set(p.alive, off); target.set(p.target, off); crownPh.set(p.crownPh, off); hasSoft.set(p.hasSoft, off);
    soft.set(p.soft, off * 4);
    off += p.n;
  }
  return { n: total, X, X9, alive, target, crownPh, hasSoft, soft };
}

function mergePolShared(packs) {
  let gTot = 0, cTot = 0; for (const p of packs) { gTot += p.g; cTot += p.totalCands; }
  const counts = makeSharedTyped(Uint8Array, gTot), chosen = makeSharedTyped(Uint8Array, gTot), offsets = makeSharedTyped(Int32Array, gTot);
  const X = makeSharedTyped(Float32Array, cTot * VN10.POLICY_IN_DIM), targetP = makeSharedTyped(Float32Array, cTot);
  let gOff = 0, cOff = 0;
  for (const p of packs) {
    if (p.g === 0) continue;
    counts.set(p.counts, gOff); chosen.set(p.chosen, gOff);
    X.set(p.X, cOff * VN10.POLICY_IN_DIM); targetP.set(p.targetP, cOff);
    let lc = 0; for (let i = 0; i < p.g; i++) { offsets[gOff + i] = cOff + lc; lc += p.counts[i]; }
    gOff += p.g; cOff += p.totalCands;
  }
  return { g: gTot, totalCands: cTot, counts, chosen, offsets, X, targetP };
}

function evalV9Baseline(net9, data, isDuel) {
  const { n, X9, alive, target } = data;
  if (n === 0) return { ce: 0, acc: 0 };
  let ceSum = 0, acc = 0;
  const sp = new Float32Array(4);
  if (isDuel) {
    const IN = VN9.DUEL_IN_DIM;
    for (let i = 0; i < n; i++) {
      const p0 = VN9.forwardDuelProb(net9.duel, X9.subarray(i * IN, (i + 1) * IN));
      const y = target[i], pw = y === 0 ? p0 : (1 - p0);
      ceSum += -Math.log(Math.max(1e-7, pw));
      if ((p0 >= 0.5 ? 0 : 1) === y) acc++;
    }
  } else {
    const IN = VN9.MULTI_IN_DIM;
    for (let i = 0; i < n; i++) {
      const ac = alive[i], y = target[i];
      VN9.forwardMultiSlotProbs(net9.multi, X9.subarray(i * IN, (i + 1) * IN), ac, sp);
      let bi = 0, bp = -1; for (let k = 0; k < ac; k++) if (sp[k] > bp) { bp = sp[k]; bi = k; }
      ceSum += -Math.log(Math.max(1e-7, sp[y]));
      if (bi === y) acc++;
    }
  }
  return { ce: ceSum / n, acc: acc / n };
}

function runTrainWorker(payload) {
  return new Promise((resolve, reject) => {
    const wk = new Worker(__filename);
    wk.on('message', (res) => { wk.terminate(); resolve(res); });
    wk.on('error', reject);
    wk.postMessage(payload);
  });
}

async function main() {
  const tStart = Date.now();
  const v82Pack = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_2_weights.json'), 'utf8'));
  const v9Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v9_search_config.json'), 'utf8'));
  const net9 = VN9.loadBundleJson(path.join(__dirname, 'v9_valuenet.json'));

  const initPath = path.join(__dirname, INIT_NET_PATH);
  const rawInit = JSON.parse(fs.readFileSync(initPath, 'utf8'));
  const initNetKind = rawInit.version && rawInit.version.startsWith('v10') ? 'v10' : 'v9';
  const initNetData = { duelB64: rawInit.duelB64, multiB64: rawInit.multiB64, policyB64: rawInit.policyB64 };

  const jobs = [];
  const addJobs = (kind, count, allowVal) => {
    for (let i = 0; i < count; i++) jobs.push({ kind, seed: (SEED_BASE + jobs.length * 2654435761) >>> 0, isVal: allowVal && (i % 10 === 0) });
  };
  addJobs('mcts_multi', MULTI_GAMES, true);
  addJobs('mcts_vs_v9', VS9_GAMES, true);
  addJobs('duel_endgame', DUEL_END_GAMES, true);
  addJobs('duel_balanced', DUEL_BAL_GAMES, true);

  const jRng = createRng(SEED_BASE ^ 0x1234567);
  for (let i = jobs.length - 1; i > 0; i--) { const j = Math.floor(jRng() * (i + 1)); const t = jobs[i]; jobs[i] = jobs[j]; jobs[j] = t; }

  console.log(`=== v10.0 ValueNet & PolicyNet Expert Iteration 学習 ===`);
  console.log(`初期モデル: ${INIT_NET_PATH} (${initNetKind}) | 出力: ${OUT_PATH} | リプレイ: [${REPLAY_PATHS.join(', ') || 'なし'}]`);
  console.log(`対局配分: multi=${MULTI_GAMES}, vs9=${VS9_GAMES}, duel_end=${DUEL_END_GAMES}, duel_bal=${DUEL_BAL_GAMES} (計${jobs.length}試合, mSims=${M_SIMS}, dSims=${D_SIMS}, workers=${WORKERS})`);

  const v9Packed = VN9.packBundleInt16(net9);
  const tasks = [];
  for (let w = 0; w < WORKERS; w++) {
    const s = Math.floor(w * jobs.length / WORKERS), e = Math.floor((w + 1) * jobs.length / WORKERS);
    if (s >= e) continue;
    tasks.push(new Promise((resolve, reject) => {
      const wk = new Worker(__filename);
      wk.on('message', (res) => { wk.terminate(); resolve(res); });
      wk.on('error', reject);
      wk.postMessage({ mode: 'collect', taskId: w, v82Weights: v82Pack.weights, v82CrownParams: v82Pack.crownParams, v9Cfg, v9Packed, initNetKind, initNetData, mSims: M_SIMS, dSims: D_SIMS, jobs: jobs.slice(s, e) });
    }));
  }

  const parts = await Promise.all(tasks);
  let completed = 0, timedOut = 0;
  for (const p of parts) { completed += p.completedGames; timedOut += p.timedOutGames; }

  const curTrD = mergeValShared(parts.map(p => p.trD), VN10.DUEL_RAW_DIM, 0);
  const curTrM = mergeValShared(parts.map(p => p.trM), VN10.MULTI_RAW_DIM, 0);
  const curTrP = mergePolShared(parts.map(p => p.trP));
  const vaD = mergeValShared(parts.map(p => p.vaD), VN10.DUEL_RAW_DIM, VN9.DUEL_IN_DIM);
  const vaM = mergeValShared(parts.map(p => p.vaM), VN10.MULTI_RAW_DIM, VN9.MULTI_IN_DIM);
  const vaP = mergePolShared(parts.map(p => p.vaP));

  if (SAVE_DATA_PATH) {
    const absSave = path.isAbsolute(SAVE_DATA_PATH) ? SAVE_DATA_PATH : path.join(__dirname, SAVE_DATA_PATH);
    saveReplayBin(absSave, curTrD, curTrM, curTrP);
    console.log(`リプレイデータ保存: ${absSave} (${(fs.statSync(absSave).size / 1048576).toFixed(1)} MB)`);
  }

  // リプレイバッファ統合
  const trDPacks = [curTrD], trMPacks = [curTrM], trPPacks = [curTrP];
  for (const rp of REPLAY_PATHS) {
    const absRp = path.isAbsolute(rp) ? rp : path.join(__dirname, rp);
    if (fs.existsSync(absRp)) {
      const loaded = loadReplayBin(absRp);
      trDPacks.push(loaded.trD); trMPacks.push(loaded.trM); trPPacks.push(loaded.trP);
      console.log(`  リプレイ読込: ${rp} (Duel+${loaded.trD.n}, Multi+${loaded.trM.n}, Pol+${loaded.trP.g})`);
    }
  }
  const trD = trDPacks.length > 1 ? mergeValShared(trDPacks, VN10.DUEL_RAW_DIM, 0) : curTrD;
  const trM = trMPacks.length > 1 ? mergeValShared(trMPacks, VN10.MULTI_RAW_DIM, 0) : curTrM;
  const trP = trPPacks.length > 1 ? mergePolShared(trPPacks) : curTrP;

  console.log(`\nデータ準備完了 (${((Date.now() - tStart) / 1000).toFixed(1)}s): 完了=${completed}試合 (TO=${timedOut})`);
  console.log(`  Duel : Train=${trD.n}局面, Val(新規純探索)=${vaD.n}局面`);
  console.log(`  Multi: Train=${trM.n}局面, Val(新規純探索)=${vaM.n}局面`);
  console.log(`  Pol  : Train=${trP.g}手番(${trP.totalCands}候補), Val=${vaP.g}手番`);

  const baseD9 = evalV9Baseline(net9, vaD, true);
  const baseM9 = evalV9Baseline(net9, vaM, false);
  console.log(`\n--- [比較基準] 現行 v9.0 ValueNet (同一ホールドアウト検証セット) ---`);
  console.log(`  v9.0 Duel : ValCE=${baseD9.ce.toFixed(4)} | Acc=${(baseD9.acc * 100).toFixed(2)}%`);
  console.log(`  v9.0 Multi: ValCE=${baseM9.ce.toFixed(4)} | Acc=${(baseM9.acc * 100).toFixed(2)}%`);

  const tTrain = Date.now();
  console.log(`\n=== 並列学習開始 (${LAMBDAS.length * 2 + 1}並列, epochs=${EPOCHS}, λ=[${LAMBDAS.join(', ')}]) ===`);
  const trDView = { n: trD.n, X: trD.X, alive: trD.alive, target: trD.target, crownPh: trD.crownPh, hasSoft: trD.hasSoft, soft: trD.soft };
  const vaDView = { n: vaD.n, X: vaD.X, alive: vaD.alive, target: vaD.target, crownPh: vaD.crownPh };
  const trMView = { n: trM.n, X: trM.X, alive: trM.alive, target: trM.target, crownPh: trM.crownPh, hasSoft: trM.hasSoft, soft: trM.soft };
  const vaMView = { n: vaM.n, X: vaM.X, alive: vaM.alive, target: vaM.target, crownPh: vaM.crownPh };

  const trainPromises = [];
  for (let li = 0; li < LAMBDAS.length; li++) {
    const lam = LAMBDAS[li];
    trainPromises.push(runTrainWorker({ mode: 'train_duel', tr: trDView, va: vaDView, cfg: { lambdaSoft: lam, seedOffset: li * 100, epochs: EPOCHS, batchSize: BATCH_SIZE, initLr: INIT_LR, minLr: MIN_LR, weightDecay: WEIGHT_DECAY, dropout: DUEL_DROP } }));
    trainPromises.push(runTrainWorker({ mode: 'train_multi', tr: trMView, va: vaMView, cfg: { lambdaSoft: lam, seedOffset: li * 100, epochs: EPOCHS, batchSize: BATCH_SIZE, initLr: INIT_LR, minLr: MIN_LR, weightDecay: MULTI_WD, dropout: MULTI_DROP } }));
  }
  trainPromises.push(runTrainWorker({ mode: 'train_policy', tr: trP, va: vaP, epochs: EPOCHS }));

  const trainResults = await Promise.all(trainPromises);
  console.log(`並列学習完了 (${((Date.now() - tTrain) / 1000).toFixed(1)}s)`);

  const duelResults = trainResults.filter(r => r.mode === 'train_duel');
  const multiResults = trainResults.filter(r => r.mode === 'train_multi');
  const polRes = trainResults.find(r => r.mode === 'train_policy');

  console.log(`\n--- 1) Duel v10 (SharedEnc 60->48 + 180->128->128R->64->1) ---`);
  let bestDuel = null, bestDuelMetrics = null, bestDuelLambda = 0;
  for (const r of duelResults) {
    for (const ln of r.logs) console.log(ln);
    if (!bestDuelMetrics || r.bestMetrics.ce < bestDuelMetrics.ce) { bestDuel = r.bestNet; bestDuelMetrics = r.bestMetrics; bestDuelLambda = r.lambdaSoft; }
  }
  console.log(`>> Duel 最良: λ=${bestDuelLambda.toFixed(2)} | ValCE=${bestDuelMetrics.ce.toFixed(4)} (v9比 ${(bestDuelMetrics.ce - baseD9.ce).toFixed(4)}) | Acc=${(bestDuelMetrics.acc * 100).toFixed(2)}% (v9比 ${((bestDuelMetrics.acc - baseD9.acc) * 100).toFixed(2)}%)`);

  console.log(`\n--- 2) Multi v10 (SharedEnc 60->48 + 256->160->160R->80->4) ---`);
  let bestMulti = null, bestMultiMetrics = null, bestMultiLambda = 0;
  for (const r of multiResults) {
    for (const ln of r.logs) console.log(ln);
    if (!bestMultiMetrics || r.bestMetrics.ce < bestMultiMetrics.ce) { bestMulti = r.bestNet; bestMultiMetrics = r.bestMetrics; bestMultiLambda = r.lambdaSoft; }
  }
  console.log(`>> Multi 最良: λ=${bestMultiLambda.toFixed(2)} | ValCE=${bestMultiMetrics.ce.toFixed(4)} (v9比 ${(bestMultiMetrics.ce - baseM9.ce).toFixed(4)}) | Acc=${(bestMultiMetrics.acc * 100).toFixed(2)}% (v9比 ${((bestMultiMetrics.acc - baseM9.acc) * 100).toFixed(2)}%)`);

  console.log(`\n--- 3) PolicyNet v10 (44->64->32->1 軟蒸留) ---`);
  for (const ln of polRes.logs) console.log(ln);

  const bundle = { version: 'v10.0', duel: bestDuel, multi: bestMulti, policy: polRes.bestNet };
  const fullOut = path.join(__dirname, OUT_PATH);
  VN10.saveBundleJson(fullOut, bundle, {
    trainedAt: new Date().toISOString(),
    initNet: INIT_NET_PATH,
    replays: REPLAY_PATHS,
    games: { multi: MULTI_GAMES, vs9: VS9_GAMES, duelEnd: DUEL_END_GAMES, duelBal: DUEL_BAL_GAMES, mSims: M_SIMS, dSims: D_SIMS, completed, timedOut },
    samples: { trDuel: trD.n, vaDuel: vaD.n, trMulti: trM.n, vaMulti: vaM.n, trPol: trP.g, vaPol: vaP.g },
    duel: { bestLambda: bestDuelLambda, valCE: bestDuelMetrics.ce, valBrier: bestDuelMetrics.brier, valAcc: bestDuelMetrics.acc, v9ValCE: baseD9.ce, v9ValAcc: baseD9.acc },
    multi: { bestLambda: bestMultiLambda, valCE: bestMultiMetrics.ce, valBrier: bestMultiMetrics.brier, valAcc: bestMultiMetrics.acc, v9ValCE: baseM9.ce, v9ValAcc: baseM9.acc },
    policy: polRes.bestMetrics
  });
  console.log(`\n保存完了: ${fullOut} (総所要時間 ${((Date.now() - tStart) / 1000).toFixed(1)}s)`);
}

main().catch(err => { console.error(err); process.exit(1); });

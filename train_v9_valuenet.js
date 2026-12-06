/* 素材サバイバル CPU v9.0 ValueNet (Duel/Multi分離 Residual MLP) + PolicyNet 学習スクリプト
 *
 * Step 3 Expert Iteration 学習パイプライン:
 *  1) 高速探索エンジンによる探索主体データ生成（全学習データの85%以上が探索対局）:
 *     - search_rollout : 適応UCBロールアウト + タイマン真2-ply Min-Max
 *     - search_mcts    : MaxN型 Chance-MCTS + タイマン真2-ply Min-Max
 *     - duel_search    : 実戦タイマン局面からの真2-ply Min-Max 集中生成
 *     - base_diverse   : 局面多様性確保用の補助静的対局（検証セットには混ぜない）
 *  2) TD / ブートストラップ教師信号:
 *     - 実際の最終勝敗 (1-hot) と 探索ルート推定勝率分布 (soft target) をブレンド
 *     - λ アブレーション (0.0, 0.25, 0.45) ＋ PolicyNet を SharedArrayBuffer で並列同時学習
 *     - 検証指標 (ValCE / Brier / Acc) は常に「ホールドアウト純探索対局の真の勝敗」のみで厳密評価
 *     - 同一ホールドアウト検証セット上で現行 v8.2 ValueNet との直接比較を出力
 *
 * 使い方:
 *   node train_v9_valuenet.js
 *   node train_v9_valuenet.js --init-net=v9_valuenet_g1.json --out=v9_valuenet.json
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const Sim = require('./sim_engine.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');
const PolicyV9 = require('./cpu_policy_v9.js');
const VN81 = require('./value_net_v8_1.js');
const VN9 = require('./value_net_v9.js');

const {
  R, CARDINAL_DIRS, RECIPES,
  cellType, mountainResource, canHitAt, hammerKnockDest, createRng
} = Sim;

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
  const q = state.players[targetIdx];
  if (!q.alive) return;
  q.heart -= dmg;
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
    for (let j = 0; j < 4; j++) { const p = state.players[j]; if (p.alive && p !== target) { const md = Math.abs(p.pos[0] - x) + Math.abs(p.pos[1] - y); if (md < nearest) nearest = md; } }
    const score = nearest * 2 + Math.abs(x - 6) + Math.abs(y - 6);
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

function runCrownLocal(state, policies, rng) {
  const alive = []; let minD = 99;
  for (let i = 0; i < 4; i++) {
    const p = state.players[i]; if (!p.alive) continue;
    alive.push(p);
    const d = Math.abs(p.pos[0] - 6) + Math.abs(p.pos[1] - 6);
    if (d < minD) minD = d;
  }
  if (alive.length <= 1) return;
  let cands = alive.filter(p => Math.abs(p.pos[0] - 6) + Math.abs(p.pos[1] - 6) === minD);
  while (cands.length > 1) {
    let maxR = 0;
    const rolls = cands.map(p => { const d = 1 + Math.floor(rng() * 6); if (d > maxR) maxR = d; return { p, d }; });
    cands = rolls.filter(x => x.d === maxR).map(x => x.p);
  }
  const winner = cands[0];
  const k = policies[winner.index].crownChoice(state, winner.index);
  let got = 0;
  for (let i = 0; i < 4; i++) { const p = state.players[i]; if (p !== winner && p.alive) { got += p.res[k]; p.res[k] = 0; } }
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

function runRecordedGameV9(policies, seed, opts) {
  const {
    initialState = null,
    isSearchGame = true,
    isVal = false,
    recordPolicy = true,
    epsExplore = 0.0,
    maxRounds = 125
  } = opts;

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

  const duelSamples = [];
  const multiSamples = [];
  const polGroups = [];

  while (state.winner === null && state.round <= maxRounds) {
    const cur = state.current, p = state.players[cur];
    if (p.alive) {
      let aliveCount = 0;
      for (let i = 0; i < 4; i++) if (state.players[i].alive) aliveCount++;

      const crownRem = (5 - (state.round % 5)) % 5;
      const crownMult = (crownRem <= 1) ? 1.25 : 1.0;
      const baseProb = isSearchGame
        ? (aliveCount === 2 ? 1.0 : aliveCount === 3 ? 0.72 : 0.56)
        : (aliveCount === 2 ? 0.14 : aliveCount === 3 ? 0.07 : 0.05);
      const shouldSampleState = (state.round >= 2 || initialState !== null) && aliveCount >= 2 && (rng() < Math.min(1.0, baseProb * crownMult));

      let preSnap = null;
      if (shouldSampleState) {
        const slots = new Int8Array(4);
        const feats = new Float32Array(aliveCount === 2 ? VN9.DUEL_IN_DIM : VN9.MULTI_IN_DIM);
        const ac = VN9.extractFeatures(state, feats, slots);
        let feats81 = null;
        if (isVal && ac >= 2) {
          feats81 = new Float32Array(VN81.INPUT_DIM);
          VN81.extractFeatures(state, feats81, new Int8Array(4));
        }
        if (ac >= 2) preSnap = { feats, feats81, slots, aliveCount: ac, isCrownPhase: crownRem <= 1 ? 1 : 0 };
      }

      const roll = roll6();
      if (roll === 1) { const ex = roll6(); addRes(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }

      let plan = null, searchProbs = null, candidates = null, chosenIdx = -1;
      const pol = policies[cur];
      if (epsExplore > 0 && rng() < epsExplore && typeof pol.rankPlans === 'function') {
        const ranked = pol.rankPlans(state, cur, roll, rng);
        if (ranked.length > 0) plan = ranked[Math.floor(rng() * Math.min(ranked.length, 4))];
      } else if (typeof pol.choosePlanWithMeta === 'function') {
        const meta = pol.choosePlanWithMeta(state, cur, roll, false, rng);
        plan = meta.plan;
        searchProbs = meta.searchProbs;
        candidates = meta.candidates;
        chosenIdx = meta.chosenIdx;
      } else {
        plan = pol.choosePlan(state, cur, roll, false, rng);
      }

      if (preSnap) {
        const softSlots = new Float32Array(4);
        let hasSoft = 0;
        if (isSearchGame && searchProbs) {
          let sum = 0;
          for (let s = 0; s < preSnap.aliveCount; s++) {
            const v = Math.max(0.005, searchProbs[preSnap.slots[s]]);
            softSlots[s] = v; sum += v;
          }
          if (sum > 0) {
            for (let s = 0; s < preSnap.aliveCount; s++) softSlots[s] /= sum;
            hasSoft = 1;
          }
        }
        preSnap.softSlots = softSlots;
        preSnap.hasSoft = hasSoft;
        if (preSnap.aliveCount === 2) duelSamples.push(preSnap);
        else multiSamples.push(preSnap);
      }

      if (recordPolicy && isSearchGame && candidates && candidates.length >= 2 && chosenIdx >= 0 && chosenIdx < candidates.length && rng() < 0.35) {
        const M = Math.min(candidates.length, 16);
        if (chosenIdx < M) {
          const slice = M === candidates.length ? candidates : candidates.slice(0, M);
          const actFeats = new Float32Array(M * VN9.POLICY_IN_DIM);
          VN9.extractActionFeatures(slice, state, cur, actFeats);
          polGroups.push({ m: M, chosen: chosenIdx, feats: actFeats });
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
        if (plan.discardWeapons) for (let di = 0; di < plan.discardWeapons.length && p.weapons.length > 3; di++) { const idx = p.weapons.indexOf(plan.discardWeapons[di]); if (idx >= 0) p.weapons.splice(idx, 1); }
        if (plan.discardTools) for (let di = 0; di < plan.discardTools.length && p.tools.length > 2; di++) { const idx = p.tools.indexOf(plan.discardTools[di]); if (idx >= 0) p.tools.splice(idx, 1); }
        trimInv(state, p, policies[cur], plan.attack ? plan.attack.weapon : null);
      }

      if (plan && plan.attack) {
        const atk = plan.attack;
        let wi = atk.weaponIndex;
        if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
        if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
          const r = RECIPES[atk.weapon];
          p.weapons.splice(wi, 1);
          if (r.range === 'bomb') {
            const dir = atk.dir || CARDINAL_DIRS[0], bx = p.pos[0] + dir.dx * 3, by = p.pos[1] + dir.dy * 3;
            if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) {
              for (let j = 0; j < 4; j++) {
                if (j === cur) continue;
                const q = state.players[j];
                if (q.alive && Math.abs(q.pos[0] - bx) + Math.abs(q.pos[1] - by) <= 1) applyDamageLocal(state, j, r.dmg, p, policies);
              }
            }
          } else {
            const ti = atk.targetIndex, t = state.players[ti];
            if (t && t.alive && canHitAt(p.pos, t.pos, atk.weapon)) {
              const dx = t.pos[0] - p.pos[0], dy = t.pos[1] - p.pos[1];
              applyDamageLocal(state, ti, r.dmg, p, policies);
              if (r.knock && t.alive) {
                let sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
                if (sx === 0 && sy === 0) { const dir = atk.dir || smartHammerDirLocal(state, t); sx = dir.dx; sy = dir.dy; }
                const dest = hammerKnockDest(t.pos, sx, sy); t.pos[0] = dest[0]; t.pos[1] = dest[1];
              }
            }
          }
        }
      }

      let ac = 0, lastAlive = -1;
      for (let i = 0; i < 4; i++) if (state.players[i].alive) { ac++; lastAlive = i; }
      if (ac === 1) { state.winner = lastAlive; break; }
    }

    let next = cur;
    do { next = (next + 1) % 4; } while (!state.players[next].alive && next !== cur);
    if (next <= cur) {
      if (state.round % 5 === 0) runCrownLocal(state, policies, rng);
      state.round++;
    }
    state.current = next;
  }

  if (state.winner === null) return null;
  const winnerIdx = state.winner;

  const finalizeList = (list) => {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i]; let winSlot = -1;
      for (let k = 0; k < s.aliveCount; k++) if (s.slots[k] === winnerIdx) { winSlot = k; break; }
      if (winSlot >= 0) out.push({
        feats: s.feats, feats81: s.feats81, aliveCount: s.aliveCount,
        winSlot, isCrownPhase: s.isCrownPhase, softSlots: s.softSlots, hasSoft: s.hasSoft
      });
    }
    return out;
  };

  return { duel: finalizeList(duelSamples), multi: finalizeList(multiSamples), pol: polGroups };
}

// =========================================================================
// 学習・評価ロジック（Worker 並列学習 & Main 両方から利用可能）
// =========================================================================
function cloneResNet(net) {
  return {
    ...net,
    W1: new Float32Array(net.W1), b1: new Float32Array(net.b1),
    W2: new Float32Array(net.W2), b2: new Float32Array(net.b2),
    W3: new Float32Array(net.W3), b3: new Float32Array(net.b3),
    W4: new Float32Array(net.W4), b4: new Float32Array(net.b4)
  };
}

function evalDuelNet(net, data) {
  const { n, X, target, crownPh } = data;
  if (n === 0) return { ce: 0, brier: 0, acc: 0, crown: { n: 0, ce: 0, acc: 0 } };
  const IN = VN9.DUEL_IN_DIM, H1 = VN9.DUEL_H1, H2 = VN9.DUEL_H2, H3 = VN9.DUEL_H3, ALPHA = VN9.LEAKY_ALPHA;
  const { W1, b1, W2, b2, W3, b3, W4, b4 } = net;
  const h1 = new Float32Array(H1), h2 = new Float32Array(H2), h3 = new Float32Array(H3);
  let ceSum = 0, brierSum = 0, accHit = 0, crownN = 0, crownCe = 0, crownAcc = 0;
  for (let idx = 0; idx < n; idx++) {
    const xOff = idx * IN, y = target[idx];
    for (let i = 0; i < H1; i++) { const off = i * IN; let s = b1[i]; for (let j = 0; j < IN; j++) { const xv = X[xOff + j]; if (xv !== 0) s += W1[off + j] * xv; } h1[i] = s > 0 ? s : s * ALPHA; }
    for (let i = 0; i < H2; i++) { const off = i * H1; let s = b2[i]; for (let j = 0; j < H1; j++) s += W2[off + j] * h1[j]; h2[i] = (s > 0 ? s : s * ALPHA) + h1[i]; }
    for (let i = 0; i < H3; i++) { const off = i * H2; let s = b3[i]; for (let j = 0; j < H2; j++) s += W3[off + j] * h2[j]; h3[i] = s > 0 ? s : s * ALPHA; }
    let z = b4[0]; for (let j = 0; j < H3; j++) z += W4[j] * h3[j];
    const p0 = 1.0 / (1.0 + Math.exp(-Math.max(-20, Math.min(20, z))));
    const pWin = y === 0 ? p0 : (1.0 - p0);
    const ce = -Math.log(Math.max(1e-7, pWin));
    const pred = p0 >= 0.5 ? 0 : 1;
    const d0 = p0 - (y === 0 ? 1.0 : 0.0);
    brierSum += 2.0 * d0 * d0;
    ceSum += ce; if (pred === y) accHit++;
    if (crownPh[idx]) { crownN++; crownCe += ce; if (pred === y) crownAcc++; }
  }
  return { ce: ceSum / n, brier: brierSum / n, acc: accHit / n, crown: { n: crownN, ce: crownN ? crownCe / crownN : 0, acc: crownN ? crownAcc / crownN : 0 } };
}

function trainDuelNet(trainData, valData, cfg) {
  const { lambdaSoft, seedOffset, epochs, batchSize, initLr, minLr, weightDecay } = cfg;
  const net = VN9.createRandomDuelNet(20261192 + seedOffset);
  const IN = VN9.DUEL_IN_DIM, H1 = VN9.DUEL_H1, H2 = VN9.DUEL_H2, H3 = VN9.DUEL_H3, ALPHA = VN9.LEAKY_ALPHA;
  const params = [net.W1, net.b1, net.W2, net.b2, net.W3, net.b3, net.W4, net.b4];
  const isWeight = [true, false, true, false, true, false, true, false];
  const grads = params.map(p => new Float32Array(p.length));
  const adamM = params.map(p => new Float32Array(p.length));
  const adamV = params.map(p => new Float32Array(p.length));
  const [gW1, gb1, gW2, gb2, gW3, gb3, gW4, gb4] = grads;
  const h1Pre = new Float32Array(H1), h1 = new Float32Array(H1);
  const h2Pre = new Float32Array(H2), h2 = new Float32Array(H2);
  const h3Pre = new Float32Array(H3), h3 = new Float32Array(H3);
  const dH3 = new Float32Array(H3), dH2 = new Float32Array(H2), dH1 = new Float32Array(H1);

  const N = trainData.n, order = new Int32Array(N);
  for (let i = 0; i < N; i++) order[i] = i;
  const shufRng = createRng(777001 + seedOffset);
  let bestValCE = 1e9, bestNet = cloneResNet(net), bestMetrics = null, step = 0;
  const logs = [];

  for (let epoch = 1; epoch <= epochs; epoch++) {
    for (let i = N - 1; i > 0; i--) { const j = Math.floor(shufRng() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }
    const prog = (epoch - 1) / Math.max(1, epochs - 1);
    const lr = minLr + 0.5 * (initLr - minLr) * (1.0 + Math.cos(Math.PI * prog));
    let trainLoss = 0;
    for (let start = 0; start < N; start += batchSize) {
      const end = Math.min(N, start + batchSize), bs = end - start;
      for (let pi = 0; pi < grads.length; pi++) grads[pi].fill(0);
      const { W1, b1, W2, b2, W3, b3, W4, b4 } = net;
      const X = trainData.X, targetArr = trainData.target, hasSoftArr = trainData.hasSoft, softArr = trainData.soft;
      for (let bi = start; bi < end; bi++) {
        const idx = order[bi], xOff = idx * IN;
        const yHard0 = targetArr[idx] === 0 ? 1.0 : 0.0;
        const y0 = (lambdaSoft > 0 && hasSoftArr[idx]) ? ((1.0 - lambdaSoft) * yHard0 + lambdaSoft * softArr[idx * 4]) : yHard0;
        for (let i = 0; i < H1; i++) { const off = i * IN; let s = b1[i]; for (let j = 0; j < IN; j++) { const xv = X[xOff + j]; if (xv !== 0) s += W1[off + j] * xv; } h1Pre[i] = s; h1[i] = s > 0 ? s : s * ALPHA; }
        for (let i = 0; i < H2; i++) { const off = i * H1; let s = b2[i]; for (let j = 0; j < H1; j++) s += W2[off + j] * h1[j]; h2Pre[i] = s; h2[i] = (s > 0 ? s : s * ALPHA) + h1[i]; }
        for (let i = 0; i < H3; i++) { const off = i * H2; let s = b3[i]; for (let j = 0; j < H2; j++) s += W3[off + j] * h2[j]; h3Pre[i] = s; h3[i] = s > 0 ? s : s * ALPHA; }
        let z = b4[0]; for (let j = 0; j < H3; j++) z += W4[j] * h3[j];
        const p0 = 1.0 / (1.0 + Math.exp(-Math.max(-20, Math.min(20, z))));
        trainLoss += -(y0 * Math.log(Math.max(1e-7, p0)) + (1.0 - y0) * Math.log(Math.max(1e-7, 1.0 - p0)));
        const dz = p0 - y0;
        gb4[0] += dz;
        for (let j = 0; j < H3; j++) { gW4[j] += dz * h3[j]; dH3[j] = dz * W4[j]; }
        dH2.fill(0);
        for (let i = 0; i < H3; i++) { const dh = dH3[i] * (h3Pre[i] > 0 ? 1.0 : ALPHA); gb3[i] += dh; const off = i * H2; for (let j = 0; j < H2; j++) { gW3[off + j] += dh * h2[j]; dH2[j] += dh * W3[off + j]; } }
        for (let j = 0; j < H1; j++) dH1[j] = dH2[j];
        for (let i = 0; i < H2; i++) { const dh = dH2[i] * (h2Pre[i] > 0 ? 1.0 : ALPHA); gb2[i] += dh; const off = i * H1; for (let j = 0; j < H1; j++) { gW2[off + j] += dh * h1[j]; dH1[j] += dh * W2[off + j]; } }
        for (let i = 0; i < H1; i++) { const dh = dH1[i] * (h1Pre[i] > 0 ? 1.0 : ALPHA); gb1[i] += dh; const off = i * IN; for (let j = 0; j < IN; j++) { const xv = X[xOff + j]; if (xv !== 0) gW1[off + j] += dh * xv; } }
      }
      step++;
      const invBs = 1.0 / bs, bc1 = 1.0 - Math.pow(0.9, step), bc2 = 1.0 - Math.pow(0.999, step), stepSize = lr / bc1;
      for (let pi = 0; pi < params.length; pi++) {
        const P = params[pi], G = grads[pi], M = adamM[pi], V = adamV[pi], wd = isWeight[pi] ? weightDecay : 0.0;
        for (let i = 0; i < P.length; i++) { const g = G[i] * invBs, m = 0.9 * M[i] + 0.1 * g, v = 0.999 * V[i] + 0.001 * g * g; M[i] = m; V[i] = v; P[i] = P[i] * (1.0 - lr * wd) - stepSize * (m / (Math.sqrt(v / bc2) + 1e-8)); }
      }
    }
    const val = evalDuelNet(net, valData);
    let star = '';
    if (val.ce < bestValCE) { bestValCE = val.ce; bestNet = cloneResNet(net); bestMetrics = val; star = ' ★'; }
    if (epoch <= 2 || epoch % 5 === 0 || epoch === epochs || star) {
      logs.push(`  [Duel λ=${lambdaSoft.toFixed(2)}] Ep ${String(epoch).padStart(2, '0')}/${epochs} | Tr=${(trainLoss / N).toFixed(4)} | ValCE=${val.ce.toFixed(4)} | Acc=${(val.acc * 100).toFixed(2)}% | Brier=${val.brier.toFixed(4)}${star}`);
    }
  }
  return { bestNet, bestMetrics, logs };
}

function evalMultiNet(net, data) {
  const { n, X, alive, target, crownPh } = data;
  if (n === 0) return { ce: 0, brier: 0, acc: 0, crown: { n: 0, ce: 0, acc: 0 }, phase: {} };
  const IN = VN9.MULTI_IN_DIM, H1 = VN9.MULTI_H1, H2 = VN9.MULTI_H2, H3 = VN9.MULTI_H3, ALPHA = VN9.LEAKY_ALPHA;
  const { W1, b1, W2, b2, W3, b3, W4, b4 } = net;
  const h1 = new Float32Array(H1), h2 = new Float32Array(H2), h3 = new Float32Array(H3), logits = new Float32Array(4), probs = new Float32Array(4);
  let ceSum = 0, brierSum = 0, accHit = 0, crownN = 0, crownCe = 0, crownAcc = 0;
  const phase = { 3: { n: 0, ce: 0, acc: 0 }, 4: { n: 0, ce: 0, acc: 0 } };
  for (let idx = 0; idx < n; idx++) {
    const xOff = idx * IN, ac = alive[idx], y = target[idx];
    for (let i = 0; i < H1; i++) { const off = i * IN; let s = b1[i]; for (let j = 0; j < IN; j++) { const xv = X[xOff + j]; if (xv !== 0) s += W1[off + j] * xv; } h1[i] = s > 0 ? s : s * ALPHA; }
    for (let i = 0; i < H2; i++) { const off = i * H1; let s = b2[i]; for (let j = 0; j < H1; j++) s += W2[off + j] * h1[j]; h2[i] = (s > 0 ? s : s * ALPHA) + h1[i]; }
    for (let i = 0; i < H3; i++) { const off = i * H2; let s = b3[i]; for (let j = 0; j < H2; j++) s += W3[off + j] * h2[j]; h3[i] = s > 0 ? s : s * ALPHA; }
    let maxZ = -1e30;
    for (let i = 0; i < ac; i++) { const off = i * H3; let s = b4[i]; for (let j = 0; j < H3; j++) s += W4[off + j] * h3[j]; logits[i] = s; if (s > maxZ) maxZ = s; }
    let eSum = 0; for (let i = 0; i < ac; i++) { const e = Math.exp(logits[i] - maxZ); probs[i] = e; eSum += e; }
    let bestI = 0, bestP = -1;
    for (let i = 0; i < ac; i++) { probs[i] /= eSum; if (probs[i] > bestP) { bestP = probs[i]; bestI = i; } const diff = probs[i] - (i === y ? 1.0 : 0.0); brierSum += diff * diff; }
    const ce = -Math.log(Math.max(1e-7, probs[y]));
    ceSum += ce; if (bestI === y) accHit++;
    if (crownPh[idx]) { crownN++; crownCe += ce; if (bestI === y) crownAcc++; }
    const ph = phase[ac]; if (ph) { ph.n++; ph.ce += ce; if (bestI === y) ph.acc++; }
  }
  return { ce: ceSum / n, brier: brierSum / n, acc: accHit / n, crown: { n: crownN, ce: crownN ? crownCe / crownN : 0, acc: crownN ? crownAcc / crownN : 0 }, phase };
}

function trainMultiNet(trainData, valData, cfg) {
  const { lambdaSoft, seedOffset, epochs, batchSize, initLr, minLr, weightDecay } = cfg;
  const net = VN9.createRandomMultiNet(20261191 + seedOffset);
  const IN = VN9.MULTI_IN_DIM, H1 = VN9.MULTI_H1, H2 = VN9.MULTI_H2, H3 = VN9.MULTI_H3, OUT = VN9.MULTI_OUT, ALPHA = VN9.LEAKY_ALPHA;
  const params = [net.W1, net.b1, net.W2, net.b2, net.W3, net.b3, net.W4, net.b4];
  const isWeight = [true, false, true, false, true, false, true, false];
  const grads = params.map(p => new Float32Array(p.length));
  const adamM = params.map(p => new Float32Array(p.length));
  const adamV = params.map(p => new Float32Array(p.length));
  const [gW1, gb1, gW2, gb2, gW3, gb3, gW4, gb4] = grads;
  const h1Pre = new Float32Array(H1), h1 = new Float32Array(H1);
  const h2Pre = new Float32Array(H2), h2 = new Float32Array(H2);
  const h3Pre = new Float32Array(H3), h3 = new Float32Array(H3);
  const logits = new Float32Array(OUT), probs = new Float32Array(OUT);
  const dH3 = new Float32Array(H3), dH2 = new Float32Array(H2), dH1 = new Float32Array(H1);

  const N = trainData.n, order = new Int32Array(N);
  for (let i = 0; i < N; i++) order[i] = i;
  const shufRng = createRng(888001 + seedOffset);
  let bestValCE = 1e9, bestNet = cloneResNet(net), bestMetrics = null, step = 0;
  const logs = [];

  for (let epoch = 1; epoch <= epochs; epoch++) {
    for (let i = N - 1; i > 0; i--) { const j = Math.floor(shufRng() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }
    const prog = (epoch - 1) / Math.max(1, epochs - 1);
    const lr = minLr + 0.5 * (initLr - minLr) * (1.0 + Math.cos(Math.PI * prog));
    let trainLoss = 0;
    for (let start = 0; start < N; start += batchSize) {
      const end = Math.min(N, start + batchSize), bs = end - start;
      for (let pi = 0; pi < grads.length; pi++) grads[pi].fill(0);
      const { W1, b1, W2, b2, W3, b3, W4, b4 } = net;
      const X = trainData.X, aliveArr = trainData.alive, targetArr = trainData.target, hasSoftArr = trainData.hasSoft, softArr = trainData.soft;
      for (let bi = start; bi < end; bi++) {
        const idx = order[bi], xOff = idx * IN, ac = aliveArr[idx], y = targetArr[idx];
        const useSoft = (lambdaSoft > 0 && hasSoftArr[idx]), sOff = idx * 4;
        for (let i = 0; i < H1; i++) { const off = i * IN; let s = b1[i]; for (let j = 0; j < IN; j++) { const xv = X[xOff + j]; if (xv !== 0) s += W1[off + j] * xv; } h1Pre[i] = s; h1[i] = s > 0 ? s : s * ALPHA; }
        for (let i = 0; i < H2; i++) { const off = i * H1; let s = b2[i]; for (let j = 0; j < H1; j++) s += W2[off + j] * h1[j]; h2Pre[i] = s; h2[i] = (s > 0 ? s : s * ALPHA) + h1[i]; }
        for (let i = 0; i < H3; i++) { const off = i * H2; let s = b3[i]; for (let j = 0; j < H2; j++) s += W3[off + j] * h2[j]; h3Pre[i] = s; h3[i] = s > 0 ? s : s * ALPHA; }
        let maxZ = -1e30;
        for (let i = 0; i < ac; i++) { const off = i * H3; let s = b4[i]; for (let j = 0; j < H3; j++) s += W4[off + j] * h3[j]; logits[i] = s; if (s > maxZ) maxZ = s; }
        let eSum = 0; for (let i = 0; i < ac; i++) { const e = Math.exp(logits[i] - maxZ); probs[i] = e; eSum += e; }
        for (let i = 0; i < ac; i++) probs[i] /= eSum;
        dH3.fill(0);
        for (let i = 0; i < ac; i++) {
          const yHard = i === y ? 1.0 : 0.0;
          const tVal = useSoft ? ((1.0 - lambdaSoft) * yHard + lambdaSoft * softArr[sOff + i]) : yHard;
          if (tVal > 0) trainLoss += -tVal * Math.log(Math.max(1e-7, probs[i]));
          const dz = probs[i] - tVal;
          gb4[i] += dz; const off = i * H3;
          for (let j = 0; j < H3; j++) { gW4[off + j] += dz * h3[j]; dH3[j] += dz * W4[off + j]; }
        }
        dH2.fill(0);
        for (let i = 0; i < H3; i++) { const dh = dH3[i] * (h3Pre[i] > 0 ? 1.0 : ALPHA); gb3[i] += dh; const off = i * H2; for (let j = 0; j < H2; j++) { gW3[off + j] += dh * h2[j]; dH2[j] += dh * W3[off + j]; } }
        for (let j = 0; j < H1; j++) dH1[j] = dH2[j];
        for (let i = 0; i < H2; i++) { const dh = dH2[i] * (h2Pre[i] > 0 ? 1.0 : ALPHA); gb2[i] += dh; const off = i * H1; for (let j = 0; j < H1; j++) { gW2[off + j] += dh * h1[j]; dH1[j] += dh * W2[off + j]; } }
        for (let i = 0; i < H1; i++) { const dh = dH1[i] * (h1Pre[i] > 0 ? 1.0 : ALPHA); gb1[i] += dh; const off = i * IN; for (let j = 0; j < IN; j++) { const xv = X[xOff + j]; if (xv !== 0) gW1[off + j] += dh * xv; } }
      }
      step++;
      const invBs = 1.0 / bs, bc1 = 1.0 - Math.pow(0.9, step), bc2 = 1.0 - Math.pow(0.999, step), stepSize = lr / bc1;
      for (let pi = 0; pi < params.length; pi++) {
        const P = params[pi], G = grads[pi], M = adamM[pi], V = adamV[pi], wd = isWeight[pi] ? weightDecay : 0.0;
        for (let i = 0; i < P.length; i++) { const g = G[i] * invBs, m = 0.9 * M[i] + 0.1 * g, v = 0.999 * V[i] + 0.001 * g * g; M[i] = m; V[i] = v; P[i] = P[i] * (1.0 - lr * wd) - stepSize * (m / (Math.sqrt(v / bc2) + 1e-8)); }
      }
    }
    const val = evalMultiNet(net, valData);
    let star = '';
    if (val.ce < bestValCE) { bestValCE = val.ce; bestNet = cloneResNet(net); bestMetrics = val; star = ' ★'; }
    if (epoch <= 2 || epoch % 5 === 0 || epoch === epochs || star) {
      const p3 = val.phase[3], p4 = val.phase[4];
      const acc3 = p3.n ? (p3.acc / p3.n * 100).toFixed(1) : '-';
      const acc4 = p4.n ? (p4.acc / p4.n * 100).toFixed(1) : '-';
      logs.push(`  [Multi λ=${lambdaSoft.toFixed(2)}] Ep ${String(epoch).padStart(2, '0')}/${epochs} | Tr=${(trainLoss / N).toFixed(4)} | ValCE=${val.ce.toFixed(4)} | Acc=${(val.acc * 100).toFixed(2)}% (3p:${acc3}% 4p:${acc4}%) | Brier=${val.brier.toFixed(4)}${star}`);
    }
  }
  return { bestNet, bestMetrics, logs };
}

function evalPolicyNet(polNet, data) {
  const { g, counts, chosen, offsets, X } = data;
  if (g === 0) return { ce: 0, top1: 0, top3: 0, staticTop1: 0 };
  const IN = VN9.POLICY_IN_DIM, logits = new Float32Array(32), probs = new Float32Array(32);
  let ceSum = 0, top1 = 0, top3 = 0, staticTop1 = 0;
  for (let gi = 0; gi < g; gi++) {
    const m = counts[gi], y = chosen[gi], base = offsets[gi];
    let maxZ = -1e30, bestI = 0, bestStaticI = 0, bestStaticV = -1e30;
    for (let i = 0; i < m; i++) {
      const fOff = (base + i) * IN, z = VN9.forwardPolicyLogit(polNet, X, fOff);
      logits[i] = z; if (z > maxZ) { maxZ = z; bestI = i; }
      if (X[fOff + 0] > bestStaticV) { bestStaticV = X[fOff + 0]; bestStaticI = i; }
    }
    let eSum = 0; for (let i = 0; i < m; i++) { const e = Math.exp(logits[i] - maxZ); probs[i] = e; eSum += e; }
    ceSum += -Math.log(Math.max(1e-7, probs[y] / eSum));
    if (bestI === y) top1++;
    if (bestStaticI === y) staticTop1++;
    let better = 0; for (let i = 0; i < m; i++) if (logits[i] > logits[y]) better++;
    if (better < 3) top3++;
  }
  return { ce: ceSum / g, top1: top1 / g, top3: top3 / g, staticTop1: staticTop1 / g };
}

function trainPolicyNet(trainData, valData, epochs) {
  const net = VN9.createRandomPolicyNet(20261193);
  const IN = VN9.POLICY_IN_DIM, H1 = VN9.POLICY_H1, ALPHA = VN9.LEAKY_ALPHA;
  const params = [net.W1, net.b1, net.W2, net.b2], isWeight = [true, false, true, false];
  const grads = params.map(p => new Float32Array(p.length)), adamM = params.map(p => new Float32Array(p.length)), adamV = params.map(p => new Float32Array(p.length));
  const [gW1, gb1, gW2, gb2] = grads;
  const G = trainData.g, order = new Int32Array(G); for (let i = 0; i < G; i++) order[i] = i;
  const shufRng = createRng(999003);
  const h1PreAll = new Float32Array(32 * H1), h1All = new Float32Array(32 * H1), logits = new Float32Array(32), probs = new Float32Array(32);
  let bestValCE = 1e9, bestNet = { ...net, W1: new Float32Array(net.W1), b1: new Float32Array(net.b1), W2: new Float32Array(net.W2), b2: new Float32Array(net.b2) }, bestMetrics = null, step = 0;
  const polEpochs = Math.max(16, epochs);
  const logs = [];
  for (let epoch = 1; epoch <= polEpochs; epoch++) {
    for (let i = G - 1; i > 0; i--) { const j = Math.floor(shufRng() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }
    const prog = (epoch - 1) / Math.max(1, polEpochs - 1);
    const lr = 0.0001 + 0.5 * (0.0028 - 0.0001) * (1.0 + Math.cos(Math.PI * prog));
    for (let start = 0; start < G; start += 128) {
      const end = Math.min(G, start + 128), bs = end - start;
      for (let pi = 0; pi < grads.length; pi++) grads[pi].fill(0);
      const { W1, b1, W2, b2 } = net, { counts, chosen, offsets, X } = trainData;
      for (let bi = start; bi < end; bi++) {
        const gi = order[bi], m = counts[gi], y = chosen[gi], base = offsets[gi];
        let maxZ = -1e30;
        for (let ci = 0; ci < m; ci++) {
          const xOff = (base + ci) * IN, hOff = ci * H1;
          for (let i = 0; i < H1; i++) { const wOff = i * IN; let s = b1[i]; for (let j = 0; j < IN; j++) { const xv = X[xOff + j]; if (xv !== 0) s += W1[wOff + j] * xv; } h1PreAll[hOff + i] = s; h1All[hOff + i] = s > 0 ? s : s * ALPHA; }
          let z = b2[0]; for (let i = 0; i < H1; i++) z += W2[i] * h1All[hOff + i];
          logits[ci] = z; if (z > maxZ) maxZ = z;
        }
        let eSum = 0; for (let ci = 0; ci < m; ci++) { const e = Math.exp(logits[ci] - maxZ); probs[ci] = e; eSum += e; }
        for (let ci = 0; ci < m; ci++) {
          const dz = probs[ci] / eSum - (ci === y ? 1.0 : 0.0), xOff = (base + ci) * IN, hOff = ci * H1;
          gb2[0] += dz;
          for (let i = 0; i < H1; i++) { gW2[i] += dz * h1All[hOff + i]; const dh = dz * W2[i] * (h1PreAll[hOff + i] > 0 ? 1.0 : ALPHA); gb1[i] += dh; const wOff = i * IN; for (let j = 0; j < IN; j++) { const xv = X[xOff + j]; if (xv !== 0) gW1[wOff + j] += dh * xv; } }
        }
      }
      step++;
      const invBs = 1.0 / bs, bc1 = 1.0 - Math.pow(0.9, step), bc2 = 1.0 - Math.pow(0.999, step), stepSize = lr / bc1;
      for (let pi = 0; pi < params.length; pi++) {
        const P = params[pi], Gp = grads[pi], M = adamM[pi], V = adamV[pi], wd = isWeight[pi] ? 0.0005 : 0.0;
        for (let i = 0; i < P.length; i++) { const gVal = Gp[i] * invBs, mVal = 0.9 * M[i] + 0.1 * gVal, vVal = 0.999 * V[i] + 0.001 * gVal * gVal; M[i] = mVal; V[i] = vVal; P[i] = P[i] * (1.0 - lr * wd) - stepSize * (mVal / (Math.sqrt(vVal / bc2) + 1e-8)); }
      }
    }
    const val = evalPolicyNet(net, valData);
    if (val.ce < bestValCE) { bestValCE = val.ce; bestNet = { ...net, W1: new Float32Array(net.W1), b1: new Float32Array(net.b1), W2: new Float32Array(net.W2), b2: new Float32Array(net.b2) }; bestMetrics = val; }
    if (epoch === 1 || epoch % 5 === 0 || epoch === polEpochs) {
      logs.push(`  [PolicyNet] Ep ${String(epoch).padStart(2, '0')}/${polEpochs} | ValCE=${val.ce.toFixed(4)} | Top1=${(val.top1 * 100).toFixed(2)}% (Static:${(val.staticTop1 * 100).toFixed(2)}%) | Top3=${(val.top3 * 100).toFixed(2)}%`);
    }
  }
  return { bestNet, bestMetrics, logs };
}

// =========================================================================
// Worker スレッド: データ収集モード / 並列学習モード
// =========================================================================
if (!isMainThread) {
  parentPort.on('message', (msg) => {
    if (msg.mode === 'train_duel') {
      const r = trainDuelNet(msg.tr, msg.va, msg.cfg);
      parentPort.postMessage({ mode: 'train_duel', lambdaSoft: msg.cfg.lambdaSoft, bestNet: r.bestNet, bestMetrics: r.bestMetrics, logs: r.logs });
      return;
    }
    if (msg.mode === 'train_multi') {
      const r = trainMultiNet(msg.tr, msg.va, msg.cfg);
      parentPort.postMessage({ mode: 'train_multi', lambdaSoft: msg.cfg.lambdaSoft, bestNet: r.bestNet, bestMetrics: r.bestMetrics, logs: r.logs });
      return;
    }
    if (msg.mode === 'train_policy') {
      const r = trainPolicyNet(msg.tr, msg.va, msg.epochs);
      parentPort.postMessage({ mode: 'train_policy', bestNet: r.bestNet, bestMetrics: r.bestMetrics, logs: r.logs });
      return;
    }

    // データ収集モード
    const { taskId, v82Weights, v82CrownParams, initNetKind, initNetData, jobs } = msg;
    const initNet = initNetKind === 'v9'
      ? VN9.unpackBundleInt16(initNetData)
      : VN81.unpackNetFloat32(initNetData);

    const pBaseClean = BaseV81.createPolicy(v82Weights, v82CrownParams, 0.0);
    const pBaseNoisy = BaseV81.createPolicy(v82Weights, v82CrownParams, 0.65);

    const fastRolloutCfg = {
      multiSearchMode: 'rollout',
      rolloutTopK: 5, crownExtraK: 1, rolloutBudget: 28, rolloutMinPerCand: 2, rolloutMaxPerCand: 12,
      rolloutHorizon: 4, crownHorizonMax: 7, crownHorizonCap: 8,
      duelTopK: 6, duelChaseExtraK: 1, duelOppTopM: 2, duelOppTopMCritical: 2, duelMyReplyTopM: 2,
      duel2ndPlyRolls: 6, duelIncludeOppHold: 1, duelUsePruning: 1,
      enableVariants: 1, variantStopScanK: 3, maxVariantExtrasMulti: 2, maxVariantExtrasDuel: 2,
      timeBudgetMs: 0
    };
    const fastMctsCfg = {
      multiSearchMode: 'mcts',
      mctsSimulations: 90, mctsCrownSimulations: 115, mctsInternalM: 3, mctsMaxDepth: 4,
      mctsLeafRolloutPlies: initNetKind === 'v9' ? 1 : 0, mctsLeafRolloutWeight: 0.30,
      usePolicyNetPrior: initNetKind === 'v9' ? 1 : 0,
      rolloutTopK: 6, crownExtraK: 1,
      duelTopK: 6, duelChaseExtraK: 1, duelOppTopM: 2, duelOppTopMCritical: 2, duelMyReplyTopM: 2,
      duel2ndPlyRolls: 6, duelIncludeOppHold: 1, duelUsePruning: 1,
      enableVariants: 1, variantStopScanK: 3, maxVariantExtrasMulti: 2, maxVariantExtrasDuel: 2,
      timeBudgetMs: 0
    };
    const fastDuelCfg = {
      multiSearchMode: 'rollout',
      duelTopK: 7, duelChaseExtraK: 2, duelOppTopM: 2, duelOppTopMCritical: 2, duelMyReplyTopM: 2,
      duel2ndPlyRolls: 6, duelIncludeOppHold: 1, duelUsePruning: 1,
      enableVariants: 1, variantStopScanK: 4, maxVariantExtrasDuel: 3,
      timeBudgetMs: 0
    };

    const pRollSearch = PolicyV9.createPolicy(v82Weights, initNet, fastRolloutCfg, v82CrownParams, 0.0);
    const pMctsSearch = PolicyV9.createPolicy(v82Weights, initNet, fastMctsCfg, v82CrownParams, 0.0);
    const pDuelSearch = PolicyV9.createPolicy(v82Weights, initNet, fastDuelCfg, v82CrownParams, 0.0);

    const trDuel = [], vaDuel = [], trMulti = [], vaMulti = [], trPol = [], vaPol = [];
    let completedGames = 0, timedOutGames = 0;

    for (let ji = 0; ji < jobs.length; ji++) {
      const job = jobs[ji];
      let res = null;
      if (job.kind === 'search_rollout') {
        const policies = [pRollSearch, pRollSearch, pRollSearch, pRollSearch];
        res = runRecordedGameV9(policies, job.seed, { isSearchGame: true, isVal: job.isVal, recordPolicy: true, maxRounds: 115 });
      } else if (job.kind === 'search_mcts') {
        const policies = (ji % 3 === 0)
          ? [pMctsSearch, pRollSearch, pMctsSearch, pRollSearch]
          : [pMctsSearch, pMctsSearch, pMctsSearch, pMctsSearch];
        res = runRecordedGameV9(policies, job.seed, { isSearchGame: true, isVal: job.isVal, recordPolicy: true, maxRounds: 115 });
      } else if (job.kind === 'duel_search') {
        const genRng = createRng((job.seed ^ 0x9e3779b9) >>> 0);
        const prePol = (ji & 1) === 0 ? pBaseNoisy : pBaseClean;
        const pre = Sim.runGame([prePol, prePol, prePol, prePol], {
          maxRounds: 75, rng: genRng, verifyPath: false, stopAtAliveCount: 2
        });
        if (!pre.finalState) { timedOutGames++; continue; }
        let ac = 0; for (let i = 0; i < 4; i++) if (pre.finalState.players[i].alive) ac++;
        if (ac !== 2) { timedOutGames++; continue; }
        res = runRecordedGameV9([pDuelSearch, pDuelSearch, pDuelSearch, pDuelSearch], job.seed, {
          initialState: pre.finalState, isSearchGame: true, isVal: job.isVal, recordPolicy: true, maxRounds: pre.finalState.round + 80
        });
      } else if (job.kind === 'duel_balanced') {
        // 均衡1v1対局（深いタイマン戦術・クラウン1v1・クラフト競争の学習用）
        const bRng = createRng((job.seed ^ 0xa5a5a5a5) >>> 0);
        const pA = Math.floor(bRng() * 4);
        const pB = (pA + 2) % 4;
        const wPool = ['棍棒', '弓矢', 'ハンマー', '剣', '爆弾', '魔法の杖', '銃砲'];
        const initState = {
          players: [0, 1, 2, 3].map(i => ({
            index: i, pos: [Sim.STARTS[i][0], Sim.STARTS[i][1]], heart: 3,
            res: { squirrel: 0, wood: 0, iron: 0, powder: 0, crystal: 0 },
            weapons: ['棍棒'], tools: ['靴'], alive: (i === pA || i === pB)
          })),
          current: bRng() < 0.5 ? pA : pB,
          round: 1 + Math.floor(bRng() * 15),
          winner: null
        };
        if (bRng() < 0.65) {
          // 中盤均衡スタート（両者に近い戦力のHP・武器・素材を付与）
          const hp = bRng() < 0.35 ? 2 : 3;
          const nRes = 2 + Math.floor(bRng() * 4);
          for (const idx of [pA, pB]) {
            const pl = initState.players[idx];
            pl.heart = hp;
            pl.weapons = [wPool[Math.floor(bRng() * wPool.length)]];
            if (bRng() < 0.6) pl.weapons.push(wPool[Math.floor(bRng() * 5)]);
            pl.tools = bRng() < 0.5 ? ['靴', 'ロープ'] : ['靴'];
            for (let k = 0; k < nRes; k++) {
              const rk = R[Math.floor(bRng() * 5)];
              pl.res[rk] = Math.min(8, pl.res[rk] + 1);
            }
          }
        }
        res = runRecordedGameV9([pDuelSearch, pDuelSearch, pDuelSearch, pDuelSearch], job.seed, {
          initialState: initState, isSearchGame: true, isVal: false, recordPolicy: true, maxRounds: initState.round + 90
        });
      } else if (job.kind === 'base_diverse') {
        const policies = (ji & 1) === 0
          ? [pBaseClean, pBaseClean, pBaseClean, pBaseClean]
          : [pBaseNoisy, pBaseNoisy, pBaseNoisy, pBaseNoisy];
        res = runRecordedGameV9(policies, job.seed, {
          isSearchGame: false, isVal: false, recordPolicy: false, epsExplore: (ji & 1) ? 0.12 : 0.0, maxRounds: 115
        });
      }

      if (!res) { timedOutGames++; continue; }
      completedGames++;
      const dDst = job.isVal ? vaDuel : trDuel;
      const mDst = job.isVal ? vaMulti : trMulti;
      const pDst = job.isVal ? vaPol : trPol;
      for (let i = 0; i < res.duel.length; i++) dDst.push(res.duel[i]);
      for (let i = 0; i < res.multi.length; i++) mDst.push(res.multi[i]);
      for (let i = 0; i < res.pol.length; i++) pDst.push(res.pol[i]);
    }

    function packValSamples(list, inDim, includeV81) {
      const n = list.length;
      const X = new Float32Array(n * inDim);
      const X81 = includeV81 ? new Float32Array(n * VN81.INPUT_DIM) : new Float32Array(0);
      const alive = new Uint8Array(n), target = new Uint8Array(n), crownPh = new Uint8Array(n), hasSoft = new Uint8Array(n);
      const soft = new Float32Array(n * 4);
      for (let i = 0; i < n; i++) {
        const s = list[i];
        X.set(s.feats, i * inDim);
        if (includeV81 && s.feats81) X81.set(s.feats81, i * VN81.INPUT_DIM);
        alive[i] = s.aliveCount; target[i] = s.winSlot; crownPh[i] = s.isCrownPhase; hasSoft[i] = s.hasSoft;
        soft.set(s.softSlots, i * 4);
      }
      return { n, X, X81, alive, target, crownPh, hasSoft, soft };
    }

    function packPolGroups(list) {
      const g = list.length;
      let totalCands = 0; for (let i = 0; i < g; i++) totalCands += list[i].m;
      const counts = new Uint8Array(g), chosen = new Uint8Array(g);
      const X = new Float32Array(totalCands * VN9.POLICY_IN_DIM);
      let off = 0;
      for (let i = 0; i < g; i++) { counts[i] = list[i].m; chosen[i] = list[i].chosen; X.set(list[i].feats, off * VN9.POLICY_IN_DIM); off += list[i].m; }
      return { g, totalCands, counts, chosen, X };
    }

    const pTrD = packValSamples(trDuel, VN9.DUEL_IN_DIM, false);
    const pVaD = packValSamples(vaDuel, VN9.DUEL_IN_DIM, true);
    const pTrM = packValSamples(trMulti, VN9.MULTI_IN_DIM, false);
    const pVaM = packValSamples(vaMulti, VN9.MULTI_IN_DIM, true);
    const pTrP = packPolGroups(trPol);
    const pVaP = packPolGroups(vaPol);

    parentPort.postMessage(
      { taskId, completedGames, timedOutGames, trD: pTrD, vaD: pVaD, trM: pTrM, vaM: pVaM, trP: pTrP, vaP: pVaP },
      [
        pTrD.X.buffer, pTrD.alive.buffer, pTrD.target.buffer, pTrD.crownPh.buffer, pTrD.hasSoft.buffer, pTrD.soft.buffer,
        pVaD.X.buffer, pVaD.X81.buffer, pVaD.alive.buffer, pVaD.target.buffer, pVaD.crownPh.buffer, pVaD.hasSoft.buffer, pVaD.soft.buffer,
        pTrM.X.buffer, pTrM.alive.buffer, pTrM.target.buffer, pTrM.crownPh.buffer, pTrM.hasSoft.buffer, pTrM.soft.buffer,
        pVaM.X.buffer, pVaM.X81.buffer, pVaM.alive.buffer, pVaM.target.buffer, pVaM.crownPh.buffer, pVaM.hasSoft.buffer, pVaM.soft.buffer,
        pTrP.counts.buffer, pTrP.chosen.buffer, pTrP.X.buffer,
        pVaP.counts.buffer, pVaP.chosen.buffer, pVaP.X.buffer
      ]
    );
  });
  return;
}

// =========================================================================
// Main スレッド
// =========================================================================
function getArgNum(name, def) { const p = `--${name}=`; const h = process.argv.find(a => a.startsWith(p)); return h ? Number(h.slice(p.length)) : def; }
function getArgStr(name, def) { const p = `--${name}=`; const h = process.argv.find(a => a.startsWith(p)); return h ? h.slice(p.length) : def; }

const ROLLOUT_GAMES = getArgNum('rollout', 1600);
const MCTS_GAMES    = getArgNum('mcts', 900);
const DUEL_GAMES    = getArgNum('duel', 6000);
const DUEL_BAL_GAMES = getArgNum('duel-bal', 0);
const BASE_GAMES    = getArgNum('base', 6000);
const EPOCHS        = getArgNum('epochs', 18);
const BATCH_SIZE    = getArgNum('batch', 256);
const INIT_LR       = getArgNum('lr', 0.0016);
const MIN_LR        = getArgNum('minlr', 0.00008);
const WEIGHT_DECAY  = getArgNum('wd', 0.0008);
const MULTI_WD      = getArgNum('multi-wd', 0.0016);
const WORKERS       = getArgNum('workers', Math.min(14, Math.max(1, os.cpus().length - 2)));
const INIT_NET_PATH = getArgStr('init-net', 'v8_2_valuenet.json');
const OUT_PATH      = getArgStr('out', 'v9_valuenet.json');
const LAMBDAS       = getArgStr('lambdas', '0.0,0.25,0.45').split(',').map(Number);
const SEED_BASE     = getArgNum('seed', 91000001);

function makeSharedTyped(Ctor, len) {
  return new Ctor(new SharedArrayBuffer(len * Ctor.BYTES_PER_ELEMENT));
}

function mergeValPacksShared(packs, inDim, hasV81) {
  let total = 0; for (const p of packs) total += p.n;
  const X = makeSharedTyped(Float32Array, total * inDim);
  const X81 = hasV81 ? new Float32Array(total * VN81.INPUT_DIM) : new Float32Array(0);
  const alive = makeSharedTyped(Uint8Array, total);
  const target = makeSharedTyped(Uint8Array, total);
  const crownPh = makeSharedTyped(Uint8Array, total);
  const hasSoft = makeSharedTyped(Uint8Array, total);
  const soft = makeSharedTyped(Float32Array, total * 4);
  let off = 0, softCount = 0;
  for (const p of packs) {
    if (p.n === 0) continue;
    X.set(p.X, off * inDim);
    if (hasV81) X81.set(p.X81, off * VN81.INPUT_DIM);
    alive.set(p.alive, off); target.set(p.target, off); crownPh.set(p.crownPh, off); hasSoft.set(p.hasSoft, off);
    soft.set(p.soft, off * 4);
    for (let i = 0; i < p.n; i++) if (p.hasSoft[i]) softCount++;
    off += p.n;
  }
  return { n: total, softCount, X, X81, alive, target, crownPh, hasSoft, soft };
}

function mergePolPacksShared(packs) {
  let gTotal = 0, cTotal = 0;
  for (const p of packs) { gTotal += p.g; cTotal += p.totalCands; }
  const counts = makeSharedTyped(Uint8Array, gTotal);
  const chosen = makeSharedTyped(Uint8Array, gTotal);
  const offsets = makeSharedTyped(Int32Array, gTotal);
  const X = makeSharedTyped(Float32Array, cTotal * VN9.POLICY_IN_DIM);
  let gOff = 0, cOff = 0;
  for (const p of packs) {
    if (p.g === 0) continue;
    counts.set(p.counts, gOff); chosen.set(p.chosen, gOff);
    X.set(p.X, cOff * VN9.POLICY_IN_DIM);
    let localC = 0;
    for (let i = 0; i < p.g; i++) { offsets[gOff + i] = cOff + localC; localC += p.counts[i]; }
    gOff += p.g; cOff += p.totalCands;
  }
  return { g: gTotal, totalCands: cTotal, counts, chosen, offsets, X };
}

function evalV82Baseline(net82, data) {
  const { n, X81, alive, target, crownPh } = data;
  if (n === 0) return { ce: 0, brier: 0, acc: 0, crown: { n: 0, ce: 0, acc: 0 }, phase: {} };
  const IN = VN81.INPUT_DIM, H1 = VN81.H1_DIM, H2 = VN81.H2_DIM, ALPHA = VN81.LEAKY_ALPHA;
  const { W1, b1, W2, b2, W3, b3 } = net82;
  const h1 = new Float32Array(H1), h2 = new Float32Array(H2), logits = new Float32Array(4), probs = new Float32Array(4);
  let ceSum = 0, brierSum = 0, accHit = 0, crownN = 0, crownCe = 0, crownAcc = 0;
  const phase = { 2: { n: 0, ce: 0, acc: 0 }, 3: { n: 0, ce: 0, acc: 0 }, 4: { n: 0, ce: 0, acc: 0 } };
  for (let idx = 0; idx < n; idx++) {
    const xOff = idx * IN, ac = alive[idx], y = target[idx];
    for (let i = 0; i < H1; i++) { const off = i * IN; let s = b1[i]; for (let j = 0; j < IN; j++) { const xv = X81[xOff + j]; if (xv !== 0) s += W1[off + j] * xv; } h1[i] = s > 0 ? s : s * ALPHA; }
    for (let i = 0; i < H2; i++) { const off = i * H1; let s = b2[i]; for (let j = 0; j < H1; j++) s += W2[off + j] * h1[j]; h2[i] = s > 0 ? s : s * ALPHA; }
    let maxZ = -1e30;
    for (let i = 0; i < ac; i++) { const off = i * H2; let s = b3[i]; for (let j = 0; j < H2; j++) s += W3[off + j] * h2[j]; logits[i] = s; if (s > maxZ) maxZ = s; }
    let eSum = 0; for (let i = 0; i < ac; i++) { const e = Math.exp(logits[i] - maxZ); probs[i] = e; eSum += e; }
    let bestI = 0, bestP = -1;
    for (let i = 0; i < ac; i++) { probs[i] /= eSum; if (probs[i] > bestP) { bestP = probs[i]; bestI = i; } const diff = probs[i] - (i === y ? 1.0 : 0.0); brierSum += diff * diff; }
    const ce = -Math.log(Math.max(1e-7, probs[y]));
    ceSum += ce; if (bestI === y) accHit++;
    if (crownPh[idx]) { crownN++; crownCe += ce; if (bestI === y) crownAcc++; }
    const ph = phase[ac]; if (ph) { ph.n++; ph.ce += ce; if (bestI === y) ph.acc++; }
  }
  return { ce: ceSum / n, brier: brierSum / n, acc: accHit / n, crown: { n: crownN, ce: crownN ? crownCe / crownN : 0, acc: crownN ? crownAcc / crownN : 0 }, phase };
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
  const net82 = VN81.loadNetJson(path.join(__dirname, 'v8_2_valuenet.json'));

  const initPath = path.join(__dirname, INIT_NET_PATH);
  const rawInit = JSON.parse(fs.readFileSync(initPath, 'utf8'));
  const initNetKind = rawInit.version && rawInit.version.startsWith('v9') ? 'v9' : 'v8';
  const initNetData = initNetKind === 'v9'
    ? { duelB64: rawInit.duelB64, multiB64: rawInit.multiB64, policyB64: rawInit.policyB64 }
    : rawInit.weightsB64;

  const jobs = [];
  const addJobs = (kind, count, allowVal) => {
    for (let i = 0; i < count; i++) jobs.push({ kind, seed: (SEED_BASE + jobs.length * 2654435761) >>> 0, isVal: allowVal && (i % 10 === 0) });
  };
  addJobs('search_rollout', ROLLOUT_GAMES, true);
  addJobs('search_mcts', MCTS_GAMES, true);
  addJobs('duel_search', DUEL_GAMES, true);
  addJobs('duel_balanced', DUEL_BAL_GAMES, false);
  addJobs('base_diverse', BASE_GAMES, false);

  const jRng = createRng(SEED_BASE ^ 0x1234567);
  for (let i = jobs.length - 1; i > 0; i--) { const j = Math.floor(jRng() * (i + 1)); const t = jobs[i]; jobs[i] = jobs[j]; jobs[j] = t; }

  console.log(`=== v9.0 ValueNet & PolicyNet 本格 Expert Iteration 学習 ===`);
  console.log(`初期モデル: ${INIT_NET_PATH} (${initNetKind}) | 出力: ${OUT_PATH}`);
  console.log(`対局配分: search_rollout=${ROLLOUT_GAMES}, search_mcts=${MCTS_GAMES}, duel_search=${DUEL_GAMES}, duel_bal=${DUEL_BAL_GAMES}, base_div=${BASE_GAMES} (計${jobs.length}試合, workers=${WORKERS})`);

  const tasks = [];
  for (let w = 0; w < WORKERS; w++) {
    const s = Math.floor((w * jobs.length) / WORKERS), e = Math.floor(((w + 1) * jobs.length) / WORKERS);
    if (s >= e) continue;
    tasks.push(new Promise((resolve, reject) => {
      const wk = new Worker(__filename);
      wk.on('message', (res) => { wk.terminate(); resolve(res); });
      wk.on('error', reject);
      wk.postMessage({ mode: 'collect', taskId: w, v82Weights: v82Pack.weights, v82CrownParams: v82Pack.crownParams, initNetKind, initNetData, jobs: jobs.slice(s, e) });
    }));
  }

  const parts = await Promise.all(tasks);
  let completed = 0, timedOut = 0;
  for (const p of parts) { completed += p.completedGames; timedOut += p.timedOutGames; }

  const trD = mergeValPacksShared(parts.map(p => p.trD), VN9.DUEL_IN_DIM, false);
  const vaD = mergeValPacksShared(parts.map(p => p.vaD), VN9.DUEL_IN_DIM, true);
  const trM = mergeValPacksShared(parts.map(p => p.trM), VN9.MULTI_IN_DIM, false);
  const vaM = mergeValPacksShared(parts.map(p => p.vaM), VN9.MULTI_IN_DIM, true);
  const trP = mergePolPacksShared(parts.map(p => p.trP));
  const vaP = mergePolPacksShared(parts.map(p => p.vaP));

  console.log(`\nデータ収集完了 (${((Date.now() - tStart) / 1000).toFixed(1)}s): 完了=${completed}試合 (TO=${timedOut})`);
  console.log(`  Duel : Train=${trD.n}局面 (探索比率 ${(trD.softCount / Math.max(1, trD.n) * 100).toFixed(1)}%), Val(純探索)=${vaD.n}局面`);
  console.log(`  Multi: Train=${trM.n}局面 (探索比率 ${(trM.softCount / Math.max(1, trM.n) * 100).toFixed(1)}%), Val(純探索)=${vaM.n}局面`);
  console.log(`  Pol  : Train=${trP.g}手番(${trP.totalCands}候補), Val=${vaP.g}手番`);

  const baseDuel82 = evalV82Baseline(net82, vaD);
  const baseMulti82 = evalV82Baseline(net82, vaM);
  console.log(`\n--- [比較基準] 現行 v8.2 ValueNet (同一ホールドアウト純探索対局) ---`);
  console.log(`  v8.2 Duel (2p)  : ValCE=${baseDuel82.ce.toFixed(4)} | Brier=${baseDuel82.brier.toFixed(4)} | Acc=${(baseDuel82.acc * 100).toFixed(2)}% | CrownAcc=${(baseDuel82.crown.acc * 100).toFixed(2)}%`);
  const bm3 = baseMulti82.phase[3], bm4 = baseMulti82.phase[4];
  console.log(`  v8.2 Multi(3-4p): ValCE=${baseMulti82.ce.toFixed(4)} | Brier=${baseMulti82.brier.toFixed(4)} | Acc=${(baseMulti82.acc * 100).toFixed(2)}% [3p:${bm3.n?(bm3.acc/bm3.n*100).toFixed(2):'-'}% (CE:${bm3.n?(bm3.ce/bm3.n).toFixed(4):'-'}) / 4p:${bm4.n?(bm4.acc/bm4.n*100).toFixed(2):'-'}% (CE:${bm4.n?(bm4.ce/bm4.n).toFixed(4):'-'})] | CrownAcc=${(baseMulti82.crown.acc * 100).toFixed(2)}%`);

  // SharedArrayBuffer を使って Duel(λ並列) + Multi(λ並列) + PolicyNet を一括並列学習！
  const tTrain = Date.now();
  console.log(`\n=== 並列学習開始 (${LAMBDAS.length * 2 + 1}並列, epochs=${EPOCHS}, λ=[${LAMBDAS.join(', ')}]) ===`);
  const trDView = { n: trD.n, X: trD.X, alive: trD.alive, target: trD.target, crownPh: trD.crownPh, hasSoft: trD.hasSoft, soft: trD.soft };
  const vaDView = { n: vaD.n, X: vaD.X, alive: vaD.alive, target: vaD.target, crownPh: vaD.crownPh };
  const trMView = { n: trM.n, X: trM.X, alive: trM.alive, target: trM.target, crownPh: trM.crownPh, hasSoft: trM.hasSoft, soft: trM.soft };
  const vaMView = { n: vaM.n, X: vaM.X, alive: vaM.alive, target: vaM.target, crownPh: vaM.crownPh };

  const trainPromises = [];
  for (let li = 0; li < LAMBDAS.length; li++) {
    const lam = LAMBDAS[li];
    trainPromises.push(runTrainWorker({
      mode: 'train_duel', tr: trDView, va: vaDView,
      cfg: { lambdaSoft: lam, seedOffset: li * 100, epochs: EPOCHS, batchSize: BATCH_SIZE, initLr: INIT_LR, minLr: MIN_LR, weightDecay: WEIGHT_DECAY }
    }));
    trainPromises.push(runTrainWorker({
      mode: 'train_multi', tr: trMView, va: vaMView,
      cfg: { lambdaSoft: lam, seedOffset: li * 100, epochs: EPOCHS, batchSize: BATCH_SIZE, initLr: INIT_LR, minLr: MIN_LR, weightDecay: MULTI_WD }
    }));
  }
  trainPromises.push(runTrainWorker({ mode: 'train_policy', tr: trP, va: vaP, epochs: EPOCHS }));

  const trainResults = await Promise.all(trainPromises);
  console.log(`並列学習完了 (${((Date.now() - tTrain) / 1000).toFixed(1)}s)`);

  const duelResults = trainResults.filter(r => r.mode === 'train_duel');
  const multiResults = trainResults.filter(r => r.mode === 'train_multi');
  const polRes = trainResults.find(r => r.mode === 'train_policy');

  console.log(`\n--- 1) Duel Residual MLP (123->96->96R->48->1) 結果 ---`);
  let bestDuel = null, bestDuelMetrics = null, bestDuelLambda = 0;
  for (const r of duelResults) {
    for (const ln of r.logs) console.log(ln);
    if (!bestDuelMetrics || r.bestMetrics.ce < bestDuelMetrics.ce) {
      bestDuel = r.bestNet; bestDuelMetrics = r.bestMetrics; bestDuelLambda = r.lambdaSoft;
    }
  }
  console.log(`>> Duel 最良: λ=${bestDuelLambda.toFixed(2)} | ValCE=${bestDuelMetrics.ce.toFixed(4)} (v8.2比 ${(bestDuelMetrics.ce - baseDuel82.ce).toFixed(4)}) | Acc=${(bestDuelMetrics.acc * 100).toFixed(2)}% (v8.2比 ${((bestDuelMetrics.acc - baseDuel82.acc) * 100).toFixed(2)}%) | Brier=${bestDuelMetrics.brier.toFixed(4)} | CrownAcc=${(bestDuelMetrics.crown.acc * 100).toFixed(2)}%`);

  console.log(`\n--- 2) Multi Residual MLP (246->128->128R->64->4) 結果 ---`);
  let bestMulti = null, bestMultiMetrics = null, bestMultiLambda = 0;
  for (const r of multiResults) {
    for (const ln of r.logs) console.log(ln);
    if (!bestMultiMetrics || r.bestMetrics.ce < bestMultiMetrics.ce) {
      bestMulti = r.bestNet; bestMultiMetrics = r.bestMetrics; bestMultiLambda = r.lambdaSoft;
    }
  }
  const m3 = bestMultiMetrics.phase[3], m4 = bestMultiMetrics.phase[4];
  console.log(`>> Multi 最良: λ=${bestMultiLambda.toFixed(2)} | ValCE=${bestMultiMetrics.ce.toFixed(4)} (v8.2比 ${(bestMultiMetrics.ce - baseMulti82.ce).toFixed(4)}) | Acc=${(bestMultiMetrics.acc * 100).toFixed(2)}% [3p:${m3.n?(m3.acc/m3.n*100).toFixed(2):'-'}% (CE:${m3.n?(m3.ce/m3.n).toFixed(4):'-'}) / 4p:${m4.n?(m4.acc/m4.n*100).toFixed(2):'-'}% (CE:${m4.n?(m4.ce/m4.n).toFixed(4):'-'})] | Brier=${bestMultiMetrics.brier.toFixed(4)} | CrownAcc=${(bestMultiMetrics.crown.acc * 100).toFixed(2)}%`);

  console.log(`\n--- 3) Action PolicyNet (28->32->1) 結果 ---`);
  for (const ln of polRes.logs) console.log(ln);

  const totValN = vaD.n + vaM.n;
  const combCeV9 = (bestDuelMetrics.ce * vaD.n + bestMultiMetrics.ce * vaM.n) / totValN;
  const combCeV82 = (baseDuel82.ce * vaD.n + baseMulti82.ce * vaM.n) / totValN;
  const combAccV9 = (bestDuelMetrics.acc * vaD.n + bestMultiMetrics.acc * vaM.n) / totValN;
  const combAccV82 = (baseDuel82.acc * vaD.n + baseMulti82.acc * vaM.n) / totValN;
  console.log(`\n=== 最終サマリー (全ホールドアウト純探索対局 ${totValN}局面) ===`);
  console.log(`  v8.2: ValCE=${combCeV82.toFixed(4)} | Acc=${(combAccV82 * 100).toFixed(2)}%`);
  console.log(`  v9.0: ValCE=${combCeV9.toFixed(4)} (${(combCeV9 - combCeV82).toFixed(4)}) | Acc=${(combAccV9 * 100).toFixed(2)}% (${((combAccV9 - combAccV82) * 100).toFixed(2)}%)`);

  const bundle = { duel: bestDuel, multi: bestMulti, policy: polRes.bestNet };
  const fullOut = path.join(__dirname, OUT_PATH);
  VN9.saveBundleJson(fullOut, bundle, {
    trainedAt: new Date().toISOString(),
    initNet: INIT_NET_PATH,
    games: { rollout: ROLLOUT_GAMES, mcts: MCTS_GAMES, duel: DUEL_GAMES, base: BASE_GAMES, completed, timedOut },
    samples: { trDuel: trD.n, vaDuel: vaD.n, trMulti: trM.n, vaMulti: vaM.n, trPol: trP.g, vaPol: vaP.g, duelSearchRatio: trD.softCount / Math.max(1, trD.n), multiSearchRatio: trM.softCount / Math.max(1, trM.n) },
    duel: { bestLambda: bestDuelLambda, valCE: bestDuelMetrics.ce, valBrier: bestDuelMetrics.brier, valAcc: bestDuelMetrics.acc, crownAcc: bestDuelMetrics.crown.acc, v82ValCE: baseDuel82.ce, v82ValAcc: baseDuel82.acc },
    multi: {
      bestLambda: bestMultiLambda, valCE: bestMultiMetrics.ce, valBrier: bestMultiMetrics.brier, valAcc: bestMultiMetrics.acc, crownAcc: bestMultiMetrics.crown.acc,
      p3Acc: m3.n ? m3.acc / m3.n : 0, p3CE: m3.n ? m3.ce / m3.n : 0,
      p4Acc: m4.n ? m4.acc / m4.n : 0, p4CE: m4.n ? m4.ce / m4.n : 0,
      v82ValCE: baseMulti82.ce, v82ValAcc: baseMulti82.acc
    },
    policy: polRes.bestMetrics
  });
  console.log(`\n保存完了: ${fullOut} (総所要時間 ${((Date.now() - tStart) / 1000).toFixed(1)}s)`);
}

main().catch(err => { console.error(err); process.exit(1); });

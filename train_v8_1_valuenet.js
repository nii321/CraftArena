/* 素材サバイバル CPU v8.1 拡張 Value Network 学習スクリプト
 *
 * 1) マルチスレッド自己対戦で大規模局面データを収集：
 *    - v8.1-base clean / noisy（厳密王冠評価＆防衛スイング方策）
 *    - v8.1-base vs v6.1 混戦（異なる王冠戦術間の実戦分布）
 *    - fast-v8.0 探索対局（既存 ValueNet v8.0 探索による高レベル局面：Expert Iteration）
 * 2) 拡張 159次元特徴量（厳密王冠勝率・行動済み・実移動コスト・没収露出度込み）の MLP
 *    (159 -> 96 -> 48 -> 4) をマスク付きクロスエントロピー + AdamW + Cosine LR で学習
 * 3) 試合単位分離の検証セットで LogLoss / Brier / 精度 / 王冠局面精度 / キャリブレーションを検証し
 *    v8_1_valuenet.json に保存
 *
 * 使い方:
 *   node train_v8_1_valuenet.js
 *   node train_v8_1_valuenet.js --clean=12000 --noisy=8000 --mix=4000 --search=1600 --epochs=32
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const Sim = require('./sim_engine.js');
const PolicyV6 = require('./cpu_policy.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');
const PolicyV8 = require('./cpu_policy_v8.js');
const VN8 = require('./value_net_v8.js');
const VN = require('./value_net_v8_1.js');

const {
  R, CARDINAL_DIRS, RECIPES,
  cellType, mountainResource, canHitAt, hammerKnockDest, createRng
} = Sim;

function addRes(p, k, n) {
  const v = p.res[k] + n;
  p.res[k] = v > 8 ? 8 : v;
}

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
    for (let i = 0; i < R.length; i++) {
      const k = R[i];
      addRes(attacker, k, q.res[k]);
      q.res[k] = 0;
    }
    for (let i = 0; i < q.weapons.length; i++) attacker.weapons.push(q.weapons[i]);
    for (let i = 0; i < q.tools.length; i++) attacker.tools.push(q.tools[i]);
    q.weapons.length = 0; q.tools.length = 0;
    trimInv(state, attacker, policies[attacker.index], null);
  }
}

function runCrownLocal(state, policies, rng) {
  const alive = [];
  let minD = 99;
  for (let i = 0; i < 4; i++) {
    const p = state.players[i];
    if (!p.alive) continue;
    alive.push(p);
    const d = Math.abs(p.pos[0] - 6) + Math.abs(p.pos[1] - 6);
    if (d < minD) minD = d;
  }
  if (alive.length <= 1) return;
  let cands = alive.filter(p => Math.abs(p.pos[0] - 6) + Math.abs(p.pos[1] - 6) === minD);
  while (cands.length > 1) {
    let maxR = 0;
    const rolls = cands.map(p => {
      const d = 1 + Math.floor(rng() * 6);
      if (d > maxR) maxR = d;
      return { p, d };
    });
    cands = rolls.filter(x => x.d === maxR).map(x => x.p);
  }
  const winner = cands[0];
  const k = policies[winner.index].crownChoice(state, winner.index);
  let got = 0;
  for (let i = 0; i < 4; i++) {
    const p = state.players[i];
    if (p !== winner && p.alive) { got += p.res[k]; p.res[k] = 0; }
  }
  addRes(winner, k, got);
}

function runRecordedGame(policies, seed, epsExplore) {
  const rng = createRng(seed);
  const roll6 = () => 1 + Math.floor(rng() * 6);
  const state = {
    players: [0, 1, 2, 3].map(i => ({
      index: i,
      pos: [Sim.STARTS[i][0], Sim.STARTS[i][1]],
      heart: 3,
      res: { squirrel: 0, wood: 0, iron: 0, powder: 0, crystal: 0 },
      weapons: ['棍棒'],
      tools: ['靴'],
      alive: true
    })),
    current: 0,
    round: 1,
    winner: null
  };

  const gameSamples = [];

  while (state.winner === null && state.round <= 120) {
    const cur = state.current;
    const p = state.players[cur];
    if (p.alive) {
      let aliveCount = 0;
      for (let i = 0; i < 4; i++) if (state.players[i].alive) aliveCount++;

      // 層化サンプリング（R4/R5の王冠局面を少し厚めに収集）
      const crownRem = (5 - (state.round % 5)) % 5;
      const crownMult = (crownRem <= 1) ? 1.35 : 1.0;
      const baseProb = aliveCount === 2 ? 0.42 : aliveCount === 3 ? 0.28 : 0.16;
      if (state.round >= 2 && rng() < Math.min(0.85, baseProb * crownMult)) {
        const feats = new Float32Array(VN.INPUT_DIM);
        const slots = new Int8Array(4);
        const ac = VN.extractFeatures(state, feats, slots);
        if (ac >= 2) {
          gameSamples.push({ feats, slots, aliveCount: ac, isCrownPhase: crownRem <= 1 ? 1 : 0 });
        }
      }

      const roll = roll6();
      if (roll === 1) {
        const ex = roll6();
        addRes(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1);
      }

      let plan = null;
      if (epsExplore > 0 && rng() < epsExplore && typeof policies[cur].rankPlans === 'function') {
        const ranked = policies[cur].rankPlans(state, cur, roll, rng);
        if (ranked.length > 0) {
          const k = Math.min(ranked.length, 4);
          plan = ranked[Math.floor(rng() * k)];
        }
      } else {
        plan = policies[cur].choosePlan(state, cur, roll, false, rng);
      }

      if (plan) {
        const su = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
        for (let s = 0; s < su; s++) { const i = p.tools.indexOf('靴'); if (i >= 0) p.tools.splice(i, 1); }
        const ru = plan.ropeUses !== undefined ? plan.ropeUses : (plan.rope ? 1 : 0);
        for (let r = 0; r < ru; r++) { const i = p.tools.indexOf('ロープ'); if (i >= 0) p.tools.splice(i, 1); }
        p.pos = [plan.x, plan.y];
      }

      const sq = cellType(p.pos[0], p.pos[1]);
      if (sq === 'forest') {
        const d = roll6();
        addRes(p, (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2));
      } else if (sq === 'mountain') {
        const d = roll6();
        if (d > 1) addRes(p, mountainResource(p.pos[0], p.pos[1]), d <= 3 ? 1 : d <= 5 ? 2 : 3);
      } else if (sq === 'village' && plan && plan.craft && plan.craft.length) {
        for (let ci = 0; ci < plan.craft.length; ci++) {
          const name = plan.craft[ci], r = RECIPES[name];
          if (!r) continue;
          let ok = true;
          for (const k in r.cost) if (p.res[k] < r.cost[k]) { ok = false; break; }
          if (!ok) continue;
          for (const k in r.cost) p.res[k] -= r.cost[k];
          (r.kind === 'weapon' ? p.weapons : p.tools).push(name);
        }
        if (plan.discardWeapons) {
          for (let di = 0; di < plan.discardWeapons.length && p.weapons.length > 3; di++) {
            const idx = p.weapons.indexOf(plan.discardWeapons[di]);
            if (idx >= 0) p.weapons.splice(idx, 1);
          }
        }
        if (plan.discardTools) {
          for (let di = 0; di < plan.discardTools.length && p.tools.length > 2; di++) {
            const idx = p.tools.indexOf(plan.discardTools[di]);
            if (idx >= 0) p.tools.splice(idx, 1);
          }
        }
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
            const dir = atk.dir || CARDINAL_DIRS[0];
            const bx = p.pos[0] + dir.dx * 3, by = p.pos[1] + dir.dy * 3;
            if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) {
              for (let j = 0; j < 4; j++) {
                if (j === cur) continue;
                const q = state.players[j];
                if (q.alive && Math.abs(q.pos[0] - bx) + Math.abs(q.pos[1] - by) <= 1) {
                  applyDamageLocal(state, j, r.dmg, p, policies);
                }
              }
            }
          } else {
            const ti = atk.targetIndex, t = state.players[ti];
            if (t && t.alive && canHitAt(p.pos, t.pos, atk.weapon)) {
              const dx = t.pos[0] - p.pos[0], dy = t.pos[1] - p.pos[1];
              applyDamageLocal(state, ti, r.dmg, p, policies);
              if (r.knock && t.alive) {
                const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
                if (sx !== 0 || sy !== 0) {
                  const dest = hammerKnockDest(t.pos, sx, sy);
                  t.pos[0] = dest[0]; t.pos[1] = dest[1];
                }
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
  const out = [];
  for (let i = 0; i < gameSamples.length; i++) {
    const s = gameSamples[i];
    let winSlot = -1;
    for (let k = 0; k < s.aliveCount; k++) {
      if (s.slots[k] === winnerIdx) { winSlot = k; break; }
    }
    if (winSlot >= 0) out.push({ feats: s.feats, aliveCount: s.aliveCount, winSlot, isCrownPhase: s.isCrownPhase });
  }
  return out;
}

if (!isMainThread) {
  parentPort.on('message', (msg) => {
    const { taskId, baseWeights, v8NetB64, jobs } = msg;
    const pBaseClean = BaseV81.createPolicy(baseWeights, {}, 0.0);
    const pBaseNoisy = BaseV81.createPolicy(baseWeights, {}, 1.0);
    const pV6Clean = PolicyV6.createPolicy(baseWeights, 0.0);

    const v8Net = VN8.unpackNetFloat32(v8NetB64);
    const fastV8Cfg = {
      adaptiveRollout: 0,
      rolloutTopK: 4,
      rolloutCount: 3,
      rolloutHorizon: 4,
      duelTopK: 5,
      duel2ndPlyRolls: 2,
      timeBudgetMs: 0
    };
    const pFastV8 = PolicyV8.createPolicy(baseWeights, v8Net, fastV8Cfg, 0.0);

    const trainList = [], valList = [];
    let completedGames = 0, timedOutGames = 0;

    for (let ji = 0; ji < jobs.length; ji++) {
      const job = jobs[ji];
      let policies, eps = 0;
      if (job.kind === 'base_clean') {
        policies = [pBaseClean, pBaseClean, pBaseClean, pBaseClean];
      } else if (job.kind === 'base_noisy') {
        policies = [pBaseNoisy, pBaseNoisy, pBaseNoisy, pBaseNoisy];
        eps = 0.14;
      } else if (job.kind === 'base_v6_mix') {
        policies = (ji & 1) === 0
          ? [pBaseClean, pV6Clean, pBaseClean, pV6Clean]
          : [pBaseClean, pBaseClean, pV6Clean, pV6Clean];
      } else if (job.kind === 'v8_search') {
        policies = (ji % 3 === 0)
          ? [pFastV8, pFastV8, pFastV8, pFastV8]
          : [pFastV8, pBaseClean, pFastV8, pBaseClean];
      }

      const samples = runRecordedGame(policies, job.seed, eps);
      if (!samples) { timedOutGames++; continue; }
      completedGames++;
      const dst = job.isVal ? valList : trainList;
      for (let i = 0; i < samples.length; i++) dst.push(samples[i]);
    }

    function packSamples(list) {
      const n = list.length;
      const X = new Float32Array(n * VN.INPUT_DIM);
      const alive = new Uint8Array(n);
      const target = new Uint8Array(n);
      const crownPh = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        X.set(list[i].feats, i * VN.INPUT_DIM);
        alive[i] = list[i].aliveCount;
        target[i] = list[i].winSlot;
        crownPh[i] = list[i].isCrownPhase;
      }
      return { n, X, alive, target, crownPh };
    }

    const tr = packSamples(trainList), va = packSamples(valList);
    parentPort.postMessage(
      { taskId, completedGames, timedOutGames, tr, va },
      [tr.X.buffer, tr.alive.buffer, tr.target.buffer, tr.crownPh.buffer,
       va.X.buffer, va.alive.buffer, va.target.buffer, va.crownPh.buffer]
    );
  });
  return;
}

function getArg(name, def) {
  const prefix = `--${name}=`;
  const hit = process.argv.find(a => a.startsWith(prefix));
  return hit ? Number(hit.slice(prefix.length)) : def;
}

const CLEAN_GAMES  = getArg('clean', 12000);
const NOISY_GAMES  = getArg('noisy', 8000);
const MIX_GAMES    = getArg('mix', 4000);
const SEARCH_GAMES = getArg('search', 1600);
const EPOCHS       = getArg('epochs', 32);
const BATCH_SIZE   = getArg('batch', 256);
const INIT_LR      = getArg('lr', 0.0020);
const MIN_LR       = getArg('minlr', 0.0001);
const WEIGHT_DECAY = getArg('wd', 0.0003);
const WORKERS      = getArg('workers', Math.min(14, Math.max(1, os.cpus().length - 2)));

function mergePacks(packs) {
  let total = 0;
  for (const p of packs) total += p.n;
  const X = new Float32Array(total * VN.INPUT_DIM);
  const alive = new Uint8Array(total);
  const target = new Uint8Array(total);
  const crownPh = new Uint8Array(total);
  let off = 0;
  for (const p of packs) {
    if (p.n === 0) continue;
    X.set(p.X, off * VN.INPUT_DIM);
    alive.set(p.alive, off);
    target.set(p.target, off);
    crownPh.set(p.crownPh, off);
    off += p.n;
  }
  return { n: total, X, alive, target, crownPh };
}

function evaluateDataset(net, data) {
  const { n, X, alive, target, crownPh } = data;
  const IN = VN.INPUT_DIM, H1 = VN.H1_DIM, H2 = VN.H2_DIM, ALPHA = VN.LEAKY_ALPHA;
  const { W1, b1, W2, b2, W3, b3 } = net;
  const h1 = new Float32Array(H1), h2 = new Float32Array(H2), logits = new Float32Array(4), probs = new Float32Array(4);

  let ceSum = 0, brierSum = 0, accHit = 0;
  let crownN = 0, crownCe = 0, crownAcc = 0;
  const phase = { 2: { n: 0, ce: 0, acc: 0 }, 3: { n: 0, ce: 0, acc: 0 }, 4: { n: 0, ce: 0, acc: 0 } };
  const calCnt = new Int32Array(10), calPred = new Float64Array(10), calTrue = new Float64Array(10);

  for (let idx = 0; idx < n; idx++) {
    const xOff = idx * IN, ac = alive[idx], y = target[idx];
    for (let i = 0; i < H1; i++) {
      const off = i * IN; let sum = b1[i];
      for (let j = 0; j < IN; j++) { const xv = X[xOff + j]; if (xv !== 0) sum += W1[off + j] * xv; }
      h1[i] = sum > 0 ? sum : sum * ALPHA;
    }
    for (let i = 0; i < H2; i++) {
      const off = i * H1; let sum = b2[i];
      for (let j = 0; j < H1; j++) sum += W2[off + j] * h1[j];
      h2[i] = sum > 0 ? sum : sum * ALPHA;
    }
    let maxZ = -1e30;
    for (let i = 0; i < ac; i++) {
      const off = i * H2; let sum = b3[i];
      for (let j = 0; j < H2; j++) sum += W3[off + j] * h2[j];
      logits[i] = sum; if (sum > maxZ) maxZ = sum;
    }
    let eSum = 0;
    for (let i = 0; i < ac; i++) { const e = Math.exp(logits[i] - maxZ); probs[i] = e; eSum += e; }
    let bestI = 0, bestP = -1;
    for (let i = 0; i < ac; i++) {
      probs[i] /= eSum;
      if (probs[i] > bestP) { bestP = probs[i]; bestI = i; }
      const tVal = i === y ? 1.0 : 0.0;
      const diff = probs[i] - tVal;
      brierSum += diff * diff;
      const bin = Math.min(9, Math.floor(probs[i] * 10));
      calCnt[bin]++; calPred[bin] += probs[i]; calTrue[bin] += tVal;
    }
    const ce = -Math.log(Math.max(1e-7, probs[y]));
    ceSum += ce;
    if (bestI === y) accHit++;
    if (crownPh[idx]) { crownN++; crownCe += ce; if (bestI === y) crownAcc++; }
    const ph = phase[ac];
    if (ph) { ph.n++; ph.ce += ce; if (bestI === y) ph.acc++; }
  }

  return {
    ce: ceSum / n, brier: brierSum / n, acc: accHit / n,
    crown: { n: crownN, ce: crownN > 0 ? crownCe / crownN : 0, acc: crownN > 0 ? crownAcc / crownN : 0 },
    phase,
    calibration: Array.from({ length: 10 }, (_, b) => ({
      range: `${b * 10}-${(b + 1) * 10}%`, n: calCnt[b],
      pred: calCnt[b] > 0 ? calPred[b] / calCnt[b] : 0,
      actual: calCnt[b] > 0 ? calTrue[b] / calCnt[b] : 0
    }))
  };
}

function cloneNet(net) {
  return {
    inDim: net.inDim, h1Dim: net.h1Dim, h2Dim: net.h2Dim, outDim: net.outDim, alpha: net.alpha,
    W1: new Float32Array(net.W1), b1: new Float32Array(net.b1),
    W2: new Float32Array(net.W2), b2: new Float32Array(net.b2),
    W3: new Float32Array(net.W3), b3: new Float32Array(net.b3)
  };
}

function trainMLP(trainData, valData) {
  const net = VN.createRandomNet(20261122);
  const IN = VN.INPUT_DIM, H1 = VN.H1_DIM, H2 = VN.H2_DIM, OUT = VN.OUT_DIM, ALPHA = VN.LEAKY_ALPHA;

  const params = [net.W1, net.b1, net.W2, net.b2, net.W3, net.b3];
  const isWeight = [true, false, true, false, true, false];
  const grads = params.map(p => new Float32Array(p.length));
  const adamM = params.map(p => new Float32Array(p.length));
  const adamV = params.map(p => new Float32Array(p.length));

  const [gW1, gb1, gW2, gb2, gW3, gb3] = grads;
  const h1Pre = new Float32Array(H1), h1 = new Float32Array(H1);
  const h2Pre = new Float32Array(H2), h2 = new Float32Array(H2);
  const logits = new Float32Array(OUT), probs = new Float32Array(OUT);
  const dH2 = new Float32Array(H2), dH1 = new Float32Array(H1);

  const N = trainData.n;
  const order = new Int32Array(N);
  for (let i = 0; i < N; i++) order[i] = i;
  const shufRng = createRng(888888);

  let bestValCE = 1e9, bestNet = cloneNet(net), bestMetrics = null, step = 0;

  const initVal = evaluateDataset(net, valData);
  console.log(`Epoch 00/${EPOCHS} | Init Val CE=${initVal.ce.toFixed(4)} | Acc=${(initVal.acc * 100).toFixed(2)}% | Brier=${initVal.brier.toFixed(4)}`);

  for (let epoch = 1; epoch <= EPOCHS; epoch++) {
    const t0 = Date.now();
    for (let i = N - 1; i > 0; i--) {
      const j = Math.floor(shufRng() * (i + 1));
      const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
    }

    const prog = (epoch - 1) / Math.max(1, EPOCHS - 1);
    const lr = MIN_LR + 0.5 * (INIT_LR - MIN_LR) * (1.0 + Math.cos(Math.PI * prog));
    let trainCeSum = 0;

    for (let start = 0; start < N; start += BATCH_SIZE) {
      const end = Math.min(N, start + BATCH_SIZE), bs = end - start;
      for (let pi = 0; pi < grads.length; pi++) grads[pi].fill(0);

      const { W1, b1, W2, b2, W3, b3 } = net;
      const X = trainData.X, aliveArr = trainData.alive, targetArr = trainData.target;

      for (let bi = start; bi < end; bi++) {
        const idx = order[bi], xOff = idx * IN, ac = aliveArr[idx], y = targetArr[idx];

        for (let i = 0; i < H1; i++) {
          const off = i * IN; let s = b1[i];
          for (let j = 0; j < IN; j++) { const xv = X[xOff + j]; if (xv !== 0) s += W1[off + j] * xv; }
          h1Pre[i] = s; h1[i] = s > 0 ? s : s * ALPHA;
        }
        for (let i = 0; i < H2; i++) {
          const off = i * H1; let s = b2[i];
          for (let j = 0; j < H1; j++) s += W2[off + j] * h1[j];
          h2Pre[i] = s; h2[i] = s > 0 ? s : s * ALPHA;
        }
        let maxZ = -1e30;
        for (let i = 0; i < ac; i++) {
          const off = i * H2; let s = b3[i];
          for (let j = 0; j < H2; j++) s += W3[off + j] * h2[j];
          logits[i] = s; if (s > maxZ) maxZ = s;
        }
        let eSum = 0;
        for (let i = 0; i < ac; i++) { const e = Math.exp(logits[i] - maxZ); probs[i] = e; eSum += e; }
        for (let i = 0; i < ac; i++) probs[i] /= eSum;
        trainCeSum += -Math.log(Math.max(1e-7, probs[y]));

        dH2.fill(0);
        for (let i = 0; i < ac; i++) {
          const dz = probs[i] - (i === y ? 1.0 : 0.0);
          gb3[i] += dz;
          const off = i * H2;
          for (let j = 0; j < H2; j++) { gW3[off + j] += dz * h2[j]; dH2[j] += dz * W3[off + j]; }
        }
        dH1.fill(0);
        for (let i = 0; i < H2; i++) {
          const dh = dH2[i] * (h2Pre[i] > 0 ? 1.0 : ALPHA);
          gb2[i] += dh;
          const off = i * H1;
          for (let j = 0; j < H1; j++) { gW2[off + j] += dh * h1[j]; dH1[j] += dh * W2[off + j]; }
        }
        for (let i = 0; i < H1; i++) {
          const dh = dH1[i] * (h1Pre[i] > 0 ? 1.0 : ALPHA);
          gb1[i] += dh;
          const off = i * IN;
          for (let j = 0; j < IN; j++) { const xv = X[xOff + j]; if (xv !== 0) gW1[off + j] += dh * xv; }
        }
      }

      step++;
      const invBs = 1.0 / bs;
      const bc1 = 1.0 - Math.pow(0.9, step), bc2 = 1.0 - Math.pow(0.999, step);
      const stepSize = lr / bc1;
      for (let pi = 0; pi < params.length; pi++) {
        const P = params[pi], G = grads[pi], M = adamM[pi], V = adamV[pi];
        const wd = isWeight[pi] ? WEIGHT_DECAY : 0.0;
        for (let i = 0; i < P.length; i++) {
          const g = G[i] * invBs;
          const m = 0.9 * M[i] + 0.1 * g;
          const v = 0.999 * V[i] + 0.001 * g * g;
          M[i] = m; V[i] = v;
          const denom = Math.sqrt(v / bc2) + 1e-8;
          P[i] = P[i] * (1.0 - lr * wd) - stepSize * (m / denom);
        }
      }
    }

    const val = evaluateDataset(net, valData);
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    let star = '';
    if (val.ce < bestValCE) {
      bestValCE = val.ce;
      bestNet = cloneNet(net);
      bestMetrics = val;
      star = ' ★';
    }
    if (epoch <= 5 || epoch % 4 === 0 || epoch === EPOCHS || star) {
      console.log(
        `Epoch ${String(epoch).padStart(2, '0')}/${EPOCHS} (${dt}s) | lr=${lr.toFixed(5)} | ` +
        `TrainCE=${(trainCeSum / N).toFixed(4)} | ValCE=${val.ce.toFixed(4)} | ` +
        `Acc=${(val.acc * 100).toFixed(2)}% | CrownAcc=${(val.crown.acc * 100).toFixed(2)}% | ` +
        `Brier=${val.brier.toFixed(4)}${star}`
      );
    }
  }
  return { bestNet, bestMetrics };
}

async function main() {
  const tStart = Date.now();
  const baseWeights = JSON.parse(fs.readFileSync(path.join(__dirname, 'best_weights.json'), 'utf8'));
  const v8Net = VN8.loadNetJson(path.join(__dirname, 'v8_valuenet.json'));
  const v8NetB64 = VN8.packNetFloat32(v8Net);

  const jobs = [];
  let seedBase = 71000001;
  const addJobs = (kind, count) => {
    for (let i = 0; i < count; i++) {
      jobs.push({ kind, seed: (seedBase + jobs.length * 2654435761) >>> 0, isVal: (i % 10 === 0) });
    }
  };
  addJobs('base_clean', CLEAN_GAMES);
  addJobs('base_noisy', NOISY_GAMES);
  addJobs('base_v6_mix', MIX_GAMES);
  addJobs('v8_search', SEARCH_GAMES);

  // シャッフルしてワーカー負荷を均等化
  const jRng = createRng(20261122);
  for (let i = jobs.length - 1; i > 0; i--) {
    const j = Math.floor(jRng() * (i + 1));
    const t = jobs[i]; jobs[i] = jobs[j]; jobs[j] = t;
  }

  console.log(`=== v8.1 拡張 Value Network 学習開始 (${VN.INPUT_DIM} -> ${VN.H1_DIM} -> ${VN.H2_DIM} -> ${VN.OUT_DIM}) ===`);
  console.log(`自己対戦データ生成: clean=${CLEAN_GAMES}, noisy=${NOISY_GAMES}, mix=${MIX_GAMES}, search=${SEARCH_GAMES} (計${jobs.length}試合, workers=${WORKERS})`);

  const tasks = [];
  for (let w = 0; w < WORKERS; w++) {
    const s = Math.floor((w * jobs.length) / WORKERS);
    const e = Math.floor(((w + 1) * jobs.length) / WORKERS);
    if (s >= e) continue;
    tasks.push(new Promise((resolve, reject) => {
      const wk = new Worker(__filename);
      wk.on('message', (res) => { wk.terminate(); resolve(res); });
      wk.on('error', reject);
      wk.postMessage({ taskId: w, baseWeights, v8NetB64, jobs: jobs.slice(s, e) });
    }));
  }

  const parts = await Promise.all(tasks);
  let completed = 0, timedOut = 0;
  for (const p of parts) { completed += p.completedGames; timedOut += p.timedOutGames; }
  const trainData = mergePacks(parts.map(p => p.tr));
  const valData = mergePacks(parts.map(p => p.va));
  console.log(`データ収集完了 (${((Date.now() - tStart) / 1000).toFixed(1)}s): 完了=${completed}試合 (TO=${timedOut}), Train=${trainData.n}局面, Val=${valData.n}局面`);

  const { bestNet, bestMetrics } = trainMLP(trainData, valData);

  console.log('\n--- 最終検証サマリー (Best ValCE) ---');
  console.log(`ValCE=${bestMetrics.ce.toFixed(4)} | Brier=${bestMetrics.brier.toFixed(4)} | Acc=${(bestMetrics.acc * 100).toFixed(2)}%`);
  console.log(`王冠フェーズ(R4/R5): n=${bestMetrics.crown.n}, CE=${bestMetrics.crown.ce.toFixed(4)}, Acc=${(bestMetrics.crown.acc * 100).toFixed(2)}%`);
  for (const k of [4, 3, 2]) {
    const ph = bestMetrics.phase[k];
    console.log(`生存${k}人: n=${ph.n}, CE=${(ph.ce / ph.n).toFixed(4)}, Acc=${(ph.acc / ph.n * 100).toFixed(2)}%`);
  }
  console.log('キャリブレーション:');
  for (const c of bestMetrics.calibration) {
    if (c.n > 0) console.log(`  ${c.range.padStart(7)}: n=${String(c.n).padStart(6)} | 予測=${(c.pred * 100).toFixed(1)}% vs 実測=${(c.actual * 100).toFixed(1)}%`);
  }

  const outPath = path.join(__dirname, 'v8_1_valuenet.json');
  VN.saveNetJson(outPath, bestNet, {
    trainedAt: new Date().toISOString(),
    games: { clean: CLEAN_GAMES, noisy: NOISY_GAMES, mix: MIX_GAMES, search: SEARCH_GAMES, completed, timedOut },
    trainSamples: trainData.n,
    valSamples: valData.n,
    valCE: bestMetrics.ce,
    valBrier: bestMetrics.brier,
    valAcc: bestMetrics.acc,
    crownAcc: bestMetrics.crown.acc,
    phaseAcc: {
      p2: bestMetrics.phase[2].acc / bestMetrics.phase[2].n,
      p3: bestMetrics.phase[3].acc / bestMetrics.phase[3].n,
      p4: bestMetrics.phase[4].acc / bestMetrics.phase[4].n
    }
  });
  console.log(`\n保存完了: ${outPath} (総所要時間 ${((Date.now() - tStart) / 1000).toFixed(1)}s)`);
}

main().catch(err => { console.error(err); process.exit(1); });

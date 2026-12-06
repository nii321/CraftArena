/* 素材サバイバル CPU v8.2 静的重み + 王冠パラメータ 同時進化学習
 * (Worker Threads + 共通乱数CRN + Mirrored Rank-NES + Adam + リーグ評価)
 *
 * v8.1-base の厳密王冠評価エンジン上で、アイテム価値(val_hammer等)・攻撃・脅威・移動コスト(56個)と
 * 王冠パラメータ(13個)の計69パラメータを同時最適化する。
 *
 * 使い方:
 *   node train_v8_2_weights.js --gens=35 --pairs=10 --games=160 --val=600
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const Sim = require('./sim_engine.js');
const PolicyV6 = require('./cpu_policy.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');

const W_KEYS = PolicyV6.WEIGHT_KEYS;
const CP_KEYS = Object.keys(BaseV81.DEFAULT_CROWN_PARAMS);

// ============================================================
// ワーカー側処理
// ============================================================
if (!isMainThread) {
  const policyCache = new Map();

  function getCachedPolicy(spec) {
    if (spec.id && policyCache.has(spec.id)) return policyCache.get(spec.id);
    const pol = spec.kind === 'v6'
      ? PolicyV6.createPolicy(spec.weights, 0.0)
      : BaseV81.createPolicy(spec.weights, spec.crownParams || {}, 0.0);
    if (spec.id) policyCache.set(spec.id, pol);
    return pol;
  }

  parentPort.on('message', (msg) => {
    const { taskId, candW, candCP, opponentSpecs, seeds, mode } = msg;
    const candPolicy = BaseV81.createPolicy(candW, candCP, 0.0);
    const oppPolicies = opponentSpecs.map(getCachedPolicy);
    const nOpp = oppPolicies.length;

    let wins = 0, fitnessSum = 0, kills = 0, roundsSum = 0, timeouts = 0;

    for (let i = 0; i < seeds.length; i++) {
      const rng = Sim.createRng(seeds[i]);
      const seat = i % 4;
      const policies = new Array(4);

      if (mode === '2v2') {
        const mate = (seat + 2) % 4;
        for (let s = 0; s < 4; s++) {
          policies[s] = (s === seat || s === mate) ? candPolicy : oppPolicies[Math.floor(rng() * nOpp)];
        }
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat || res.winnerIndex === mate) { wins++; fitnessSum += 1.0; }
        else {
          const maxSurv = Math.max(1, ...res.survivalRounds);
          const bestMateSurv = Math.max(res.survivalRounds[seat], res.survivalRounds[mate]);
          fitnessSum += 0.06 * (bestMateSurv / maxSurv);
        }
        kills += res.eliminations[seat] + res.eliminations[mate];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'mixed_1v3_2v2') {
        // 前半は1v3、後半は2v2（1体混入と複数競合の両方で勝てるナッシュ均衡を目指す）
        const is2v2 = (i & 1) === 1;
        if (is2v2) {
          const mate = (seat + 2) % 4;
          for (let s = 0; s < 4; s++) {
            policies[s] = (s === seat || s === mate) ? candPolicy : oppPolicies[Math.floor(rng() * nOpp)];
          }
          const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
          if (res.winnerIndex === seat || res.winnerIndex === mate) { wins++; fitnessSum += 0.5; }
          else {
            const maxSurv = Math.max(1, ...res.survivalRounds);
            fitnessSum += 0.04 * (Math.max(res.survivalRounds[seat], res.survivalRounds[mate]) / maxSurv);
          }
          roundsSum += res.rounds;
          if (res.timedOut) timeouts++;
        } else {
          for (let s = 0; s < 4; s++) {
            policies[s] = (s === seat) ? candPolicy : oppPolicies[Math.floor(rng() * nOpp)];
          }
          const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
          if (res.winnerIndex === seat) { wins++; fitnessSum += 1.0; }
          else {
            const maxSurv = Math.max(1, ...res.survivalRounds);
            fitnessSum += 0.08 * (res.survivalRounds[seat] / maxSurv) + 0.02 * res.eliminations[seat];
          }
          kills += res.eliminations[seat];
          roundsSum += res.rounds;
          if (res.timedOut) timeouts++;
        }
      } else {
        for (let s = 0; s < 4; s++) {
          policies[s] = (s === seat) ? candPolicy : oppPolicies[Math.floor(rng() * nOpp)];
        }
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) { wins++; fitnessSum += 1.0; }
        else {
          const maxSurv = Math.max(1, ...res.survivalRounds);
          fitnessSum += 0.08 * (res.survivalRounds[seat] / maxSurv) + 0.02 * res.eliminations[seat];
        }
        kills += res.eliminations[seat];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      }
    }

    parentPort.postMessage({ taskId, wins, fitnessSum, kills, roundsSum, timeouts, games: seeds.length });
  });
  return;
}

// ============================================================
// メインスレッド
// ============================================================
function getArg(name, def) {
  const prefix = `--${name}=`;
  const hit = process.argv.find(a => a.startsWith(prefix));
  return hit ? Number(hit.slice(prefix.length)) : def;
}

const GENERATIONS = getArg('gens', 36);
const POP_PAIRS   = getArg('pairs', 10);
const GAMES_EVAL  = getArg('games', 160);
const VAL_GAMES   = getArg('val', 600);
const FINAL_GAMES = getArg('final', 1200);
const INIT_SIGMA  = getArg('sigma', 0.16);
const LR          = getArg('lr', 0.065);
const WORKERS     = getArg('workers', Math.min(14, Math.max(1, os.cpus().length - 2)));

function clampW(key, val) {
  if (key === 'threatTurnDecay') return Math.max(0.35, Math.min(1.0, val));
  if (key === 'enemyCraftThreatDiscount') return Math.max(0.0, Math.min(1.0, val));
  if (key === 'duelAggroMult') return Math.max(0.6, Math.min(3.2, val));
  if (key === 'multiplayerCautionMult') return Math.max(0.6, Math.min(3.2, val));
  if (key === 'villageApproachWeight') return Math.max(0.0, Math.min(1.5, val));
  if (key === 'craftResCostWeight') return Math.max(0.0, Math.min(1.5, val));
  if (key.startsWith('val_')) return Math.max(0.2, Math.min(30.0, val));
  return Math.max(0.0, val);
}

function clampCP(key, val) {
  if (key === 'crownBaseValue') return Math.max(0.0, Math.min(6.0, val));
  if (key === 'crownGainScale') return Math.max(0.0, Math.min(2.5, val));
  if (key === 'crownDefenseScale') return Math.max(0.0, Math.min(2.5, val));
  if (key === 'crownR5Scale') return Math.max(0.2, Math.min(2.0, val));
  if (key === 'crownR4Scale') return Math.max(0.0, Math.min(0.8, val));
  if (key === 'crownR3Scale') return Math.max(0.0, Math.min(0.3, val));
  if (key === 'crownR5SafetyBonus') return Math.max(0.0, Math.min(1.5, val));
  if (key === 'crownSpendDefenseMult') return Math.max(0.0, Math.min(3.0, val));
  if (key === 'crownEnemyAggroNoShoe') return Math.max(0.3, Math.min(1.0, val));
  if (key === 'crownEnemyAggroShoe') return Math.max(0.1, Math.min(1.0, val));
  if (key === 'crownChoiceTakeBoost') return Math.max(0.05, Math.min(3.5, val));
  if (key === 'crownChoiceDenialMult') return Math.max(0.2, Math.min(2.5, val));
  if (key === 'crownShoeRelief') return Math.max(0.0, Math.min(0.45, val));
  return Math.max(0.0, val);
}

function createWorkerPool(count) {
  const workers = [], idle = [], queue = [], pending = new Map();
  let nextTaskId = 1;
  function dispatch() {
    while (idle.length > 0 && queue.length > 0) {
      const w = idle.pop(), job = queue.shift();
      pending.set(job.msg.taskId, { worker: w, resolve: job.resolve, reject: job.reject });
      w.postMessage(job.msg);
    }
  }
  for (let i = 0; i < count; i++) {
    const w = new Worker(__filename);
    w.on('message', (res) => {
      const e = pending.get(res.taskId);
      if (!e) return;
      pending.delete(res.taskId);
      idle.push(e.worker);
      e.resolve(res);
      dispatch();
    });
    w.on('error', (err) => {
      for (const [tid, e] of pending.entries()) if (e.worker === w) { pending.delete(tid); e.reject(err); }
    });
    workers.push(w); idle.push(w);
  }
  return {
    runTask(payload) {
      const taskId = nextTaskId++;
      return new Promise((resolve, reject) => { queue.push({ msg: { taskId, ...payload }, resolve, reject }); dispatch(); });
    },
    terminate() { return Promise.all(workers.map(w => w.terminate())); }
  };
}

function makeSeeds(baseSeed, count) {
  const arr = new Array(count);
  for (let i = 0; i < count; i++) arr[i] = (baseSeed + i * 2654435761) >>> 0;
  return arr;
}

async function evaluateParallel(pool, candW, candCP, opponentSpecs, seeds, mode = '1v3') {
  const chunks = Math.min(WORKERS, Math.max(1, Math.floor(seeds.length / 16)));
  const tasks = [];
  for (let c = 0; c < chunks; c++) {
    const s = Math.floor((c * seeds.length) / chunks), e = Math.floor(((c + 1) * seeds.length) / chunks);
    if (s >= e) continue;
    tasks.push(pool.runTask({ candW, candCP, opponentSpecs, seeds: seeds.slice(s, e), mode }));
  }
  const parts = await Promise.all(tasks);
  let wins = 0, fitnessSum = 0, kills = 0, roundsSum = 0, timeouts = 0, games = 0;
  for (const p of parts) {
    wins += p.wins; fitnessSum += p.fitnessSum; kills += p.kills;
    roundsSum += p.roundsSum; timeouts += p.timeouts; games += p.games;
  }
  return {
    winRate: wins / games,
    fitness: fitnessSum / games,
    avgKills: kills / games,
    avgRounds: roundsSum / games,
    timeouts,
    games
  };
}

function randn(rng) {
  let u = 0, v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

function centeredRanks(values) {
  const n = values.length;
  const idx = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Float64Array(n);
  for (let r = 0; r < n; r++) ranks[idx[r].i] = r / (n - 1) - 0.5;
  return ranks;
}

async function main() {
  const tStart = Date.now();
  const initW = JSON.parse(fs.readFileSync(path.join(__dirname, 'best_weights.json'), 'utf8'));
  const initCP = { ...BaseV81.DEFAULT_CROWN_PARAMS };

  // 各パラメータの摂動スケール（ハンマーや爆弾等も十分動けるように下限を確保）
  const W_SCALES = {};
  for (const k of W_KEYS) {
    const floor = k.startsWith('val_') ? 1.8 : 0.15;
    W_SCALES[k] = Math.max(floor, Math.abs(initW[k]));
  }
  const CP_SCALES = {};
  for (const k of CP_KEYS) {
    CP_SCALES[k] = Math.max(0.12, Math.abs(initCP[k]));
  }

  console.log('=== 素材サバイバル CPU v8.2 重み＋王冠パラメータ同時最適化 (69 params) ===');
  console.log(`設定: gens=${GENERATIONS}, pairs=${POP_PAIRS} (pop=${POP_PAIRS * 2}), games=${GAMES_EVAL}, val=${VAL_GAMES}, workers=${WORKERS}`);

  const pool = createWorkerPool(WORKERS);
  const v6Spec = { id: 'v6_anchor', kind: 'v6', weights: initW };
  const v81Spec = { id: 'v81_anchor', kind: 'v81', weights: initW, crownParams: initCP };

  const valSeeds1v3 = makeSeeds(91000001, VAL_GAMES);
  const valSeeds2v2 = makeSeeds(92000001, VAL_GAMES);
  const valSeedsV6  = makeSeeds(93000001, VAL_GAMES);

  // 初期ベースライン
  const initVsV6 = await evaluateParallel(pool, initW, initCP, [v6Spec], valSeedsV6, '1v3');
  console.log(`初期ベースライン (v8.1-base vs v6.1 1v3, ${VAL_GAMES}試合): 勝率 ${(initVsV6.winRate * 100).toFixed(2)}% | 平均${initVsV6.avgRounds.toFixed(1)}R`);

  let meanW = { ...initW }, meanCP = { ...initCP };
  let bestW = { ...initW }, bestCP = { ...initCP };
  // 総合検証スコア: vs v8.1-base (1v3: 45%, 2v2: 35%) + vs v6.1 (1v3: 20%)
  let bestValScore = 0.25 * 0.45 + 0.50 * 0.35 + initVsV6.winRate * 0.20;

  const adamMW = {}, adamVW = {}, adamMCP = {}, adamVCP = {};
  for (const k of W_KEYS) { adamMW[k] = 0; adamVW[k] = 0; }
  for (const k of CP_KEYS) { adamMCP[k] = 0; adamVCP[k] = 0; }
  const beta1 = 0.85, beta2 = 0.99, adamEps = 1e-8;

  const hofSpecs = [];
  let hofCounter = 1;
  const optRng = Sim.createRng(20261122);

  for (let gen = 1; gen <= GENERATIONS; gen++) {
    const g0 = Date.now();
    const sigma = INIT_SIGMA * Math.pow(0.965, gen - 1);

    const selfSpec = { id: `self_g${gen}`, kind: 'v81', weights: { ...meanW }, crownParams: { ...meanCP } };
    const opponentPool = [v81Spec, v81Spec, v6Spec, selfSpec, selfSpec, ...hofSpecs];
    const genSeeds = makeSeeds(gen * 131071 + 29, GAMES_EVAL);

    const epsList = [];
    const evalPromises = [];

    for (let p = 0; p < POP_PAIRS; p++) {
      const ew = {}, ecp = {};
      const wp = {}, wm = {}, cpp = {}, cpm = {};
      for (const k of W_KEYS) {
        const e = randn(optRng); ew[k] = e;
        const d = sigma * W_SCALES[k] * e;
        wp[k] = clampW(k, meanW[k] + d);
        wm[k] = clampW(k, meanW[k] - d);
      }
      for (const k of CP_KEYS) {
        const e = randn(optRng); ecp[k] = e;
        const d = sigma * CP_SCALES[k] * e;
        cpp[k] = clampCP(k, meanCP[k] + d);
        cpm[k] = clampCP(k, meanCP[k] - d);
      }
      epsList.push({ ew, ecp });
      evalPromises.push(evaluateParallel(pool, wp, cpp, opponentPool, genSeeds, 'mixed_1v3_2v2'));
      evalPromises.push(evaluateParallel(pool, wm, cpm, opponentPool, genSeeds, 'mixed_1v3_2v2'));
    }

    const results = await Promise.all(evalPromises);
    const fits = results.map(r => r.fitness);
    const ranks = centeredRanks(fits);

    // Mirrored Rank-NES 勾配推定 + Adam 更新
    const bc1 = 1 - Math.pow(beta1, gen), bc2 = 1 - Math.pow(beta2, gen);
    const curLr = LR * Math.pow(0.985, gen - 1);

    for (const k of W_KEYS) {
      let grad = 0;
      for (let p = 0; p < POP_PAIRS; p++) {
        grad += (ranks[p * 2] - ranks[p * 2 + 1]) * epsList[p].ew[k];
      }
      grad /= (POP_PAIRS * 2);
      adamMW[k] = beta1 * adamMW[k] + (1 - beta1) * grad;
      adamVW[k] = beta2 * adamVW[k] + (1 - beta2) * grad * grad;
      const step = curLr * W_SCALES[k] * (adamMW[k] / bc1) / (Math.sqrt(adamVW[k] / bc2) + adamEps);
      meanW[k] = clampW(k, meanW[k] + step);
    }
    for (const k of CP_KEYS) {
      let grad = 0;
      for (let p = 0; p < POP_PAIRS; p++) {
        grad += (ranks[p * 2] - ranks[p * 2 + 1]) * epsList[p].ecp[k];
      }
      grad /= (POP_PAIRS * 2);
      adamMCP[k] = beta1 * adamMCP[k] + (1 - beta1) * grad;
      adamVCP[k] = beta2 * adamVCP[k] + (1 - beta2) * grad * grad;
      const step = curLr * CP_SCALES[k] * (adamMCP[k] / bc1) / (Math.sqrt(adamVCP[k] / bc2) + adamEps);
      meanCP[k] = clampCP(k, meanCP[k] + step);
    }

    const dt = ((Date.now() - g0) / 1000).toFixed(1);
    if (gen % 4 === 0 || gen === GENERATIONS) {
      const v1 = await evaluateParallel(pool, meanW, meanCP, [v81Spec], valSeeds1v3, '1v3');
      const v2 = await evaluateParallel(pool, meanW, meanCP, [v81Spec], valSeeds2v2, '2v2');
      const v6 = await evaluateParallel(pool, meanW, meanCP, [v6Spec], valSeedsV6, '1v3');
      const valScore = v1.winRate * 0.45 + v2.winRate * 0.35 + v6.winRate * 0.20;
      let star = '';
      if (valScore > bestValScore) {
        bestValScore = valScore;
        bestW = { ...meanW };
        bestCP = { ...meanCP };
        star = ' ★';
        if (hofSpecs.length >= 4) hofSpecs.shift();
        hofSpecs.push({ id: `hof_${hofCounter++}`, kind: 'v81', weights: { ...bestW }, crownParams: { ...bestCP } });
      }
      console.log(
        `Gen ${String(gen).padStart(2, '0')}/${GENERATIONS} (${dt}s, σ=${sigma.toFixed(3)}) | ` +
        `vs v8.1-base 1v3=${(v1.winRate * 100).toFixed(2)}% 2v2=${(v2.winRate * 100).toFixed(2)}% | ` +
        `vs v6.1 1v3=${(v6.winRate * 100).toFixed(2)}% | ` +
        `val_hammer=${meanW.val_hammer.toFixed(2)} val_bomb=${meanW.val_bomb.toFixed(2)} val_bow=${meanW.val_bow.toFixed(2)}${star}`
      );
    } else {
      console.log(`Gen ${String(gen).padStart(2, '0')}/${GENERATIONS} (${dt}s, σ=${sigma.toFixed(3)}) | avgFit=${(fits.reduce((a, b) => a + b, 0) / fits.length).toFixed(4)}`);
    }
  }

  // 完全独立の最終テストシードで厳密評価（1200試合ずつ）
  console.log('\n=== 最終独立検証 (1200試合/条件) ===');
  const f1 = await evaluateParallel(pool, bestW, bestCP, [v81Spec], makeSeeds(97000001, FINAL_GAMES), '1v3');
  const f2 = await evaluateParallel(pool, bestW, bestCP, [v81Spec], makeSeeds(98000001, FINAL_GAMES), '2v2');
  const f6 = await evaluateParallel(pool, bestW, bestCP, [v6Spec], makeSeeds(99000001, FINAL_GAMES), '1v3');
  const ci = (r) => (1.96 * Math.sqrt(r.winRate * (1 - r.winRate) / r.games) * 100).toFixed(2);

  console.log(`v8.2-base vs v8.1-base (1v3): ${(f1.winRate * 100).toFixed(2)}% ± ${ci(f1)}% (基準25.0%, avgR=${f1.avgRounds.toFixed(1)}, TO=${f1.timeouts})`);
  console.log(`v8.2-base vs v8.1-base (2v2): ${(f2.winRate * 100).toFixed(2)}% ± ${ci(f2)}% (基準50.0%, avgR=${f2.avgRounds.toFixed(1)}, TO=${f2.timeouts})`);
  console.log(`v8.2-base vs v6.1      (1v3): ${(f6.winRate * 100).toFixed(2)}% ± ${ci(f6)}% (基準25.0%, avgR=${f6.avgRounds.toFixed(1)}, TO=${f6.timeouts})`);

  // 主要重みの変化ログ
  console.log('\n--- 主な重みの変化 (v8.1 -> v8.2) ---');
  const showKeys = [
    'val_gun', 'val_staff', 'val_bomb', 'val_sword', 'val_bow', 'val_hammer', 'val_club', 'val_shoe', 'val_rope',
    'hammerKnockCenterWeight', 'hammerKnockSelfDistWeight',
    'enemyMoveDmgPenalty', 'enemyMoveLethalPenalty', 'multiplayerCautionMult',
    'atkKillBonus', 'atkDmgWeight', 'costShoe', 'costRope'
  ];
  for (const k of showKeys) {
    console.log(`  ${k.padEnd(26)}: ${initW[k].toFixed(3)} -> ${bestW[k].toFixed(3)} (${(bestW[k] - initW[k]) >= 0 ? '+' : ''}${(bestW[k] - initW[k]).toFixed(3)})`);
  }
  console.log('--- 王冠パラメータの変化 (v8.1 -> v8.2) ---');
  for (const k of CP_KEYS) {
    console.log(`  ${k.padEnd(26)}: ${initCP[k].toFixed(3)} -> ${bestCP[k].toFixed(3)} (${(bestCP[k] - initCP[k]) >= 0 ? '+' : ''}${(bestCP[k] - initCP[k]).toFixed(3)})`);
  }

  const outPath = path.join(__dirname, 'v8_2_weights.json');
  fs.writeFileSync(outPath, JSON.stringify({
    meta: {
      trainedAt: new Date().toISOString(),
      generations: GENERATIONS,
      finalVsV81_1v3: f1.winRate,
      finalVsV81_2v2: f2.winRate,
      finalVsV6_1v3: f6.winRate
    },
    weights: bestW,
    crownParams: bestCP
  }, null, 2), 'utf8');
  console.log(`\n保存完了: ${outPath} (総所要時間 ${((Date.now() - tStart) / 1000).toFixed(1)}s)`);

  await pool.terminate();
}

main().catch(err => { console.error(err); process.exit(1); });

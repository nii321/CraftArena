/* 素材サバイバル CPU v7.0 探索パラメータ最適化・ベンチマークスクリプト
 *
 * 使い方（充電時など余裕のあるときに実行してください）:
 *   ベンチマークのみ: node train_v7_search.js --bench-only --final=200
 *   探索重み最適化  : node train_v7_search.js --gens=25 --pairs=8 --games=80 --val=160 --final=400
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const Sim = require('./sim_engine.js');
const PolicyV6 = require('./cpu_policy.js');
const PolicyV7 = require('./cpu_policy_v7.js');

if (!isMainThread) {
  let v6Cache = null;

  parentPort.on('message', (msg) => {
    const { taskId, baseWeights, searchConfig, seeds, mode } = msg;
    if (!v6Cache) v6Cache = PolicyV6.createPolicy(baseWeights, 0.0);
    // 学習・ベンチ中はタイムアウトぶれを防ぐため timeBudgetMs=0（固定計算量）
    const v7Pol = PolicyV7.createPolicy(baseWeights, { ...searchConfig, timeBudgetMs: 0 }, 0.0);

    let wins = 0, fitnessSum = 0, kills = 0, roundsSum = 0, timeouts = 0;

    for (let i = 0; i < seeds.length; i++) {
      const seed = seeds[i];
      const rng = Sim.createRng(seed);
      const seat = i % 4;
      const policies = [v6Cache, v6Cache, v6Cache, v6Cache];

      if (mode === '2v2') {
        const mate = (seat + 2) % 4;
        policies[seat] = v7Pol;
        policies[mate] = v7Pol;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat || res.winnerIndex === mate) { wins++; fitnessSum += 1.0; }
        kills += res.eliminations[seat] + res.eliminations[mate];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else {
        policies[seat] = v7Pol;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) {
          wins++;
          fitnessSum += 1.0;
        } else {
          const maxSurv = Math.max(1, ...res.survivalRounds);
          fitnessSum += 0.10 * (res.survivalRounds[seat] / maxSurv) + 0.03 * res.eliminations[seat];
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

function getArg(name, def) {
  const prefix = `--${name}=`;
  const hit = process.argv.find(a => a.startsWith(prefix));
  return hit ? Number(hit.slice(prefix.length)) : def;
}
const BENCH_ONLY  = process.argv.includes('--bench-only');
const GENERATIONS = getArg('gens', 25);
const POP_PAIRS   = getArg('pairs', 8);
const GAMES_EVAL  = getArg('games', 80);
const VAL_GAMES   = getArg('val', 160);
const FINAL_GAMES = getArg('final', 400);
const INIT_SIGMA  = getArg('sigma', 0.20);
const LR          = getArg('lr', 0.08);
const WORKERS     = getArg('workers', Math.min(12, Math.max(1, os.cpus().length - 2)));

const KEYS = PolicyV7.TUNABLE_KEYS;
const BASE_CFG = PolicyV7.DEFAULT_SEARCH_CONFIG;
const SCALES = {};
for (const k of KEYS) SCALES[k] = Math.max(0.10, Math.abs(BASE_CFG[k]));

function clampParam(k, v) {
  if (k === 'heuristicPrior' || k === 'duelPrior') return Math.max(0.0, Math.min(1.5, v));
  if (k === 'stateHp1') return Math.max(1.0, Math.min(30.0, v));
  if (k === 'stateHp2') return Math.max(5.0, Math.min(50.0, v));
  if (k === 'stateHp3') return Math.max(10.0, Math.min(80.0, v));
  return Math.max(0.0, v);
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

async function evalParallel(pool, baseWeights, searchConfig, seeds, mode = '1v3') {
  const chunks = Math.min(WORKERS, Math.max(1, Math.floor(seeds.length / 8)));
  const tasks = [];
  for (let c = 0; c < chunks; c++) {
    const start = Math.floor((c * seeds.length) / chunks);
    const end = Math.floor(((c + 1) * seeds.length) / chunks);
    if (start >= end) continue;
    tasks.push(pool.runTask({ baseWeights, searchConfig, seeds: seeds.slice(start, end), mode }));
  }
  const parts = await Promise.all(tasks);
  let wins = 0, fitnessSum = 0, kills = 0, roundsSum = 0, timeouts = 0, games = 0;
  for (const p of parts) {
    wins += p.wins; fitnessSum += p.fitnessSum; kills += p.kills;
    roundsSum += p.roundsSum; timeouts += p.timeouts; games += p.games;
  }
  return { winRate: wins / games, fitness: fitnessSum / games, avgKills: kills / games, avgRounds: roundsSum / games, timeouts, games };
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
  const baseWeights = JSON.parse(fs.readFileSync(path.join(__dirname, 'best_weights.json'), 'utf8'));
  const cfgPath = path.join(__dirname, 'v7_search_config.json');
  const startCfg = { ...BASE_CFG };
  if (fs.existsSync(cfgPath)) {
    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    for (const k of KEYS) if (saved[k] !== undefined) startCfg[k] = saved[k];
  }
  const trainProxyOverride = {
    rolloutTopK: 6,
    rolloutCount: 4,
    rolloutHorizon: 5,
    duelTopK: 6,
    duel2ndPlyRolls: 2
  };

  const pool = createWorkerPool(WORKERS);

  if (BENCH_ONLY) {
    console.log(`=== CPU v7.0 vs v6.1 ベンチマーク (${FINAL_GAMES}試合, workers=${WORKERS}) ===`);
    const t0 = Date.now();
    const r1v3 = await evalParallel(pool, baseWeights, startCfg, makeSeeds(88100001, FINAL_GAMES), '1v3');
    const r2v2 = await evalParallel(pool, baseWeights, startCfg, makeSeeds(88200001, FINAL_GAMES), '2v2');
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`1) v7.0 1体 vs v6.1 3体: 勝率 ${(r1v3.winRate * 100).toFixed(2)}% (基準 25.00%) | 平均キル ${r1v3.avgKills.toFixed(2)} | 平均${r1v3.avgRounds.toFixed(1)}R | TO:${r1v3.timeouts}`);
    console.log(`2) v7.0 2体 vs v6.1 2体: v7陣営勝率 ${(r2v2.winRate * 100).toFixed(2)}% (基準 50.00%) | 平均${r2v2.avgRounds.toFixed(1)}R | TO:${r2v2.timeouts}`);
    console.log(`所要時間: ${dt}s`);
    await pool.terminate();
    return;
  }

  console.log('=== CPU v7.0 探索・状態評価パラメータ最適化 (対 v6.1 学習済3体) ===');
  console.log(`設定: gens=${GENERATIONS}, pairs=${POP_PAIRS}, games=${GAMES_EVAL}, val=${VAL_GAMES}, workers=${WORKERS}`);

  const valSeeds = makeSeeds(99100001, VAL_GAMES);
  const initVal = await evalParallel(pool, baseWeights, startCfg, valSeeds, '1v3');
  console.log(`初期検証 (v7.0 1体 vs v6.1 3体, ${VAL_GAMES}試合): 勝率 ${(initVal.winRate * 100).toFixed(2)}% | 平均キル ${initVal.avgKills.toFixed(2)}`);

  let meanCfg = { ...startCfg };
  let bestCfg = { ...startCfg };
  let bestWR = initVal.winRate;

  const adamM = {}, adamV = {};
  for (const k of KEYS) { adamM[k] = 0; adamV[k] = 0; }
  const optRng = Sim.createRng(20261121);

  for (let gen = 1; gen <= GENERATIONS; gen++) {
    const gStart = Date.now();
    const sigma = INIT_SIGMA * Math.pow(0.96, gen - 1);
    const genSeeds = makeSeeds(gen * 200003 + 31, GAMES_EVAL);

    const epsList = [], candList = [];
    for (let p = 0; p < POP_PAIRS; p++) {
      const eps = {}, cPlus = { ...meanCfg }, cMinus = { ...meanCfg };
      for (const k of KEYS) {
        const e = randn(optRng);
        eps[k] = e;
        const d = sigma * SCALES[k] * e;
        cPlus[k] = clampParam(k, meanCfg[k] + d);
        cMinus[k] = clampParam(k, meanCfg[k] - d);
      }
      epsList.push(eps);
      candList.push(cPlus, cMinus);
    }

    const results = await Promise.all(
      candList.map(cfg => pool.runTask({
        baseWeights,
        searchConfig: { ...cfg, ...trainProxyOverride },
        seeds: genSeeds,
        mode: '1v3'
      }))
    );
    const fitnesses = results.map(r => r.fitnessSum / r.games);
    const winRates = results.map(r => r.wins / r.games);
    const ranks = centeredRanks(fitnesses);

    for (const k of KEYS) {
      let grad = 0;
      for (let p = 0; p < POP_PAIRS; p++) grad += (ranks[2 * p] - ranks[2 * p + 1]) * epsList[p][k];
      grad /= (POP_PAIRS * sigma);
      adamM[k] = 0.85 * adamM[k] + 0.15 * grad;
      adamV[k] = 0.99 * adamV[k] + 0.01 * grad * grad;
      const mHat = adamM[k] / (1 - Math.pow(0.85, gen));
      const vHat = adamV[k] / (1 - Math.pow(0.99, gen));
      meanCfg[k] = clampParam(k, meanCfg[k] + (LR * mHat / (Math.sqrt(vHat) + 1e-8)) * SCALES[k]);
    }

    const avgWR = winRates.reduce((s, x) => s + x, 0) / winRates.length;
    const maxWR = Math.max(...winRates);
    const gSec = ((Date.now() - gStart) / 1000).toFixed(1);

    let note = '';
    if (gen % 4 === 0 || gen === GENERATIONS) {
      const valRes = await evalParallel(pool, baseWeights, meanCfg, valSeeds, '1v3');
      note = ` | 検証 vs v6.1:${(valRes.winRate * 100).toFixed(1)}%`;
      if (valRes.winRate > bestWR) {
        bestWR = valRes.winRate;
        bestCfg = { ...meanCfg };
        note += ' ★BEST';
        fs.writeFileSync(cfgPath, JSON.stringify(bestCfg, null, 2), 'utf8');
      }
    }
    console.log(`Gen ${String(gen).padStart(2, '0')}/${GENERATIONS} | 勝率 平均${(avgWR * 100).toFixed(1)}% / 最高${(maxWR * 100).toFixed(1)}% | sigma=${sigma.toFixed(3)} | ${gSec}s${note}`);
  }

  console.log(`\n=== 最終検証: v7.0 vs v6.1 (${FINAL_GAMES}試合・独立シード) ===`);
  const f1v3 = await evalParallel(pool, baseWeights, bestCfg, makeSeeds(88800001, FINAL_GAMES), '1v3');
  const f2v2 = await evalParallel(pool, baseWeights, bestCfg, makeSeeds(88900001, FINAL_GAMES), '2v2');
  console.log(`1) v7.0 1体 vs v6.1 3体: 勝率 ${(f1v3.winRate * 100).toFixed(2)}% (基準 25.00%) | 平均キル ${f1v3.avgKills.toFixed(2)}`);
  console.log(`2) v7.0 2体 vs v6.1 2体: v7陣営勝率 ${(f2v2.winRate * 100).toFixed(2)}% (基準 50.00%)`);

  const jsPath = path.join(__dirname, 'cpu_ai_v7_search.js');
  fs.writeFileSync(cfgPath, JSON.stringify(bestCfg, null, 2), 'utf8');
  fs.writeFileSync(jsPath, PolicyV7.exportBrowserAI(baseWeights, bestCfg), 'utf8');
  console.log(`\n保存完了:\n - ${cfgPath}\n - ${jsPath}`);

  await pool.terminate();
}

main().catch(err => { console.error(err); process.exit(1); });

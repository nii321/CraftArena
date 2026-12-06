/* 素材サバイバル CPU v6 高速並列最適化 (Worker Threads + 共通乱数CRN + Mirrored Rank-NES + Adam + リーグ評価) */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const Sim = require('./sim_engine.js');
const PolicyV6 = require('./cpu_policy.js');
const PolicyV5 = require('./cpu_policy_v5.js');

// ============================================================
// ワーカー側処理（並列試合実行）
// ============================================================
if (!isMainThread) {
  const policyCache = new Map();

  function getCachedPolicy(spec) {
    if (spec.id && policyCache.has(spec.id)) return policyCache.get(spec.id);
    const pol = spec.kind === 'v5'
      ? PolicyV5.createPolicy(spec.weights, 0.0)
      : PolicyV6.createPolicy(spec.weights, 0.0);
    if (spec.id) policyCache.set(spec.id, pol);
    return pol;
  }

  parentPort.on('message', (msg) => {
    const { taskId, candWeights, candKind, opponentSpecs, seeds, mode } = msg;
    const candPolicy = candKind === 'v5'
      ? PolicyV5.createPolicy(candWeights, 0.0)
      : PolicyV6.createPolicy(candWeights, 0.0);

    const oppPolicies = opponentSpecs.map(getCachedPolicy);
    const nOpp = oppPolicies.length;

    let wins = 0;
    let fitnessSum = 0;
    let kills = 0;
    let roundsSum = 0;
    let timeouts = 0;

    for (let i = 0; i < seeds.length; i++) {
      const seed = seeds[i];
      const rng = Sim.createRng(seed);
      const seat = i % 4;
      const policies = new Array(4);

      if (mode === '2v2') {
        const mate = (seat + 2) % 4;
        for (let s = 0; s < 4; s++) {
          if (s === seat || s === mate) {
            policies[s] = candPolicy;
          } else {
            const oi = Math.floor(rng() * nOpp);
            policies[s] = oppPolicies[oi];
          }
        }
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat || res.winnerIndex === mate) {
          wins++;
          fitnessSum += 1.0;
        }
        kills += res.eliminations[seat] + res.eliminations[mate];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else {
        for (let s = 0; s < 4; s++) {
          if (s === seat) {
            policies[s] = candPolicy;
          } else {
            const oi = Math.floor(rng() * nOpp);
            policies[s] = oppPolicies[oi];
          }
        }
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) {
          wins++;
          fitnessSum += 1.0;
        } else {
          // 敗北時も生存ラウンド比率＋キル数でわずかに勾配補助（過度にならない範囲）
          const maxSurv = Math.max(1, ...res.survivalRounds);
          fitnessSum += 0.10 * (res.survivalRounds[seat] / maxSurv) + 0.03 * res.eliminations[seat];
        }
        kills += res.eliminations[seat];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      }
    }

    parentPort.postMessage({
      taskId,
      wins,
      fitnessSum,
      kills,
      roundsSum,
      timeouts,
      games: seeds.length
    });
  });
  return;
}

// ============================================================
// メインスレッド処理
// ============================================================
function getArg(name, def) {
  const prefix = `--${name}=`;
  const hit = process.argv.find(a => a.startsWith(prefix));
  return hit ? Number(hit.slice(prefix.length)) : def;
}

const GENERATIONS = getArg('gens', 40);
const POP_PAIRS   = getArg('pairs', 12);     // 対称ペア数（候補数 = 2 * pairs = 24）
const GAMES_EVAL  = getArg('games', 160);    // 1候補あたりのCRN評価試合数（4の倍数）
const VAL_GAMES   = getArg('val', 320);      // 定期検証の試合数
const FINAL_GAMES = getArg('final', 800);    // 最終検証の試合数
const INIT_SIGMA  = getArg('sigma', 0.22);   // 初期摂動スケール
const LR          = getArg('lr', 0.085);     // Adam学習率
const WORKERS     = getArg('workers', Math.min(12, Math.max(1, os.cpus().length - 2)));

const KEYS = PolicyV6.WEIGHT_KEYS;
const BASE_W = PolicyV6.DEFAULT_WEIGHTS;
const SCALES = {};
for (const k of KEYS) {
  SCALES[k] = Math.max(0.15, Math.abs(BASE_W[k]));
}

function clampWeight(key, val) {
  if (key === 'threatTurnDecay') return Math.max(0.35, Math.min(1.0, val));
  if (key === 'enemyCraftThreatDiscount') return Math.max(0.0, Math.min(1.0, val));
  if (key === 'duelAggroMult') return Math.max(0.6, Math.min(3.0, val));
  if (key === 'multiplayerCautionMult') return Math.max(0.6, Math.min(3.5, val));
  if (key === 'villageApproachWeight') return Math.max(0.0, Math.min(1.2, val));
  if (key === 'craftResCostWeight') return Math.max(0.0, Math.min(1.5, val));
  return Math.max(0.0, val);
}

function createWorkerPool(count) {
  const workers = [];
  const idle = [];
  const queue = [];
  const pending = new Map();
  let nextTaskId = 1;

  function dispatch() {
    while (idle.length > 0 && queue.length > 0) {
      const w = idle.pop();
      const job = queue.shift();
      pending.set(job.msg.taskId, { worker: w, resolve: job.resolve, reject: job.reject });
      w.postMessage(job.msg);
    }
  }

  for (let i = 0; i < count; i++) {
    const w = new Worker(__filename);
    w.on('message', (res) => {
      const entry = pending.get(res.taskId);
      if (!entry) return;
      pending.delete(res.taskId);
      idle.push(entry.worker);
      entry.resolve(res);
      dispatch();
    });
    w.on('error', (err) => {
      for (const [tid, entry] of pending.entries()) {
        if (entry.worker === w) {
          pending.delete(tid);
          entry.reject(err);
        }
      }
    });
    workers.push(w);
    idle.push(w);
  }

  function runTask(payload) {
    const taskId = nextTaskId++;
    return new Promise((resolve, reject) => {
      queue.push({ msg: { taskId, ...payload }, resolve, reject });
      dispatch();
    });
  }

  async function terminate() {
    await Promise.all(workers.map(w => w.terminate()));
  }

  return { runTask, terminate };
}

function makeSeeds(baseSeed, count) {
  const arr = new Array(count);
  for (let i = 0; i < count; i++) arr[i] = (baseSeed + i * 2654435761) >>> 0;
  return arr;
}

async function evaluateParallel(pool, candWeights, opponentSpecs, seeds, options = {}) {
  const candKind = options.candKind || 'v6';
  const mode = options.mode || '1v3';
  const chunks = options.chunks || Math.min(WORKERS, Math.max(1, Math.floor(seeds.length / 20)));
  const tasks = [];
  for (let c = 0; c < chunks; c++) {
    const start = Math.floor((c * seeds.length) / chunks);
    const end = Math.floor(((c + 1) * seeds.length) / chunks);
    if (start >= end) continue;
    tasks.push(pool.runTask({
      candWeights,
      candKind,
      opponentSpecs,
      seeds: seeds.slice(start, end),
      mode
    }));
  }
  const parts = await Promise.all(tasks);
  let wins = 0, fitnessSum = 0, kills = 0, roundsSum = 0, timeouts = 0, games = 0;
  for (const p of parts) {
    wins += p.wins;
    fitnessSum += p.fitnessSum;
    kills += p.kills;
    roundsSum += p.roundsSum;
    timeouts += p.timeouts;
    games += p.games;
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

// 中心化ランク変換 [-0.5, +0.5]
function centeredRanks(values) {
  const n = values.length;
  const idx = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Float64Array(n);
  for (let r = 0; r < n; r++) {
    ranks[idx[r].i] = r / (n - 1) - 0.5;
  }
  return ranks;
}

async function main() {
  console.log('=== 素材サバイバル CPU v6 高速並列最適化 ===');
  console.log(`設定: gens=${GENERATIONS}, pairs=${POP_PAIRS} (pop=${POP_PAIRS * 2}), games=${GAMES_EVAL} (CRN), val=${VAL_GAMES}, workers=${WORKERS}`);

  const v5WeightsPath = path.join(__dirname, 'v5_best_weights.json');
  const v5Weights = fs.existsSync(v5WeightsPath)
    ? JSON.parse(fs.readFileSync(v5WeightsPath, 'utf8'))
    : PolicyV5.DEFAULT_WEIGHTS;

  const pool = createWorkerPool(WORKERS);
  const v5Spec = { id: 'v5_champ', kind: 'v5', weights: v5Weights };
  const v6DefSpec = { id: 'v6_default', kind: 'v6', weights: PolicyV6.DEFAULT_WEIGHTS };

  // 検証用ホールドアウトシード（学習中には絶対に使わない）
  const valSeedsV5 = makeSeeds(9000001, VAL_GAMES);
  const valSeedsV6 = makeSeeds(9500001, VAL_GAMES);

  // 1. 並列ベンチマーク & 初期ベースライン測定
  const t0 = Date.now();
  const initVsV5 = await evaluateParallel(pool, BASE_W, [v5Spec], valSeedsV5);
  const dt = Math.max(1, Date.now() - t0);
  console.log(
    `初期検証 (v6未学習 vs v5.1学習済3体, ${VAL_GAMES}試合): ` +
    `勝率 ${(initVsV5.winRate * 100).toFixed(2)}% | 平均キル ${initVsV5.avgKills.toFixed(2)} | ` +
    `平均${initVsV5.avgRounds.toFixed(1)}R | 速度 ${(VAL_GAMES / (dt / 1000)).toFixed(0)} 試合/秒`
  );

  // 2. Mirrored Rank-NES + Adam 状態初期化
  let meanW = { ...BASE_W };
  let bestW = { ...BASE_W };
  let bestValScore = initVsV5.winRate * 0.65 + 0.25 * 0.35; // v5勝率65% + v6デフォ勝率35%
  let bestVsV5WR = initVsV5.winRate;

  const adamM = {};
  const adamV = {};
  for (const k of KEYS) { adamM[k] = 0; adamV[k] = 0; }
  const beta1 = 0.85, beta2 = 0.99, adamEps = 1e-8;

  // 対戦リーグ（固定アンカー + Hall of Fame + 自己対戦）
  let hofSpecs = [];
  let hofCounter = 1;
  const optRng = Sim.createRng(20261120);

  for (let gen = 1; gen <= GENERATIONS; gen++) {
    const gStart = Date.now();
    const sigma = INIT_SIGMA * Math.pow(0.97, gen - 1);

    // この世代の対戦相手プール（v5固定 + v6初期固定 + 自己対戦 + 過去HoF）
    const selfSpec = { id: `self_g${gen}`, kind: 'v6', weights: { ...meanW } };
    const opponentPool = [v5Spec, v5Spec, v6DefSpec, selfSpec, selfSpec, ...hofSpecs];

    // 同世代の全候補で完全共通シード列（Common Random Numbers）を使用
    const genSeeds = makeSeeds(gen * 100003 + 17, GAMES_EVAL);

    const epsList = [];
    const candList = [];
    for (let p = 0; p < POP_PAIRS; p++) {
      const eps = {};
      const wPlus = {};
      const wMinus = {};
      for (let ki = 0; ki < KEYS.length; ki++) {
        const k = KEYS[ki];
        const e = randn(optRng);
        eps[k] = e;
        const delta = sigma * SCALES[k] * e;
        wPlus[k] = clampWeight(k, meanW[k] + delta);
        wMinus[k] = clampWeight(k, meanW[k] - delta);
      }
      epsList.push(eps);
      candList.push(wPlus, wMinus);
    }

    // 全2*POP_PAIRS候補を並列評価（各候補1タスクをワーカーへ投入）
    const evalTasks = candList.map(w =>
      pool.runTask({
        candWeights: w,
        candKind: 'v6',
        opponentSpecs: opponentPool,
        seeds: genSeeds,
        mode: '1v3'
      })
    );
    const results = await Promise.all(evalTasks);

    const fitnesses = results.map(r => r.fitnessSum / r.games);
    const winRates = results.map(r => r.wins / r.games);
    const ranks = centeredRanks(fitnesses);

    // Mirrored Rank-NES 勾配計算 & Adam更新
    for (let ki = 0; ki < KEYS.length; ki++) {
      const k = KEYS[ki];
      let grad = 0;
      for (let p = 0; p < POP_PAIRS; p++) {
        const rPlus = ranks[2 * p];
        const rMinus = ranks[2 * p + 1];
        grad += (rPlus - rMinus) * epsList[p][k];
      }
      grad /= (POP_PAIRS * sigma);

      adamM[k] = beta1 * adamM[k] + (1 - beta1) * grad;
      adamV[k] = beta2 * adamV[k] + (1 - beta2) * grad * grad;
      const mHat = adamM[k] / (1 - Math.pow(beta1, gen));
      const vHat = adamV[k] / (1 - Math.pow(beta2, gen));
      const step = LR * mHat / (Math.sqrt(vHat) + adamEps);
      meanW[k] = clampWeight(k, meanW[k] + step * SCALES[k]);
    }

    const avgWR = winRates.reduce((s, x) => s + x, 0) / winRates.length;
    const maxWR = Math.max(...winRates);
    const gSec = ((Date.now() - gStart) / 1000).toFixed(2);

    let valNote = '';
    if (gen % 5 === 0 || gen === GENERATIONS) {
      const [vsV5, vsV6Def] = await Promise.all([
        evaluateParallel(pool, meanW, [v5Spec], valSeedsV5),
        evaluateParallel(pool, meanW, [v6DefSpec], valSeedsV6)
      ]);
      const compScore = vsV5.winRate * 0.60 + vsV6Def.winRate * 0.40;
      valNote = ` | 検証 vs v5.1:${(vsV5.winRate * 100).toFixed(1)}% vs v6初期:${(vsV6Def.winRate * 100).toFixed(1)}%`;

      if (compScore > bestValScore) {
        bestValScore = compScore;
        bestVsV5WR = vsV5.winRate;
        bestW = { ...meanW };
        valNote += ' ★BEST';
        fs.writeFileSync(path.join(__dirname, 'best_weights.json'), JSON.stringify(bestW, null, 2), 'utf8');

        // Hall of Fameへ追加（最大5世代分をローテーション保持）
        hofSpecs.push({ id: `hof_${hofCounter++}`, kind: 'v6', weights: { ...bestW } });
        if (hofSpecs.length > 5) hofSpecs.shift();
      }
    }

    console.log(
      `Gen ${String(gen).padStart(2, '0')}/${GENERATIONS} | ` +
      `リーグ勝率 平均${(avgWR * 100).toFixed(1)}% / 最高${(maxWR * 100).toFixed(1)}% | ` +
      `sigma=${sigma.toFixed(3)} | ${gSec}s${valNote}`
    );
  }

  // 3. 最終大規模検証（学習・検証とも完全独立の新規シード列）
  console.log(`\n=== 最終検証 (${FINAL_GAMES}試合ずつ・完全独立シード) ===`);
  const fSeeds1 = makeSeeds(77700001, FINAL_GAMES);
  const fSeeds2 = makeSeeds(77800001, FINAL_GAMES);
  const fSeeds3 = makeSeeds(77900001, FINAL_GAMES);
  const fSeeds4 = makeSeeds(78000001, FINAL_GAMES);

  const bestSpec = { id: 'v6_best_final', kind: 'v6', weights: bestW };

  const [r1v3V5, r2v2V5, rV5vs3V6, r1v3V6Def] = await Promise.all([
    evaluateParallel(pool, bestW, [v5Spec], fSeeds1, { candKind: 'v6', mode: '1v3' }),
    evaluateParallel(pool, bestW, [v5Spec], fSeeds2, { candKind: 'v6', mode: '2v2' }),
    evaluateParallel(pool, v5Weights, [bestSpec], fSeeds3, { candKind: 'v5', mode: '1v3' }),
    evaluateParallel(pool, bestW, [v6DefSpec], fSeeds4, { candKind: 'v6', mode: '1v3' })
  ]);

  console.log(`1) v6学習済 1体 vs v5.1学習済 3体: 勝率 ${(r1v3V5.winRate * 100).toFixed(2)}% (基準 25.00%) | 平均キル ${r1v3V5.avgKills.toFixed(2)} | 平均${r1v3V5.avgRounds.toFixed(1)}R | TO:${r1v3V5.timeouts}`);
  console.log(`2) v6学習済 2体 vs v5.1学習済 2体: v6陣営勝率 ${(r2v2V5.winRate * 100).toFixed(2)}% (基準 50.00%) | 平均${r2v2V5.avgRounds.toFixed(1)}R | TO:${r2v2V5.timeouts}`);
  console.log(`3) v5.1学習済 1体 vs v6学習済 3体: v5.1勝率 ${(rV5vs3V6.winRate * 100).toFixed(2)}% (低いほどv6が強い / 基準 25.00%)`);
  console.log(`4) v6学習済 1体 vs v6未学習 3体  : 勝率 ${(r1v3V6Def.winRate * 100).toFixed(2)}% (基準 25.00%) | 平均キル ${r1v3V6Def.avgKills.toFixed(2)}`);

  // 4. ファイル出力
  const jsonPath = path.join(__dirname, 'best_weights.json');
  const jsPath = path.join(__dirname, 'cpu_ai_v6_learned.js');
  fs.writeFileSync(jsonPath, JSON.stringify(bestW, null, 2), 'utf8');
  fs.writeFileSync(jsPath, PolicyV6.exportBrowserAI(bestW), 'utf8');
  console.log(`\n保存完了:\n - ${jsonPath}\n - ${jsPath}`);

  await pool.terminate();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

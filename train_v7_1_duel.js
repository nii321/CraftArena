/* 素材サバイバル CPU v7.1 タイマン追跡パラメータ専用最適化
 * 実戦4人戦から「残り2人になった瞬間の盤面」を大量抽出し、
 * 先後入れ替え＋共通乱数（Paired Endgame CRN）で v7.0 と直接対決して 8 パラメータを最適化する。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const Sim = require('./sim_engine.js');
const PolicyV6 = require('./cpu_policy.js');
const PolicyV7 = require('./cpu_policy_v7.js');
const PolicyV71 = require('./cpu_policy_v7_1.js');

// ============================================================
// ワーカー処理（タイマン先後入替ペア評価 & 4人戦最終検証）
// ============================================================
if (!isMainThread) {
  let cachedBaseW = null;
  let v70CacheFull = null;
  let v70CacheFast = null;

  parentPort.on('message', (msg) => {
    const { taskId, type, baseWeights, candCfg, oppCfg, items, fastMode } = msg;

    if (!cachedBaseW) {
      cachedBaseW = baseWeights;
      v70CacheFull = PolicyV7.createPolicy(baseWeights, { ...PolicyV7.DEFAULT_SEARCH_CONFIG, timeBudgetMs: 0 }, 0.0);
      v70CacheFast = PolicyV7.createPolicy(baseWeights, { ...PolicyV7.DEFAULT_SEARCH_CONFIG, duel2ndPlyRolls: 2, timeBudgetMs: 0 }, 0.0);
    }

    if (type === 'duel_pairs') {
      const candRunCfg = fastMode
        ? { ...candCfg, duel2ndPlyRolls: 2, timeBudgetMs: 0 }
        : { ...candCfg, timeBudgetMs: 0 };
      const candPol = PolicyV71.createPolicy(baseWeights, candRunCfg, 0.0);
      const oppPol = oppCfg
        ? PolicyV71.createPolicy(baseWeights, fastMode ? { ...oppCfg, duel2ndPlyRolls: 2, timeBudgetMs: 0 } : { ...oppCfg, timeBudgetMs: 0 }, 0.0)
        : (fastMode ? v70CacheFast : v70CacheFull);

      let wins = 0, draws = 0, games = 0, fitSum = 0, roundsSum = 0;

      for (let i = 0; i < items.length; i++) {
        const { state: st, alivePair, seed } = items[i];
        const [pA, pB] = alivePair;
        const maxR = st.round + 50;

        // 1戦目: cand=pA, opp=pB
        {
          const pols = [oppPol, oppPol, oppPol, oppPol];
          pols[pA] = candPol;
          pols[pB] = oppPol;
          const r = Sim.runGame(pols, { initialState: st, maxRounds: maxR, rng: Sim.createRng(seed) });
          const dur = Math.max(1, r.rounds - st.round);
          roundsSum += dur;
          games++;
          if (r.winnerIndex === pA) {
            wins++;
            fitSum += 1.0 + 0.015 * Math.max(0, 1 - dur / 35);
          } else if (r.winnerIndex === null) {
            draws++;
            fitSum += 0.48;
          }
        }
        // 2戦目: 席入替 cand=pB, opp=pA（同一シードで初期有利不利を完全相殺）
        {
          const pols = [oppPol, oppPol, oppPol, oppPol];
          pols[pA] = oppPol;
          pols[pB] = candPol;
          const r = Sim.runGame(pols, { initialState: st, maxRounds: maxR, rng: Sim.createRng(seed) });
          const dur = Math.max(1, r.rounds - st.round);
          roundsSum += dur;
          games++;
          if (r.winnerIndex === pB) {
            wins++;
            fitSum += 1.0 + 0.015 * Math.max(0, 1 - dur / 35);
          } else if (r.winnerIndex === null) {
            draws++;
            fitSum += 0.48;
          }
        }
      }

      parentPort.postMessage({ taskId, wins, draws, games, fitSum, roundsSum });
      return;
    }

    if (type === 'full4p_2v2') {
      const candPol = PolicyV71.createPolicy(baseWeights, { ...candCfg, timeBudgetMs: 0 }, 0.0);
      const oppPol = v70CacheFull;
      let wins = 0, draws = 0, games = 0, roundsSum = 0;
      for (let i = 0; i < items.length; i++) {
        const seed = items[i];
        const seat = i % 4, mate = (seat + 2) % 4;
        const pols = [oppPol, oppPol, oppPol, oppPol];
        pols[seat] = candPol;
        pols[mate] = candPol;
        const r = Sim.runGame(pols, { maxRounds: 120, rng: Sim.createRng(seed) });
        games++;
        roundsSum += r.rounds;
        if (r.winnerIndex === seat || r.winnerIndex === mate) wins++;
        else if (r.winnerIndex === null) draws++;
      }
      parentPort.postMessage({ taskId, wins, draws, games, fitSum: wins, roundsSum });
    }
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

const GENERATIONS  = getArg('gens', 24);
const POP_PAIRS    = getArg('pairs', 8);       // 16候補/世代
const TRAIN_STATES = getArg('train', 140);     // 280先後入替試合/候補
const VAL_STATES   = getArg('val', 120);       // 240先後入替試合
const TEST_STATES  = getArg('test', 160);      // 320完全独立タイマン試合
const FULL4P_GAMES = getArg('full4p', 120);    // 4人戦2v2最終確認
const INIT_SIGMA   = getArg('sigma', 0.25);
const LR           = getArg('lr', 0.09);
const WORKERS      = getArg('workers', Math.min(12, Math.max(1, os.cpus().length - 2)));

const KEYS = PolicyV71.DUEL_TUNABLE_KEYS;
const BASE_CFG = PolicyV71.DEFAULT_V71_CONFIG;
const SCALES = {};
for (const k of KEYS) SCALES[k] = Math.max(0.05, Math.abs(BASE_CFG[k]));

function clampParam(k, v) {
  if (k === 'duelLethalBoost') return Math.max(1.0, Math.min(2.5, v));
  if (k === 'duelAdvHpWeight') return Math.max(0.0, Math.min(4.0, v));
  if (k === 'duelAdvWeaponWeight') return Math.max(0.0, Math.min(0.6, v));
  if (k === 'duelAdvToolWeight') return Math.max(0.0, Math.min(0.6, v));
  if (k === 'duelChaseRankWeight') return Math.max(0.0, Math.min(12.0, v));
  if (k === 'duelChaseProgressWeight') return Math.max(0.0, Math.min(4.0, v));
  if (k === 'duelStateChaseWeight') return Math.max(0.0, Math.min(18.0, v));
  if (k === 'duelStateEvadeWeight') return Math.max(0.0, Math.min(12.0, v));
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

// 実戦4人戦（v6.1）から「残り2人になった瞬間の盤面」を収集
function harvestEndgameStates(baseWeights, count, startSeed) {
  const p6 = PolicyV6.createPolicy(baseWeights, 0.0);
  const states = [];
  let g = 0;
  while (states.length < count && g < count * 4) {
    const seed = (startSeed + (g++) * 2654435761) >>> 0;
    const res = Sim.runGame([p6, p6, p6, p6], { maxRounds: 80, stopAtAliveCount: 2, rng: Sim.createRng(seed) });
    if (!res.finalState || res.winnerIndex !== null) continue;
    const alivePair = [];
    for (let i = 0; i < 4; i++) if (res.finalState.players[i].alive) alivePair.push(i);
    if (alivePair.length !== 2) continue;
    states.push({
      state: res.finalState,
      alivePair,
      seed: (seed ^ 0x9e3779b9) >>> 0
    });
  }
  return states;
}

async function evalDuelParallel(pool, baseWeights, candCfg, oppCfg, items, fastMode) {
  const chunks = Math.min(WORKERS, Math.max(1, Math.floor(items.length / 8)));
  const tasks = [];
  for (let c = 0; c < chunks; c++) {
    const s = Math.floor((c * items.length) / chunks);
    const e = Math.floor(((c + 1) * items.length) / chunks);
    if (s >= e) continue;
    tasks.push(pool.runTask({
      type: 'duel_pairs',
      baseWeights,
      candCfg,
      oppCfg,
      items: items.slice(s, e),
      fastMode
    }));
  }
  const parts = await Promise.all(tasks);
  let wins = 0, draws = 0, games = 0, fitSum = 0, roundsSum = 0;
  for (const p of parts) {
    wins += p.wins; draws += p.draws; games += p.games; fitSum += p.fitSum; roundsSum += p.roundsSum;
  }
  return {
    winRate: (wins + draws * 0.5) / games,
    pureWinRate: wins / games,
    draws,
    fitness: fitSum / games,
    avgDur: roundsSum / games,
    games
  };
}

async function evalFull4pParallel(pool, baseWeights, candCfg, total, baseSeed) {
  const seeds = Array.from({ length: total }, (_, i) => (baseSeed + i * 2654435761) >>> 0);
  const chunks = Math.min(WORKERS, Math.max(1, Math.floor(total / 6)));
  const tasks = [];
  for (let c = 0; c < chunks; c++) {
    const s = Math.floor((c * total) / chunks);
    const e = Math.floor(((c + 1) * total) / chunks);
    if (s >= e) continue;
    tasks.push(pool.runTask({ type: 'full4p_2v2', baseWeights, candCfg, oppCfg: null, items: seeds.slice(s, e), fastMode: false }));
  }
  const parts = await Promise.all(tasks);
  let wins = 0, draws = 0, games = 0, roundsSum = 0;
  for (const p of parts) { wins += p.wins; draws += p.draws; games += p.games; roundsSum += p.roundsSum; }
  return { winRate: wins / games, draws, avgRounds: roundsSum / games, games };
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
  console.log('=== 素材サバイバル CPU v7.1 タイマン追跡パラメータ専用学習 ===');
  console.log(`設定: gens=${GENERATIONS}, pairs=${POP_PAIRS} (pop=${POP_PAIRS * 2}), train=${TRAIN_STATES}局面(${TRAIN_STATES * 2}試合), val=${VAL_STATES}局面, test=${TEST_STATES}局面, workers=${WORKERS}`);

  const baseWeights = JSON.parse(fs.readFileSync(path.join(__dirname, 'best_weights.json'), 'utf8'));

  // 1. 実戦残り2人盤面の自動収集
  const th0 = Date.now();
  const trainStates = harvestEndgameStates(baseWeights, TRAIN_STATES, 100001);
  const valStates   = harvestEndgameStates(baseWeights, VAL_STATES,   500001);
  const testStates  = harvestEndgameStates(baseWeights, TEST_STATES,  900001);
  console.log(`実戦タイマン盤面収集完了: 計 ${trainStates.length + valStates.length + testStates.length} 局面 (${((Date.now() - th0) / 1000).toFixed(1)}s)`);

  const pool = createWorkerPool(WORKERS);

  // 2. 初期 v7.1 vs v7.0 の検証（フル精度・先後入替240試合）
  const startCfg = { ...BASE_CFG };
  const initVal = await evalDuelParallel(pool, baseWeights, startCfg, null, valStates, false);
  console.log(`初期検証 (v7.1初期 vs v7.0, ${initVal.games}タイマン): スコア勝率 ${(initVal.winRate * 100).toFixed(2)}% (純勝率${(initVal.pureWinRate * 100).toFixed(1)}%, 分${initVal.draws}) | 平均決着 ${initVal.avgDur.toFixed(1)}R`);

  let meanCfg = { ...startCfg };
  let bestCfg = { ...startCfg };
  let bestValWR = initVal.winRate;

  const adamM = {}, adamV = {};
  for (const k of KEYS) { adamM[k] = 0; adamV[k] = 0; }
  const optRng = Sim.createRng(202611219);

  for (let gen = 1; gen <= GENERATIONS; gen++) {
    const gStart = Date.now();
    const sigma = INIT_SIGMA * Math.pow(0.95, gen - 1);

    // 各世代ごとにランダムシードだけ更新し、同世代の全候補で完全共通乱数（CRN）
    const genItems = trainStates.map((st, idx) => ({
      state: st.state,
      alivePair: st.alivePair,
      seed: (st.seed + gen * 1013904223 + idx * 17) >>> 0
    }));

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

    // 偶数世代は v7.0 相手、奇数世代(途中から)は bestCfg 自己対戦も混ぜて過学習防止
    const oppForGen = (gen >= 8 && gen % 3 === 0) ? bestCfg : null;

    const results = await Promise.all(
      candList.map(cfg => pool.runTask({
        type: 'duel_pairs',
        baseWeights,
        candCfg: cfg,
        oppCfg: oppForGen,
        items: genItems,
        fastMode: true
      }))
    );

    const fitnesses = results.map(r => r.fitSum / r.games);
    const winRates = results.map(r => (r.wins + r.draws * 0.5) / r.games);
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
      const valRes = await evalDuelParallel(pool, baseWeights, meanCfg, null, valStates, false);
      note = ` | 検証 vs v7.0:${(valRes.winRate * 100).toFixed(2)}% (決着${valRes.avgDur.toFixed(1)}R)`;
      if (valRes.winRate > bestValWR) {
        bestValWR = valRes.winRate;
        bestCfg = { ...meanCfg };
        note += ' ★BEST';
        fs.writeFileSync(path.join(__dirname, 'v7_1_search_config.json'), JSON.stringify(bestCfg, null, 2), 'utf8');
      }
    }

    console.log(
      `Gen ${String(gen).padStart(2, '0')}/${GENERATIONS} | ` +
      `対${oppForGen ? '自己BEST' : 'v7.0'} 平均${(avgWR * 100).toFixed(1)}% / 最高${(maxWR * 100).toFixed(1)}% | ` +
      `sigma=${sigma.toFixed(3)} | ${gSec}s${note}`
    );
  }

  // 3. 完全独立テスト（学習・検証とも完全分離したタイマン320試合 + フル4人戦2v2 120試合）
  console.log('\n=== 最終独立検証 ===');
  const [initTest, bestTest] = await Promise.all([
    evalDuelParallel(pool, baseWeights, startCfg, null, testStates, false),
    evalDuelParallel(pool, baseWeights, bestCfg, null, testStates, false)
  ]);
  console.log(`1) 独立タイマン (${testStates.length * 2}試合) v7.1初期 vs v7.0 : 勝率 ${(initTest.winRate * 100).toFixed(2)}% (決着${initTest.avgDur.toFixed(1)}R, 分${initTest.draws})`);
  console.log(`2) 独立タイマン (${testStates.length * 2}試合) v7.1学習 vs v7.0 : 勝率 ${(bestTest.winRate * 100).toFixed(2)}% (決着${bestTest.avgDur.toFixed(1)}R, 分${bestTest.draws})`);

  const full4p = await evalFull4pParallel(pool, baseWeights, bestCfg, FULL4P_GAMES, 9300001);
  console.log(`3) フル4人戦 2v2 (${full4p.games}試合) v7.1学習 2体 vs v7.0 2体: v7.1陣営勝率 ${(full4p.winRate * 100).toFixed(2)}% (基準50% | 平均${full4p.avgRounds.toFixed(1)}R | TO:${full4p.draws})`);

  // 4. 保存＆ブラウザAI再生成
  const cfgPath = path.join(__dirname, 'v7_1_search_config.json');
  const jsPath = path.join(__dirname, 'cpu_ai_v7_1_chase.js');
  fs.writeFileSync(cfgPath, JSON.stringify(bestCfg, null, 2), 'utf8');
  fs.writeFileSync(jsPath, PolicyV71.exportBrowserAI(baseWeights, bestCfg), 'utf8');
  console.log('\n最適化されたタイマン追跡パラメータ:');
  for (const k of KEYS) {
    console.log(`  ${k}: ${startCfg[k].toFixed(3)} -> ${bestCfg[k].toFixed(3)}`);
  }
  console.log(`\n保存完了:\n - ${cfgPath}\n - ${jsPath}`);

  await pool.terminate();
}

main().catch(err => { console.error(err); process.exit(1); });

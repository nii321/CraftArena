/* 素材サバイバル CPU v8.0 ベンチマーク・アブレーション・ブラウザ版出力スクリプト
 *
 * 使い方:
 *   node bench_v8.js --games=200
 *   node bench_v8.js --games=400 --ablation
 *   node bench_v8.js --export-only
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
const PolicyV8 = require('./cpu_policy_v8.js');
const VN = require('./value_net_v8.js');

if (!isMainThread) {
  let cache = null;

  function ensureCache(baseWeights, v7Cfg, v71Cfg, v8NetB64) {
    if (cache) return cache;
    const net = VN.unpackNetFloat32(v8NetB64);
    cache = {
      baseWeights,
      net,
      v6: PolicyV6.createPolicy(baseWeights, 0.0),
      v7: PolicyV7.createPolicy(baseWeights, { ...v7Cfg, timeBudgetMs: 0 }, 0.0),
      v71: PolicyV71.createPolicy(baseWeights, { ...v71Cfg, timeBudgetMs: 0 }, 0.0)
    };
    return cache;
  }

  parentPort.on('message', (msg) => {
    const { taskId, baseWeights, v7Cfg, v71Cfg, v8NetB64, v8Cfg, v8AltCfg, mode, seeds } = msg;
    const c = ensureCache(baseWeights, v7Cfg, v71Cfg, v8NetB64);
    const v8 = PolicyV8.createPolicy(baseWeights, c.net, { ...v8Cfg, timeBudgetMs: 0 }, 0.0);
    const v8Alt = v8AltCfg ? PolicyV8.createPolicy(baseWeights, c.net, { ...v8AltCfg, timeBudgetMs: 0 }, 0.0) : null;

    let wins = 0, kills = 0, roundsSum = 0, timeouts = 0;
    const seatWins = [0, 0, 0, 0]; // 4-way mixed 用: [v8, v71, v7, v6]
    let v8TurnTimeMs = 0, v8Turns = 0;

    // 時間計測用ラッパー
    const timedV8 = {
      ...v8,
      choosePlan(state, pi, roll, vp, rng) {
        const t0 = Date.now();
        const r = v8.choosePlan(state, pi, roll, vp, rng);
        v8TurnTimeMs += (Date.now() - t0);
        v8Turns++;
        return r;
      }
    };

    for (let i = 0; i < seeds.length; i++) {
      const rng = Sim.createRng(seeds[i]);
      const seat = i % 4;
      let policies;

      if (mode === 'v8_1v3_v7') {
        policies = [c.v7, c.v7, c.v7, c.v7];
        policies[seat] = timedV8;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) wins++;
        kills += res.eliminations[seat];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'v8_2v2_v7') {
        const mate = (seat + 2) % 4;
        policies = [c.v7, c.v7, c.v7, c.v7];
        policies[seat] = timedV8;
        policies[mate] = timedV8;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat || res.winnerIndex === mate) wins++;
        kills += res.eliminations[seat] + res.eliminations[mate];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'v8_3v1_v7') {
        policies = [timedV8, timedV8, timedV8, timedV8];
        policies[seat] = c.v7; // seat が v7
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex !== null && res.winnerIndex !== seat) wins++;
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'v8_1v3_v6') {
        policies = [c.v6, c.v6, c.v6, c.v6];
        policies[seat] = timedV8;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) wins++;
        kills += res.eliminations[seat];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'v8_1v3_v8alt') {
        policies = [v8Alt, v8Alt, v8Alt, v8Alt];
        policies[seat] = timedV8;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) wins++;
        kills += res.eliminations[seat];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'mixed_4way') {
        // 席順をローテーションして v8, v7.1, v7.0, v6.1 を公平に対戦
        const lineup = [timedV8, c.v71, c.v7, c.v6];
        policies = [0, 1, 2, 3].map(pos => lineup[(pos + seat) % 4]);
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex !== null) {
          const who = (res.winnerIndex + seat) % 4;
          seatWins[who]++;
          if (who === 0) wins++;
        }
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      }
    }

    parentPort.postMessage({
      taskId, wins, kills, roundsSum, timeouts, games: seeds.length,
      seatWins, v8TurnTimeMs, v8Turns
    });
  });
  return;
}

function getArg(name, def) {
  const prefix = `--${name}=`;
  const hit = process.argv.find(a => a.startsWith(prefix));
  return hit ? Number(hit.slice(prefix.length)) : def;
}

const GAMES = getArg('games', 200);
const WORKERS = getArg('workers', Math.min(14, Math.max(1, os.cpus().length - 2)));
const RUN_ABLATION = process.argv.includes('--ablation');
const EXPORT_ONLY = process.argv.includes('--export-only');

function makeSeeds(baseSeed, count) {
  const arr = new Array(count);
  for (let i = 0; i < count; i++) arr[i] = (baseSeed + i * 2654435761) >>> 0;
  return arr;
}

function createPool(count) {
  const workers = [], idle = [], queue = [], pending = new Map();
  let nextId = 1;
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
    run(payload) {
      const taskId = nextId++;
      return new Promise((resolve, reject) => { queue.push({ msg: { taskId, ...payload }, resolve, reject }); dispatch(); });
    },
    terminate() { return Promise.all(workers.map(w => w.terminate())); }
  };
}

async function runMatch(pool, common, mode, seeds, v8Cfg, v8AltCfg = null) {
  const chunks = Math.min(WORKERS, Math.max(1, Math.floor(seeds.length / 4)));
  const tasks = [];
  for (let c = 0; c < chunks; c++) {
    const start = Math.floor((c * seeds.length) / chunks);
    const end = Math.floor(((c + 1) * seeds.length) / chunks);
    if (start >= end) continue;
    tasks.push(pool.run({ ...common, mode, seeds: seeds.slice(start, end), v8Cfg, v8AltCfg }));
  }
  const parts = await Promise.all(tasks);
  let wins = 0, kills = 0, roundsSum = 0, timeouts = 0, games = 0, tMs = 0, turns = 0;
  const seatWins = [0, 0, 0, 0];
  for (const p of parts) {
    wins += p.wins; kills += p.kills; roundsSum += p.roundsSum;
    timeouts += p.timeouts; games += p.games;
    tMs += p.v8TurnTimeMs; turns += p.v8Turns;
    for (let k = 0; k < 4; k++) seatWins[k] += p.seatWins[k];
  }
  const wr = wins / games;
  const ci95 = 1.96 * Math.sqrt(wr * (1 - wr) / games);
  return {
    wins, games, winRate: wr, ci95,
    avgKills: kills / games, avgRounds: roundsSum / games,
    timeouts, seatWins,
    msPerTurn: turns > 0 ? tMs / turns : 0
  };
}

function fmt(r, basePct) {
  return `勝率 ${(r.winRate * 100).toFixed(2)}% ± ${(r.ci95 * 100).toFixed(2)}% (${r.wins}/${r.games}, 基準${basePct}%) | 平均${r.avgRounds.toFixed(1)}R | TO:${r.timeouts} | ${r.msPerTurn.toFixed(1)}ms/手`;
}

async function main() {
  const baseWeights = JSON.parse(fs.readFileSync(path.join(__dirname, 'best_weights.json'), 'utf8'));
  const v7Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v7_search_config.json'), 'utf8'));
  const v71Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v7_1_search_config.json'), 'utf8'));
  const netPath = path.join(__dirname, 'v8_valuenet.json');
  const net = VN.loadNetJson(netPath);

  const cfgPath = path.join(__dirname, 'v8_search_config.json');
  const v8Cfg = fs.existsSync(cfgPath)
    ? { ...PolicyV8.DEFAULT_SEARCH_CONFIG, ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')) }
    : { ...PolicyV8.DEFAULT_SEARCH_CONFIG };

  if (EXPORT_ONLY) {
    const outJs = path.join(__dirname, 'cpu_ai_v8_valuenet.js');
    fs.writeFileSync(cfgPath, JSON.stringify(v8Cfg, null, 2), 'utf8');
    fs.writeFileSync(outJs, PolicyV8.exportBrowserAI(baseWeights, net, v8Cfg), 'utf8');
    console.log(`出力完了:\n - ${cfgPath}\n - ${outJs}`);
    return;
  }

  const common = {
    baseWeights,
    v7Cfg,
    v71Cfg,
    v8NetB64: VN.packNetFloat32(net)
  };
  const pool = createPool(WORKERS);
  const t0 = Date.now();

  console.log(`=== 素材サバイバル CPU v8.0 ベンチマーク (${GAMES}試合/条件, workers=${WORKERS}) ===`);

  const r1v3 = await runMatch(pool, common, 'v8_1v3_v7', makeSeeds(51000001, GAMES), v8Cfg);
  console.log(`1) v8.0 (1体) vs v7.0 (3体): ${fmt(r1v3, '25.0')}`);

  const r2v2 = await runMatch(pool, common, 'v8_2v2_v7', makeSeeds(52000001, GAMES), v8Cfg);
  console.log(`2) v8.0 (2体) vs v7.0 (2体): ${fmt(r2v2, '50.0')}`);

  const r3v1 = await runMatch(pool, common, 'v8_3v1_v7', makeSeeds(53000001, GAMES), v8Cfg);
  console.log(`3) v8.0 (3体) vs v7.0 (1体): ${fmt(r3v1, '75.0')}`);

  const rMixed = await runMatch(pool, common, 'mixed_4way', makeSeeds(54000001, GAMES), v8Cfg);
  const sw = rMixed.seatWins;
  console.log(
    `4) 4バージョン混戦 (${GAMES}試合): ` +
    `v8.0=${(sw[0] / GAMES * 100).toFixed(1)}% | v7.1=${(sw[1] / GAMES * 100).toFixed(1)}% | ` +
    `v7.0=${(sw[2] / GAMES * 100).toFixed(1)}% | v6.1=${(sw[3] / GAMES * 100).toFixed(1)}% (TO:${rMixed.timeouts})`
  );

  const rVs6 = await runMatch(pool, common, 'v8_1v3_v6', makeSeeds(55000001, GAMES), v8Cfg);
  console.log(`5) v8.0 (1体) vs v6.1 (3体): ${fmt(rVs6, '25.0')}`);

  if (RUN_ABLATION) {
    console.log('\n--- アブレーション検証 ---');
    const uniformCfg = { ...v8Cfg, adaptiveRollout: 0, rolloutTopK: 6, rolloutCount: 8 };
    const rUniVs7 = await runMatch(pool, common, 'v8_1v3_v7', makeSeeds(56000001, GAMES), uniformCfg);
    console.log(`A) v8.0-均等配分 (ValueNetのみ, 1体) vs v7.0 (3体): ${fmt(rUniVs7, '25.0')}`);

    const rUcbVsUni = await runMatch(pool, common, 'v8_1v3_v8alt', makeSeeds(57000001, GAMES), v8Cfg, uniformCfg);
    console.log(`B) v8.0-UCB適応配分 (1体) vs v8.0-均等配分 (3体):   ${fmt(rUcbVsUni, '25.0')}`);
  }

  console.log(`\n総所要時間: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  await pool.terminate();
}

main().catch(err => { console.error(err); process.exit(1); });

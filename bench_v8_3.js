/* 素材サバイバル CPU v8.3 ベンチマーク・アブレーション・ブラウザ版出力スクリプト
 *
 * 使い方:
 *   node bench_v8_3.js --games=200
 *   node bench_v8_3.js --ablation --games=200
 *   node bench_v8_3.js --export-only
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const Sim = require('./sim_engine.js');
const PolicyV8 = require('./cpu_policy_v8.js');
const PolicyV81 = require('./cpu_policy_v8_1.js');
const PolicyV82 = require('./cpu_policy_v8_2.js');
const PolicyV83 = require('./cpu_policy_v8_3.js');
const VN8 = require('./value_net_v8.js');
const VN81 = require('./value_net_v8_1.js');

if (!isMainThread) {
  let cache = null;

  function ensureCache(common) {
    if (cache) return cache;
    const net8 = VN8.unpackNetFloat32(common.v8NetB64);
    const net81 = VN81.unpackNetFloat32(common.v81NetB64);
    const net82 = VN81.unpackNetFloat32(common.v82NetB64);
    cache = {
      v8: PolicyV8.createPolicy(common.v81Weights, net8, { ...common.v8Cfg, timeBudgetMs: 0 }, 0.0),
      v81: PolicyV81.createPolicy(common.v81Weights, net81, { ...common.v81Cfg, timeBudgetMs: 0 }, {}, 0.0),
      v82: PolicyV82.createPolicy(common.v82Weights, net82, { ...common.v82Cfg, timeBudgetMs: 0 }, common.v82CrownParams, 0.0),
      net82,
      v82Weights: common.v82Weights,
      v82CrownParams: common.v82CrownParams
    };
    return cache;
  }

  parentPort.on('message', (msg) => {
    const { taskId, common, v83Cfg, mode, seeds } = msg;
    const c = ensureCache(common);
    const v83 = PolicyV83.createPolicy(c.v82Weights, c.net82, { ...v83Cfg, timeBudgetMs: 0 }, c.v82CrownParams, 0.0);

    let wins = 0, kills = 0, roundsSum = 0, timeouts = 0;
    const seatWins = [0, 0, 0, 0];
    let turnTimeMs = 0, turns = 0;

    const timedV83 = {
      ...v83,
      choosePlan(state, pi, roll, vp, rng) {
        const t0 = Date.now();
        const r = v83.choosePlan(state, pi, roll, vp, rng);
        turnTimeMs += (Date.now() - t0);
        turns++;
        return r;
      }
    };

    for (let i = 0; i < seeds.length; i++) {
      const rng = Sim.createRng(seeds[i]);
      const seat = i % 4;
      let policies;

      if (mode === 'v83_1v3_v82') {
        policies = [c.v82, c.v82, c.v82, c.v82];
        policies[seat] = timedV83;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) wins++;
        kills += res.eliminations[seat];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'v83_2v2_v82') {
        const mate = (seat + 2) % 4;
        policies = [c.v82, c.v82, c.v82, c.v82];
        policies[seat] = timedV83; policies[mate] = timedV83;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat || res.winnerIndex === mate) wins++;
        kills += res.eliminations[seat] + res.eliminations[mate];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'v83_1v3_v81') {
        policies = [c.v81, c.v81, c.v81, c.v81];
        policies[seat] = timedV83;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) wins++;
        kills += res.eliminations[seat];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'mixed_4way') {
        const lineup = [timedV83, c.v82, c.v81, c.v8];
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

    parentPort.postMessage({ taskId, wins, kills, roundsSum, timeouts, games: seeds.length, seatWins, turnTimeMs, turns });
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
const EXPORT_ONLY = process.argv.includes('--export-only');
const ABLATION = process.argv.includes('--ablation');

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
      const e = pending.get(res.taskId); if (!e) return;
      pending.delete(res.taskId); idle.push(e.worker); e.resolve(res); dispatch();
    });
    w.on('error', (err) => { for (const [tid, e] of pending.entries()) if (e.worker === w) { pending.delete(tid); e.reject(err); } });
    workers.push(w); idle.push(w);
  }
  return {
    run(payload) { const taskId = nextId++; return new Promise((resolve, reject) => { queue.push({ msg: { taskId, ...payload }, resolve, reject }); dispatch(); }); },
    terminate() { return Promise.all(workers.map(w => w.terminate())); }
  };
}

async function runMatch(pool, common, v83Cfg, mode, seeds) {
  const chunks = Math.min(WORKERS, Math.max(1, Math.floor(seeds.length / 4)));
  const tasks = [];
  for (let c = 0; c < chunks; c++) {
    const start = Math.floor((c * seeds.length) / chunks), end = Math.floor(((c + 1) * seeds.length) / chunks);
    if (start >= end) continue;
    tasks.push(pool.run({ common, v83Cfg, mode, seeds: seeds.slice(start, end) }));
  }
  const parts = await Promise.all(tasks);
  let wins = 0, kills = 0, roundsSum = 0, timeouts = 0, games = 0, tMs = 0, turns = 0;
  const seatWins = [0, 0, 0, 0];
  for (const p of parts) {
    wins += p.wins; kills += p.kills; roundsSum += p.roundsSum; timeouts += p.timeouts; games += p.games;
    tMs += p.turnTimeMs; turns += p.turns;
    for (let k = 0; k < 4; k++) seatWins[k] += p.seatWins[k];
  }
  const wr = wins / games;
  return { wins, games, winRate: wr, ci95: 1.96 * Math.sqrt(wr * (1 - wr) / games), avgRounds: roundsSum / games, timeouts, seatWins, msPerTurn: turns > 0 ? tMs / turns : 0 };
}

function fmt(r, basePct) {
  return `勝率 ${(r.winRate * 100).toFixed(2)}% ± ${(r.ci95 * 100).toFixed(2)}% (${r.wins}/${r.games}, 基準${basePct}%) | 平均${r.avgRounds.toFixed(1)}R | TO:${r.timeouts} | ${r.msPerTurn.toFixed(1)}ms/手`;
}

async function main() {
  const v81Weights = JSON.parse(fs.readFileSync(path.join(__dirname, 'best_weights.json'), 'utf8'));
  const v8Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_search_config.json'), 'utf8'));
  const v81Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_1_search_config.json'), 'utf8'));
  const v82Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_2_search_config.json'), 'utf8'));
  const v82Pack = PolicyV82.loadV82Weights();
  const net8 = VN8.loadNetJson(path.join(__dirname, 'v8_valuenet.json'));
  const net81 = VN81.loadNetJson(path.join(__dirname, 'v8_1_valuenet.json'));
  const net82 = VN81.loadNetJson(path.join(__dirname, 'v8_2_valuenet.json'));

  const cfgPath = path.join(__dirname, 'v8_3_search_config.json');
  const v83Cfg = fs.existsSync(cfgPath)
    ? { ...PolicyV83.DEFAULT_SEARCH_CONFIG, ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')) }
    : { ...PolicyV83.DEFAULT_SEARCH_CONFIG };

  if (EXPORT_ONLY) {
    const outJs = path.join(__dirname, 'cpu_ai_v8_3_step1.js');
    fs.writeFileSync(cfgPath, JSON.stringify(v83Cfg, null, 2), 'utf8');
    fs.writeFileSync(outJs, PolicyV83.exportBrowserAI(v82Pack.weights, v82Pack.crownParams, net82, v83Cfg), 'utf8');
    console.log(`出力完了:\n - ${cfgPath}\n - ${outJs}`);
    return;
  }

  const common = {
    v81Weights, v8Cfg, v81Cfg, v82Cfg,
    v8NetB64: VN8.packNetFloat32(net8),
    v81NetB64: VN81.packNetFloat32(net81),
    v82Weights: v82Pack.weights,
    v82CrownParams: v82Pack.crownParams,
    v82NetB64: VN81.packNetFloat32(net82)
  };
  const pool = createPool(WORKERS);
  const t0 = Date.now();

  if (ABLATION) {
    console.log(`=== CPU v8.3 Step 1 アブレーション比較 (${GAMES}試合/条件, vs v8.2 1v3 & 2v2, workers=${WORKERS}) ===`);
    const s1 = makeSeeds(83100001, GAMES);
    const s2 = makeSeeds(83200001, GAMES);
    const cases = [
      { name: 'A) VN王冠/破棄+ハンマー修正のみ (複線なし, B=72)', cfg: { ...v83Cfg, enableVariants: 0, rolloutBudget: 72 } },
      { name: 'B) 複線のみ (VN王冠/破棄なし, B=84)', cfg: { ...v83Cfg, useVnCrownChoice: 0, useVnDiscard: 0, rolloutBudget: 84 } },
      { name: 'C) フル Step 1 (B=84, margin=5.5)', cfg: { ...v83Cfg, rolloutBudget: 84, variantVnMargin: 5.5 } },
      { name: 'D) フル Step 1 (B=96, margin=7.5, vnCrownRoll=1)', cfg: { ...v83Cfg, rolloutBudget: 96, variantVnMargin: 7.5, useVnCrownInRollout: 1 } }
    ];
    for (const cs of cases) {
      const r1 = await runMatch(pool, common, cs.cfg, 'v83_1v3_v82', s1);
      const r2 = await runMatch(pool, common, cs.cfg, 'v83_2v2_v82', s2);
      console.log(`${cs.name}`);
      console.log(`   1v3 vs v8.2: ${fmt(r1, '25.0')}`);
      console.log(`   2v2 vs v8.2: ${fmt(r2, '50.0')}`);
    }
    console.log(`\n総所要時間: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    await pool.terminate();
    return;
  }

  console.log(`=== 素材サバイバル CPU v8.3 ベンチマーク (${GAMES}試合/条件, workers=${WORKERS}) ===`);

  const r1 = await runMatch(pool, common, v83Cfg, 'v83_1v3_v82', makeSeeds(83300001, GAMES));
  console.log(`1) v8.3 (1体) vs v8.2 (3体): ${fmt(r1, '25.0')}`);

  const r2 = await runMatch(pool, common, v83Cfg, 'v83_2v2_v82', makeSeeds(83400001, GAMES));
  console.log(`2) v8.3 (2体) vs v8.2 (2体): ${fmt(r2, '50.0')}`);

  const r3 = await runMatch(pool, common, v83Cfg, 'v83_1v3_v81', makeSeeds(83500001, GAMES));
  console.log(`3) v8.3 (1体) vs v8.1 (3体): ${fmt(r3, '25.0')}`);

  const rMix = await runMatch(pool, common, v83Cfg, 'mixed_4way', makeSeeds(83600001, GAMES));
  const sw = rMix.seatWins;
  console.log(
    `4) 4バージョン混戦 (${GAMES}試合): ` +
    `v8.3=${(sw[0] / GAMES * 100).toFixed(1)}% | v8.2=${(sw[1] / GAMES * 100).toFixed(1)}% | ` +
    `v8.1=${(sw[2] / GAMES * 100).toFixed(1)}% | v8.0=${(sw[3] / GAMES * 100).toFixed(1)}% (TO:${rMix.timeouts})`
  );

  console.log(`\n総所要時間: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  await pool.terminate();
}

main().catch(err => { console.error(err); process.exit(1); });

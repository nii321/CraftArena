/* 素材サバイバル CPU v8.4 ベンチマーク・タイマンペア検証・ブラウザ版出力スクリプト
 *
 * 使い方:
 *   node bench_v8_4.js --games=200
 *   node bench_v8_4.js --duel-only --games=200
 *   node bench_v8_4.js --export-only
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const Sim = require('./sim_engine.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');
const PolicyV81 = require('./cpu_policy_v8_1.js');
const PolicyV82 = require('./cpu_policy_v8_2.js');
const PolicyV83 = require('./cpu_policy_v8_3.js');
const PolicyV84 = require('./cpu_policy_v8_4.js');
const VN81 = require('./value_net_v8_1.js');

if (!isMainThread) {
  let cache = null;

  function ensureCache(common) {
    if (cache) return cache;
    const net81 = VN81.unpackNetFloat32(common.v81NetB64);
    const net82 = VN81.unpackNetFloat32(common.v82NetB64);
    cache = {
      fastBase: BaseV81.createPolicy(common.v82Weights, common.v82CrownParams, 0.25),
      v81: PolicyV81.createPolicy(common.v81Weights, net81, { ...common.v81Cfg, timeBudgetMs: 0 }, {}, 0.0),
      v82: PolicyV82.createPolicy(common.v82Weights, net82, { ...common.v82Cfg, timeBudgetMs: 0 }, common.v82CrownParams, 0.0),
      v83: PolicyV83.createPolicy(common.v82Weights, net82, { ...common.v83Cfg, timeBudgetMs: 0 }, common.v82CrownParams, 0.0),
      net82,
      v82Weights: common.v82Weights,
      v82CrownParams: common.v82CrownParams
    };
    return cache;
  }

  parentPort.on('message', (msg) => {
    const { taskId, common, v84Cfg, mode, seeds } = msg;
    const c = ensureCache(common);
    const v84 = PolicyV84.createPolicy(c.v82Weights, c.net82, { ...v84Cfg, timeBudgetMs: 0 }, c.v82CrownParams, 0.0);

    let wins = 0, kills = 0, roundsSum = 0, timeouts = 0, games = 0;
    const seatWins = [0, 0, 0, 0];
    let turnTimeMs = 0, turns = 0;
    let oppTimeMs = 0, oppTurns = 0;

    const timedV84 = {
      ...v84,
      choosePlan(state, pi, roll, vp, rng) {
        const t0 = Date.now();
        const r = v84.choosePlan(state, pi, roll, vp, rng);
        turnTimeMs += (Date.now() - t0);
        turns++;
        return r;
      }
    };
    const timedV83 = {
      ...c.v83,
      choosePlan(state, pi, roll, vp, rng) {
        const t0 = Date.now();
        const r = c.v83.choosePlan(state, pi, roll, vp, rng);
        oppTimeMs += (Date.now() - t0);
        oppTurns++;
        return r;
      }
    };

    if (mode === 'duel_pair_v83') {
      // 各シードで実戦の残り2人局面を生成し、席を入れ替えた2試合（計2*seeds.length試合）を実行
      for (let i = 0; i < seeds.length; i++) {
        const genRng = Sim.createRng(seeds[i]);
        const pre = Sim.runGame([c.fastBase, c.fastBase, c.fastBase, c.fastBase], {
          maxRounds: 80, rng: genRng, verifyPath: false, stopAtAliveCount: 2
        });
        if (!pre.finalState) continue;
        const alive = [];
        for (let p = 0; p < 4; p++) if (pre.finalState.players[p].alive) alive.push(p);
        if (alive.length !== 2) continue;

        for (let swap = 0; swap < 2; swap++) {
          const pA = alive[swap], pB = alive[1 - swap];
          const policies = [c.fastBase, c.fastBase, c.fastBase, c.fastBase];
          policies[pA] = timedV84;
          policies[pB] = timedV83;
          const res = Sim.runGame(policies, {
            initialState: pre.finalState, maxRounds: 140,
            rng: Sim.createRng((seeds[i] ^ 0x5bd1e995) + swap * 997), verifyPath: false
          });
          games++;
          if (res.winnerIndex === pA) wins++;
          roundsSum += (res.rounds - pre.finalState.round);
          if (res.timedOut) timeouts++;
        }
      }
      parentPort.postMessage({ taskId, wins, kills, roundsSum, timeouts, games, seatWins, turnTimeMs, turns, oppTimeMs, oppTurns });
      return;
    }

    for (let i = 0; i < seeds.length; i++) {
      const rng = Sim.createRng(seeds[i]);
      const seat = i % 4;
      let policies;
      games++;

      if (mode === 'v84_1v3_v83') {
        policies = [timedV83, timedV83, timedV83, timedV83];
        policies[seat] = timedV84;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) wins++;
        kills += res.eliminations[seat];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'v84_2v2_v83') {
        const mate = (seat + 2) % 4;
        policies = [timedV83, timedV83, timedV83, timedV83];
        policies[seat] = timedV84; policies[mate] = timedV84;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat || res.winnerIndex === mate) wins++;
        kills += res.eliminations[seat] + res.eliminations[mate];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'v84_1v3_v82') {
        policies = [c.v82, c.v82, c.v82, c.v82];
        policies[seat] = timedV84;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) wins++;
        kills += res.eliminations[seat];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'mixed_4way') {
        const lineup = [timedV84, c.v83, c.v82, c.v81];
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

    parentPort.postMessage({ taskId, wins, kills, roundsSum, timeouts, games, seatWins, turnTimeMs, turns, oppTimeMs, oppTurns });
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
const DUEL_ONLY = process.argv.includes('--duel-only');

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

async function runMatch(pool, common, v84Cfg, mode, seeds) {
  const chunks = Math.min(WORKERS, Math.max(1, Math.floor(seeds.length / 4)));
  const tasks = [];
  for (let c = 0; c < chunks; c++) {
    const start = Math.floor((c * seeds.length) / chunks), end = Math.floor(((c + 1) * seeds.length) / chunks);
    if (start >= end) continue;
    tasks.push(pool.run({ common, v84Cfg, mode, seeds: seeds.slice(start, end) }));
  }
  const parts = await Promise.all(tasks);
  let wins = 0, kills = 0, roundsSum = 0, timeouts = 0, games = 0, tMs = 0, turns = 0, oMs = 0, oTurns = 0;
  const seatWins = [0, 0, 0, 0];
  for (const p of parts) {
    wins += p.wins; kills += p.kills; roundsSum += p.roundsSum; timeouts += p.timeouts; games += p.games;
    tMs += p.turnTimeMs; turns += p.turns; oMs += p.oppTimeMs; oTurns += p.oppTurns;
    for (let k = 0; k < 4; k++) seatWins[k] += p.seatWins[k];
  }
  const wr = games > 0 ? wins / games : 0;
  return {
    wins, games, winRate: wr, ci95: games > 0 ? 1.96 * Math.sqrt(wr * (1 - wr) / games) : 0,
    avgRounds: games > 0 ? roundsSum / games : 0, timeouts, seatWins,
    msPerTurn: turns > 0 ? tMs / turns : 0,
    oppMsPerTurn: oTurns > 0 ? oMs / oTurns : 0
  };
}

function fmt(r, basePct) {
  const opp = r.oppMsPerTurn > 0 ? ` (vs v8.3:${r.oppMsPerTurn.toFixed(1)}ms)` : '';
  return `勝率 ${(r.winRate * 100).toFixed(2)}% ± ${(r.ci95 * 100).toFixed(2)}% (${r.wins}/${r.games}, 基準${basePct}%) | 平均${r.avgRounds.toFixed(1)}R | TO:${r.timeouts} | v8.4:${r.msPerTurn.toFixed(1)}ms/手${opp}`;
}

async function main() {
  const v81Weights = JSON.parse(fs.readFileSync(path.join(__dirname, 'best_weights.json'), 'utf8'));
  const v81Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_1_search_config.json'), 'utf8'));
  const v82Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_2_search_config.json'), 'utf8'));
  const v83Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_3_search_config.json'), 'utf8'));
  const v82Pack = PolicyV82.loadV82Weights();
  const net81 = VN81.loadNetJson(path.join(__dirname, 'v8_1_valuenet.json'));
  const net82 = VN81.loadNetJson(path.join(__dirname, 'v8_2_valuenet.json'));

  const cfgPath = path.join(__dirname, 'v8_4_search_config.json');
  const v84Cfg = fs.existsSync(cfgPath)
    ? { ...PolicyV84.DEFAULT_SEARCH_CONFIG, ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')) }
    : { ...PolicyV84.DEFAULT_SEARCH_CONFIG };

  if (EXPORT_ONLY) {
    const outJs = path.join(__dirname, 'cpu_ai_v8_4_step2.js');
    fs.writeFileSync(cfgPath, JSON.stringify(v84Cfg, null, 2), 'utf8');
    fs.writeFileSync(outJs, PolicyV84.exportBrowserAI(v82Pack.weights, v82Pack.crownParams, net82, v84Cfg), 'utf8');
    console.log(`出力完了:\n - ${cfgPath}\n - ${outJs}`);
    return;
  }

  const common = {
    v81Weights, v81Cfg, v82Cfg, v83Cfg,
    v81NetB64: VN81.packNetFloat32(net81),
    v82Weights: v82Pack.weights,
    v82CrownParams: v82Pack.crownParams,
    v82NetB64: VN81.packNetFloat32(net82)
  };
  const pool = createPool(WORKERS);
  const t0 = Date.now();

  if (DUEL_ONLY) {
    console.log(`=== CPU v8.4 タイマンペア直接対決 (v8.4 真Min-Max vs v8.3 従来Expectimax, ${GAMES}局面×2=${GAMES * 2}試合, workers=${WORKERS}) ===`);
    const rd = await runMatch(pool, common, v84Cfg, 'duel_pair_v83', makeSeeds(84100001, GAMES));
    console.log(`Duel pair vs v8.3: ${fmt(rd, '50.0')}`);
    console.log(`総所要時間: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    await pool.terminate();
    return;
  }

  console.log(`=== 素材サバイバル CPU v8.4 ベンチマーク (${GAMES}試合/条件, workers=${WORKERS}) ===`);

  const rd = await runMatch(pool, common, v84Cfg, 'duel_pair_v83', makeSeeds(84100001, Math.floor(GAMES / 2)));
  console.log(`0) タイマン直接対決 (v8.4 vs v8.3 ペア): ${fmt(rd, '50.0')}`);

  const r1 = await runMatch(pool, common, v84Cfg, 'v84_1v3_v83', makeSeeds(84200001, GAMES));
  console.log(`1) v8.4 (1体) vs v8.3 (3体): ${fmt(r1, '25.0')}`);

  const r2 = await runMatch(pool, common, v84Cfg, 'v84_2v2_v83', makeSeeds(84300001, GAMES));
  console.log(`2) v8.4 (2体) vs v8.3 (2体): ${fmt(r2, '50.0')}`);

  const r3 = await runMatch(pool, common, v84Cfg, 'v84_1v3_v82', makeSeeds(84400001, GAMES));
  console.log(`3) v8.4 (1体) vs v8.2 (3体): ${fmt(r3, '25.0')}`);

  const rMix = await runMatch(pool, common, v84Cfg, 'mixed_4way', makeSeeds(84500001, GAMES));
  const sw = rMix.seatWins;
  console.log(
    `4) 4バージョン混戦 (${GAMES}試合): ` +
    `v8.4=${(sw[0] / GAMES * 100).toFixed(1)}% | v8.3=${(sw[1] / GAMES * 100).toFixed(1)}% | ` +
    `v8.2=${(sw[2] / GAMES * 100).toFixed(1)}% | v8.1=${(sw[3] / GAMES * 100).toFixed(1)}% (TO:${rMix.timeouts})`
  );

  console.log(`\n総所要時間: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  await pool.terminate();
}

main().catch(err => { console.error(err); process.exit(1); });

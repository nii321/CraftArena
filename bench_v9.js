/* 素材サバイバル CPU v9.0 ベンチマーク・アブレーション・タイマンペア検証・ブラウザ版出力スクリプト
 *
 * 使い方:
 *   node bench_v9.js --games=200                        # フル検証 (v9.0 vs v8.4/v8.3/v8.2)
 *   node bench_v9.js --duel-only --games=200            # タイマン直接対決 (200局面×2=400試合)
 *   node bench_v9.js --ablate --games=120               # コンポーネント別アブレーション対 v8.4
 *   node bench_v9.js --net=v9_valuenet_g1.json --games=120 --mode=mcts --sims=380
 *   node bench_v9.js --export-only                      # v9_search_config.json & cpu_ai_v9.js 出力
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const Sim = require('./sim_engine.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');
const PolicyV82 = require('./cpu_policy_v8_2.js');
const PolicyV83 = require('./cpu_policy_v8_3.js');
const PolicyV84 = require('./cpu_policy_v8_4.js');
const PolicyV9 = require('./cpu_policy_v9.js');
const VN81 = require('./value_net_v8_1.js');
const VN9 = require('./value_net_v9.js');

if (!isMainThread) {
  let cache = null;

  function ensureCache(common) {
    if (cache) return cache;
    const net82 = VN81.unpackNetFloat32(common.v82NetB64);
    const net9 = common.v9Packed ? VN9.unpackBundleInt16(common.v9Packed) : null;
    cache = {
      fastBase: BaseV81.createPolicy(common.v82Weights, common.v82CrownParams, 0.25),
      v82: PolicyV82.createPolicy(common.v82Weights, net82, { ...common.v82Cfg, timeBudgetMs: 0 }, common.v82CrownParams, 0.0),
      v83: PolicyV83.createPolicy(common.v82Weights, net82, { ...common.v83Cfg, timeBudgetMs: 0 }, common.v82CrownParams, 0.0),
      v84: PolicyV84.createPolicy(common.v82Weights, net82, { ...common.v84Cfg, timeBudgetMs: 0 }, common.v82CrownParams, 0.0),
      net82,
      net9,
      v82Weights: common.v82Weights,
      v82CrownParams: common.v82CrownParams
    };
    return cache;
  }

  parentPort.on('message', (msg) => {
    const { taskId, common, v9Cfg, useNet82ForV9, mode, seeds } = msg;
    const c = ensureCache(common);
    const netForV9 = useNet82ForV9 ? c.net82 : c.net9;
    const v9 = PolicyV9.createPolicy(c.v82Weights, netForV9, { ...v9Cfg, timeBudgetMs: 0 }, c.v82CrownParams, 0.0);

    let wins = 0, kills = 0, roundsSum = 0, timeouts = 0, games = 0;
    const seatWins = [0, 0, 0, 0];
    let turnTimeMs = 0, turns = 0, duelMs = 0, duelTurns = 0, multiMs = 0, multiTurns = 0;
    let oppTimeMs = 0, oppTurns = 0;

    const timedV9 = {
      ...v9,
      choosePlan(state, pi, roll, vp, rng) {
        let ac = 0; for (let i = 0; i < 4; i++) if (state.players[i].alive) ac++;
        const t0 = performance.now();
        const r = v9.choosePlan(state, pi, roll, vp, rng);
        const dt = performance.now() - t0;
        turnTimeMs += dt; turns++;
        if (ac === 2) { duelMs += dt; duelTurns++; } else { multiMs += dt; multiTurns++; }
        return r;
      }
    };
    const timedV84 = {
      ...c.v84,
      choosePlan(state, pi, roll, vp, rng) {
        const t0 = performance.now();
        const r = c.v84.choosePlan(state, pi, roll, vp, rng);
        oppTimeMs += (performance.now() - t0); oppTurns++;
        return r;
      }
    };

    if (mode === 'duel_pair_v84') {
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
          policies[pA] = timedV9;
          policies[pB] = timedV84;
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
      parentPort.postMessage({ taskId, wins, kills, roundsSum, timeouts, games, seatWins, turnTimeMs, turns, duelMs, duelTurns, multiMs, multiTurns, oppTimeMs, oppTurns });
      return;
    }

    for (let i = 0; i < seeds.length; i++) {
      const rng = Sim.createRng(seeds[i]);
      const seat = i % 4;
      let policies;
      games++;

      if (mode === 'v9_1v3_v84') {
        policies = [timedV84, timedV84, timedV84, timedV84];
        policies[seat] = timedV9;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) wins++;
        kills += res.eliminations[seat];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'v9_2v2_v84') {
        const mate = (seat + 2) % 4;
        policies = [timedV84, timedV84, timedV84, timedV84];
        policies[seat] = timedV9; policies[mate] = timedV9;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat || res.winnerIndex === mate) wins++;
        kills += res.eliminations[seat] + res.eliminations[mate];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'v9_1v3_v83') {
        policies = [c.v83, c.v83, c.v83, c.v83];
        policies[seat] = timedV9;
        const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
        if (res.winnerIndex === seat) wins++;
        kills += res.eliminations[seat];
        roundsSum += res.rounds;
        if (res.timedOut) timeouts++;
      } else if (mode === 'mixed_4way') {
        const lineup = [timedV9, timedV84, c.v83, c.v82];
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

    parentPort.postMessage({ taskId, wins, kills, roundsSum, timeouts, games, seatWins, turnTimeMs, turns, duelMs, duelTurns, multiMs, multiTurns, oppTimeMs, oppTurns });
  });
  return;
}

function getArgNum(name, def) { const p = `--${name}=`; const h = process.argv.find(a => a.startsWith(p)); return h ? Number(h.slice(p.length)) : def; }
function getArgStr(name, def) { const p = `--${name}=`; const h = process.argv.find(a => a.startsWith(p)); return h ? h.slice(p.length) : def; }

const GAMES = getArgNum('games', 200);
const WORKERS = getArgNum('workers', Math.min(14, Math.max(1, os.cpus().length - 2)));
const EXPORT_ONLY = process.argv.includes('--export-only');
const DUEL_ONLY = process.argv.includes('--duel-only');
const ABLATE = process.argv.includes('--ablate');
const VS84_ONLY = process.argv.includes('--vs84-only');
const NET_PATH = getArgStr('net', 'v9_valuenet.json');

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
    w.on('message', (res) => { const e = pending.get(res.taskId); if (!e) return; pending.delete(res.taskId); idle.push(e.worker); e.resolve(res); dispatch(); });
    w.on('error', (err) => { for (const [tid, e] of pending.entries()) if (e.worker === w) { pending.delete(tid); e.reject(err); } });
    workers.push(w); idle.push(w);
  }
  return {
    run(payload) { const taskId = nextId++; return new Promise((resolve, reject) => { queue.push({ msg: { taskId, ...payload }, resolve, reject }); dispatch(); }); },
    terminate() { return Promise.all(workers.map(w => w.terminate())); }
  };
}

async function runMatch(pool, common, v9Cfg, mode, seeds, useNet82ForV9 = false) {
  const chunks = Math.min(WORKERS, Math.max(1, Math.floor(seeds.length / 4)));
  const tasks = [];
  for (let c = 0; c < chunks; c++) {
    const start = Math.floor((c * seeds.length) / chunks), end = Math.floor(((c + 1) * seeds.length) / chunks);
    if (start >= end) continue;
    tasks.push(pool.run({ common, v9Cfg, useNet82ForV9, mode, seeds: seeds.slice(start, end) }));
  }
  const parts = await Promise.all(tasks);
  let wins = 0, kills = 0, roundsSum = 0, timeouts = 0, games = 0, tMs = 0, turns = 0, dMs = 0, dT = 0, mMs = 0, mT = 0, oMs = 0, oT = 0;
  const seatWins = [0, 0, 0, 0];
  for (const p of parts) {
    wins += p.wins; kills += p.kills; roundsSum += p.roundsSum; timeouts += p.timeouts; games += p.games;
    tMs += p.turnTimeMs; turns += p.turns; dMs += p.duelMs; dT += p.duelTurns; mMs += p.multiMs; mT += p.multiTurns;
    oMs += p.oppTimeMs; oT += p.oppTurns;
    for (let k = 0; k < 4; k++) seatWins[k] += p.seatWins[k];
  }
  const wr = games > 0 ? wins / games : 0;
  return {
    wins, games, winRate: wr, ci95: games > 0 ? 1.96 * Math.sqrt(wr * (1 - wr) / games) : 0,
    avgRounds: games > 0 ? roundsSum / games : 0, timeouts, seatWins,
    msPerTurn: turns > 0 ? tMs / turns : 0,
    duelMsPerTurn: dT > 0 ? dMs / dT : 0,
    multiMsPerTurn: mT > 0 ? mMs / mT : 0,
    oppMsPerTurn: oT > 0 ? oMs / oT : 0
  };
}

function fmt(r, basePct) {
  const opp = r.oppMsPerTurn > 0 ? ` (vs v8.4:${r.oppMsPerTurn.toFixed(1)}ms)` : '';
  const brk = (r.multiMsPerTurn > 0 && r.duelMsPerTurn > 0) ? ` [M:${r.multiMsPerTurn.toFixed(1)}/D:${r.duelMsPerTurn.toFixed(1)}]` : '';
  return `勝率 ${(r.winRate * 100).toFixed(2)}% ± ${(r.ci95 * 100).toFixed(2)}% (${r.wins}/${r.games}, 基準${basePct}%) | 平均${r.avgRounds.toFixed(1)}R | TO:${r.timeouts} | v9:${r.msPerTurn.toFixed(1)}ms/手${brk}${opp}`;
}

async function main() {
  const v82Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_2_search_config.json'), 'utf8'));
  const v83Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_3_search_config.json'), 'utf8'));
  const v84Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_4_search_config.json'), 'utf8'));
  const v82Pack = PolicyV82.loadV82Weights();
  const net82 = VN81.loadNetJson(path.join(__dirname, 'v8_2_valuenet.json'));

  const cfgPath = path.join(__dirname, 'v9_search_config.json');
  const v9Cfg = fs.existsSync(cfgPath)
    ? { ...PolicyV9.DEFAULT_SEARCH_CONFIG, ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')) }
    : { ...PolicyV9.DEFAULT_SEARCH_CONFIG };

  // CLI 上書きオプション
  const modeArg = getArgStr('mode', '');
  if (modeArg) v9Cfg.multiSearchMode = modeArg;
  const duelModeArg = getArgStr('duel-mode', '');
  if (duelModeArg) v9Cfg.duelSearchMode = duelModeArg;
  if (process.argv.some(a => a.startsWith('--sims='))) v9Cfg.mctsSimulations = getArgNum('sims', v9Cfg.mctsSimulations);
  if (process.argv.some(a => a.startsWith('--dsims='))) v9Cfg.mctsDuelSimulations = getArgNum('dsims', v9Cfg.mctsDuelSimulations);
  if (process.argv.some(a => a.startsWith('--csims='))) v9Cfg.mctsCrownSimulations = getArgNum('csims', v9Cfg.mctsCrownSimulations);
  if (process.argv.some(a => a.startsWith('--cpuct='))) v9Cfg.mctsCpuct = getArgNum('cpuct', v9Cfg.mctsCpuct);
  if (process.argv.some(a => a.startsWith('--pol-prior='))) v9Cfg.usePolicyNetPrior = getArgNum('pol-prior', 1);
  if (process.argv.some(a => a.startsWith('--pol-int='))) v9Cfg.usePolicyNetInternal = getArgNum('pol-int', 0);
  if (process.argv.some(a => a.startsWith('--leaf-roll='))) v9Cfg.mctsLeafRolloutPlies = getArgNum('leaf-roll', 0);

  const netFullPath = path.join(__dirname, NET_PATH);
  const net9 = VN9.loadBundleJson(netFullPath);

  if (EXPORT_ONLY) {
    if (typeof PolicyV9.exportBrowserAI !== 'function') throw new Error('PolicyV9.exportBrowserAI is not implemented yet');
    const outJs = path.join(__dirname, 'cpu_ai_v9.js');
    fs.writeFileSync(cfgPath, JSON.stringify(v9Cfg, null, 2), 'utf8');
    fs.writeFileSync(outJs, PolicyV9.exportBrowserAI(v82Pack.weights, v82Pack.crownParams, net9, v9Cfg), 'utf8');
    console.log(`出力完了:\n - ${cfgPath}\n - ${outJs}`);
    return;
  }

  const common = {
    v82Cfg, v83Cfg, v84Cfg,
    v82Weights: v82Pack.weights,
    v82CrownParams: v82Pack.crownParams,
    v82NetB64: VN81.packNetFloat32(net82),
    v9Packed: VN9.packBundleInt16(net9)
  };
  const pool = createPool(WORKERS);
  const t0 = Date.now();

  if (ABLATE) {
    console.log(`=== CPU v9.0 コンポーネント別アブレーション vs v8.4 (net=${NET_PATH}, ${GAMES}試合/条件, workers=${WORKERS}) ===`);
    const sDuel = makeSeeds(90100001, Math.floor(GAMES / 2));
    const s1v3 = makeSeeds(90200001, GAMES);
    const s2v2 = makeSeeds(90300001, GAMES);

    const variants = [
      { name: 'A) VN9 + v8.4 Rollout (VN9単体効果)', cfg: { ...v9Cfg, multiSearchMode: 'rollout', usePolicyNetPrior: 0, usePolicyNetInternal: 0 }, runDuel: true },
      { name: 'B) VN9 + MaxN-MCTS (380sims, StaticPrior)', cfg: { ...v9Cfg, multiSearchMode: 'mcts', mctsSimulations: 380, mctsCrownSimulations: 460, usePolicyNetPrior: 0, usePolicyNetInternal: 0 }, runDuel: false },
      { name: 'C) VN9 + MaxN-MCTS (380sims, PolicyNetPrior)', cfg: { ...v9Cfg, multiSearchMode: 'mcts', mctsSimulations: 380, mctsCrownSimulations: 460, usePolicyNetPrior: 1, usePolicyNetInternal: 0 }, runDuel: false },
      { name: 'D) VN9 + MaxN-MCTS + PolicyNet(Prior+Int)', cfg: { ...v9Cfg, multiSearchMode: 'mcts', mctsSimulations: 380, mctsCrownSimulations: 460, usePolicyNetPrior: 1, usePolicyNetInternal: 1 }, runDuel: true },
      { name: 'E) VN9 + Hybrid MaxN-MCTS (220sims, leafRoll=2)', cfg: { ...v9Cfg, multiSearchMode: 'mcts', mctsSimulations: 220, mctsCrownSimulations: 280, mctsLeafRolloutPlies: 2, mctsLeafRolloutWeight: 0.35, usePolicyNetPrior: 1, usePolicyNetInternal: 0 }, runDuel: false }
    ];

    for (const v of variants) {
      console.log(`\n--- ${v.name} ---`);
      if (v.runDuel) {
        const rd = await runMatch(pool, common, v.cfg, 'duel_pair_v84', sDuel);
        console.log(`  Duel Pair vs v8.4: ${fmt(rd, '50.0')}`);
      }
      const r1 = await runMatch(pool, common, v.cfg, 'v9_1v3_v84', s1v3);
      console.log(`  1v3 vs v8.4      : ${fmt(r1, '25.0')}`);
      const r2 = await runMatch(pool, common, v.cfg, 'v9_2v2_v84', s2v2);
      console.log(`  2v2 vs v8.4      : ${fmt(r2, '50.0')}`);
    }
    console.log(`\nアブレーション総所要時間: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    await pool.terminate();
    return;
  }

  if (DUEL_ONLY) {
    console.log(`=== CPU v9.0 タイマンペア直接対決 vs v8.4 (net=${NET_PATH}, ${GAMES}局面×2=${GAMES * 2}試合, workers=${WORKERS}) ===`);
    const rd = await runMatch(pool, common, v9Cfg, 'duel_pair_v84', makeSeeds(91100001, GAMES));
    console.log(`Duel pair vs v8.4: ${fmt(rd, '50.0')}`);
    console.log(`総所要時間: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    await pool.terminate();
    return;
  }

  if (VS84_ONLY) {
    console.log(`=== v9.0 vs v8.4 クイック比較 (net=${NET_PATH}, mode=${v9Cfg.multiSearchMode}, sims=${v9Cfg.mctsSimulations}/${v9Cfg.mctsCrownSimulations}, leafRoll=${v9Cfg.mctsLeafRolloutPlies}, cpuct=${v9Cfg.mctsCpuct}, ${GAMES}試合/条件) ===`);
    const r1 = await runMatch(pool, common, v9Cfg, 'v9_1v3_v84', makeSeeds(92200001, GAMES));
    console.log(`1) v9.0 (1体) vs v8.4 (3体): ${fmt(r1, '25.0')}`);
    const r2 = await runMatch(pool, common, v9Cfg, 'v9_2v2_v84', makeSeeds(92300001, GAMES));
    console.log(`2) v9.0 (2体) vs v8.4 (2体): ${fmt(r2, '50.0')}`);
    console.log(`総所要時間: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    await pool.terminate();
    return;
  }

  console.log(`=== 素材サバイバル CPU v9.0 フルベンチマーク (net=${NET_PATH}, mode=${v9Cfg.multiSearchMode}, ${GAMES}試合/条件, workers=${WORKERS}) ===`);

  const rd = await runMatch(pool, common, v9Cfg, 'duel_pair_v84', makeSeeds(91100001, Math.max(100, Math.floor(GAMES / 2))));
  console.log(`0) タイマン直接対決 (v9.0 vs v8.4 ペア): ${fmt(rd, '50.0')}`);

  const r1 = await runMatch(pool, common, v9Cfg, 'v9_1v3_v84', makeSeeds(91200001, GAMES));
  console.log(`1) v9.0 (1体) vs v8.4 (3体): ${fmt(r1, '25.0')}`);

  const r2 = await runMatch(pool, common, v9Cfg, 'v9_2v2_v84', makeSeeds(91300001, GAMES));
  console.log(`2) v9.0 (2体) vs v8.4 (2体): ${fmt(r2, '50.0')}`);

  const r3 = await runMatch(pool, common, v9Cfg, 'v9_1v3_v83', makeSeeds(91400001, GAMES));
  console.log(`3) v9.0 (1体) vs v8.3 (3体): ${fmt(r3, '25.0')}`);

  const rMix = await runMatch(pool, common, v9Cfg, 'mixed_4way', makeSeeds(91500001, GAMES));
  const sw = rMix.seatWins;
  console.log(
    `4) 4バージョン混戦 (${GAMES}試合): ` +
    `v9.0=${(sw[0] / GAMES * 100).toFixed(1)}% | v8.4=${(sw[1] / GAMES * 100).toFixed(1)}% | ` +
    `v8.3=${(sw[2] / GAMES * 100).toFixed(1)}% | v8.2=${(sw[3] / GAMES * 100).toFixed(1)}% (TO:${rMix.timeouts})`
  );

  console.log(`\n総所要時間: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  await pool.terminate();
}

main().catch(err => { console.error(err); process.exit(1); });

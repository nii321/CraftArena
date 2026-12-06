/* 素材サバイバル CPU v10.0 ベンチマーク・タイマンペア検証・ブラウザ版出力スクリプト
 *
 * 使い方:
 *   node bench_v10.js --games=200                              # フル検証 (vs v9.0 / v8.4 / v8.3 / 混戦)
 *   node bench_v10.js --vs9-quick --games=160                  # 対 v9.0 クイック検証 (均衡タイマン + 1v3 + 2v2)
 *   node bench_v10.js --net=v9_valuenet.json --vs9-quick       # 探索単体効果検証 (v10探索+VN9 vs v9.0)
 *   node bench_v10.js --budget=220 --vs9-quick --games=200     # ブラウザ時間予算(220ms)込みの実戦条件比較
 *   node bench_v10.js --export-only                            # v10_search_config.json & cpu_ai_v10.js 出力
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker, isMainThread, parentPort } = require('worker_threads');
const { performance } = require('perf_hooks');

const Sim = require('./sim_engine.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');
const PolicyV82 = require('./cpu_policy_v8_2.js');
const PolicyV83 = require('./cpu_policy_v8_3.js');
const PolicyV84 = require('./cpu_policy_v8_4.js');
const PolicyV9 = require('./cpu_policy_v9.js');
const PolicyV10 = require('./cpu_policy_v10.js');
const VN81 = require('./value_net_v8_1.js');
const VN9 = require('./value_net_v9.js');
const VN10 = require('./value_net_v10.js');

if (!isMainThread) {
  let cache = null;

  function ensureCache(common) {
    if (cache) return cache;
    const net82 = VN81.unpackNetFloat32(common.v82NetB64);
    const net9 = VN9.unpackBundleInt16(common.v9Packed);
    const net10 = common.v10Kind === 'v10'
      ? VN10.unpackBundleInt16(common.v10Packed)
      : VN9.unpackBundleInt16(common.v10Packed);
    const bud = common.evalBudgetMs || 0;
    cache = {
      fastBase: BaseV81.createPolicy(common.v82Weights, common.v82CrownParams, 0.25),
      v83: PolicyV83.createPolicy(common.v82Weights, net82, { ...common.v83Cfg, timeBudgetMs: bud }, common.v82CrownParams, 0.0),
      v84: PolicyV84.createPolicy(common.v82Weights, net82, { ...common.v84Cfg, timeBudgetMs: bud }, common.v82CrownParams, 0.0),
      v9: PolicyV9.createPolicy(common.v82Weights, net9, { ...common.v9Cfg, timeBudgetMs: bud }, common.v82CrownParams, 0.0),
      net10,
      v82Weights: common.v82Weights,
      v82CrownParams: common.v82CrownParams,
      evalBudgetMs: bud
    };
    return cache;
  }

  parentPort.on('message', (msg) => {
    const { taskId, common, v10Cfg, mode, seeds } = msg;
    const c = ensureCache(common);
    const v10 = PolicyV10.createPolicy(c.v82Weights, c.net10, { ...v10Cfg, timeBudgetMs: c.evalBudgetMs }, c.v82CrownParams, 0.0);

    let wins = 0, kills = 0, roundsSum = 0, timeouts = 0, games = 0;
    const seatWins = [0, 0, 0, 0];
    let turnTimeMs = 0, turns = 0, duelMs = 0, duelTurns = 0, multiMs = 0, multiTurns = 0;
    let oppTimeMs = 0, oppTurns = 0;

    const timedV10 = {
      ...v10,
      choosePlan(state, pi, roll, vp, rng) {
        let ac = 0; for (let i = 0; i < 4; i++) if (state.players[i].alive) ac++;
        const t0 = performance.now();
        const r = v10.choosePlan(state, pi, roll, vp, rng);
        const dt = performance.now() - t0;
        turnTimeMs += dt; turns++;
        if (ac === 2) { duelMs += dt; duelTurns++; } else { multiMs += dt; multiTurns++; }
        return r;
      }
    };
    const timedV9 = {
      ...c.v9,
      choosePlan(state, pi, roll, vp, rng) {
        const t0 = performance.now();
        const r = c.v9.choosePlan(state, pi, roll, vp, rng);
        oppTimeMs += (performance.now() - t0); oppTurns++;
        return r;
      }
    };

    if (mode === 'duel_endgame_v9') {
      for (let i = 0; i < seeds.length; i++) {
        const genRng = Sim.createRng(seeds[i]);
        const pre = Sim.runGame([c.fastBase, c.fastBase, c.fastBase, c.fastBase], {
          maxRounds: 80, rng: genRng, verifyPath: false, stopAtAliveCount: 2
        });
        if (!pre.finalState) continue;
        const alive = []; for (let p = 0; p < 4; p++) if (pre.finalState.players[p].alive) alive.push(p);
        if (alive.length !== 2) continue;
        for (let swap = 0; swap < 2; swap++) {
          const pA = alive[swap], pB = alive[1 - swap];
          const policies = [c.fastBase, c.fastBase, c.fastBase, c.fastBase];
          policies[pA] = timedV10; policies[pB] = timedV9;
          const res = Sim.runGame(policies, { initialState: pre.finalState, maxRounds: 140, rng: Sim.createRng((seeds[i] ^ 0x5bd1e995) + swap * 997), verifyPath: false });
          games++; if (res.winnerIndex === pA) wins++;
          roundsSum += (res.rounds - pre.finalState.round);
          if (res.timedOut) timeouts++;
        }
      }
    } else if (mode === 'duel_balanced_v9') {
      const wPool = ['棍棒', '弓矢', 'ハンマー', '剣', '爆弾', '魔法の杖', '銃砲'];
      for (let i = 0; i < seeds.length; i++) {
        const bRng = Sim.createRng(seeds[i]);
        const pA = i % 4, pB = (pA + 2) % 4;
        const initState = {
          players: [0, 1, 2, 3].map(idx => ({
            index: idx, pos: [Sim.STARTS[idx][0], Sim.STARTS[idx][1]], heart: 3,
            res: { squirrel: 0, wood: 0, iron: 0, powder: 0, crystal: 0 },
            weapons: ['棍棒'], tools: ['靴'], alive: (idx === pA || idx === pB)
          })),
          current: pA, round: 1 + Math.floor(bRng() * 5), winner: null
        };
        if (bRng() < 0.65) {
          const hp = bRng() < 0.4 ? 2 : 3;
          const w1 = wPool[Math.floor(bRng() * wPool.length)];
          const r1 = Sim.R[Math.floor(bRng() * 5)], r2 = Sim.R[Math.floor(bRng() * 5)];
          for (const idx of [pA, pB]) {
            initState.players[idx].heart = hp;
            initState.players[idx].weapons = [w1];
            initState.players[idx].res[r1]++;
            initState.players[idx].res[r2]++;
          }
        }
        for (let swap = 0; swap < 2; swap++) {
          const a = swap === 0 ? pA : pB, b = swap === 0 ? pB : pA;
          const policies = [c.fastBase, c.fastBase, c.fastBase, c.fastBase];
          policies[a] = timedV10; policies[b] = timedV9;
          const res = Sim.runGame(policies, { initialState: initState, maxRounds: 100, rng: Sim.createRng((seeds[i] ^ 0x5bd1e995) + swap * 997), verifyPath: false });
          games++; if (res.winnerIndex === a) wins++;
          roundsSum += (res.rounds - initState.round);
          if (res.timedOut) timeouts++;
        }
      }
    } else {
      for (let i = 0; i < seeds.length; i++) {
        const rng = Sim.createRng(seeds[i]);
        const seat = i % 4;
        let policies; games++;
        if (mode === 'v10_1v3_v9') {
          policies = [timedV9, timedV9, timedV9, timedV9]; policies[seat] = timedV10;
          const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
          if (res.winnerIndex === seat) wins++; kills += res.eliminations[seat]; roundsSum += res.rounds; if (res.timedOut) timeouts++;
        } else if (mode === 'v10_2v2_v9') {
          const mate = (seat + 2) % 4;
          policies = [timedV9, timedV9, timedV9, timedV9]; policies[seat] = timedV10; policies[mate] = timedV10;
          const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
          if (res.winnerIndex === seat || res.winnerIndex === mate) wins++; kills += res.eliminations[seat] + res.eliminations[mate]; roundsSum += res.rounds; if (res.timedOut) timeouts++;
        } else if (mode === 'v10_1v3_v84') {
          policies = [c.v84, c.v84, c.v84, c.v84]; policies[seat] = timedV10;
          const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
          if (res.winnerIndex === seat) wins++; kills += res.eliminations[seat]; roundsSum += res.rounds; if (res.timedOut) timeouts++;
        } else if (mode === 'mixed_4way') {
          const lineup = [timedV10, timedV9, c.v84, c.v83];
          policies = [0, 1, 2, 3].map(pos => lineup[(pos + seat) % 4]);
          const res = Sim.runGame(policies, { maxRounds: 120, rng, verifyPath: false });
          if (res.winnerIndex !== null) { const who = (res.winnerIndex + seat) % 4; seatWins[who]++; if (who === 0) wins++; }
          roundsSum += res.rounds; if (res.timedOut) timeouts++;
        }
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
const VS9_QUICK = process.argv.includes('--vs9-quick');
const EVAL_BUDGET_MS = getArgNum('budget', 0);
const NET_PATH = getArgStr('net', 'v10_valuenet.json');

function makeSeeds(baseSeed, count) { const a = new Array(count); for (let i = 0; i < count; i++) a[i] = (baseSeed + i * 2654435761) >>> 0; return a; }

function createPool(count) {
  const workers = [], idle = [], queue = [], pending = new Map();
  let nextId = 1;
  function dispatch() { while (idle.length && queue.length) { const w = idle.pop(), j = queue.shift(); pending.set(j.msg.taskId, { worker: w, resolve: j.resolve, reject: j.reject }); w.postMessage(j.msg); } }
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

async function runMatch(pool, common, v10Cfg, mode, seeds) {
  const chunks = Math.min(WORKERS, Math.max(1, Math.floor(seeds.length / 2)));
  const tasks = [];
  for (let c = 0; c < chunks; c++) {
    const s = Math.floor(c * seeds.length / chunks), e = Math.floor((c + 1) * seeds.length / chunks);
    if (s < e) tasks.push(pool.run({ common, v10Cfg, mode, seeds: seeds.slice(s, e) }));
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
    msPerTurn: turns > 0 ? tMs / turns : 0, duelMsPerTurn: dT > 0 ? dMs / dT : 0,
    multiMsPerTurn: mT > 0 ? mMs / mT : 0, oppMsPerTurn: oT > 0 ? oMs / oT : 0
  };
}

function fmt(r, basePct) {
  const opp = r.oppMsPerTurn > 0 ? ` (vs v9:${r.oppMsPerTurn.toFixed(1)}ms)` : '';
  const brk = (r.multiMsPerTurn > 0 && r.duelMsPerTurn > 0) ? ` [M:${r.multiMsPerTurn.toFixed(1)}/D:${r.duelMsPerTurn.toFixed(1)}]` : '';
  return `勝率 ${(r.winRate * 100).toFixed(2)}% ± ${(r.ci95 * 100).toFixed(2)}% (${r.wins}/${r.games}, 基準${basePct}%) | 平均${r.avgRounds.toFixed(1)}R | TO:${r.timeouts} | v10:${r.msPerTurn.toFixed(1)}ms/手${brk}${opp}`;
}

async function main() {
  const v83Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_3_search_config.json'), 'utf8'));
  const v84Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v8_4_search_config.json'), 'utf8'));
  const v9Cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'v9_search_config.json'), 'utf8'));
  const v82Pack = PolicyV82.loadV82Weights();
  const net82 = VN81.loadNetJson(path.join(__dirname, 'v8_2_valuenet.json'));
  const net9 = VN9.loadBundleJson(path.join(__dirname, 'v9_valuenet.json'));

  const cfgPath = path.join(__dirname, 'v10_search_config.json');
  const v10Cfg = fs.existsSync(cfgPath)
    ? { ...PolicyV10.DEFAULT_SEARCH_CONFIG, ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')) }
    : { ...PolicyV10.DEFAULT_SEARCH_CONFIG };

  if (process.argv.some(a => a.startsWith('--sims='))) v10Cfg.mctsSimulations = getArgNum('sims', v10Cfg.mctsSimulations);
  if (process.argv.some(a => a.startsWith('--csims='))) v10Cfg.mctsCrownSimulations = getArgNum('csims', v10Cfg.mctsCrownSimulations);
  if (process.argv.some(a => a.startsWith('--dsims='))) v10Cfg.mctsDuelSimulations = getArgNum('dsims', v10Cfg.mctsDuelSimulations);
  if (process.argv.some(a => a.startsWith('--cpuct='))) v10Cfg.mctsCpuct = getArgNum('cpuct', v10Cfg.mctsCpuct);
  if (process.argv.some(a => a.startsWith('--fpu='))) v10Cfg.mctsFpuReduction = getArgNum('fpu', v10Cfg.mctsFpuReduction);
  if (process.argv.some(a => a.startsWith('--intm='))) v10Cfg.mctsInternalMMulti = getArgNum('intm', v10Cfg.mctsInternalMMulti);
  if (process.argv.some(a => a.startsWith('--pol-int='))) v10Cfg.usePolicyNetInternal = getArgNum('pol-int', v10Cfg.usePolicyNetInternal);
  if (process.argv.some(a => a.startsWith('--m-vn1='))) v10Cfg.multiPly1VnRerank = getArgNum('m-vn1', v10Cfg.multiPly1VnRerank);

  const netFullPath = path.join(__dirname, NET_PATH);
  const rawNet = JSON.parse(fs.readFileSync(netFullPath, 'utf8'));
  const v10Kind = (rawNet.version && rawNet.version.startsWith('v10')) ? 'v10' : 'v9';
  const net10 = v10Kind === 'v10' ? VN10.loadBundleJson(netFullPath) : VN9.loadBundleJson(netFullPath);

  if (EXPORT_ONLY) {
    if (v10Kind !== 'v10') throw new Error('--export-only requires a v10 valuenet json');
    const outJs = path.join(__dirname, 'cpu_ai_v10.js');
    fs.writeFileSync(cfgPath, JSON.stringify(v10Cfg, null, 2), 'utf8');
    fs.writeFileSync(outJs, PolicyV10.exportBrowserAI(v82Pack.weights, v82Pack.crownParams, net10, v10Cfg), 'utf8');
    console.log(`出力完了:\n - ${cfgPath}\n - ${outJs} (${(fs.statSync(outJs).size / 1024).toFixed(1)} KB)`);
    return;
  }

  const common = {
    v83Cfg, v84Cfg, v9Cfg,
    v82Weights: v82Pack.weights, v82CrownParams: v82Pack.crownParams,
    v82NetB64: VN81.packNetFloat32(net82),
    v9Packed: VN9.packBundleInt16(net9),
    v10Kind,
    v10Packed: v10Kind === 'v10' ? VN10.packBundleInt16(net10) : VN9.packBundleInt16(net10),
    evalBudgetMs: EVAL_BUDGET_MS
  };

  const pool = createPool(WORKERS);
  const t0 = Date.now();

  console.log(`=== 素材サバイバル CPU v10.0 ベンチマーク (net=${NET_PATH}[${v10Kind}], sims=${v10Cfg.mctsSimulations}/${v10Cfg.mctsCrownSimulations}/D${v10Cfg.mctsDuelSimulations}, budget=${EVAL_BUDGET_MS}ms, ${GAMES}試合, workers=${WORKERS}) ===`);

  if (VS9_QUICK) {
    const rdb = await runMatch(pool, common, v10Cfg, 'duel_balanced_v9', makeSeeds(10100001, Math.floor(GAMES / 2)));
    console.log(`1) 均衡タイマンペア vs v9.0 : ${fmt(rdb, '50.0')}`);
    const r1 = await runMatch(pool, common, v10Cfg, 'v10_1v3_v9', makeSeeds(10200001, GAMES));
    console.log(`2) v10.0 (1体) vs v9.0 (3体): ${fmt(r1, '25.0')}`);
    const r2 = await runMatch(pool, common, v10Cfg, 'v10_2v2_v9', makeSeeds(10300001, GAMES));
    console.log(`3) v10.0 (2体) vs v9.0 (2体): ${fmt(r2, '50.0')}`);
    console.log(`総所要時間: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    await pool.terminate();
    return;
  }

  const rde = await runMatch(pool, common, v10Cfg, 'duel_endgame_v9', makeSeeds(10000001, Math.max(100, Math.floor(GAMES / 2))));
  console.log(`0a) 終盤タイマンペア vs v9.0 : ${fmt(rde, '50.0')}`);

  const rdb = await runMatch(pool, common, v10Cfg, 'duel_balanced_v9', makeSeeds(10100001, Math.max(100, Math.floor(GAMES / 2))));
  console.log(`0b) 均衡タイマンペア vs v9.0 : ${fmt(rdb, '50.0')}`);

  const r1 = await runMatch(pool, common, v10Cfg, 'v10_1v3_v9', makeSeeds(10200001, GAMES));
  console.log(`1)  v10.0 (1体) vs v9.0 (3体): ${fmt(r1, '25.0')}`);

  const r2 = await runMatch(pool, common, v10Cfg, 'v10_2v2_v9', makeSeeds(10300001, GAMES));
  console.log(`2)  v10.0 (2体) vs v9.0 (2体): ${fmt(r2, '50.0')}`);

  const r3 = await runMatch(pool, common, v10Cfg, 'v10_1v3_v84', makeSeeds(10400001, GAMES));
  console.log(`3)  v10.0 (1体) vs v8.4 (3体): ${fmt(r3, '25.0')}`);

  const rMix = await runMatch(pool, common, v10Cfg, 'mixed_4way', makeSeeds(10500001, GAMES));
  const sw = rMix.seatWins;
  console.log(
    `4)  4バージョン混戦 (${GAMES}試合): ` +
    `v10.0=${(sw[0] / GAMES * 100).toFixed(1)}% | v9.0=${(sw[1] / GAMES * 100).toFixed(1)}% | ` +
    `v8.4=${(sw[2] / GAMES * 100).toFixed(1)}% | v8.3=${(sw[3] / GAMES * 100).toFixed(1)}% (TO:${rMix.timeouts})`
  );

  console.log(`\n総所要時間: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  await pool.terminate();
}

main().catch(err => { console.error(err); process.exit(1); });

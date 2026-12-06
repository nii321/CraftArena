/* 素材サバイバル CPU v8.0:
 *  - 自己対戦学習済み超軽量 Value Network (4人優勝確率 p0..p3 予測) による末端評価
 *  - 3〜4人戦: 共通乱数(CRN) + UCB適応配分 + 信頼区間枝刈り（接戦の上位候補へロールアウトを集中）
 *  - 残り2人戦: 2手先 Expectimax + Value Network 末端評価（厳密確率スケール）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Sim = require('./sim_engine.js');
const PolicyV6 = require('./cpu_policy.js');
const VN = require('./value_net_v8.js');

const {
  R, CENTER, RECIPES, CARDINAL_DIRS,
  cellType, mountainResource, manhattan, enumerateStops, findExactPath,
  canHitAt, hammerKnockDest, createRng
} = Sim;

const DEFAULT_SEARCH_CONFIG = {
  // --- 3〜4人戦 適応配分ロールアウト (CRN + UCB + 枝刈り) ---
  adaptiveRollout: 1,         // 1=UCB適応配分+枝刈り, 0=均等配分(比較・アブレーション用)
  rolloutTopK: 8,             // 先読み対象の上位候補数
  rolloutBudget: 64,          // 総ロールアウト予算（適応配分時）
  rolloutCount: 8,            // 1候補あたり回数（均等配分時）
  rolloutMinPerCand: 2,       // 全候補に最初に配る CRN ウォームアップ回数
  rolloutMaxPerCand: 24,      // 1候補あたりの最大ロールアウト回数
  rolloutHorizon: 6,          // 先読み手数
  ucbC: 14.0,                 // UCB 探索係数（勝率%スケール 0..100）
  pruneMinSamples: 3,         // 枝刈り判定を開始する最小回数
  pruneZ: 1.65,               // 枝刈りの信頼区間倍率
  pruneSigmaFloor: 8.0,       // 標準誤差の下限（少数標本での早すぎる枝刈り防止）
  heuristicPrior: 0.12,       // v6.1静的スコアの微小安定化重み（勝率%スケール）
  timeBudgetMs: 220,          // ブラウザ1ターンあたりの探索上限時間(ms)

  // --- 残り2人戦 (タイマン) 2手先 Expectimax ---
  duelTopK: 8,
  duelUse2ndPly: 1,
  duel2ndPlyRolls: 4,
  duelPrior: 0.08
};

function cloneSimState(state) {
  const players = new Array(4);
  for (let i = 0; i < 4; i++) {
    const p = state.players[i];
    players[i] = {
      index: i,
      pos: [p.pos[0], p.pos[1]],
      heart: p.heart,
      res: {
        squirrel: p.res.squirrel,
        wood: p.res.wood,
        iron: p.res.iron,
        powder: p.res.powder,
        crystal: p.res.crystal
      },
      weapons: p.weapons.slice(),
      tools: p.tools.slice(),
      alive: p.alive
    };
  }
  return {
    players,
    current: state.current,
    round: state.round,
    winner: state.winner !== undefined ? state.winner : null
  };
}

function addResCapped(p, k, n) {
  const nv = p.res[k] + n;
  p.res[k] = nv > 8 ? 8 : nv;
}

function trimInv(simState, p, fastPolicy, protectedW) {
  while (p.weapons.length > 3) {
    let idx = fastPolicy.chooseDiscard(simState, p.index, 'weapon', protectedW);
    if (idx < 0 || idx >= p.weapons.length) idx = p.weapons.length - 1;
    p.weapons.splice(idx, 1);
  }
  while (p.tools.length > 2) {
    let idx = fastPolicy.chooseDiscard(simState, p.index, 'tool', null);
    if (idx < 0 || idx >= p.tools.length) idx = p.tools.length - 1;
    p.tools.splice(idx, 1);
  }
}

function applyDamageSim(simState, targetIdx, dmg, attacker, fastPolicy) {
  const q = simState.players[targetIdx];
  if (!q.alive) return;
  q.heart -= dmg;
  if (q.heart <= 0) {
    q.heart = 0;
    q.alive = false;
    for (let i = 0; i < R.length; i++) {
      const k = R[i];
      addResCapped(attacker, k, q.res[k]);
      q.res[k] = 0;
    }
    for (let i = 0; i < q.weapons.length; i++) attacker.weapons.push(q.weapons[i]);
    for (let i = 0; i < q.tools.length; i++) attacker.tools.push(q.tools[i]);
    q.weapons.length = 0;
    q.tools.length = 0;
    trimInv(simState, attacker, fastPolicy, null);
  }
}

function runCrownEventSim(simState, fastPolicy, rng) {
  let minD = 99;
  const alive = [];
  for (let i = 0; i < 4; i++) {
    const p = simState.players[i];
    if (!p.alive) continue;
    alive.push(p);
    const d = manhattan(p.pos, CENTER);
    if (d < minD) minD = d;
  }
  if (alive.length <= 1) return;
  const cands = alive.filter(p => manhattan(p.pos, CENTER) === minD);
  const winner = cands.length === 1 ? cands[0] : cands[Math.floor(rng() * cands.length)];
  const k = fastPolicy.crownChoice(simState, winner.index);
  let got = 0;
  for (let i = 0; i < 4; i++) {
    const p = simState.players[i];
    if (p !== winner && p.alive) {
      got += p.res[k];
      p.res[k] = 0;
    }
  }
  addResCapped(winner, k, got);
}

function applyPlanSim(simState, cur, plan, fastPolicy, rng, expectedSquare) {
  const p = simState.players[cur];
  if (plan) {
    const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
    for (let s = 0; s < shoeUses; s++) {
      const idx = p.tools.indexOf('靴');
      if (idx >= 0) p.tools.splice(idx, 1);
    }
    const ropeUses = plan.ropeUses !== undefined ? plan.ropeUses : (plan.rope ? 1 : 0);
    for (let r = 0; r < ropeUses; r++) {
      const idx = p.tools.indexOf('ロープ');
      if (idx >= 0) p.tools.splice(idx, 1);
    }
    p.pos[0] = plan.x;
    p.pos[1] = plan.y;

    const sq = cellType(p.pos[0], p.pos[1]);
    if (sq === 'forest') {
      if (expectedSquare) {
        addResCapped(p, 'squirrel', 1);
        addResCapped(p, 'wood', 1);
      } else {
        const d = 1 + Math.floor(rng() * 6);
        addResCapped(p, (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2));
      }
    } else if (sq === 'mountain') {
      const mk = mountainResource(p.pos[0], p.pos[1]);
      if (expectedSquare) {
        addResCapped(p, mk, 1);
      } else {
        const d = 1 + Math.floor(rng() * 6);
        if (d > 1) addResCapped(p, mk, d <= 3 ? 1 : d <= 5 ? 2 : 3);
      }
    } else if (sq === 'village' && plan.craft && plan.craft.length) {
      for (let ci = 0; ci < plan.craft.length; ci++) {
        const name = plan.craft[ci];
        const r = RECIPES[name];
        if (!r) continue;
        let ok = true;
        for (const ck in r.cost) if (p.res[ck] < r.cost[ck]) { ok = false; break; }
        if (!ok) continue;
        for (const ck in r.cost) p.res[ck] -= r.cost[ck];
        (r.kind === 'weapon' ? p.weapons : p.tools).push(name);
      }
      if (plan.discardWeapons && plan.discardWeapons.length) {
        for (let di = 0; di < plan.discardWeapons.length && p.weapons.length > 3; di++) {
          const idx = p.weapons.indexOf(plan.discardWeapons[di]);
          if (idx >= 0) p.weapons.splice(idx, 1);
        }
      }
      if (plan.discardTools && plan.discardTools.length) {
        for (let di = 0; di < plan.discardTools.length && p.tools.length > 2; di++) {
          const idx = p.tools.indexOf(plan.discardTools[di]);
          if (idx >= 0) p.tools.splice(idx, 1);
        }
      }
      trimInv(simState, p, fastPolicy, plan.attack ? plan.attack.weapon : null);
    }

    if (plan.attack) {
      const atk = plan.attack;
      let wi = atk.weaponIndex;
      if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) {
        wi = p.weapons.indexOf(atk.weapon);
      }
      if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
        const r = RECIPES[atk.weapon];
        p.weapons.splice(wi, 1);
        if (r.range === 'bomb') {
          const dir = atk.dir || CARDINAL_DIRS[0];
          const bx = p.pos[0] + dir.dx * 3;
          const by = p.pos[1] + dir.dy * 3;
          if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) {
            for (let j = 0; j < 4; j++) {
              if (j === cur) continue;
              const q = simState.players[j];
              if (q.alive && Math.abs(q.pos[0] - bx) + Math.abs(q.pos[1] - by) <= 1) {
                applyDamageSim(simState, j, r.dmg, p, fastPolicy);
              }
            }
          }
        } else {
          const ti = atk.targetIndex;
          const t = simState.players[ti];
          if (t && t.alive && canHitAt(p.pos, t.pos, atk.weapon)) {
            const dx = t.pos[0] - p.pos[0];
            const dy = t.pos[1] - p.pos[1];
            applyDamageSim(simState, ti, r.dmg, p, fastPolicy);
            if (r.knock && t.alive) {
              const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0;
              const sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
              if (sx !== 0 || sy !== 0) {
                const dest = hammerKnockDest(t.pos, sx, sy);
                t.pos[0] = dest[0];
                t.pos[1] = dest[1];
              }
            }
          }
        }
      }
    }
  }

  let aliveCount = 0, lastAlive = -1;
  for (let i = 0; i < 4; i++) {
    if (simState.players[i].alive) { aliveCount++; lastAlive = i; }
  }
  if (aliveCount === 1) {
    simState.winner = lastAlive;
    return;
  }

  let next = cur;
  do { next = (next + 1) % 4; } while (!simState.players[next].alive && next !== cur);
  if (next <= cur) {
    if (simState.round % 5 === 0) {
      runCrownEventSim(simState, fastPolicy, rng);
    }
    simState.round++;
  }
  simState.current = next;
}

const tmpProbs = new Float32Array(4);

/**
 * Value Network による末端状態評価（勝率 % スケール: 0..100）
 * 勝利=100.5-, 脱落=-0.5+ とすることで Bellman 期待値の一貫性を保ちつつ早期勝利/延命を微選好
 */
function evaluateStateValueNet(simState, meIdx, valueNet) {
  const me = simState.players[meIdx];
  if (simState.winner === meIdx) return 100.5 - simState.round * 0.004;
  if (!me.alive) return -0.5 + simState.round * 0.004;
  VN.predictWinProbs(valueNet, simState, tmpProbs);
  return tmpProbs[meIdx] * 100.0;
}

function getTopCandidates(fastPolicy, state, playerIndex, roll, topK) {
  const player = state.players[playerIndex];
  const stops = enumerateStops(player, roll);
  if (!stops.length) return [];
  const ranked = fastPolicy.rankPlans
    ? fastPolicy.rankPlans(state, playerIndex, roll)
    : [fastPolicy.choosePlan(state, playerIndex, roll, false, null)].filter(Boolean);
  return ranked.length <= topK ? ranked : ranked.slice(0, topK);
}

function createPolicy(baseWeights = null, valueNet = null, customSearchConfig = {}, noiseScale = 0.0) {
  let w = baseWeights;
  if (!w) {
    const bp = path.join(__dirname, 'best_weights.json');
    w = fs.existsSync(bp) ? JSON.parse(fs.readFileSync(bp, 'utf8')) : PolicyV6.DEFAULT_WEIGHTS;
  }
  let net = valueNet;
  if (!net) {
    const np = path.join(__dirname, 'v8_valuenet.json');
    if (!fs.existsSync(np)) throw new Error('v8_valuenet.json not found. Run train_v8_valuenet.js first.');
    net = VN.loadNetJson(np);
  }
  const cfg = { ...DEFAULT_SEARCH_CONFIG, ...customSearchConfig };
  const fastPolicy = PolicyV6.createPolicy(w, 0.0);

  function runSingleRollout(state, playerIndex, cand, rollSeed, H) {
    const rRng = createRng(rollSeed);
    const sim = cloneSimState(state);
    applyPlanSim(sim, playerIndex, cand, fastPolicy, rRng, false);
    for (let ply = 0; ply < H && sim.winner === null && sim.players[playerIndex].alive; ply++) {
      const cur = sim.current;
      const p = sim.players[cur];
      if (!p.alive) break;
      const d = 1 + Math.floor(rRng() * 6);
      if (d === 1) {
        const ex = 1 + Math.floor(rRng() * 6);
        addResCapped(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1);
      }
      const pl = fastPolicy.choosePlan(sim, cur, d, false, rRng);
      applyPlanSim(sim, cur, pl, fastPolicy, rRng, false);
    }
    return evaluateStateValueNet(sim, playerIndex, net);
  }

  // 残り2人戦：2手先 Expectimax + ValueNet 末端評価
  function searchDuelExpectimax(state, playerIndex, candidates, rng, budgetMs) {
    const t0 = Date.now();
    let oppIdx = -1;
    for (let i = 0; i < 4; i++) {
      if (i !== playerIndex && state.players[i].alive) { oppIdx = i; break; }
    }
    if (oppIdx < 0) return candidates[0];

    const topScore = candidates[0].score;
    const secondRolls = cfg.duel2ndPlyRolls >= 6 ? [1, 2, 3, 4, 5, 6] : cfg.duel2ndPlyRolls <= 2 ? [3, 4] : [1, 3, 4, 6];
    let bestCand = candidates[0];
    let bestVal = -1e18;

    for (let ci = 0; ci < candidates.length; ci++) {
      const cand = candidates[ci];
      if (ci > 0 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;

      const s1 = cloneSimState(state);
      applyPlanSim(s1, playerIndex, cand, fastPolicy, rng, true);
      if (s1.winner === playerIndex) return cand;

      let expVal = 0;
      for (let oppRoll = 1; oppRoll <= 6; oppRoll++) {
        const sOpp = cloneSimState(s1);
        if (oppRoll === 1) addResCapped(sOpp.players[oppIdx], 'iron', 1);
        const oppPlan = fastPolicy.choosePlan(sOpp, oppIdx, oppRoll, false, null);
        applyPlanSim(sOpp, oppIdx, oppPlan, fastPolicy, rng, true);

        if (sOpp.winner === oppIdx || !sOpp.players[playerIndex].alive) {
          expVal += (-0.5 + sOpp.round * 0.004) / 6;
          continue;
        }
        if (sOpp.winner === playerIndex) {
          expVal += (100.5 - sOpp.round * 0.004) / 6;
          continue;
        }

        if (cfg.duelUse2ndPly) {
          let myRespSum = 0;
          for (let ri = 0; ri < secondRolls.length; ri++) {
            const mr = secondRolls[ri];
            const sMe = cloneSimState(sOpp);
            if (mr === 1) addResCapped(sMe.players[playerIndex], 'iron', 1);
            const myNext = fastPolicy.choosePlan(sMe, playerIndex, mr, false, null);
            applyPlanSim(sMe, playerIndex, myNext, fastPolicy, rng, true);
            myRespSum += evaluateStateValueNet(sMe, playerIndex, net);
          }
          expVal += (myRespSum / secondRolls.length) / 6;
        } else {
          expVal += evaluateStateValueNet(sOpp, playerIndex, net) / 6;
        }
      }

      const total = expVal + cfg.duelPrior * (cand.score - topScore);
      if (total > bestVal) {
        bestVal = total;
        bestCand = cand;
      }
    }
    return bestCand;
  }

  // 3〜4人戦：CRN + UCB適応配分 + 信頼区間枝刈りロールアウト
  function searchMultiplayerRollout(state, playerIndex, candidates, rng, budgetMs) {
    const t0 = Date.now();
    const K = candidates.length;
    const H = cfg.rolloutHorizon;
    const baseSeed = Math.floor((rng ? rng() : Math.random()) * 0x7fffffff) ^ (state.round * 2654435761);

    // 即勝利手チェック
    for (let ci = 0; ci < K; ci++) {
      const sTest = cloneSimState(state);
      applyPlanSim(sTest, playerIndex, candidates[ci], fastPolicy, createRng(baseSeed + 1), false);
      if (sTest.winner === playerIndex) return candidates[ci];
    }

    const topScore = candidates[0].score;
    const priors = new Float64Array(K);
    for (let ci = 0; ci < K; ci++) priors[ci] = cfg.heuristicPrior * (candidates[ci].score - topScore);

    // 均等配分モード（比較用）
    if (!cfg.adaptiveRollout) {
      const N = cfg.rolloutCount;
      const sums = new Float64Array(K);
      const counts = new Int32Array(K);
      for (let n = 0; n < N; n++) {
        if (n >= 2 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
        const rollSeed = (baseSeed + (n + 1) * 1013904223) >>> 0;
        for (let ci = 0; ci < K; ci++) {
          sums[ci] += runSingleRollout(state, playerIndex, candidates[ci], rollSeed, H);
          counts[ci]++;
        }
      }
      let bestIdx = 0, bestVal = -1e18;
      for (let ci = 0; ci < K; ci++) {
        const v = (counts[ci] > 0 ? sums[ci] / counts[ci] : 0) + priors[ci];
        if (v > bestVal) { bestVal = v; bestIdx = ci; }
      }
      return candidates[bestIdx];
    }

    // --- 適応配分モード (CRN + UCB + 信頼区間枝刈り) ---
    const maxPer = Math.max(cfg.rolloutMinPerCand, cfg.rolloutMaxPerCand);
    const totalBudget = Math.max(K * cfg.rolloutMinPerCand, cfg.rolloutBudget);
    const rollSeeds = new Uint32Array(maxPer);
    for (let n = 0; n < maxPer; n++) rollSeeds[n] = (baseSeed + (n + 1) * 1013904223) >>> 0;

    const sums = new Float64Array(K);
    const sumSq = new Float64Array(K);
    const counts = new Int32Array(K);
    const active = new Uint8Array(K);
    active.fill(1);
    let activeCount = K;
    let totalDone = 0;

    // フェーズ1: 全候補に minPerCand 回の CRN ウォームアップ
    const warmup = Math.min(cfg.rolloutMinPerCand, maxPer);
    for (let n = 0; n < warmup; n++) {
      if (n >= 1 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
      const seed = rollSeeds[n];
      for (let ci = 0; ci < K; ci++) {
        const v = runSingleRollout(state, playerIndex, candidates[ci], seed, H);
        sums[ci] += v;
        sumSq[ci] += v * v;
        counts[ci]++;
        totalDone++;
      }
    }

    const sigmaFloorSq = cfg.pruneSigmaFloor * cfg.pruneSigmaFloor;
    const calcSE = (ci) => {
      const n = counts[ci];
      if (n <= 1) return cfg.pruneSigmaFloor;
      const mu = sums[ci] / n;
      const sampleVar = Math.max(0, (sumSq[ci] - n * mu * mu) / (n - 1));
      return Math.sqrt(Math.max(sampleVar, sigmaFloorSq) / n);
    };

    // フェーズ2: UCB 選択 + 信頼区間枝刈り
    while (totalDone < totalBudget) {
      if (budgetMs > 0 && Date.now() - t0 >= budgetMs) break;

      // 現在の首位候補を特定
      let leaderIdx = -1, leaderMean = -1e18;
      for (let ci = 0; ci < K; ci++) {
        if (!active[ci]) continue;
        const m = sums[ci] / counts[ci] + priors[ci];
        if (m > leaderMean) { leaderMean = m; leaderIdx = ci; }
      }
      if (leaderIdx < 0) break;

      // 信頼区間による枝刈り（首位より統計的に明確に劣る候補を除外）
      if (activeCount > 1 && counts[leaderIdx] >= cfg.pruneMinSamples) {
        const leaderSE = calcSE(leaderIdx);
        const leaderLCB = leaderMean - cfg.pruneZ * leaderSE;
        for (let ci = 0; ci < K; ci++) {
          if (!active[ci] || ci === leaderIdx) continue;
          if (counts[ci] < cfg.pruneMinSamples) continue;
          const m = sums[ci] / counts[ci] + priors[ci];
          const ucbPrune = m + cfg.pruneZ * calcSE(ci);
          if (ucbPrune < leaderLCB) {
            active[ci] = 0;
            activeCount--;
          }
        }
      }

      // 残り1候補のみとなり十分な回数を消化済みなら早期終了
      if (activeCount <= 1 && counts[leaderIdx] >= cfg.pruneMinSamples + 1) break;

      // UCB スコア最大の生存候補を選択（rollSeeds[counts[ci]] で上位候補同士のCRNペアリングを維持）
      const logT = Math.log(totalDone + 1);
      let pickIdx = -1, bestUcb = -1e18;
      for (let ci = 0; ci < K; ci++) {
        if (!active[ci] || counts[ci] >= maxPer) continue;
        const m = sums[ci] / counts[ci] + priors[ci];
        const bonus = cfg.ucbC * Math.sqrt(logT / counts[ci]);
        const ucb = m + bonus;
        if (ucb > bestUcb) { bestUcb = ucb; pickIdx = ci; }
      }
      if (pickIdx < 0) break;

      const v = runSingleRollout(state, playerIndex, candidates[pickIdx], rollSeeds[counts[pickIdx]], H);
      sums[pickIdx] += v;
      sumSq[pickIdx] += v * v;
      counts[pickIdx]++;
      totalDone++;
    }

    let bestIdx = 0, bestVal = -1e18;
    for (let ci = 0; ci < K; ci++) {
      if (!active[ci] || counts[ci] === 0) continue;
      const v = sums[ci] / counts[ci] + priors[ci];
      if (v > bestVal) { bestVal = v; bestIdx = ci; }
    }
    return candidates[bestIdx];
  }

  function choosePlan(state, playerIndex, roll, verifyPath = false, rng = null) {
    const player = state.players[playerIndex];
    let aliveCount = 0;
    for (let i = 0; i < 4; i++) if (state.players[i].alive) aliveCount++;

    const topK = aliveCount === 2 ? cfg.duelTopK : cfg.rolloutTopK;
    const candidates = getTopCandidates(fastPolicy, state, playerIndex, roll, topK);
    if (!candidates.length) return null;

    let chosen = candidates[0];
    if (candidates.length > 1) {
      const useRng = rng || Math.random;
      const budget = cfg.timeBudgetMs || 0;
      if (aliveCount === 2) {
        chosen = searchDuelExpectimax(state, playerIndex, candidates, useRng, budget);
      } else {
        chosen = searchMultiplayerRollout(state, playerIndex, candidates, useRng, budget);
      }
    }

    if (noiseScale > 0 && rng) {
      chosen = { ...chosen, score: chosen.score + rng() * noiseScale };
    }

    if (!verifyPath) return chosen;

    const ordered = [chosen, ...candidates.filter(c => c !== chosen)];
    for (let i = 0; i < ordered.length; i++) {
      const pl = ordered[i];
      const shoeUses = pl.shoeUses !== undefined ? pl.shoeUses : (pl.shoe ? 1 : 0);
      const pathArr = findExactPath(player.pos, pl, roll + shoeUses * 3);
      if (pathArr) return { ...pl, path: pathArr };
    }
    return null;
  }

  return {
    weights: w,
    valueNet: net,
    searchConfig: cfg,
    choosePlan,
    chooseDiscard: fastPolicy.chooseDiscard,
    crownChoice: fastPolicy.crownChoice,
    predictWinProbs: (st, out) => VN.predictWinProbs(net, st, out)
  };
}

/**
 * ブラウザ版スタンドアロンJS (cpu_ai_v8_valuenet.js) を生成
 * v6.1 / v7.0 / v7.1 には触れず、window.MaterialSurvivalAIs['v8.0'] として登録する
 */
function exportBrowserAI(baseWeights, valueNet, searchConfig = DEFAULT_SEARCH_CONFIG) {
  const v6Source = PolicyV6.exportBrowserAI(baseWeights);
  const cfgJson = JSON.stringify({ ...DEFAULT_SEARCH_CONFIG, ...searchConfig }, null, 2);
  const vnCode = VN.getBrowserValueNetCode(valueNet);

  const marker = "AI.enumerateStops = enumerateStops;";
  const idx = v6Source.lastIndexOf(marker);
  if (idx < 0) throw new Error('exportBrowserAI marker not found in PolicyV6');

  const prefix = v6Source.slice(0, idx)
    .replace(
      "/* 素材サバイバル CPU v6.1",
      "/* 素材サバイバル CPU v8.0 (超軽量ValueNet 4人優勝確率予測 + UCB適応ロールアウト + 残り2人Expectimax) // base:"
    )
    .replace(
      "id: 'v6.1', label: 'v6.1 最強 (学習済)', version: '6.1.0-discard-tactical'",
      "id: 'v8.0', label: 'v8.0 ValueNet探索 (最強)', version: '8.0.0-valuenet-ucb'"
    );

  const v8Addition = `
// === v8.0 Value Network & 適応配分探索エンジン ===
const S = ${cfgJson};
${vnCode}
function createRng(seed) {
  let a = seed >>> 0;
  return function() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cloneSimState(src) {
  return {
    players: src.players.map((p, i) => ({
      index: i,
      pos: [p.pos[0], p.pos[1]],
      heart: p.heart,
      res: { squirrel: p.res.squirrel, wood: p.res.wood, iron: p.res.iron, powder: p.res.powder, crystal: p.res.crystal },
      weapons: p.weapons.slice(),
      tools: p.tools.slice(),
      alive: p.alive
    })),
    current: src.current,
    round: src.round,
    winner: src.winner || null
  };
}

function addResCap(p, k, n) { const v = p.res[k] + n; p.res[k] = v > 8 ? 8 : v; }

function trimSimInv(p, protW) {
  while (p.weapons.length > 3) p.weapons.splice(pickBestDiscardIndex(p.weapons, 'weapon', protW || null), 1);
  while (p.tools.length > 2) p.tools.splice(pickBestDiscardIndex(p.tools, 'tool', null), 1);
}

function applyDamageSim(sim, targetIdx, dmg, attacker) {
  const q = sim.players[targetIdx];
  if (!q.alive) return;
  q.heart -= dmg;
  if (q.heart <= 0) {
    q.heart = 0; q.alive = false;
    for (const k of R) { addResCap(attacker, k, q.res[k]); q.res[k] = 0; }
    for (const w of q.weapons) attacker.weapons.push(w);
    for (const t of q.tools) attacker.tools.push(t);
    q.weapons.length = 0; q.tools.length = 0;
    trimSimInv(attacker, null);
  }
}

function crownChoiceSim(sim, winnerIdx) {
  const winner = sim.players[winnerIdx];
  let best = null;
  for (const k of R) {
    let available = 0, leaderHeld = 0;
    for (let j = 0; j < 4; j++) {
      const p = sim.players[j];
      if (j !== winnerIdx && p.alive) { available += p.res[k]; if (p.res[k] > leaderHeld) leaderHeld = p.res[k]; }
    }
    const cap = 8 - winner.res[k], take = Math.min(cap, available), waste = Math.max(0, available - cap);
    const ev = expectedResourceValue(winner.res, k);
    const rareMult = (k === 'crystal' ? 1.35 : k === 'iron' || k === 'powder' ? 1.15 : 1.0);
    const score = take * W.crownTakeWeight * (0.6 + ev * 0.15) + available * W.crownDenialWeight * rareMult + leaderHeld * 0.25 * W.crownDenialWeight - waste * W.crownWastePenalty;
    if (!best || score > best.score) best = { k, score };
  }
  return best.k;
}

function runCrownSim(sim, rng) {
  let minD = 99;
  const alive = [];
  for (const p of sim.players) { if (!p.alive) continue; alive.push(p); const d = manhattan(p.pos, center); if (d < minD) minD = d; }
  if (alive.length <= 1) return;
  const cands = alive.filter(p => manhattan(p.pos, center) === minD);
  const winner = cands.length === 1 ? cands[0] : cands[Math.floor(rng() * cands.length)];
  const k = crownChoiceSim(sim, winner.index);
  let got = 0;
  for (const p of sim.players) if (p !== winner && p.alive) { got += p.res[k]; p.res[k] = 0; }
  addResCap(winner, k, got);
}

function withSimState(sim, fn) {
  const orig = state;
  state = sim;
  try { return fn(); } finally { state = orig; }
}

function chooseFastPlanSim(sim, playerIndex, roll) {
  return withSimState(sim, () => {
    const player = sim.players[playerIndex];
    const ctx = buildTurnContext(playerIndex);
    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
    const stops = enumerateStops(player, roll);
    if (!stops.length) return null;
    let best = null;
    for (let i = 0; i < stops.length; i++) {
      const pl = evaluatePlan(player, stops[i], ctx, readyCraftVal);
      if (!best || pl.score > best.score) best = pl;
    }
    return best;
  });
}

function applyPlanSim(sim, cur, plan, rng, expectedSquare) {
  const p = sim.players[cur];
  if (plan) {
    const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
    for (let s = 0; s < shoeUses; s++) { const i = p.tools.indexOf('靴'); if (i >= 0) p.tools.splice(i, 1); }
    const ropeUses = plan.ropeUses !== undefined ? plan.ropeUses : (plan.rope ? 1 : 0);
    for (let r = 0; r < ropeUses; r++) { const i = p.tools.indexOf('ロープ'); if (i >= 0) p.tools.splice(i, 1); }
    p.pos[0] = plan.x; p.pos[1] = plan.y;

    const sq = cellType(p.pos[0], p.pos[1]);
    if (sq === 'forest') {
      if (expectedSquare) { addResCap(p, 'squirrel', 1); addResCap(p, 'wood', 1); }
      else { const d = 1 + Math.floor(rng() * 6); addResCap(p, (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2)); }
    } else if (sq === 'mountain') {
      const mk = mountainResource(p.pos[0], p.pos[1]);
      if (expectedSquare) addResCap(p, mk, 1);
      else { const d = 1 + Math.floor(rng() * 6); if (d > 1) addResCap(p, mk, d <= 3 ? 1 : d <= 5 ? 2 : 3); }
    } else if (sq === 'village' && plan.craft && plan.craft.length) {
      for (const name of plan.craft) {
        const r = recipes[name];
        if (!r || !canAfford(p.res, r.cost)) continue;
        for (const ck in r.cost) p.res[ck] -= r.cost[ck];
        (r.kind === 'weapon' ? p.weapons : p.tools).push(name);
      }
      if (plan.discardWeapons) for (const dn of plan.discardWeapons) { if (p.weapons.length <= 3) break; const i = p.weapons.indexOf(dn); if (i >= 0) p.weapons.splice(i, 1); }
      if (plan.discardTools) for (const dn of plan.discardTools) { if (p.tools.length <= 2) break; const i = p.tools.indexOf(dn); if (i >= 0) p.tools.splice(i, 1); }
      trimSimInv(p, plan.attack ? plan.attack.weapon : null);
    }

    if (plan.attack) {
      const atk = plan.attack;
      let wi = atk.weaponIndex;
      if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
      if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
        const r = recipes[atk.weapon];
        p.weapons.splice(wi, 1);
        if (r.range === 'bomb') {
          const dir = atk.dir || cardinalDirs[0], bx = p.pos[0] + dir.dx * 3, by = p.pos[1] + dir.dy * 3;
          if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) {
            for (let j = 0; j < 4; j++) {
              if (j === cur) continue;
              const q = sim.players[j];
              if (q.alive && Math.abs(q.pos[0] - bx) + Math.abs(q.pos[1] - by) <= 1) applyDamageSim(sim, j, r.dmg, p);
            }
          }
        } else {
          const ti = atk.targetIndex, t = sim.players[ti];
          if (t && t.alive && canHitAt(p.pos, t.pos, atk.weapon)) {
            applyDamageSim(sim, ti, r.dmg, p);
            if (r.knock && t.alive) {
              const dest = hammerLandingPos(p.pos, t.pos);
              t.pos[0] = dest[0]; t.pos[1] = dest[1];
            }
          }
        }
      }
    }
  }

  let aliveCount = 0, lastAlive = -1;
  for (let i = 0; i < 4; i++) if (sim.players[i].alive) { aliveCount++; lastAlive = i; }
  if (aliveCount === 1) { sim.winner = lastAlive; return; }

  let next = cur;
  do { next = (next + 1) % 4; } while (!sim.players[next].alive && next !== cur);
  if (next <= cur) {
    if (sim.round % 5 === 0) runCrownSim(sim, rng);
    sim.round++;
  }
  sim.current = next;
}

function evaluateStateValue(sim, meIdx) {
  const me = sim.players[meIdx];
  if (sim.winner === meIdx) return 100.5 - sim.round * 0.004;
  if (!me.alive) return -0.5 + sim.round * 0.004;
  return predictWinProbs(sim)[meIdx] * 100.0;
}

function runSingleRollout(rootSim, playerIndex, cand, rollSeed, H) {
  const rRng = createRng(rollSeed);
  const sim = cloneSimState(rootSim);
  applyPlanSim(sim, playerIndex, cand, rRng, false);
  for (let ply = 0; ply < H && sim.winner === null && sim.players[playerIndex].alive; ply++) {
    const cur = sim.current, p = sim.players[cur];
    if (!p.alive) break;
    const d = 1 + Math.floor(rRng() * 6);
    if (d === 1) { const ex = 1 + Math.floor(rRng() * 6); addResCap(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }
    const pl = chooseFastPlanSim(sim, cur, d);
    applyPlanSim(sim, cur, pl, rRng, false);
  }
  return evaluateStateValue(sim, playerIndex);
}

function searchDuelExpectimax(rootSim, playerIndex, candidates, budgetMs) {
  const t0 = Date.now();
  let oppIdx = -1;
  for (let i = 0; i < 4; i++) if (i !== playerIndex && rootSim.players[i].alive) { oppIdx = i; break; }
  if (oppIdx < 0) return { best: candidates[0], winPct: 100, mode: 'duel' };

  const rng = createRng((rootSim.round * 2654435761 + playerIndex * 97) >>> 0);
  const topScore = candidates[0].score;
  const secondRolls = S.duel2ndPlyRolls >= 6 ? [1, 2, 3, 4, 5, 6] : S.duel2ndPlyRolls <= 2 ? [3, 4] : [1, 3, 4, 6];
  let best = candidates[0], bestVal = -1e18, bestWinPct = 50;

  for (let ci = 0; ci < candidates.length; ci++) {
    const cand = candidates[ci];
    if (ci > 0 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    const s1 = cloneSimState(rootSim);
    applyPlanSim(s1, playerIndex, cand, rng, true);
    if (s1.winner === playerIndex) return { best: cand, winPct: 100, mode: 'duel-win' };

    let expVal = 0;
    for (let oppRoll = 1; oppRoll <= 6; oppRoll++) {
      const sOpp = cloneSimState(s1);
      if (oppRoll === 1) addResCap(sOpp.players[oppIdx], 'iron', 1);
      const oppPlan = chooseFastPlanSim(sOpp, oppIdx, oppRoll);
      applyPlanSim(sOpp, oppIdx, oppPlan, rng, true);
      if (sOpp.winner === oppIdx || !sOpp.players[playerIndex].alive) { expVal += (-0.5 + sOpp.round * 0.004) / 6; continue; }
      if (sOpp.winner === playerIndex) { expVal += (100.5 - sOpp.round * 0.004) / 6; continue; }

      if (S.duelUse2ndPly) {
        let mySum = 0;
        for (const mr of secondRolls) {
          const sMe = cloneSimState(sOpp);
          if (mr === 1) addResCap(sMe.players[playerIndex], 'iron', 1);
          const myNext = chooseFastPlanSim(sMe, playerIndex, mr);
          applyPlanSim(sMe, playerIndex, myNext, rng, true);
          mySum += evaluateStateValue(sMe, playerIndex);
        }
        expVal += (mySum / secondRolls.length) / 6;
      } else {
        expVal += evaluateStateValue(sOpp, playerIndex) / 6;
      }
    }
    const total = expVal + S.duelPrior * (cand.score - topScore);
    if (total > bestVal) { bestVal = total; best = cand; bestWinPct = Math.max(0, Math.min(100, expVal)); }
  }
  return { best, winPct: bestWinPct, mode: 'VN-Expectimax' };
}

function searchMultiplayerRollout(rootSim, playerIndex, candidates, budgetMs) {
  const t0 = Date.now();
  const K = candidates.length, H = S.rolloutHorizon;
  const baseSeed = ((Date.now() & 0xffffff) ^ (rootSim.round * 2654435761)) >>> 0;

  for (let ci = 0; ci < K; ci++) {
    const sTest = cloneSimState(rootSim);
    applyPlanSim(sTest, playerIndex, candidates[ci], createRng(baseSeed + 1), false);
    if (sTest.winner === playerIndex) return { best: candidates[ci], winPct: 100, mode: 'win' };
  }

  const topScore = candidates[0].score;
  const priors = new Float64Array(K);
  for (let ci = 0; ci < K; ci++) priors[ci] = S.heuristicPrior * (candidates[ci].score - topScore);

  const maxPer = Math.max(S.rolloutMinPerCand, S.rolloutMaxPerCand);
  const totalBudget = Math.max(K * S.rolloutMinPerCand, S.rolloutBudget);
  const rollSeeds = new Uint32Array(maxPer);
  for (let n = 0; n < maxPer; n++) rollSeeds[n] = (baseSeed + (n + 1) * 1013904223) >>> 0;

  const sums = new Float64Array(K), sumSq = new Float64Array(K), counts = new Int32Array(K);
  const active = new Uint8Array(K);
  active.fill(1);
  let activeCount = K, totalDone = 0;

  const warmup = Math.min(S.rolloutMinPerCand, maxPer);
  for (let n = 0; n < warmup; n++) {
    if (n >= 1 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    const seed = rollSeeds[n];
    for (let ci = 0; ci < K; ci++) {
      const v = runSingleRollout(rootSim, playerIndex, candidates[ci], seed, H);
      sums[ci] += v; sumSq[ci] += v * v; counts[ci]++; totalDone++;
    }
  }

  const sigmaFloorSq = S.pruneSigmaFloor * S.pruneSigmaFloor;
  const calcSE = ci => {
    const n = counts[ci];
    if (n <= 1) return S.pruneSigmaFloor;
    const mu = sums[ci] / n;
    const sv = Math.max(0, (sumSq[ci] - n * mu * mu) / (n - 1));
    return Math.sqrt(Math.max(sv, sigmaFloorSq) / n);
  };

  while (totalDone < totalBudget) {
    if (budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    let leaderIdx = -1, leaderMean = -1e18;
    for (let ci = 0; ci < K; ci++) {
      if (!active[ci]) continue;
      const m = sums[ci] / counts[ci] + priors[ci];
      if (m > leaderMean) { leaderMean = m; leaderIdx = ci; }
    }
    if (leaderIdx < 0) break;

    if (activeCount > 1 && counts[leaderIdx] >= S.pruneMinSamples) {
      const leaderLCB = leaderMean - S.pruneZ * calcSE(leaderIdx);
      for (let ci = 0; ci < K; ci++) {
        if (!active[ci] || ci === leaderIdx || counts[ci] < S.pruneMinSamples) continue;
        const m = sums[ci] / counts[ci] + priors[ci];
        if (m + S.pruneZ * calcSE(ci) < leaderLCB) { active[ci] = 0; activeCount--; }
      }
    }
    if (activeCount <= 1 && counts[leaderIdx] >= S.pruneMinSamples + 1) break;

    const logT = Math.log(totalDone + 1);
    let pickIdx = -1, bestUcb = -1e18;
    for (let ci = 0; ci < K; ci++) {
      if (!active[ci] || counts[ci] >= maxPer) continue;
      const ucb = sums[ci] / counts[ci] + priors[ci] + S.ucbC * Math.sqrt(logT / counts[ci]);
      if (ucb > bestUcb) { bestUcb = ucb; pickIdx = ci; }
    }
    if (pickIdx < 0) break;

    const v = runSingleRollout(rootSim, playerIndex, candidates[pickIdx], rollSeeds[counts[pickIdx]], H);
    sums[pickIdx] += v; sumSq[pickIdx] += v * v; counts[pickIdx]++; totalDone++;
  }

  let bestIdx = 0, bestVal = -1e18;
  for (let ci = 0; ci < K; ci++) {
    if (!active[ci] || counts[ci] === 0) continue;
    const v = sums[ci] / counts[ci] + priors[ci];
    if (v > bestVal) { bestVal = v; bestIdx = ci; }
  }
  const winPct = counts[bestIdx] > 0 ? Math.max(0, Math.min(100, sums[bestIdx] / counts[bestIdx])) : 25;
  return { best: candidates[bestIdx], winPct, mode: 'VN-UCB×' + totalDone + '(最有力' + counts[bestIdx] + '回)' };
}

function choosePlanV8(player, roll) {
  const playerIndex = state.players.indexOf(player);
  const ctx = buildTurnContext(playerIndex);
  const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
  const ranked = enumerateStops(player, roll).map(n => evaluatePlan(player, n, ctx, readyCraftVal)).sort((a, b) => b.score - a.score);
  if (!ranked.length) return null;

  const topK = ctx.aliveCount === 2 ? S.duelTopK : S.rolloutTopK;
  const candidates = ranked.slice(0, topK);
  let chosen = candidates[0], searchMeta = '';

  if (candidates.length > 1) {
    const rootSim = cloneSimState(state);
    // 高速観戦モードでも演出ウェイトのみ短縮し、探索品質（UCB集中・Expectimax）は維持する
    const budget = S.timeBudgetMs;
    const res = ctx.aliveCount === 2
      ? searchDuelExpectimax(rootSim, playerIndex, candidates, budget)
      : searchMultiplayerRollout(rootSim, playerIndex, candidates, budget);
    chosen = res.best;
    searchMeta = ' [' + res.mode + ' 勝率' + res.winPct.toFixed(1) + '%]';
  }

  const ordered = [chosen, ...ranked.filter(c => c !== chosen)];
  for (const plan of ordered) {
    const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
    const path = findExactPath(player.pos, plan, roll + shoeUses * 3);
    if (path) return { ...plan, path, searchMeta };
  }
  return null;
}

async function takeTurnV8() {
  if (cpuBusy || state.winner) return;
  const p = state.players[state.current];
  if (!p || !p.isCPU) return;
  cpuBusy = true;
  try {
    if (state.phase === 'roll') await rollDice();
    await wait(15);
    const plan = choosePlanV8(p, state.moves);
    if (plan) { log(p.name + 'のValueNet探索 ' + plan.score.toFixed(2) + (plan.searchMeta || '') + '：' + key(plan.x, plan.y) + 'へ移動'); await executePlan(plan); }
    else { log(p.name + 'は停止可能マスを見つけられませんでした。'); if (state.phase === 'move') { state.moves = 0; state.phase = 'action'; await resolveSquare(); } }
    if (!state.winner && state.players[state.current] === p && (p.weapons.length > 3 || p.tools.length > 2)) {
      await trimPlayerOverflowCPU(p, null);
    }
    if (!state.winner && state.players[state.current] === p && state.phase === 'action') await endTurn();
  } catch (e) {
    console.error(e); log('CPUエラー：' + e.message);
    if (state.players[state.current] === p) await endTurn();
  } finally { cpuBusy = false; queueCPU(); }
}

AI.enumerateStops = enumerateStops; AI.choosePlan = choosePlanV8; AI.chooseDiscard = chooseDiscard;
AI.takeTurn = takeTurnV8; AI.crownChoice = crownChoice; AI.findExactPath = findExactPath;
AI.predictWinProbs = predictWinProbs; AI.searchConfig = S;
window.MaterialSurvivalAIs = window.MaterialSurvivalAIs || {};
window.MaterialSurvivalAIs['v8.0'] = AI;
window.MaterialSurvivalAI = AI;
})();
`;

  return prefix + v8Addition;
}

module.exports = {
  DEFAULT_SEARCH_CONFIG,
  createPolicy,
  exportBrowserAI
};

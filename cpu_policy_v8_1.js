/* 素材サバイバル CPU v8.1:
 *  - 土台: v8.1-base（他プレイヤー位置・行動済み/未行動・移動範囲込みの厳密王冠勝率＆奪取＋防衛スイング評価）
 *  - 末端評価: 拡張 Value Network v8.1 (159 -> 96 -> 48 -> 4, 王冠確率・行動済・実移動コスト特徴量込み)
 *  - 3〜4人戦: 王冠有望候補の別枠注入 + 王冠またぎ動的ホライゾン + クリップ付きPrior + CRN/UCB適応配分探索
 *  - 残り2人戦: 戦力優位追跡候補注入 + 全6目(1..6) 2-ply Expectimax + ValueNet v8.1
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Sim = require('./sim_engine.js');
const PolicyV6 = require('./cpu_policy.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');
const VN = require('./value_net_v8_1.js');

const {
  R, CENTER, RECIPES, CARDINAL_DIRS,
  cellType, mountainResource, manhattan, enumerateStops, findExactPath,
  canHitAt, hammerKnockDest, createRng
} = Sim;

const DEFAULT_SEARCH_CONFIG = {
  // --- 3〜4人戦 適応配分ロールアウト (CRN + UCB + 枝刈り + 王冠特化強化) ---
  adaptiveRollout: 1,
  rolloutTopK: 8,             // 基本の静的スコア上位候補数
  crownExtraK: 2,             // R4/R5で別枠注入する王冠有望候補数
  rolloutBudget: 72,          // 総ロールアウト予算
  rolloutCount: 8,            // 均等配分時（比較用）
  rolloutMinPerCand: 2,       // 全候補CRNウォームアップ回数
  rolloutMaxPerCand: 28,      // 1候補あたり最大回数
  rolloutHorizon: 6,          // 通常時の先読み手数
  crownHorizonMax: 9,         // 王冠まで残りこの手数以内なら動的延長を発動
  crownHorizonCap: 10,        // 動的延長時の最大先読み手数
  ucbC: 13.5,                 // UCB 探索係数（勝率%スケール）
  pruneMinSamples: 3,         // 枝刈り開始サンプル数
  pruneZ: 1.65,               // 信頼区間倍率
  pruneSigmaFloor: 7.5,       // 標準誤差下限
  heuristicPrior: 0.08,       // 静的スコアの微小安定化重み
  priorMaxPenalty: 1.25,      // 注入候補が不当に不利にならないためのPrior下限クリップ(%)
  timeBudgetMs: 240,          // ブラウザ1ターンあたりの探索上限時間(ms)

  // --- 残り2人戦 (タイマン) 厳密 2-ply Expectimax ---
  duelTopK: 8,
  duelChaseExtraK: 2,         // 戦力優位時に別枠注入する積極追跡候補数
  duelUse2ndPly: 1,
  duel2ndPlyRolls: 6,         // 2手目は1..6全目を厳密平均
  duelPrior: 0.06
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
    for (let s = 0; s < shoeUses; s++) { const idx = p.tools.indexOf('靴'); if (idx >= 0) p.tools.splice(idx, 1); }
    const ropeUses = plan.ropeUses !== undefined ? plan.ropeUses : (plan.rope ? 1 : 0);
    for (let r = 0; r < ropeUses; r++) { const idx = p.tools.indexOf('ロープ'); if (idx >= 0) p.tools.splice(idx, 1); }
    p.pos[0] = plan.x;
    p.pos[1] = plan.y;

    const sq = cellType(p.pos[0], p.pos[1]);
    if (sq === 'forest') {
      if (expectedSquare) { addResCapped(p, 'squirrel', 1); addResCapped(p, 'wood', 1); }
      else { const d = 1 + Math.floor(rng() * 6); addResCapped(p, (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2)); }
    } else if (sq === 'mountain') {
      const mk = mountainResource(p.pos[0], p.pos[1]);
      if (expectedSquare) addResCapped(p, mk, 1);
      else { const d = 1 + Math.floor(rng() * 6); if (d > 1) addResCapped(p, mk, d <= 3 ? 1 : d <= 5 ? 2 : 3); }
    } else if (sq === 'village' && plan.craft && plan.craft.length) {
      for (let ci = 0; ci < plan.craft.length; ci++) {
        const name = plan.craft[ci], r = RECIPES[name];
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
      if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
      if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
        const r = RECIPES[atk.weapon];
        p.weapons.splice(wi, 1);
        if (r.range === 'bomb') {
          const dir = atk.dir || CARDINAL_DIRS[0];
          const bx = p.pos[0] + dir.dx * 3, by = p.pos[1] + dir.dy * 3;
          if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) {
            for (let j = 0; j < 4; j++) {
              if (j === cur) continue;
              const q = simState.players[j];
              if (q.alive && Math.abs(q.pos[0] - bx) + Math.abs(q.pos[1] - by) <= 1) applyDamageSim(simState, j, r.dmg, p, fastPolicy);
            }
          }
        } else {
          const ti = atk.targetIndex, t = simState.players[ti];
          if (t && t.alive && canHitAt(p.pos, t.pos, atk.weapon)) {
            const dx = t.pos[0] - p.pos[0], dy = t.pos[1] - p.pos[1];
            applyDamageSim(simState, ti, r.dmg, p, fastPolicy);
            if (r.knock && t.alive) {
              const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
              if (sx !== 0 || sy !== 0) {
                const dest = hammerKnockDest(t.pos, sx, sy);
                t.pos[0] = dest[0]; t.pos[1] = dest[1];
              }
            }
          }
        }
      }
    }
  }

  let aliveCount = 0, lastAlive = -1;
  for (let i = 0; i < 4; i++) if (simState.players[i].alive) { aliveCount++; lastAlive = i; }
  if (aliveCount === 1) { simState.winner = lastAlive; return; }

  let next = cur;
  do { next = (next + 1) % 4; } while (!simState.players[next].alive && next !== cur);
  if (next <= cur) {
    if (simState.round % 5 === 0) runCrownEventSim(simState, fastPolicy, rng);
    simState.round++;
  }
  simState.current = next;
}

const tmpProbs = new Float32Array(4);

function evaluateStateValueNet(simState, meIdx, valueNet) {
  const me = simState.players[meIdx];
  if (simState.winner === meIdx) return 100.5 - simState.round * 0.004;
  if (!me.alive) return -0.5 + simState.round * 0.004;
  VN.predictWinProbs(valueNet, simState, tmpProbs);
  return tmpProbs[meIdx] * 100.0;
}

/**
 * 候補抽出：基本の上位K手に加え、王冠直前（R4/R5）には王冠有望手、
 * タイマン優位時には距離詰め追跡手を別枠注入して足切りを防止
 */
function selectCandidates(fastPolicy, state, playerIndex, roll, aliveCount, cfg) {
  const ranked = fastPolicy.rankPlans(state, playerIndex, roll);
  if (!ranked.length) return [];

  const baseK = aliveCount === 2 ? cfg.duelTopK : cfg.rolloutTopK;
  const selected = ranked.slice(0, baseK);
  if (ranked.length <= baseK) return selected;

  const rest = ranked.slice(baseK);
  const pickedSet = new Set(selected);

  if (aliveCount >= 3) {
    // 王冠直前（R4/R5）: 王冠有望手を最大 crownExtraK 手注入
    const crownRem = (5 - (state.round % 5)) % 5;
    if ((crownRem === 0 || crownRem === 1) && cfg.crownExtraK > 0) {
      const scored = [];
      for (let i = 0; i < rest.length; i++) {
        const c = rest[i];
        if ((c.crownWinProb || 0) < 0.15) continue;
        const cScore = (c.crownWinProb || 0) * 26.0 - (c.threat || 0) * 0.45 + (c.attack ? c.attack.score * 0.35 : 0);
        scored.push({ c, cScore });
      }
      scored.sort((a, b) => b.cScore - a.cScore);
      let added = 0;
      for (let i = 0; i < scored.length && added < cfg.crownExtraK; i++) {
        if (!pickedSet.has(scored[i].c)) {
          selected.push(scored[i].c);
          pickedSet.add(scored[i].c);
          added++;
        }
      }
    }
  } else if (aliveCount === 2 && cfg.duelChaseExtraK > 0) {
    // タイマン: 自分が戦力優位（HPまたは2ダメ武器優位）なら距離詰め追跡手を最大 duelChaseExtraK 手注入
    const me = state.players[playerIndex];
    let opp = null;
    for (let i = 0; i < 4; i++) if (i !== playerIndex && state.players[i].alive) { opp = state.players[i]; break; }
    if (opp) {
      const myHas2 = me.weapons.some(wn => RECIPES[wn] && RECIPES[wn].dmg >= 2);
      const hasAdv = (me.heart > opp.heart) || (me.heart === opp.heart && myHas2 && me.weapons.length >= opp.weapons.length);
      if (hasAdv) {
        const scored = rest.map(c => {
          const dist = Math.abs(c.x - opp.pos[0]) + Math.abs(c.y - opp.pos[1]);
          return { c, chaseScore: -dist * 2.5 - (c.threat || 0) * 0.6 + (c.attack ? c.attack.score * 0.5 : 0) };
        }).sort((a, b) => b.chaseScore - a.chaseScore);
        let added = 0;
        for (let i = 0; i < scored.length && added < cfg.duelChaseExtraK; i++) {
          if (!pickedSet.has(scored[i].c)) {
            selected.push(scored[i].c);
            pickedSet.add(scored[i].c);
            added++;
          }
        }
      }
    }
  }

  return selected;
}

/**
 * 王冠イベントをまたぐための動的ロールアウトホライゾン計算
 */
function computeDynamicHorizon(state, playerIndex, aliveCount, cfg) {
  let H = cfg.rolloutHorizon;
  const crownRem = (5 - (state.round % 5)) % 5; // 0=R5, 1=R4
  if (crownRem <= 1) {
    let remAfterMe = 0;
    for (let i = playerIndex + 1; i < 4; i++) if (state.players[i].alive) remAfterMe++;
    const pliesAfterMe = crownRem * aliveCount + remAfterMe;
    if (pliesAfterMe >= 1 && pliesAfterMe <= cfg.crownHorizonMax) {
      // 王冠イベントが発動し終わった直後（+1手）まで必ず届かせる
      const needed = Math.min(cfg.crownHorizonCap, pliesAfterMe + 1);
      if (needed > H) H = needed;
    }
  }
  return H;
}

function createPolicy(baseWeights = null, valueNet = null, customSearchConfig = {}, customCrownParams = {}, noiseScale = 0.0) {
  let w = baseWeights;
  if (!w) {
    const bp = path.join(__dirname, 'best_weights.json');
    w = fs.existsSync(bp) ? JSON.parse(fs.readFileSync(bp, 'utf8')) : PolicyV6.DEFAULT_WEIGHTS;
  }
  let net = valueNet;
  if (!net) {
    const np = path.join(__dirname, 'v8_1_valuenet.json');
    if (!fs.existsSync(np)) throw new Error('v8_1_valuenet.json not found. Run train_v8_1_valuenet.js first.');
    net = VN.loadNetJson(np);
  }
  const cfg = { ...DEFAULT_SEARCH_CONFIG, ...customSearchConfig };
  const cp = { ...BaseV81.DEFAULT_CROWN_PARAMS, ...customCrownParams };
  const fastPolicy = BaseV81.createPolicy(w, cp, 0.0);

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

  function searchDuelExpectimax(state, playerIndex, candidates, rng, budgetMs) {
    const t0 = Date.now();
    let oppIdx = -1;
    for (let i = 0; i < 4; i++) if (i !== playerIndex && state.players[i].alive) { oppIdx = i; break; }
    if (oppIdx < 0) return candidates[0];

    const topScore = candidates[0].score;
    const secondRolls = cfg.duel2ndPlyRolls >= 6 ? [1, 2, 3, 4, 5, 6] : cfg.duel2ndPlyRolls <= 2 ? [3, 4] : [1, 3, 4, 6];
    let bestCand = candidates[0], bestVal = -1e18;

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
          expVal += (-0.5 + sOpp.round * 0.004) / 6; continue;
        }
        if (sOpp.winner === playerIndex) {
          expVal += (100.5 - sOpp.round * 0.004) / 6; continue;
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

      const prior = Math.max(-cfg.priorMaxPenalty, cfg.duelPrior * (cand.score - topScore));
      const total = expVal + prior;
      if (total > bestVal) { bestVal = total; bestCand = cand; }
    }
    return bestCand;
  }

  function searchMultiplayerRollout(state, playerIndex, aliveCount, candidates, rng, budgetMs) {
    const t0 = Date.now();
    const K = candidates.length;
    const H = computeDynamicHorizon(state, playerIndex, aliveCount, cfg);
    const baseSeed = Math.floor((rng ? rng() : Math.random()) * 0x7fffffff) ^ (state.round * 2654435761);

    for (let ci = 0; ci < K; ci++) {
      const sTest = cloneSimState(state);
      applyPlanSim(sTest, playerIndex, candidates[ci], fastPolicy, createRng(baseSeed + 1), false);
      if (sTest.winner === playerIndex) return candidates[ci];
    }

    const topScore = candidates[0].score;
    const priors = new Float64Array(K);
    for (let ci = 0; ci < K; ci++) {
      priors[ci] = Math.max(-cfg.priorMaxPenalty, cfg.heuristicPrior * (candidates[ci].score - topScore));
    }

    if (!cfg.adaptiveRollout) {
      const N = cfg.rolloutCount;
      const sums = new Float64Array(K), counts = new Int32Array(K);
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

    const maxPer = Math.max(cfg.rolloutMinPerCand, cfg.rolloutMaxPerCand);
    const totalBudget = Math.max(K * cfg.rolloutMinPerCand, cfg.rolloutBudget);
    const rollSeeds = new Uint32Array(maxPer);
    for (let n = 0; n < maxPer; n++) rollSeeds[n] = (baseSeed + (n + 1) * 1013904223) >>> 0;

    const sums = new Float64Array(K), sumSq = new Float64Array(K), counts = new Int32Array(K);
    const active = new Uint8Array(K);
    active.fill(1);
    let activeCount = K, totalDone = 0;

    const warmup = Math.min(cfg.rolloutMinPerCand, maxPer);
    for (let n = 0; n < warmup; n++) {
      if (n >= 1 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
      const seed = rollSeeds[n];
      for (let ci = 0; ci < K; ci++) {
        const v = runSingleRollout(state, playerIndex, candidates[ci], seed, H);
        sums[ci] += v; sumSq[ci] += v * v; counts[ci]++; totalDone++;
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

    while (totalDone < totalBudget) {
      if (budgetMs > 0 && Date.now() - t0 >= budgetMs) break;

      let leaderIdx = -1, leaderMean = -1e18;
      for (let ci = 0; ci < K; ci++) {
        if (!active[ci]) continue;
        const m = sums[ci] / counts[ci] + priors[ci];
        if (m > leaderMean) { leaderMean = m; leaderIdx = ci; }
      }
      if (leaderIdx < 0) break;

      if (activeCount > 1 && counts[leaderIdx] >= cfg.pruneMinSamples) {
        const leaderLCB = leaderMean - cfg.pruneZ * calcSE(leaderIdx);
        for (let ci = 0; ci < K; ci++) {
          if (!active[ci] || ci === leaderIdx || counts[ci] < cfg.pruneMinSamples) continue;
          const m = sums[ci] / counts[ci] + priors[ci];
          if (m + cfg.pruneZ * calcSE(ci) < leaderLCB) { active[ci] = 0; activeCount--; }
        }
      }

      if (activeCount <= 1 && counts[leaderIdx] >= cfg.pruneMinSamples + 1) break;

      const logT = Math.log(totalDone + 1);
      let pickIdx = -1, bestUcb = -1e18;
      for (let ci = 0; ci < K; ci++) {
        if (!active[ci] || counts[ci] >= maxPer) continue;
        const ucb = sums[ci] / counts[ci] + priors[ci] + cfg.ucbC * Math.sqrt(logT / counts[ci]);
        if (ucb > bestUcb) { bestUcb = ucb; pickIdx = ci; }
      }
      if (pickIdx < 0) break;

      const v = runSingleRollout(state, playerIndex, candidates[pickIdx], rollSeeds[counts[pickIdx]], H);
      sums[pickIdx] += v; sumSq[pickIdx] += v * v; counts[pickIdx]++; totalDone++;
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

    const candidates = selectCandidates(fastPolicy, state, playerIndex, roll, aliveCount, cfg);
    if (!candidates.length) return null;

    let chosen = candidates[0];
    if (candidates.length > 1) {
      const useRng = rng || Math.random;
      const budget = cfg.timeBudgetMs || 0;
      if (aliveCount === 2) {
        chosen = searchDuelExpectimax(state, playerIndex, candidates, useRng, budget);
      } else {
        chosen = searchMultiplayerRollout(state, playerIndex, aliveCount, candidates, useRng, budget);
      }
    }

    if (noiseScale > 0 && rng) chosen = { ...chosen, score: chosen.score + rng() * noiseScale };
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
    crownParams: cp,
    valueNet: net,
    searchConfig: cfg,
    choosePlan,
    chooseDiscard: fastPolicy.chooseDiscard,
    crownChoice: fastPolicy.crownChoice,
    predictWinProbs: (st, out) => VN.predictWinProbs(net, st, out)
  };
}

/**
 * ブラウザ版スタンドアロンJS (cpu_ai_v8_1_crown.js) を生成
 */
function exportBrowserAI(baseWeights, valueNet, searchConfig = DEFAULT_SEARCH_CONFIG, crownParams = BaseV81.DEFAULT_CROWN_PARAMS) {
  const baseSrc = BaseV81.exportBrowserBase(baseWeights, crownParams);
  const cfgJson = JSON.stringify({ ...DEFAULT_SEARCH_CONFIG, ...searchConfig }, null, 2);
  const vnCode = VN.getBrowserValueNetCode(valueNet);

  const marker = "// === V8_1_MARKER ===";
  const idx = baseSrc.lastIndexOf(marker);
  if (idx < 0) throw new Error('exportBrowserBase marker not found');

  const prefix = baseSrc.slice(0, idx);
  const v81Addition = `
// === v8.1 Value Network & 動的ホライゾン適応探索エンジン ===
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
    const ev = expectedResourceValue(winner.res, k), sw = resourceStrategicWeight(k);
    const score = take * CP.crownChoiceTakeBoost * sw * (0.7 + ev * 0.16) + available * W.crownDenialWeight * CP.crownChoiceDenialMult * sw + leaderHeld * 0.28 * W.crownDenialWeight * sw - waste * W.crownWastePenalty;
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

function computeDynamicHorizon(sim, playerIndex, aliveCount) {
  let H = S.rolloutHorizon;
  const crownRem = (5 - (sim.round % 5)) % 5;
  if (crownRem <= 1) {
    let remAfterMe = 0;
    for (let i = playerIndex + 1; i < 4; i++) if (sim.players[i].alive) remAfterMe++;
    const pliesAfterMe = crownRem * aliveCount + remAfterMe;
    if (pliesAfterMe >= 1 && pliesAfterMe <= S.crownHorizonMax) {
      const needed = Math.min(S.crownHorizonCap, pliesAfterMe + 1);
      if (needed > H) H = needed;
    }
  }
  return H;
}

function selectCandidatesV81(ranked, playerIndex, aliveCount) {
  const baseK = aliveCount === 2 ? S.duelTopK : S.rolloutTopK;
  const selected = ranked.slice(0, baseK);
  if (ranked.length <= baseK) return selected;
  const rest = ranked.slice(baseK);
  const pickedSet = new Set(selected);

  if (aliveCount >= 3) {
    const crownRem = (5 - (state.round % 5)) % 5;
    if ((crownRem === 0 || crownRem === 1) && S.crownExtraK > 0) {
      const scored = [];
      for (const c of rest) {
        if ((c.crownWinProb || 0) < 0.15) continue;
        scored.push({ c, s: (c.crownWinProb || 0) * 26.0 - (c.threat || 0) * 0.45 + (c.attack ? c.attack.score * 0.35 : 0) });
      }
      scored.sort((a, b) => b.s - a.s);
      let added = 0;
      for (let i = 0; i < scored.length && added < S.crownExtraK; i++) {
        if (!pickedSet.has(scored[i].c)) { selected.push(scored[i].c); pickedSet.add(scored[i].c); added++; }
      }
    }
  } else if (aliveCount === 2 && S.duelChaseExtraK > 0) {
    const me = state.players[playerIndex];
    const opp = state.players.find((q, i) => i !== playerIndex && q.alive);
    if (opp) {
      const myHas2 = me.weapons.some(wn => recipes[wn] && recipes[wn].dmg >= 2);
      if (me.heart > opp.heart || (me.heart === opp.heart && myHas2 && me.weapons.length >= opp.weapons.length)) {
        const scored = rest.map(c => ({
          c, s: -(Math.abs(c.x - opp.pos[0]) + Math.abs(c.y - opp.pos[1])) * 2.5 - (c.threat || 0) * 0.6 + (c.attack ? c.attack.score * 0.5 : 0)
        })).sort((a, b) => b.s - a.s);
        let added = 0;
        for (let i = 0; i < scored.length && added < S.duelChaseExtraK; i++) {
          if (!pickedSet.has(scored[i].c)) { selected.push(scored[i].c); pickedSet.add(scored[i].c); added++; }
        }
      }
    }
  }
  return selected;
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
    const prior = Math.max(-S.priorMaxPenalty, S.duelPrior * (cand.score - topScore));
    const total = expVal + prior;
    if (total > bestVal) { bestVal = total; best = cand; bestWinPct = Math.max(0, Math.min(100, expVal)); }
  }
  return { best, winPct: bestWinPct, mode: 'VN8.1-Expectimax' };
}

function searchMultiplayerRollout(rootSim, playerIndex, aliveCount, candidates, budgetMs) {
  const t0 = Date.now();
  const K = candidates.length;
  const H = computeDynamicHorizon(rootSim, playerIndex, aliveCount);
  const baseSeed = ((Date.now() & 0xffffff) ^ (rootSim.round * 2654435761)) >>> 0;

  for (let ci = 0; ci < K; ci++) {
    const sTest = cloneSimState(rootSim);
    applyPlanSim(sTest, playerIndex, candidates[ci], createRng(baseSeed + 1), false);
    if (sTest.winner === playerIndex) return { best: candidates[ci], winPct: 100, mode: 'win' };
  }

  const topScore = candidates[0].score;
  const priors = new Float64Array(K);
  for (let ci = 0; ci < K; ci++) priors[ci] = Math.max(-S.priorMaxPenalty, S.heuristicPrior * (candidates[ci].score - topScore));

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
  return { best: candidates[bestIdx], winPct, mode: 'VN8.1-H' + H + '×' + totalDone + '(最有力' + counts[bestIdx] + '回)' };
}

function choosePlanV81(player, roll) {
  const playerIndex = state.players.indexOf(player);
  const ctx = buildTurnContext(playerIndex);
  const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
  const ranked = enumerateStops(player, roll).map(n => evaluatePlan(player, n, ctx, readyCraftVal)).sort((a, b) => b.score - a.score);
  if (!ranked.length) return null;

  const candidates = selectCandidatesV81(ranked, playerIndex, ctx.aliveCount);
  let chosen = candidates[0], searchMeta = '';

  if (candidates.length > 1) {
    const rootSim = cloneSimState(state);
    const budget = S.timeBudgetMs;
    const res = ctx.aliveCount === 2
      ? searchDuelExpectimax(rootSim, playerIndex, candidates, budget)
      : searchMultiplayerRollout(rootSim, playerIndex, ctx.aliveCount, candidates, budget);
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

async function takeTurnV81() {
  if (cpuBusy || state.winner) return;
  const p = state.players[state.current];
  if (!p || !p.isCPU) return;
  cpuBusy = true;
  try {
    if (state.phase === 'roll') await rollDice();
    await wait(15);
    const plan = choosePlanV81(p, state.moves);
    if (plan) { log(p.name + 'のv8.1探索 ' + plan.score.toFixed(2) + (plan.searchMeta || '') + '：' + key(plan.x, plan.y) + 'へ移動'); await executePlan(plan); }
    else { log(p.name + 'は停止可能マスを見つけられませんでした。'); if (state.phase === 'move') { state.moves = 0; state.phase = 'action'; await resolveSquare(); } }
    if (!state.winner && state.players[state.current] === p && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowCPU(p, null);
    if (!state.winner && state.players[state.current] === p && state.phase === 'action') await endTurn();
  } catch (e) {
    console.error(e); log('CPUエラー：' + e.message);
    if (state.players[state.current] === p) await endTurn();
  } finally { cpuBusy = false; queueCPU(); }
}

AI.enumerateStops = enumerateStops; AI.choosePlan = choosePlanV81; AI.chooseDiscard = chooseDiscard;
AI.takeTurn = takeTurnV81; AI.crownChoice = crownChoice; AI.findExactPath = findExactPath;
AI.predictWinProbs = predictWinProbs; AI.searchConfig = S;
window.MaterialSurvivalAIs = window.MaterialSurvivalAIs || {};
window.MaterialSurvivalAIs['v8.1'] = AI;
window.MaterialSurvivalAI = AI;
})();
`;

  return prefix + v81Addition;
}

module.exports = {
  DEFAULT_SEARCH_CONFIG,
  createPolicy,
  exportBrowserAI
};

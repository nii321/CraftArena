/* 素材サバイバル CPU v7.1: v7.0先読み探索 + 残り2人・戦力優位時の積極追跡（＆劣勢時カイティング） */
'use strict';

const fs = require('fs');
const path = require('path');
const Sim = require('./sim_engine.js');
const PolicyV6 = require('./cpu_policy.js');
const PolicyV7 = require('./cpu_policy_v7.js');

const {
  C, CELL_COUNT, R, CENTER, RECIPES, CARDINAL_DIRS,
  DIST_COST, DIST_TO_VILLAGE, MOBILITY_SCORE,
  cellType, mountainResource, manhattan, enumerateStops, findExactPath,
  canHitAt, hammerKnockDest, createRng
} = Sim;

// v7.1 設定（v7.0ベース + タイマン戦力優位追跡パラメータ：HP1個分<20.25未満に抑制＆タイマン限定）
const DEFAULT_V71_CONFIG = {
  ...PolicyV7.DEFAULT_SEARCH_CONFIG,
  duelTopK: 9,                  // Expectimax候補上限（v6上位6 + 追跡上位3の重複排除）
  duelAdvHpWeight: 1.15,        // 優位判定：HP差の重み
  duelAdvWeaponWeight: 0.16,    // 優位判定：武器バッグ価値差の重み
  duelAdvToolWeight: 0.12,      // 優位判定：道具バッグ価値差の重み
  duelLethalBoost: 1.40,        // 優位判定：1撃キル武器所持時の増幅倍率
  duelChaseRankWeight: 3.5,     // 候補抽出時の距離詰め加点
  duelChaseProgressWeight: 0.75,// 現在地より距離を縮めた量への加点
  duelStateChaseWeight: 2.6,    // Expectimax末端評価：優位時の距離詰め加点（上限+13.0 < HP1個分20.25）
  duelStateEvadeWeight: 1.6     // Expectimax末端評価：劣勢時の距離確保（引き撃ち・立て直し）
};

const DUEL_TUNABLE_KEYS = [
  'duelAdvHpWeight',
  'duelAdvWeaponWeight',
  'duelAdvToolWeight',
  'duelLethalBoost',
  'duelChaseRankWeight',
  'duelChaseProgressWeight',
  'duelStateChaseWeight',
  'duelStateEvadeWeight'
];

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
    if (simState.round % 5 === 0) runCrownEventSim(simState, fastPolicy, rng);
    simState.round++;
  }
  simState.current = next;
}

function baseItemVal(name, w) {
  switch (name) {
    case '魔法の杖': return w.val_staff;
    case '剣': return w.val_sword;
    case '銃砲': return w.val_gun;
    case '爆弾': return w.val_bomb;
    case '弓矢': return w.val_bow;
    case 'ハンマー': return w.val_hammer;
    case '棍棒': return w.val_club;
    case 'ロープ': return w.val_rope;
    case '靴': return w.val_shoe;
    default: return 2.0;
  }
}

function bagVal(items, kind, w) {
  const n = items.length;
  if (!n) return 0;
  let s = 0;
  if (kind === 'weapon') {
    s += w.bonusFirstWeapon;
    for (let i = 0; i < n; i++) {
      s += baseItemVal(items[i], w);
      for (let j = 0; j < i; j++) if (items[j] === items[i]) { s -= w.duplicateWeaponPenalty; break; }
    }
  } else {
    let hr = false, hs = false;
    for (let i = 0; i < n; i++) {
      s += baseItemVal(items[i], w);
      if (items[i] === 'ロープ') hr = true;
      else if (items[i] === '靴') hs = true;
    }
    if (hr) s += w.bonusFirstRope;
    if (hs) s += w.bonusFirstShoe;
  }
  return s;
}

function maxWeaponDmg(weapons) {
  let m = 0;
  for (let i = 0; i < weapons.length; i++) {
    const r = RECIPES[weapons[i]];
    if (r && r.dmg > m) m = r.dmg;
  }
  return m;
}

// 残り2人時の戦力優位度（HP・武器・道具の総合優位スコア、0〜5.0）
function computeDuelAdvantage(me, opp, w, cfg = DEFAULT_V71_CONFIG) {
  if (!me.weapons || me.weapons.length === 0) return 0;
  // HP1で相手が武器持ちの即死リスク時は無謀な突撃をしない
  if (me.heart <= 1 && opp.weapons && opp.weapons.length > 0) return 0;

  const hpDiff = (me.heart - opp.heart) * cfg.duelAdvHpWeight;
  const wDiff = (bagVal(me.weapons, 'weapon', w) - bagVal(opp.weapons, 'weapon', w)) * cfg.duelAdvWeaponWeight;
  const tDiff = (bagVal(me.tools, 'tool', w) - bagVal(opp.tools, 'tool', w)) * cfg.duelAdvToolWeight;
  let adv = hpDiff + wDiff + tDiff;

  // 自分が1撃キル武器を所持していれば追跡価値を増幅
  const myMaxD = maxWeaponDmg(me.weapons);
  if (myMaxD >= opp.heart && adv > 0) {
    adv *= cfg.duelLethalBoost;
  } else if (myMaxD >= opp.heart && me.heart >= 2 && adv > -0.4) {
    adv = Math.max(adv, 0.75);
  }
  if (adv <= 0) return 0;
  return adv > 5.0 ? 5.0 : adv;
}

function pairMoveDist(posA, posB) {
  const cA = posA[1] * C + posA[0];
  const cB = posB[1] * C + posB[0];
  const d = DIST_COST[cA][cB];
  return d < 255 ? d : manhattan(posA, posB);
}

function evaluateStateValueV71(simState, meIdx, w, cfg, allowDuelChase = false) {
  const me = simState.players[meIdx];
  if (simState.winner === meIdx) return 1000.0 - simState.round * 0.4;
  if (!me.alive) return -1000.0 + simState.round * 1.5;

  const tc = 5 - (simState.round % 5);
  const crownFactor = (tc === 5 || tc <= 1) ? 1.8 : 0.35;

  let myPow = 0;
  let maxEnemyPow = -1e9;
  let sumEnemyPow = 0;
  let enemyCount = 0;
  let singleOpp = null;

  for (let i = 0; i < 4; i++) {
    const p = simState.players[i];
    if (!p.alive) continue;

    let pow = p.heart >= 3 ? cfg.stateHp3 : p.heart === 2 ? cfg.stateHp2 : cfg.stateHp1;
    pow += bagVal(p.weapons, 'weapon', w) * cfg.stateWeaponMult;
    pow += bagVal(p.tools, 'tool', w) * cfg.stateToolMult;

    const resScore =
      p.res.squirrel * 0.9 +
      p.res.wood * 0.9 +
      p.res.iron * 1.35 +
      p.res.powder * 1.25 +
      p.res.crystal * 1.85;
    pow += resScore * cfg.stateResMult;

    const pCell = p.pos[1] * C + p.pos[0];
    let canHigh = 0;
    if (p.res.crystal >= 2 && p.res.iron >= 1) canHigh = Math.max(canHigh, w.val_staff);
    if (p.res.crystal >= 1 && p.res.powder >= 1 && p.res.iron >= 1) canHigh = Math.max(canHigh, w.val_gun);
    if (p.res.iron >= 1 && p.res.wood >= 1 && p.res.squirrel >= 1) canHigh = Math.max(canHigh, w.val_sword);
    if (canHigh > 0) {
      const dv = DIST_TO_VILLAGE[pCell];
      pow += (canHigh * cfg.stateReadyCraftMult) / (1 + (dv < 255 ? dv : 10) * 0.25);
    }

    pow += (12 - manhattan(p.pos, CENTER)) * cfg.stateCrownMult * crownFactor;
    pow += MOBILITY_SCORE[pCell] * cfg.stateMobilityMult;

    if (i === meIdx) {
      myPow = pow;
    } else {
      enemyCount++;
      singleOpp = p;
      sumEnemyPow += pow;
      if (pow > maxEnemyPow) maxEnemyPow = pow;
    }
  }

  if (enemyCount === 0) return 1000.0;
  if (enemyCount === 1 && singleOpp) {
    let score = (myPow - maxEnemyPow) * 1.35;
    // v7.1: 現在すでに残り2人（タイマン）のターンに限り、優位追跡 / 劣勢カイティングを適用
    if (allowDuelChase) {
      const dist = pairMoveDist(me.pos, singleOpp.pos);
      const closeFrac = (20 - Math.min(20, dist)) / 20;
      const myAdv = computeDuelAdvantage(me, singleOpp, w, cfg);
      if (myAdv > 0) {
        score += myAdv * cfg.duelStateChaseWeight * closeFrac;
      } else {
        const oppAdv = computeDuelAdvantage(singleOpp, me, w, cfg);
        if (oppAdv > 0) {
          score -= oppAdv * cfg.duelStateEvadeWeight * closeFrac;
        }
      }
    }
    return score;
  }

  const avgEnemyPow = sumEnemyPow / enemyCount;
  return (
    (myPow - maxEnemyPow) * cfg.stateLeaderWeight +
    (myPow - avgEnemyPow) * cfg.stateAvgEnemyWeight -
    (enemyCount - 1) * cfg.stateAlivePenalty
  );
}

// 残り2人時：v6上位6手 + 積極追跡スコア上位3手（重複排除）をExpectimaxへ渡す
function selectDuelCandidates(allRanked, me, opp, w, cfg) {
  const duelAdv = computeDuelAdvantage(me, opp, w, cfg);
  if (duelAdv <= 0 || allRanked.length <= cfg.duelTopK) {
    return { candidates: allRanked.slice(0, cfg.duelTopK), duelAdv };
  }

  const startDist = pairMoveDist(me.pos, opp.pos);
  const chosen = [];
  const seen = new Set();
  const baseTake = Math.min(6, allRanked.length);
  for (let i = 0; i < baseTake; i++) {
    const c = allRanked[i];
    const cid = (c.y * C + c.x) * 4 + (c.shoeUses ? 2 : 0) + (c.ropeUses ? 1 : 0);
    seen.add(cid);
    chosen.push(c);
  }

  // 追跡加点を含めたランキングから上位を補完（遠距離でも距離を詰める手を必ずExpectimax対象に入れる）
  const chaseRanked = allRanked.map(c => {
    const d = pairMoveDist([c.x, c.y], opp.pos);
    const progress = Math.max(0, startDist - d);
    const chaseBonus =
      duelAdv * cfg.duelChaseRankWeight * (18 - Math.min(18, d)) / 18 +
      progress * duelAdv * cfg.duelChaseProgressWeight;
    return { c, chaseScore: c.score + chaseBonus };
  }).sort((a, b) => b.chaseScore - a.chaseScore);

  for (let i = 0; i < chaseRanked.length && chosen.length < cfg.duelTopK; i++) {
    const c = chaseRanked[i].c;
    const cid = (c.y * C + c.x) * 4 + (c.shoeUses ? 2 : 0) + (c.ropeUses ? 1 : 0);
    if (seen.has(cid)) continue;
    seen.add(cid);
    chosen.push(c);
  }
  return { candidates: chosen, duelAdv };
}

function createPolicy(baseWeights = null, customConfig = {}, noiseScale = 0.0) {
  let w = baseWeights;
  if (!w) {
    const bp = path.join(__dirname, 'best_weights.json');
    w = fs.existsSync(bp) ? JSON.parse(fs.readFileSync(bp, 'utf8')) : PolicyV6.DEFAULT_WEIGHTS;
  }
  const cfg = { ...DEFAULT_V71_CONFIG, ...customConfig };
  const fastPolicy = PolicyV6.createPolicy(w, 0.0);

  function searchDuelExpectimax(state, playerIndex, oppIdx, candidates, duelAdv, rng, budgetMs) {
    const t0 = Date.now();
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
          expVal += (-1000.0 + sOpp.round * 1.5) / 6;
          continue;
        }
        if (sOpp.winner === playerIndex) {
          expVal += (1000.0 - sOpp.round * 0.4) / 6;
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
            myRespSum += evaluateStateValueV71(sMe, playerIndex, w, cfg, true);
          }
          expVal += (myRespSum / secondRolls.length) / 6;
        } else {
          expVal += evaluateStateValueV71(sOpp, playerIndex, w, cfg, true) / 6;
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

  function searchMultiplayerRollout(state, playerIndex, candidates, rng, budgetMs) {
    const t0 = Date.now();
    const K = candidates.length;
    const N = cfg.rolloutCount;
    const H = cfg.rolloutHorizon;
    const sums = new Float64Array(K);
    const counts = new Int32Array(K);
    const baseSeed = Math.floor((rng ? rng() : Math.random()) * 0x7fffffff) ^ (state.round * 2654435761);

    for (let ci = 0; ci < K; ci++) {
      const sTest = cloneSimState(state);
      applyPlanSim(sTest, playerIndex, candidates[ci], fastPolicy, createRng(baseSeed + 1), false);
      if (sTest.winner === playerIndex) return candidates[ci];
    }

    for (let n = 0; n < N; n++) {
      if (n >= 2 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
      const rollSeed = (baseSeed + (n + 1) * 1013904223) >>> 0;
      for (let ci = 0; ci < K; ci++) {
        const rRng = createRng(rollSeed);
        const sim = cloneSimState(state);
        applyPlanSim(sim, playerIndex, candidates[ci], fastPolicy, rRng, false);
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
        sums[ci] += evaluateStateValueV71(sim, playerIndex, w, cfg, false);
        counts[ci]++;
      }
    }

    const topScore = candidates[0].score;
    let bestIdx = 0, bestVal = -1e18;
    for (let ci = 0; ci < K; ci++) {
      const avg = counts[ci] > 0 ? sums[ci] / counts[ci] : 0;
      const v = avg + cfg.heuristicPrior * (candidates[ci].score - topScore);
      if (v > bestVal) { bestVal = v; bestIdx = ci; }
    }
    return candidates[bestIdx];
  }

  function choosePlan(state, playerIndex, roll, verifyPath = false, rng = null) {
    const player = state.players[playerIndex];
    let aliveCount = 0, oppIdx = -1;
    for (let i = 0; i < 4; i++) {
      if (state.players[i].alive) {
        aliveCount++;
        if (i !== playerIndex) oppIdx = i;
      }
    }

    const allRanked = fastPolicy.rankPlans(state, playerIndex, roll);
    if (!allRanked.length) return null;

    let chosen = allRanked[0];
    if (allRanked.length > 1) {
      const useRng = rng || Math.random;
      const budget = cfg.timeBudgetMs || 0;
      if (aliveCount === 2 && oppIdx >= 0) {
        const { candidates, duelAdv } = selectDuelCandidates(allRanked, player, state.players[oppIdx], w, cfg);
        chosen = searchDuelExpectimax(state, playerIndex, oppIdx, candidates, duelAdv, useRng, budget);
      } else {
        const candidates = allRanked.slice(0, cfg.rolloutTopK);
        chosen = searchMultiplayerRollout(state, playerIndex, candidates, useRng, budget);
      }
    }

    if (noiseScale > 0 && rng) {
      chosen = { ...chosen, score: chosen.score + rng() * noiseScale };
    }

    if (!verifyPath) return chosen;

    const ordered = [chosen, ...allRanked.filter(c => c !== chosen)];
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
    searchConfig: cfg,
    choosePlan,
    chooseDiscard: fastPolicy.chooseDiscard,
    crownChoice: fastPolicy.crownChoice
  };
}

/**
 * ブラウザ版スタンドアロンJS (cpu_ai_v7_1_chase.js) を生成
 * v7.0 / v6.1 / v5.1 をすべて残したまま 'v7.1' として登録する
 */
function exportBrowserAI(baseWeights, searchConfig = DEFAULT_V71_CONFIG) {
  const v6Source = PolicyV6.exportBrowserAI(baseWeights);
  const cfgJson = JSON.stringify({ ...DEFAULT_V71_CONFIG, ...searchConfig }, null, 2);

  const marker = "AI.enumerateStops = enumerateStops;";
  const idx = v6Source.lastIndexOf(marker);
  if (idx < 0) throw new Error('exportBrowserAI marker not found in PolicyV6');

  // ブラウザ版でも DIST_COST (169x169) を保持して O(1) 実移動距離参照できるようにする
  let prefix = v6Source.slice(0, idx)
    .replace(
      "/* 素材サバイバル CPU v6.1",
      "/* 素材サバイバル CPU v7.1 (v7.0先読み探索 + 残り2人優位追跡＆劣勢カイティング) // base:"
    )
    .replace(
      "id: 'v6.1', label: 'v6.1 最強 (学習済)', version: '6.1.0-discard-tactical'",
      "id: 'v7.1', label: 'v7.1 タイマン追跡 (最強)', version: '7.1.0-duel-chase'"
    )
    .replace(
      "const DIST_TO_VILLAGE = new Uint8Array(CELL_COUNT).fill(255);",
      "const DIST_COST = Array.from({ length: CELL_COUNT }, () => new Uint8Array(CELL_COUNT).fill(255));\nconst DIST_TO_VILLAGE = new Uint8Array(CELL_COUNT).fill(255);"
    )
    .replace(
      "const dist = new Uint8Array(CELL_COUNT).fill(255);",
      "const dist = DIST_COST[s];"
    );

  const v71Addition = `
// === v7.1 先読み探索 + 残り2人戦力優位追跡エンジン ===
const S = ${cfgJson};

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

function maxWeaponDmg(weapons) {
  let m = 0;
  for (const wn of weapons) { const r = recipes[wn]; if (r && r.dmg > m) m = r.dmg; }
  return m;
}

function computeDuelAdvantage(me, opp) {
  if (!me.weapons || !me.weapons.length) return 0;
  if (me.heart <= 1 && opp.weapons && opp.weapons.length) return 0;
  const hpDiff = (me.heart - opp.heart) * S.duelAdvHpWeight;
  const wDiff = (bagValue(me.weapons, 'weapon') - bagValue(opp.weapons, 'weapon')) * S.duelAdvWeaponWeight;
  const tDiff = (bagValue(me.tools, 'tool') - bagValue(opp.tools, 'tool')) * S.duelAdvToolWeight;
  let adv = hpDiff + wDiff + tDiff;
  const myMaxD = maxWeaponDmg(me.weapons);
  if (myMaxD >= opp.heart && adv > 0) adv *= S.duelLethalBoost;
  else if (myMaxD >= opp.heart && me.heart >= 2 && adv > -0.4) adv = Math.max(adv, 0.75);
  return adv <= 0 ? 0 : (adv > 5.0 ? 5.0 : adv);
}

function pairMoveDist(posA, posB) {
  const d = DIST_COST[posA[1] * C + posA[0]][posB[1] * C + posB[0]];
  return d < 255 ? d : manhattan(posA, posB);
}

function evaluateStateValueV71(sim, meIdx, allowDuelChase) {
  const me = sim.players[meIdx];
  if (sim.winner === meIdx) return 1000.0 - sim.round * 0.4;
  if (!me.alive) return -1000.0 + sim.round * 1.5;

  const tc = 5 - (sim.round % 5), crownFactor = (tc === 5 || tc <= 1) ? 1.8 : 0.35;
  let myPow = 0, maxEnemyPow = -1e9, sumEnemyPow = 0, enemyCount = 0, singleOpp = null;

  for (let i = 0; i < 4; i++) {
    const p = sim.players[i];
    if (!p.alive) continue;
    let pow = p.heart >= 3 ? S.stateHp3 : p.heart === 2 ? S.stateHp2 : S.stateHp1;
    pow += bagValue(p.weapons, 'weapon') * S.stateWeaponMult;
    pow += bagValue(p.tools, 'tool') * S.stateToolMult;
    const resScore = p.res.squirrel * 0.9 + p.res.wood * 0.9 + p.res.iron * 1.35 + p.res.powder * 1.25 + p.res.crystal * 1.85;
    pow += resScore * S.stateResMult;
    const pCell = p.pos[1] * C + p.pos[0];
    let canHigh = 0;
    if (p.res.crystal >= 2 && p.res.iron >= 1) canHigh = Math.max(canHigh, W.val_staff);
    if (p.res.crystal >= 1 && p.res.powder >= 1 && p.res.iron >= 1) canHigh = Math.max(canHigh, W.val_gun);
    if (p.res.iron >= 1 && p.res.wood >= 1 && p.res.squirrel >= 1) canHigh = Math.max(canHigh, W.val_sword);
    if (canHigh > 0) {
      const dv = DIST_TO_VILLAGE[pCell];
      pow += (canHigh * S.stateReadyCraftMult) / (1 + (dv < 255 ? dv : 10) * 0.25);
    }
    pow += (12 - manhattan(p.pos, center)) * S.stateCrownMult * crownFactor;
    pow += MOBILITY_SCORE[pCell] * S.stateMobilityMult;
    if (i === meIdx) myPow = pow;
    else { enemyCount++; singleOpp = p; sumEnemyPow += pow; if (pow > maxEnemyPow) maxEnemyPow = pow; }
  }
  if (enemyCount === 0) return 1000.0;
  if (enemyCount === 1 && singleOpp) {
    let score = (myPow - maxEnemyPow) * 1.35;
    if (allowDuelChase) {
      const dist = pairMoveDist(me.pos, singleOpp.pos);
      const closeFrac = (20 - Math.min(20, dist)) / 20;
      const myAdv = computeDuelAdvantage(me, singleOpp);
      if (myAdv > 0) score += myAdv * S.duelStateChaseWeight * closeFrac;
      else {
        const oppAdv = computeDuelAdvantage(singleOpp, me);
        if (oppAdv > 0) score -= oppAdv * S.duelStateEvadeWeight * closeFrac;
      }
    }
    return score;
  }
  const avgEnemyPow = sumEnemyPow / enemyCount;
  return (myPow - maxEnemyPow) * S.stateLeaderWeight + (myPow - avgEnemyPow) * S.stateAvgEnemyWeight - (enemyCount - 1) * S.stateAlivePenalty;
}

function selectDuelCandidates(allRanked, me, opp) {
  const duelAdv = computeDuelAdvantage(me, opp);
  if (duelAdv <= 0 || allRanked.length <= S.duelTopK) {
    return { candidates: allRanked.slice(0, S.duelTopK), duelAdv };
  }
  const startDist = pairMoveDist(me.pos, opp.pos);
  const chosen = [], seen = new Set();
  for (let i = 0; i < Math.min(6, allRanked.length); i++) {
    const c = allRanked[i];
    seen.add((c.y * C + c.x) * 4 + (c.shoeUses ? 2 : 0) + (c.ropeUses ? 1 : 0));
    chosen.push(c);
  }
  const chaseRanked = allRanked.map(c => {
    const d = pairMoveDist([c.x, c.y], opp.pos);
    const progress = Math.max(0, startDist - d);
    return { c, chaseScore: c.score + duelAdv * S.duelChaseRankWeight * (18 - Math.min(18, d)) / 18 + progress * duelAdv * S.duelChaseProgressWeight };
  }).sort((a, b) => b.chaseScore - a.chaseScore);
  for (let i = 0; i < chaseRanked.length && chosen.length < S.duelTopK; i++) {
    const c = chaseRanked[i].c;
    const cid = (c.y * C + c.x) * 4 + (c.shoeUses ? 2 : 0) + (c.ropeUses ? 1 : 0);
    if (seen.has(cid)) continue;
    seen.add(cid);
    chosen.push(c);
  }
  return { candidates: chosen, duelAdv };
}

function searchDuelExpectimax(rootSim, playerIndex, oppIdx, candidates, duelAdv, budgetMs) {
  const t0 = Date.now();
  const rng = createRng((rootSim.round * 2654435761 + playerIndex * 97) >>> 0);
  const topScore = candidates[0].score;
  const secondRolls = S.duel2ndPlyRolls >= 6 ? [1, 2, 3, 4, 5, 6] : S.duel2ndPlyRolls <= 2 ? [3, 4] : [1, 3, 4, 6];
  let best = candidates[0], bestVal = -1e18;

  for (let ci = 0; ci < candidates.length; ci++) {
    const cand = candidates[ci];
    if (ci > 0 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    const s1 = cloneSimState(rootSim);
    applyPlanSim(s1, playerIndex, cand, rng, true);
    if (s1.winner === playerIndex) return { best: cand, searchScore: 1000, mode: 'duel-win' };

    let expVal = 0;
    for (let oppRoll = 1; oppRoll <= 6; oppRoll++) {
      const sOpp = cloneSimState(s1);
      if (oppRoll === 1) addResCap(sOpp.players[oppIdx], 'iron', 1);
      const oppPlan = chooseFastPlanSim(sOpp, oppIdx, oppRoll);
      applyPlanSim(sOpp, oppIdx, oppPlan, rng, true);
      if (sOpp.winner === oppIdx || !sOpp.players[playerIndex].alive) { expVal += (-1000.0 + sOpp.round * 1.5) / 6; continue; }
      if (sOpp.winner === playerIndex) { expVal += (1000.0 - sOpp.round * 0.4) / 6; continue; }

      if (S.duelUse2ndPly) {
        let mySum = 0;
        for (const mr of secondRolls) {
          const sMe = cloneSimState(sOpp);
          if (mr === 1) addResCap(sMe.players[playerIndex], 'iron', 1);
          const myNext = chooseFastPlanSim(sMe, playerIndex, mr);
          applyPlanSim(sMe, playerIndex, myNext, rng, true);
          mySum += evaluateStateValueV71(sMe, playerIndex, true);
        }
        expVal += (mySum / secondRolls.length) / 6;
      } else {
        expVal += evaluateStateValueV71(sOpp, playerIndex, true) / 6;
      }
    }
    const total = expVal + S.duelPrior * (cand.score - topScore);
    if (total > bestVal) { bestVal = total; best = cand; }
  }
  const tag = duelAdv > 0 ? 'Chase-Expectimax(優位' + duelAdv.toFixed(1) + ')' : 'Expectimax';
  return { best, searchScore: bestVal, mode: tag };
}

function searchMultiplayerRollout(rootSim, playerIndex, candidates, budgetMs) {
  const t0 = Date.now();
  const K = candidates.length, N = S.rolloutCount, H = S.rolloutHorizon;
  const sums = new Float64Array(K), counts = new Int32Array(K);
  const baseSeed = ((Date.now() & 0xffffff) ^ (rootSim.round * 2654435761)) >>> 0;

  for (let ci = 0; ci < K; ci++) {
    const sTest = cloneSimState(rootSim);
    applyPlanSim(sTest, playerIndex, candidates[ci], createRng(baseSeed + 1), false);
    if (sTest.winner === playerIndex) return { best: candidates[ci], searchScore: 1000, mode: 'win' };
  }

  let completed = 0;
  for (let n = 0; n < N; n++) {
    if (n >= 2 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    const rollSeed = (baseSeed + (n + 1) * 1013904223) >>> 0;
    for (let ci = 0; ci < K; ci++) {
      const rRng = createRng(rollSeed);
      const sim = cloneSimState(rootSim);
      applyPlanSim(sim, playerIndex, candidates[ci], rRng, false);
      for (let ply = 0; ply < H && sim.winner === null && sim.players[playerIndex].alive; ply++) {
        const cur = sim.current, p = sim.players[cur];
        if (!p.alive) break;
        const d = 1 + Math.floor(rRng() * 6);
        if (d === 1) { const ex = 1 + Math.floor(rRng() * 6); addResCap(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }
        const pl = chooseFastPlanSim(sim, cur, d);
        applyPlanSim(sim, cur, pl, rRng, false);
      }
      sums[ci] += evaluateStateValueV71(sim, playerIndex, false);
      counts[ci]++;
    }
    completed++;
  }

  const topScore = candidates[0].score;
  let bestIdx = 0, bestVal = -1e18;
  for (let ci = 0; ci < K; ci++) {
    const avg = counts[ci] > 0 ? sums[ci] / counts[ci] : 0;
    const v = avg + S.heuristicPrior * (candidates[ci].score - topScore);
    if (v > bestVal) { bestVal = v; bestIdx = ci; }
  }
  return { best: candidates[bestIdx], searchScore: bestVal, mode: 'Rollout×' + completed };
}

function choosePlanV71(player, roll) {
  const playerIndex = state.players.indexOf(player);
  const ctx = buildTurnContext(playerIndex);
  const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
  const ranked = enumerateStops(player, roll).map(n => evaluatePlan(player, n, ctx, readyCraftVal)).sort((a, b) => b.score - a.score);
  if (!ranked.length) return null;

  let chosen = ranked[0], searchMeta = '';
  if (ranked.length > 1) {
    const rootSim = cloneSimState(state);
    const budget = window.cpuFastMode ? Math.min(80, S.timeBudgetMs) : S.timeBudgetMs;
    let res;
    if (ctx.aliveCount === 2 && ctx.enemies.length === 1) {
      const oppIdx = ctx.enemies[0].index;
      const { candidates, duelAdv } = selectDuelCandidates(ranked, player, state.players[oppIdx]);
      res = searchDuelExpectimax(rootSim, playerIndex, oppIdx, candidates, duelAdv, budget);
    } else {
      res = searchMultiplayerRollout(rootSim, playerIndex, ranked.slice(0, S.rolloutTopK), budget);
    }
    chosen = res.best;
    searchMeta = ' [' + res.mode + ' ' + res.searchScore.toFixed(1) + ']';
  }

  const ordered = [chosen, ...ranked.filter(c => c !== chosen)];
  for (const plan of ordered) {
    const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
    const path = findExactPath(player.pos, plan, roll + shoeUses * 3);
    if (path) return { ...plan, path, searchMeta };
  }
  return null;
}

async function takeTurnV71() {
  if (cpuBusy || state.winner) return;
  const p = state.players[state.current];
  if (!p || !p.isCPU) return;
  cpuBusy = true;
  try {
    if (state.phase === 'roll') await rollDice();
    await wait(15);
    const plan = choosePlanV71(p, state.moves);
    if (plan) { log(p.name + 'の先読み評価 ' + plan.score.toFixed(2) + (plan.searchMeta || '') + '：' + key(plan.x, plan.y) + 'へ移動'); await executePlan(plan); }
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

AI.enumerateStops = enumerateStops; AI.choosePlan = choosePlanV71; AI.chooseDiscard = chooseDiscard;
AI.takeTurn = takeTurnV71; AI.crownChoice = crownChoice; AI.findExactPath = findExactPath;
AI.searchConfig = S;
window.MaterialSurvivalAIs = window.MaterialSurvivalAIs || {};
window.MaterialSurvivalAIs['v7.1'] = AI;
window.MaterialSurvivalAI = AI;
})();
`;

  return prefix + v71Addition;
}

module.exports = {
  DEFAULT_V71_CONFIG,
  DUEL_TUNABLE_KEYS,
  computeDuelAdvantage,
  createPolicy,
  exportBrowserAI
};

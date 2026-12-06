/* 素材サバイバル CPU v7.0: 上位候補ロールアウト探索（3〜4人戦） + 2手先 Expectimax（残り2人戦） */
'use strict';

const fs = require('fs');
const path = require('path');
const Sim = require('./sim_engine.js');
const PolicyV6 = require('./cpu_policy.js');

const {
  C, CELL_COUNT, R, CENTER, RECIPES, CARDINAL_DIRS,
  DIST_TO_VILLAGE, MOBILITY_SCORE,
  cellType, mountainResource, manhattan, enumerateStops, findExactPath,
  canHitAt, hammerKnockDest, createRng
} = Sim;

// v7.0 探索・状態評価パラメータ（将来 train_v7_search.js でチューニング可能）
const DEFAULT_SEARCH_CONFIG = {
  // --- 3〜4人戦 ロールアウト設定 ---
  rolloutTopK: 6,             // 先読み対象の上位候補数
  rolloutCount: 8,            // 1候補あたりの共通乱数ロールアウト回数
  rolloutHorizon: 6,          // 先読み手数（約1.5〜2ラウンド）
  heuristicPrior: 0.18,       // v6.1静的スコアの安定化ブレンド重み
  timeBudgetMs: 200,          // ブラウザ1ターンあたりの探索上限時間(ms)

  // --- 残り2人（タイマン）Expectimax設定 ---
  duelTopK: 8,                // タイマン時の探索候補数
  duelUse2ndPly: 1,           // 1=自手→敵6出目→自次手まで展開, 0=1手先まで
  duel2ndPlyRolls: 4,         // 自次手の代表出目数 (2:[3,4], 4:[1,3,4,6], 6:全出目)
  duelPrior: 0.10,            // タイマン時の静的スコア補助重み

  // --- 末端状態評価 V(s) の重み ---
  stateHp3: 38.0,
  stateHp2: 23.0,
  stateHp1: 8.5,
  stateWeaponMult: 0.95,
  stateToolMult: 0.65,
  stateResMult: 0.55,
  stateReadyCraftMult: 0.45,
  stateCrownMult: 0.55,
  stateMobilityMult: 1.5,
  stateLeaderWeight: 0.95,    // トップ敵との差の重み（漁夫の利・独走防止）
  stateAvgEnemyWeight: 0.45,  // 平均敵との差の重み
  stateAlivePenalty: 9.0      // 残存敵人数ペナルティ（キルによる勝率上昇を反映）
};

const SEARCH_CONFIG_KEYS = Object.keys(DEFAULT_SEARCH_CONFIG);
const TUNABLE_KEYS = [
  'heuristicPrior', 'duelPrior',
  'stateHp3', 'stateHp2', 'stateHp1',
  'stateWeaponMult', 'stateToolMult', 'stateResMult',
  'stateReadyCraftMult', 'stateCrownMult', 'stateMobilityMult',
  'stateLeaderWeight', 'stateAvgEnemyWeight', 'stateAlivePenalty'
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

// 1ターン分の行動 plan を simState に適用して次プレイヤーへ進める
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

    // 停止マス効果
    const sq = cellType(p.pos[0], p.pos[1]);
    if (sq === 'forest') {
      if (expectedSquare) {
        // Expectimax用：期待獲得（ツタ1・木1）を安定適用
        addResCapped(p, 'squirrel', 1);
        addResCapped(p, 'wood', 1);
      } else {
        const d = 1 + Math.floor(rng() * 6);
        addResCapped(p, (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2));
      }
    } else if (sq === 'mountain') {
      const mk = mountainResource(p.pos[0], p.pos[1]);
      if (expectedSquare) {
        addResCapped(p, mk, 1); // 期待値1.5の保守的切り捨て（または2と平均）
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

    // 攻撃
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

  // 勝敗チェック
  let aliveCount = 0, lastAlive = -1;
  for (let i = 0; i < 4; i++) {
    if (simState.players[i].alive) { aliveCount++; lastAlive = i; }
  }
  if (aliveCount === 1) {
    simState.winner = lastAlive;
    return;
  }

  // 次プレイヤー＆王冠イベント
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

function evaluateStateValue(simState, meIdx, w, cfg) {
  const me = simState.players[meIdx];
  if (simState.winner === meIdx) return 1000.0 - simState.round * 0.4;
  if (!me.alive) return -1000.0 + simState.round * 1.5;

  const tc = 5 - (simState.round % 5);
  const crownFactor = (tc === 5 || tc <= 1) ? 1.8 : 0.35;

  let myPow = 0;
  let maxEnemyPow = -1e9;
  let sumEnemyPow = 0;
  let enemyCount = 0;

  for (let i = 0; i < 4; i++) {
    const p = simState.players[i];
    if (!p.alive) continue;

    let pow = p.heart >= 3 ? cfg.stateHp3 : p.heart === 2 ? cfg.stateHp2 : cfg.stateHp1;
    pow += bagVal(p.weapons, 'weapon', w) * cfg.stateWeaponMult;
    pow += bagVal(p.tools, 'tool', w) * cfg.stateToolMult;

    // 保有素材価値（レア素材ほど高評価）
    const resScore =
      p.res.squirrel * 0.9 +
      p.res.wood * 0.9 +
      p.res.iron * 1.35 +
      p.res.powder * 1.25 +
      p.res.crystal * 1.85;
    pow += resScore * cfg.stateResMult;

    // 強力な上位武器のクラフト可能ボーナス（村への近さ込み）
    const pCell = p.pos[1] * C + p.pos[0];
    let canHigh = 0;
    if (p.res.crystal >= 2 && p.res.iron >= 1) canHigh = Math.max(canHigh, w.val_staff);
    if (p.res.crystal >= 1 && p.res.powder >= 1 && p.res.iron >= 1) canHigh = Math.max(canHigh, w.val_gun);
    if (p.res.iron >= 1 && p.res.wood >= 1 && p.res.squirrel >= 1) canHigh = Math.max(canHigh, w.val_sword);
    if (canHigh > 0) {
      const dv = DIST_TO_VILLAGE[pCell];
      pow += (canHigh * cfg.stateReadyCraftMult) / (1 + (dv < 255 ? dv : 10) * 0.25);
    }

    // 王冠接近 & 盤面モビリティ
    const dC = manhattan(p.pos, CENTER);
    pow += (12 - dC) * cfg.stateCrownMult * crownFactor;
    pow += MOBILITY_SCORE[pCell] * cfg.stateMobilityMult;

    if (i === meIdx) {
      myPow = pow;
    } else {
      enemyCount++;
      sumEnemyPow += pow;
      if (pow > maxEnemyPow) maxEnemyPow = pow;
    }
  }

  if (enemyCount === 0) return 1000.0;
  const avgEnemyPow = sumEnemyPow / enemyCount;
  if (enemyCount === 1) {
    return (myPow - maxEnemyPow) * 1.35;
  }
  return (
    (myPow - maxEnemyPow) * cfg.stateLeaderWeight +
    (myPow - avgEnemyPow) * cfg.stateAvgEnemyWeight -
    (enemyCount - 1) * cfg.stateAlivePenalty
  );
}

// 上位K候補を v6.1 ヒューリスティックから抽出するヘルパー
function getTopCandidates(fastPolicy, state, playerIndex, roll, topK) {
  const player = state.players[playerIndex];
  const stops = enumerateStops(player, roll);
  if (!stops.length) return [];

  // fastPolicy の内部評価を活用するため、全候補のスコアを取得
  const ranked = fastPolicy.rankPlans
    ? fastPolicy.rankPlans(state, playerIndex, roll)
    : [fastPolicy.choosePlan(state, playerIndex, roll, false, null)].filter(Boolean);

  if (ranked.length <= topK) return ranked;
  return ranked.slice(0, topK);
}

function createPolicy(baseWeights = null, customSearchConfig = {}, noiseScale = 0.0) {
  let w = baseWeights;
  if (!w) {
    const bp = path.join(__dirname, 'best_weights.json');
    w = fs.existsSync(bp) ? JSON.parse(fs.readFileSync(bp, 'utf8')) : PolicyV6.DEFAULT_WEIGHTS;
  }
  const cfg = { ...DEFAULT_SEARCH_CONFIG, ...customSearchConfig };
  const fastPolicy = PolicyV6.createPolicy(w, 0.0);

  // 残り2人：厳密 2-ply Expectimax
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

      // 即勝利なら即確定
      if (s1.winner === playerIndex) return cand;

      let expVal = 0;
      for (let oppRoll = 1; oppRoll <= 6; oppRoll++) {
        const sOpp = cloneSimState(s1);
        if (oppRoll === 1) {
          addResCapped(sOpp.players[oppIdx], 'iron', 1); // 救済代表値
        }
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
            myRespSum += evaluateStateValue(sMe, playerIndex, w, cfg);
          }
          expVal += (myRespSum / secondRolls.length) / 6;
        } else {
          expVal += evaluateStateValue(sOpp, playerIndex, w, cfg) / 6;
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

  // 3〜4人戦：上位K候補への共通乱数（CRN）軽量ロールアウト
  function searchMultiplayerRollout(state, playerIndex, candidates, rng, budgetMs) {
    const t0 = Date.now();
    const K = candidates.length;
    const N = cfg.rolloutCount;
    const H = cfg.rolloutHorizon;
    const sums = new Float64Array(K);
    const counts = new Int32Array(K);
    const baseSeed = Math.floor((rng ? rng() : Math.random()) * 0x7fffffff) ^ (state.round * 2654435761);

    // 即勝利手があれば即返却
    for (let ci = 0; ci < K; ci++) {
      const sTest = cloneSimState(state);
      applyPlanSim(sTest, playerIndex, candidates[ci], fastPolicy, createRng(baseSeed + 1), false);
      if (sTest.winner === playerIndex) return candidates[ci];
    }

    // ラウンドロビン CRN：各ロールアウト番号 n について全K候補を同じ乱数シードで評価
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

        sums[ci] += evaluateStateValue(sim, playerIndex, w, cfg);
        counts[ci]++;
      }
    }

    const topScore = candidates[0].score;
    let bestIdx = 0;
    let bestVal = -1e18;
    for (let ci = 0; ci < K; ci++) {
      const avg = counts[ci] > 0 ? sums[ci] / counts[ci] : 0;
      const v = avg + cfg.heuristicPrior * (candidates[ci].score - topScore);
      if (v > bestVal) {
        bestVal = v;
        bestIdx = ci;
      }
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

    // 厳密経路復元（万一見つからない場合のみ次点へフォールバック）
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
    searchConfig: cfg,
    choosePlan,
    chooseDiscard: fastPolicy.chooseDiscard,
    crownChoice: fastPolicy.crownChoice
  };
}

/**
 * ブラウザ版スタンドアロンJS (cpu_ai_v7_search.js) を生成
 * 既存の window.MaterialSurvivalAIs['v6.1'] を残したまま 'v7.0' として登録する
 */
function exportBrowserAI(baseWeights, searchConfig = DEFAULT_SEARCH_CONFIG) {
  // v6.1 のコアをベースに、v7.0 の探索層を追加した自己完結モジュールを生成
  const v6Source = PolicyV6.exportBrowserAI(baseWeights);
  // ブラウザ版v6の内部関数を再利用できるよう、v7専用ラッパーとして生成する
  // （v6.1本体ファイルには一切触れず、独立したクロージャ内でv7.0として動作）
  const cfgJson = JSON.stringify({ ...DEFAULT_SEARCH_CONFIG, ...searchConfig }, null, 2);

  // v6Source から IIFE の中身を取り出し、先読み探索エンジンを注入
  const marker = "AI.enumerateStops = enumerateStops;";
  const idx = v6Source.lastIndexOf(marker);
  if (idx < 0) throw new Error('exportBrowserAI marker not found in PolicyV6');

  const prefix = v6Source.slice(0, idx)
    .replace(
      "/* 素材サバイバル CPU v6.1",
      "/* 素材サバイバル CPU v7.0 (上位候補ロールアウト + 残り2人2手先Expectimax + v6.1学習済み重み) // base:"
    )
    .replace(
      "id: 'v6.1', label: 'v6.1 最強 (学習済)', version: '6.1.0-discard-tactical'",
      "id: 'v7.0', label: 'v7.0 先読み探索 (最強)', version: '7.0.0-rollout-expectimax'"
    );

  const v7Addition = `
// === v7.0 先読み探索エンジン（CRNロールアウト + タイマン2手先Expectimax） ===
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

// 任意の sim 状態を一時的に state として v6 評価器を呼ぶ（シングルスレッド同期実行）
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
            const dx = t.pos[0] - p.pos[0], dy = t.pos[1] - p.pos[1];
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
  if (sim.winner === meIdx) return 1000.0 - sim.round * 0.4;
  if (!me.alive) return -1000.0 + sim.round * 1.5;

  const tc = 5 - (sim.round % 5), crownFactor = (tc === 5 || tc <= 1) ? 1.8 : 0.35;
  let myPow = 0, maxEnemyPow = -1e9, sumEnemyPow = 0, enemyCount = 0;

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
    else { enemyCount++; sumEnemyPow += pow; if (pow > maxEnemyPow) maxEnemyPow = pow; }
  }
  if (enemyCount === 0) return 1000.0;
  const avgEnemyPow = sumEnemyPow / enemyCount;
  if (enemyCount === 1) return (myPow - maxEnemyPow) * 1.35;
  return (myPow - maxEnemyPow) * S.stateLeaderWeight + (myPow - avgEnemyPow) * S.stateAvgEnemyWeight - (enemyCount - 1) * S.stateAlivePenalty;
}

function searchDuelExpectimax(rootSim, playerIndex, candidates, budgetMs) {
  const t0 = Date.now();
  let oppIdx = -1;
  for (let i = 0; i < 4; i++) if (i !== playerIndex && rootSim.players[i].alive) { oppIdx = i; break; }
  if (oppIdx < 0) return { best: candidates[0], searchScore: candidates[0].score, mode: 'duel' };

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
          mySum += evaluateStateValue(sMe, playerIndex);
        }
        expVal += (mySum / secondRolls.length) / 6;
      } else {
        expVal += evaluateStateValue(sOpp, playerIndex) / 6;
      }
    }
    const total = expVal + S.duelPrior * (cand.score - topScore);
    if (total > bestVal) { bestVal = total; best = cand; }
  }
  return { best, searchScore: bestVal, mode: 'Expectimax' };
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
      sums[ci] += evaluateStateValue(sim, playerIndex);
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

function choosePlanV7(player, roll) {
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
    const budget = window.cpuFastMode ? Math.min(80, S.timeBudgetMs) : S.timeBudgetMs;
    const res = ctx.aliveCount === 2
      ? searchDuelExpectimax(rootSim, playerIndex, candidates, budget)
      : searchMultiplayerRollout(rootSim, playerIndex, candidates, budget);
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

async function takeTurnV7() {
  if (cpuBusy || state.winner) return;
  const p = state.players[state.current];
  if (!p || !p.isCPU) return;
  cpuBusy = true;
  try {
    if (state.phase === 'roll') await rollDice();
    await wait(15); // サイコロ描画後に探索開始
    const plan = choosePlanV7(p, state.moves);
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

AI.enumerateStops = enumerateStops; AI.choosePlan = choosePlanV7; AI.chooseDiscard = chooseDiscard;
AI.takeTurn = takeTurnV7; AI.crownChoice = crownChoice; AI.findExactPath = findExactPath;
AI.searchConfig = S;
window.MaterialSurvivalAIs = window.MaterialSurvivalAIs || {};
window.MaterialSurvivalAIs['v7.0'] = AI;
window.MaterialSurvivalAI = AI;
})();
`;

  return prefix + v7Addition;
}

module.exports = {
  DEFAULT_SEARCH_CONFIG,
  SEARCH_CONFIG_KEYS,
  TUNABLE_KEYS,
  createPolicy,
  exportBrowserAI
};

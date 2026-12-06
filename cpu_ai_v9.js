/* 素材サバイバル CPU v9.0 (分離Residual ValueNet v9 + 蒸留PolicyNet + MaxN Chance-MCTS + タイマン真Min-Max Expectimax) */
(function(){
'use strict';
const W = {
  "resBase": 0.021676382004260374,
  "resScarcity": 0.1855634824286323,
  "resHighTierNeed": 0.9540024156573577,
  "resLowTierNeed": 0.06146341622941294,
  "forestGainMult": 0.5111445605818672,
  "mountainGainMult": 0.24009244307300442,
  "overflowPenalty": 1.8369306075674852,
  "highTierReachBonus": 2.6768330972644034,
  "val_staff": 15.670348949128686,
  "val_sword": 7.6201281515985455,
  "val_gun": 12.618151540220067,
  "val_bomb": 12.838013859544663,
  "val_bow": 5.860833732522818,
  "val_hammer": 5.158640214611515,
  "val_club": 1.6825913967047876,
  "val_rope": 1.553672872768796,
  "val_shoe": 5.286219753940895,
  "bonusFirstRope": 2.971007633172433,
  "bonusFirstShoe": 1.1059996443926683,
  "bonusFirstWeapon": 0.2655825616098004,
  "duplicateWeaponPenalty": 2.620161007519788,
  "craftResCostWeight": 0.1373233144141828,
  "villageBase": 0.5032878549797067,
  "atkDmgWeight": 2.8758833855493013,
  "atkKillBonus": 22.223626737362896,
  "atkDuelLeaveOneBonus": 4.526902330057741,
  "atkPoachRiskPenalty": 0.8216395455953975,
  "atkLootResWeight": 0.5425411644133198,
  "atkLootWeaponWeight": 0.5703300721037882,
  "atkTargetThreatWeight": 0.8137161130648021,
  "atkWeaponCostWeight": 0.3641618415727751,
  "duelAggroMult": 2.249423939961961,
  "hammerKnockCenterWeight": 0.4150009175163656,
  "hammerKnockSelfDistWeight": 0.6555071227584851,
  "enemyMoveDmgPenalty": 2.4315657340589603,
  "enemyMoveLethalPenalty": 32.31120602415936,
  "enemyStaticDmgPenalty": 1.3053608643752683,
  "enemyCraftThreatDiscount": 0.36736294634974304,
  "threatTurnDecay": 0.9954973801508644,
  "enemyNearHp1Penalty": 3.4683577823689413,
  "multiplayerCautionMult": 1.9116673042341044,
  "villageApproachWeight": 0.8789899658892422,
  "resApproachWeight": 0.6484980908534422,
  "nextTurnKillSetupWeight": 1.263368986840735,
  "mobilityWeight": 0.24883312407182748,
  "preCrownSpendBonus": 0.35501345150428626,
  "crownPoolScale": 0.18041752881709133,
  "crownUrgentWeight": 0.6366242800751815,
  "crownNormalWeight": 0.09244455942542744,
  "crownLeadBonus": 3.021861376393132,
  "costShoe": 6.3465283409662625,
  "costRope": 1.8359858972632908,
  "distPenalty": 0.01859683229702256,
  "crownTakeWeight": 0.11135050781267493,
  "crownDenialWeight": 1.3819379902402453,
  "crownWastePenalty": 0.3595170531068963
};
const CP = {
  "crownBaseValue": 0.9887086646513241,
  "crownGainScale": 0.8201351699027791,
  "crownDefenseScale": 0.6720442663976863,
  "crownR5Scale": 0.7168091087367503,
  "crownR4Scale": 0.1458937713992104,
  "crownR3Scale": 0.0439517310632031,
  "crownR5SafetyBonus": 0.14774682479097712,
  "crownSpendDefenseMult": 1.8401720363792569,
  "crownEnemyAggroNoShoe": 0.9808402940713097,
  "crownEnemyAggroShoe": 0.3913192966924506,
  "crownChoiceTakeBoost": 1.08680288675026,
  "crownChoiceDenialMult": 1.090184826068375,
  "crownShoeRelief": 0.015082026412709029
};
const AI = { id: 'v9.0', label: 'v9(最強)', version: '9.0.0-step3-maxn-mcts', delay: 280, weights: W, crownParams: CP, nextBombDir: null, nextHammerDir: null };
const wait = ms => new Promise(r => setTimeout(r, window.cpuFastMode ? Math.max(15, Math.round(ms * 0.22)) : ms));
const R = ['squirrel', 'wood', 'iron', 'powder', 'crystal'], center = [6, 6];
const CRAFT_PRIORITY = ['魔法の杖', '剣', '銃砲', '爆弾', '弓矢', 'ハンマー', 'ロープ', '靴', '棍棒'];
const WEAPON_RECIPES = ['魔法の杖', '剣', '銃砲', '爆弾', '弓矢', 'ハンマー', '棍棒'];
const CELL_COUNT = C * C;
const MASK_WORDS = 6;
const RANGE_TYPES = ['same', 'line1', 'line3', 'line4', 'diag', 'bomb'];
const RANGE_TO_ID = { same: 0, line1: 1, line3: 2, line4: 3, diag: 4, bomb: 5 };
const RANGE_SAMPLE_WEAPON = ['剣', '棍棒', '弓矢', '魔法の杖', '銃砲', '爆弾'];

const manhattan = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
function cellType(x, y) { return typeAt(x, y); }
function mountainResource(x, y) { return mountainKinds[key(x, y)] || 'iron'; }
function isEdgeStop(x, y) { return (x === 0 && y === 12) || (x === 12 && y === 0); }

function canHitAt(pos, targetPos, wName) {
  const r = recipes[wName];
  if (!r) return false;
  const dx = targetPos[0] - pos[0], dy = targetPos[1] - pos[1], ax = Math.abs(dx), ay = Math.abs(dy);
  if (r.range.startsWith('line')) {
    const lim = +r.range.replace('line', '');
    return (dx === 0 || dy === 0) && ax + ay <= lim;
  }
  if (r.range === 'same') return ax === 0 && ay === 0;
  if (r.range === 'diag') return ax === ay;
  if (r.range === 'bomb') {
    for (let i = 0; i < cardinalDirs.length; i++) {
      const d = cardinalDirs[i], cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3;
      if (cx >= 0 && cx <= 12 && cy >= 0 && cy <= 12 && Math.abs(targetPos[0] - cx) + Math.abs(targetPos[1] - cy) <= 1) return true;
    }
  }
  return false;
}

const IS_VILLAGE = new Uint8Array(CELL_COUNT);
const IS_EDGE_STOP = new Uint8Array(CELL_COUNT);
const VILLAGES = [], EDGE_STOPS = [];
const ADJ_NORMAL = Array.from({ length: CELL_COUNT }, () => []);
const ADJ_ROPE = Array.from({ length: CELL_COUNT }, () => []);
const VILLAGE_MASK = new Uint32Array(MASK_WORDS);

for (let y = 0; y < C; y++) {
  for (let x = 0; x < C; x++) {
    const idx = y * C + x, t = cellType(x, y);
    if (t === 'village') { IS_VILLAGE[idx] = 1; VILLAGES.push(idx); VILLAGE_MASK[idx >>> 5] |= (1 << (idx & 31)); }
    if (isEdgeStop(x, y)) { IS_EDGE_STOP[idx] = 1; EDGE_STOPS.push(idx); }
    if (t === 'water') continue;
    for (const d of cardinalDirs) {
      const nx = x + d.dx, ny = y + d.dy;
      if (nx < 0 || nx >= C || ny < 0 || ny >= C) continue;
      const nt = cellType(nx, ny);
      if (nt === 'water') {
        const tx = x + d.dx * 2, ty = y + d.dy * 2;
        if (tx >= 0 && tx < C && ty >= 0 && ty < C && cellType(tx, ty) !== 'water') {
          ADJ_ROPE[idx].push({ to: ty * C + tx, x: tx, y: ty, cost: cellType(tx, ty) === 'mountain' ? 2 : 1 });
        }
      } else {
        ADJ_NORMAL[idx].push({ to: ny * C + nx, x: nx, y: ny, cost: nt === 'mountain' ? 2 : 1 });
      }
    }
  }
}

const MAX_DP_MOVE = 15, DP_SLOTS = (MAX_DP_MOVE + 1) * CELL_COUNT;
const dpVisited = new Int32Array(DP_SLOTS);
const dpBestR = new Uint8Array(DP_SLOTS);
const dpBestSteps = new Uint8Array(DP_SLOTS);
const dpParentM = new Int8Array(DP_SLOTS);
const dpParentCell = new Int16Array(DP_SLOTS);
const dpParentRope = new Uint8Array(DP_SLOTS);
const dpBuckets = Array.from({ length: MAX_DP_MOVE + 1 }, () => new Uint8Array(CELL_COUNT));
const dpBucketLen = new Int16Array(MAX_DP_MOVE + 1);
let dpStamp = 0;

const stopBestStamp = new Int32Array(CELL_COUNT);
const stopBestR = new Uint8Array(CELL_COUNT);
const stopBestM = new Int8Array(CELL_COUNT);
const stopBestSteps = new Uint8Array(CELL_COUNT);
const stopTouched = new Uint8Array(CELL_COUNT);
let stopStamp = 0;

const paretoStamp = new Int32Array(CELL_COUNT);
const paretoMinR = new Uint8Array(CELL_COUNT);
let paretoCurStamp = 0;

function runMoveDP(startIdx, movement, maxRopes) {
  if (++dpStamp >= 0x7ffffff0) { dpVisited.fill(0); dpStamp = 1; }
  const stamp = dpStamp;
  for (let m = 0; m <= movement; m++) dpBucketLen[m] = 0;
  const s0 = movement * CELL_COUNT + startIdx;
  dpVisited[s0] = stamp; dpBestR[s0] = 0; dpBestSteps[s0] = 0; dpParentM[s0] = -1; dpParentCell[s0] = -1; dpParentRope[s0] = 0;
  dpBuckets[movement][dpBucketLen[movement]++] = startIdx;
  for (let m = movement; m >= 1; m--) {
    const list = dpBuckets[m], len = dpBucketLen[m], base = m * CELL_COUNT;
    for (let i = 0; i < len; i++) {
      const cell = list[i];
      if (m === 1 && IS_EDGE_STOP[cell]) continue;
      const sid = base + cell, curR = dpBestR[sid], nextSteps = dpBestSteps[sid] + 1;
      const adj = ADJ_NORMAL[cell];
      for (let j = 0; j < adj.length; j++) {
        const edge = adj[j], nm = m - edge.cost;
        if (nm < 0) continue;
        const nsid = nm * CELL_COUNT + edge.to;
        if (dpVisited[nsid] !== stamp) {
          dpVisited[nsid] = stamp; dpBestR[nsid] = curR; dpBestSteps[nsid] = nextSteps;
          dpParentM[nsid] = m; dpParentCell[nsid] = cell; dpParentRope[nsid] = 0;
          dpBuckets[nm][dpBucketLen[nm]++] = edge.to;
        } else if (curR < dpBestR[nsid] || (curR === dpBestR[nsid] && nextSteps < dpBestSteps[nsid])) {
          dpBestR[nsid] = curR; dpBestSteps[nsid] = nextSteps;
          dpParentM[nsid] = m; dpParentCell[nsid] = cell; dpParentRope[nsid] = 0;
        }
      }
      if (curR < maxRopes) {
        const radj = ADJ_ROPE[cell], nr = curR + 1;
        for (let j = 0; j < radj.length; j++) {
          const edge = radj[j], nm = m - edge.cost;
          if (nm < 0) continue;
          const nsid = nm * CELL_COUNT + edge.to;
          if (dpVisited[nsid] !== stamp) {
            dpVisited[nsid] = stamp; dpBestR[nsid] = nr; dpBestSteps[nsid] = nextSteps;
            dpParentM[nsid] = m; dpParentCell[nsid] = cell; dpParentRope[nsid] = 1;
            dpBuckets[nm][dpBucketLen[nm]++] = edge.to;
          } else if (nr < dpBestR[nsid] || (nr === dpBestR[nsid] && nextSteps < dpBestSteps[nsid])) {
            dpBestR[nsid] = nr; dpBestSteps[nsid] = nextSteps;
            dpParentM[nsid] = m; dpParentCell[nsid] = cell; dpParentRope[nsid] = 1;
          }
        }
      }
    }
  }
  return stamp;
}

function recordStopCandidate(cell, m, r, steps, curStopStamp, touched) {
  if (stopBestStamp[cell] !== curStopStamp) {
    stopBestStamp[cell] = curStopStamp; stopBestR[cell] = r; stopBestM[cell] = m; stopBestSteps[cell] = steps;
    stopTouched[touched.count++] = cell;
  } else if (r < stopBestR[cell] || (r === stopBestR[cell] && steps < stopBestSteps[cell])) {
    stopBestR[cell] = r; stopBestM[cell] = m; stopBestSteps[cell] = steps;
  }
}

function enumerateStops(player, roll) {
  const startIdx = player.pos[1] * C + player.pos[0];
  let shoeCount = 0, ropeCount = 0;
  for (const t of player.tools) { if (t === '靴') shoeCount++; else if (t === 'ロープ') ropeCount++; }
  if (++paretoCurStamp >= 0x7ffffff0) { paretoStamp.fill(0); paretoCurStamp = 1; }
  const pStamp = paretoCurStamp, results = [];
  const maxShoeUses = shoeCount > 0 ? 1 : 0;
  for (let shoeUses = 0; shoeUses <= maxShoeUses; shoeUses++) {
    const movement = roll + shoeUses * 3;
    const stamp = runMoveDP(startIdx, movement, ropeCount);
    if (++stopStamp >= 0x7ffffff0) { stopBestStamp.fill(0); stopStamp = 1; }
    const sStamp = stopStamp, touched = { count: 0 };
    const b0 = dpBuckets[0], b0Len = dpBucketLen[0];
    for (let i = 0; i < b0Len; i++) { const cell = b0[i]; recordStopCandidate(cell, 0, dpBestR[cell], dpBestSteps[cell], sStamp, touched); }
    for (const vCell of VILLAGES) {
      for (let m = movement - 1; m >= 1; m--) {
        const sid = m * CELL_COUNT + vCell;
        if (dpVisited[sid] === stamp) recordStopCandidate(vCell, m, dpBestR[sid], dpBestSteps[sid], sStamp, touched);
      }
    }
    if (movement >= 1) {
      for (const eCell of EDGE_STOPS) {
        const sid = CELL_COUNT + eCell;
        if (dpVisited[sid] === stamp) recordStopCandidate(eCell, 1, dpBestR[sid], dpBestSteps[sid], sStamp, touched);
      }
    }
    for (let i = 0; i < touched.count; i++) {
      const cell = stopTouched[i], r = stopBestR[cell];
      if (paretoStamp[cell] === pStamp && paretoMinR[cell] <= r) continue;
      paretoStamp[cell] = pStamp; paretoMinR[cell] = r;
      results.push({ x: cell % C, y: (cell / C) | 0, m: stopBestM[cell], shoe: shoeUses > 0, shoeUses, rope: r > 0, ropeUses: r, estimatedDistance: stopBestSteps[cell] });
    }
  }
  return results;
}

function findExactPath(start, candidate, movement) {
  const startIdx = start[1] * C + start[0], targetCell = candidate.y * C + candidate.x;
  const maxRopes = candidate.ropeUses !== undefined ? candidate.ropeUses : (candidate.rope ? 1 : 0);
  const stamp = runMoveDP(startIdx, movement, maxRopes);
  let bestM = -1, bestR = 255, bestSteps = 255;
  const tryStopM = m => {
    const sid = m * CELL_COUNT + targetCell;
    if (dpVisited[sid] !== stamp) return;
    const r = dpBestR[sid], st = dpBestSteps[sid];
    if (r < bestR || (r === bestR && st < bestSteps)) { bestM = m; bestR = r; bestSteps = st; }
  };
  tryStopM(0);
  if (IS_VILLAGE[targetCell]) for (let m = movement - 1; m >= 1; m--) tryStopM(m);
  if (IS_EDGE_STOP[targetCell] && movement >= 1) tryStopM(1);
  if (bestM < 0) return null;
  const path = [];
  let curM = bestM, curCell = targetCell;
  while (!(curM === movement && curCell === startIdx)) {
    const sid = curM * CELL_COUNT + curCell;
    path.push({ x: curCell % C, y: (curCell / C) | 0, rope: dpParentRope[sid] === 1 });
    const pm = dpParentM[sid], pc = dpParentCell[sid];
    curM = pm; curCell = pc;
  }
  path.reverse();
  return path;
}

const STOP_MASK = new Uint32Array(CELL_COUNT * 3 * 10 * MASK_WORDS);
const MOBILITY_SCORE = new Float32Array(CELL_COUNT);
const CENTER_DIST = new Uint8Array(CELL_COUNT);
const DIST_COST_TO_CENTER = new Uint8Array(CELL_COUNT).fill(255);
const MIN_CENTER_DIST_STOP = new Uint8Array(CELL_COUNT * 3 * 10).fill(99);
const AVG_NEXT_CENTER_DIST_NO_SHOE = new Float32Array(CELL_COUNT * 3);
const AVG_NEXT_CENTER_DIST_SHOE = new Float32Array(CELL_COUNT * 3);

function popcount32(v) {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
{
  let maxMob = 1;
  for (let s = 0; s < CELL_COUNT; s++) {
    const sx = s % C, sy = (s / C) | 0;
    CENTER_DIST[s] = Math.abs(sx - center[0]) + Math.abs(sy - center[1]);
    if (cellType(sx, sy) === 'water') continue;
    for (let rc = 0; rc <= 2; rc++) {
      for (let mv = 1; mv <= 9; mv++) {
        const stamp = runMoveDP(s, mv, rc);
        const off = ((s * 3 + rc) * 10 + mv) * MASK_WORDS;
        const b0 = dpBuckets[0], b0Len = dpBucketLen[0];
        for (let i = 0; i < b0Len; i++) { const c = b0[i]; STOP_MASK[off + (c >>> 5)] |= (1 << (c & 31)); }
        for (const vCell of VILLAGES) {
          for (let m = mv - 1; m >= 1; m--) {
            if (dpVisited[m * CELL_COUNT + vCell] === stamp) { STOP_MASK[off + (vCell >>> 5)] |= (1 << (vCell & 31)); break; }
          }
        }
        for (const eCell of EDGE_STOPS) {
          if (dpVisited[CELL_COUNT + eCell] === stamp) STOP_MASK[off + (eCell >>> 5)] |= (1 << (eCell & 31));
        }
      }
    }
    let mob = 0;
    for (let r = 1; r <= 6; r++) {
      const off = ((s * 3 + 0) * 10 + r) * MASK_WORDS;
      for (let k = 0; k < MASK_WORDS; k++) mob += popcount32(STOP_MASK[off + k]);
    }
    MOBILITY_SCORE[s] = mob / 6;
    if (MOBILITY_SCORE[s] > maxMob) maxMob = MOBILITY_SCORE[s];
  }
  for (let i = 0; i < CELL_COUNT; i++) MOBILITY_SCORE[i] /= maxMob;

  for (let cell = 0; cell < CELL_COUNT; cell++) {
    if (cellType(cell % C, (cell / C) | 0) === 'water') continue;
    for (let rc = 0; rc <= 2; rc++) {
      const idxBase = (cell * 3 + rc) * 10;
      for (let mv = 1; mv <= 9; mv++) {
        const off = (idxBase + mv) * MASK_WORDS;
        let minD = 99;
        for (let w = 0; w < MASK_WORDS; w++) {
          let word = STOP_MASK[off + w];
          while (word !== 0) {
            const lsb = word & -word;
            const tc = (w << 5) + (31 - Math.clz32(lsb));
            if (tc < CELL_COUNT && CENTER_DIST[tc] < minD) minD = CENTER_DIST[tc];
            word ^= lsb;
          }
        }
        MIN_CENTER_DIST_STOP[idxBase + mv] = minD;
      }
      let sumNo = 0, sumSh = 0;
      for (let r = 1; r <= 6; r++) {
        const dNo = MIN_CENTER_DIST_STOP[idxBase + r];
        const dSh = Math.min(dNo, MIN_CENTER_DIST_STOP[idxBase + r + 3]);
        sumNo += (dNo < 99 ? dNo : CENTER_DIST[cell]);
        sumSh += (dSh < 99 ? dSh : CENTER_DIST[cell]);
      }
      AVG_NEXT_CENTER_DIST_NO_SHOE[cell * 3 + rc] = sumNo / 6;
      AVG_NEXT_CENTER_DIST_SHOE[cell * 3 + rc] = sumSh / 6;
    }
  }
}

const ATTACKERS_MASK = new Uint32Array(RANGE_TYPES.length * CELL_COUNT * MASK_WORDS);
for (let ri = 0; ri < RANGE_TYPES.length; ri++) {
  const sw = RANGE_SAMPLE_WEAPON[ri];
  for (let tc = 0; tc < CELL_COUNT; tc++) {
    const tx = tc % C, ty = (tc / C) | 0;
    if (cellType(tx, ty) === 'water') continue;
    const off = (ri * CELL_COUNT + tc) * MASK_WORDS;
    for (let fc = 0; fc < CELL_COUNT; fc++) {
      const fx = fc % C, fy = (fc / C) | 0;
      if (cellType(fx, fy) === 'water') continue;
      if (canHitAt([fx, fy], [tx, ty], sw)) ATTACKERS_MASK[off + (fc >>> 5)] |= (1 << (fc & 31));
    }
  }
}

const DIST_TO_VILLAGE = new Uint8Array(CELL_COUNT).fill(255);
const DIST_TO_RES = {
  squirrel: new Uint8Array(CELL_COUNT).fill(255),
  wood: new Uint8Array(CELL_COUNT).fill(255),
  iron: new Uint8Array(CELL_COUNT).fill(255),
  powder: new Uint8Array(CELL_COUNT).fill(255),
  crystal: new Uint8Array(CELL_COUNT).fill(255)
};
const CENTER_CELL = center[1] * C + center[0];
for (let s = 0; s < CELL_COUNT; s++) {
  if (cellType(s % C, (s / C) | 0) === 'water') continue;
  const dist = new Uint8Array(CELL_COUNT).fill(255);
  dist[s] = 0;
  const buckets = Array.from({ length: 64 }, () => []);
  buckets[0].push(s);
  for (let d = 0; d < 64; d++) {
    for (const u of buckets[d]) {
      if (dist[u] < d) continue;
      for (const edge of ADJ_NORMAL[u]) {
        const nd = d + edge.cost;
        if (nd < dist[edge.to] && nd < 64) { dist[edge.to] = nd; buckets[nd].push(edge.to); }
      }
    }
  }
  DIST_COST_TO_CENTER[s] = dist[CENTER_CELL];
  for (let t = 0; t < CELL_COUNT; t++) {
    const d = dist[t];
    if (d === 255) continue;
    const tx = t % C, ty = (t / C) | 0, ct = cellType(tx, ty);
    if (ct === 'village' && d < DIST_TO_VILLAGE[s]) DIST_TO_VILLAGE[s] = d;
    if (ct === 'forest') {
      if (d < DIST_TO_RES.squirrel[s]) DIST_TO_RES.squirrel[s] = d;
      if (d < DIST_TO_RES.wood[s]) DIST_TO_RES.wood[s] = d;
    } else if (ct === 'mountain') {
      const mk = mountainResource(tx, ty);
      if (d < DIST_TO_RES[mk][s]) DIST_TO_RES[mk][s] = d;
    }
  }
}

const SCRATCH_REACH = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_VREACH = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_MY_NEXT = new Uint32Array(6 * MASK_WORDS);
const tmpCrownProbs = new Float32Array(13);

function masksIntersect(a, oa, b, ob) {
  return ((a[oa]&b[ob])|(a[oa+1]&b[ob+1])|(a[oa+2]&b[ob+2])|(a[oa+3]&b[ob+3])|(a[oa+4]&b[ob+4])|(a[oa+5]&b[ob+5])) !== 0;
}
function fillReachMasks(out, cell, rc, shoe) {
  const r2 = rc > 2 ? 2 : rc, base = (cell * 3 + r2) * 10;
  for (let r = 1; r <= 6; r++) {
    const o = (r - 1) * MASK_WORDS, s1 = (base + r) * MASK_WORDS;
    if (!shoe) { for (let k = 0; k < 6; k++) out[o + k] = STOP_MASK[s1 + k]; }
    else { const s2 = (base + r + 3) * MASK_WORDS; for (let k = 0; k < 6; k++) out[o + k] = STOP_MASK[s1 + k] | STOP_MASK[s2 + k]; }
  }
}
function baseItemValue(name) {
  const m = { '魔法の杖': W.val_staff, '剣': W.val_sword, '銃砲': W.val_gun, '爆弾': W.val_bomb, '弓矢': W.val_bow, 'ハンマー': W.val_hammer, '棍棒': W.val_club, 'ロープ': W.val_rope, '靴': W.val_shoe };
  return m[name] !== undefined ? m[name] : 2.0;
}
function bagValue(items, kind) {
  const n = items.length;
  if (!n) return 0;
  let sum = 0;
  if (kind === 'weapon') {
    sum += W.bonusFirstWeapon;
    for (let i = 0; i < n; i++) {
      sum += baseItemValue(items[i]);
      for (let j = 0; j < i; j++) if (items[j] === items[i]) { sum -= W.duplicateWeaponPenalty; break; }
    }
  } else {
    let hr = false, hs = false;
    for (const x of items) { sum += baseItemValue(x); if (x === 'ロープ') hr = true; else if (x === '靴') hs = true; }
    if (hr) sum += W.bonusFirstRope;
    if (hs) sum += W.bonusFirstShoe;
  }
  return sum;
}
function pickBestDiscardIndex(bag, kind, protectedName) {
  let pc = 0;
  if (protectedName) for (const x of bag) if (x === protectedName) pc++;
  let bestIdx = -1, bestVal = -1e18;
  for (let i = 0; i < bag.length; i++) {
    if (protectedName && bag[i] === protectedName && pc <= 1) continue;
    const rem = [];
    for (let j = 0; j < bag.length; j++) if (j !== i) rem.push(bag[j]);
    const val = bagValue(rem, kind);
    if (val > bestVal) { bestVal = val; bestIdx = i; }
  }
  return bestIdx >= 0 ? bestIdx : bag.length - 1;
}
function evalAddOrReplace(bag, newName, kind, cap, protectedName) {
  const beforeVal = bagValue(bag, kind);
  if (bag.length < cap) { const nb = [...bag, newName]; return { gain: bagValue(nb, kind) - beforeVal, nextBag: nb, discarded: null }; }
  let pc = 0;
  if (protectedName) for (const x of bag) if (x === protectedName) pc++;
  let bestGain = -1e18, bestIdx = -1, bestBag = null;
  for (let i = 0; i < bag.length; i++) {
    if (bag[i] === newName) continue;
    if (protectedName && bag[i] === protectedName && pc <= 1) continue;
    const cand = [...bag]; cand[i] = newName;
    const g = bagValue(cand, kind) - beforeVal;
    if (g > bestGain) { bestGain = g; bestIdx = i; bestBag = cand; }
  }
  if (bestIdx < 0) return { gain: -1e18, nextBag: bag, discarded: null };
  return { gain: bestGain, nextBag: bestBag, discarded: bag[bestIdx] };
}
function mergedBagUpgradeGain(baseBag, lootBag, kind, cap) {
  if (!lootBag || !lootBag.length) return 0;
  const beforeVal = bagValue(baseBag, kind);
  const merged = [...baseBag, ...lootBag];
  while (merged.length > cap) merged.splice(pickBestDiscardIndex(merged, kind, null), 1);
  return Math.max(0, bagValue(merged, kind) - beforeVal);
}
function expectedResourceValue(res, k) {
  if (res[k] >= 8) return 0;
  let v = W.resBase + (8 - res[k]) * W.resScarcity;
  for (const name of CRAFT_PRIORITY) {
    const r = recipes[name], needK = r.cost[k];
    if (!needK) continue;
    let missing = 0;
    for (const ck in r.cost) { const diff = r.cost[ck] - res[ck]; if (diff > 0) missing += diff; }
    if (missing > 0) {
      const isHigh = (name === '魔法の杖' || name === '剣' || name === '銃砲');
      v += needK * (isHigh ? W.resHighTierNeed : W.resLowTierNeed);
      if (isHigh && missing <= 2 && res[k] < needK) v += W.highTierReachBonus / missing;
    }
  }
  return v;
}
function resourceStrategicWeight(k) {
  return k === 'crystal' ? 1.85 : k === 'iron' ? 1.35 : k === 'powder' ? 1.25 : k === 'wood' ? 0.92 : 0.90;
}
function expectedSquareGain(player, x, y) {
  const t = cellType(x, y);
  if (t === 'forest') {
    const evW = expectedResourceValue(player.res, 'wood'), evS = expectedResourceValue(player.res, 'squirrel');
    return W.forestGainMult * (evW + evS) * 0.5 - (Math.max(0, player.res.wood + 2 - 8) + Math.max(0, player.res.squirrel + 2 - 8)) * 0.5 * W.overflowPenalty;
  }
  if (t === 'mountain') {
    const k = mountainResource(x, y);
    return W.mountainGainMult * expectedResourceValue(player.res, k) - Math.max(0, player.res[k] + 2 - 8) * W.overflowPenalty;
  }
  return 0;
}
function recipeResourceCost(cost, res) {
  let sum = 0;
  for (const ck in cost) sum += cost[ck] * Math.max(W.resBase, expectedResourceValue(res, ck));
  return sum * W.craftResCostWeight;
}
function canAfford(res, cost) { for (const ck in cost) if (res[ck] < cost[ck]) return false; return true; }
function greedyCraftFrom(initRes, initWeapons, initTools, protectedWeapon) {
  const res = { ...initRes };
  let weapons = [...initWeapons], tools = [...initTools];
  const made = [], discardWeapons = [], discardTools = [];
  let netScore = 0, spentResVal = 0;
  for (let g = 0; g < 5; g++) {
    let bestChoice = null, bestNet = 0, bestCost = 0, bestRes = null;
    for (const name of CRAFT_PRIORITY) {
      const r = recipes[name];
      if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon';
      const evalRes = evalAddOrReplace(isW ? weapons : tools, name, r.kind, isW ? 3 : 2, isW ? protectedWeapon : null);
      if (evalRes.gain <= 0) continue;
      const cost = recipeResourceCost(r.cost, res), net = evalRes.gain - cost;
      if (net > bestNet) { bestNet = net; bestCost = cost; bestChoice = name; bestRes = evalRes; }
    }
    if (!bestChoice) break;
    const r = recipes[bestChoice];
    for (const ck in r.cost) res[ck] -= r.cost[ck];
    if (r.kind === 'weapon') { weapons = bestRes.nextBag; if (bestRes.discarded) discardWeapons.push(bestRes.discarded); }
    else { tools = bestRes.nextBag; if (bestRes.discarded) discardTools.push(bestRes.discarded); }
    made.push(bestChoice); netScore += bestNet; spentResVal += bestCost;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}
function buildWeaponRangeList(weapons) {
  const b = new Int8Array(6);
  for (const wn of weapons) { const r = recipes[wn]; if (r) { const rid = RANGE_TO_ID[r.range]; if (r.dmg > b[rid]) b[rid] = r.dmg; } }
  const l = []; for (let rid = 0; rid < 6; rid++) if (b[rid] > 0) l.push({ rid, dmg: b[rid] });
  return l.sort((a, x) => x.dmg - a.dmg);
}
function buildCraftableWeaponRangeList(enemy, heldByRange) {
  const b = new Int8Array(6);
  for (const name of WEAPON_RECIPES) {
    const r = recipes[name];
    if (!canAfford(enemy.res, r.cost)) continue;
    const rid = RANGE_TO_ID[r.range];
    if (r.dmg > heldByRange[rid] && r.dmg > b[rid]) b[rid] = r.dmg;
  }
  const l = []; for (let rid = 0; rid < 6; rid++) if (b[rid] > 0) l.push({ rid, dmg: b[rid] });
  return l.sort((a, x) => x.dmg - a.dmg);
}
function calcMyCrownGain(meRes, playerIndex) {
  let bestVal = 0;
  for (const k of R) {
    let enemySum = 0;
    for (let i = 0; i < 4; i++) if (i !== playerIndex && state.players[i].alive) enemySum += state.players[i].res[k];
    if (enemySum === 0) continue;
    const take = Math.min(8 - meRes[k], enemySum);
    const sw = resourceStrategicWeight(k);
    const evBoost = 0.75 + Math.min(4.0, expectedResourceValue(meRes, k)) * 0.12;
    const val = take * sw * evBoost + enemySum * sw * 0.55;
    if (val > bestVal) bestVal = val;
  }
  return bestVal;
}
function calcMyCrownLossRisk(myRes) {
  let topScore = 0, topLoss = 0, secScore = 0, secLoss = 0;
  for (const k of R) {
    const myAmt = myRes[k];
    if (myAmt <= 0) continue;
    let totalAll = 0;
    for (let i = 0; i < 4; i++) if (state.players[i].alive) totalAll += state.players[i].res[k];
    const sw = resourceStrategicWeight(k);
    const pickScore = (totalAll * 0.75 + myAmt * 0.45) * sw;
    const lossVal = myAmt * sw * 1.15;
    if (pickScore > topScore) { secScore = topScore; secLoss = topLoss; topScore = pickScore; topLoss = lossVal; }
    else if (pickScore > secScore) { secScore = pickScore; secLoss = lossVal; }
  }
  return topLoss * 0.78 + secLoss * 0.22;
}
function fillR5CrownWinProbs(enemies, killedMask, knockIdx, knockPos, outProbs) {
  let doneMinDist = 99, doneTieCount = 0;
  const pending = [];
  for (let ei = 0; ei < enemies.length; ei++) {
    const ec = enemies[ei];
    if (killedMask & (1 << ec.index)) continue;
    const ePos = (ec.index === knockIdx && knockPos) ? knockPos : ec.player.pos;
    const eCell = ePos[1] * C + ePos[0], eDist = CENTER_DIST[eCell];
    if (ec.alreadyMoved) {
      if (eDist < doneMinDist) { doneMinDist = eDist; doneTieCount = 1; }
      else if (eDist === doneMinDist) doneTieCount++;
    } else pending.push({ ec, eCell });
  }
  for (let myD = 0; myD <= 12; myD++) {
    if (myD > doneMinDist) { outProbs[myD] = 0.0; continue; }
    let dp0 = 0, dp1 = 0, dp2 = 0, dp3 = 0;
    if (myD < doneMinDist) dp0 = 1.0;
    else if (doneTieCount === 1) dp1 = 1.0;
    else if (doneTieCount === 2) dp2 = 1.0;
    else dp3 = 1.0;
    for (let pi = 0; pi < pending.length; pi++) {
      const { ec, eCell } = pending[pi];
      const rc = ec.ropes > 2 ? 2 : ec.ropes, base = (eCell * 3 + rc) * 10;
      const hpFactor = ec.player.heart <= 1 ? 0.72 : 1.0;
      const aggNo = CP.crownEnemyAggroNoShoe * hpFactor, aggSh = CP.crownEnemyAggroShoe * hpFactor;
      let pLoseSum = 0, pTieSum = 0;
      for (let r = 1; r <= 6; r++) {
        const dNo = MIN_CENTER_DIST_STOP[base + r];
        const dSh = ec.hasShoe ? Math.min(dNo, MIN_CENTER_DIST_STOP[base + r + 3]) : dNo;
        if (dNo < myD) pLoseSum += aggNo;
        else if (dSh < myD) { pLoseSum += aggSh; if (dNo === myD) pTieSum += (1.0 - aggSh) * aggNo * 0.5; }
        else if (dNo === myD) pTieSum += aggNo;
        else if (dSh === myD) pTieSum += aggSh * 0.75;
      }
      const pLose = Math.min(1.0, pLoseSum / 6.0);
      const pTie = Math.min(1.0 - pLose, pTieSum / 6.0);
      const pBeat = Math.max(0.0, 1.0 - pLose - pTie);
      const nd0 = dp0 * pBeat, nd1 = dp1 * pBeat + dp0 * pTie, nd2 = dp2 * pBeat + dp1 * pTie, nd3 = dp3 * pBeat + dp2 * pTie;
      dp0 = nd0; dp1 = nd1; dp2 = nd2; dp3 = nd3;
    }
    outProbs[myD] = dp0 + dp1 * 0.5 + dp2 * (1.0 / 3.0) + dp3 * 0.25;
  }
}
function calcR4CrownProspect(posCell, ropes, hasShoe, ctx, killedMask, knockIdx, knockPos) {
  const rc = ropes > 2 ? 2 : ropes;
  const myNext = hasShoe
    ? (AVG_NEXT_CENTER_DIST_NO_SHOE[posCell * 3 + rc] * 0.45 + AVG_NEXT_CENTER_DIST_SHOE[posCell * 3 + rc] * 0.55)
    : AVG_NEXT_CENTER_DIST_NO_SHOE[posCell * 3 + rc];
  let prod = 1.0;
  for (const ec of ctx.enemies) {
    if (killedMask & (1 << ec.index)) continue;
    let enemyExpDist = ec.r4ExpectedR5Dist;
    if (ec.index === knockIdx && knockPos) {
      const kCell = knockPos[1] * C + knockPos[0], erc = ec.ropes > 2 ? 2 : ec.ropes;
      const bn = ec.hasShoe ? (AVG_NEXT_CENTER_DIST_NO_SHOE[kCell * 3 + erc] * 0.55 + AVG_NEXT_CENTER_DIST_SHOE[kCell * 3 + erc] * 0.45) : AVG_NEXT_CENTER_DIST_NO_SHOE[kCell * 3 + erc];
      enemyExpDist = ec.alreadyMoved ? bn : Math.max(0.5, bn - 1.8);
    }
    prod *= 1.0 / (1.0 + Math.exp(-(enemyExpDist - myNext) * 0.85));
  }
  return prod;
}
function buildTurnContext(playerIndex) {
  const me = state.players[playerIndex];
  let aliveCount = 0, minEnemyCenterDist = 99, enemiesLeftThisRound = 0, crownTieCount = 0;
  for (let i = 0; i < 4; i++) {
    const q = state.players[i];
    if (!q.alive) continue;
    aliveCount++;
    if (i !== playerIndex) {
      const dc = manhattan(q.pos, center);
      if (dc < minEnemyCenterDist) { minEnemyCenterDist = dc; crownTieCount = 1; }
      else if (dc === minEnemyCenterDist) crownTieCount++;
      if (i > playerIndex) enemiesLeftThisRound++;
    }
  }
  const turnsUntil = [0, 0, 0, 0];
  let step = 0;
  for (let off = 1; off <= 3; off++) { const idx = (playerIndex + off) % 4; if (state.players[idx].alive) turnsUntil[idx] = ++step; }
  const myCrownGain = calcMyCrownGain(me.res, playerIndex);
  const myCrownLossRisk = calcMyCrownLossRisk(me.res);
  const crownSwingValue = CP.crownBaseValue + myCrownGain * CP.crownGainScale + myCrownLossRisk * CP.crownDefenseScale;

  const enemies = [];
  for (let i = 0; i < 4; i++) {
    if (i === playerIndex) continue;
    const e = state.players[i];
    if (!e.alive) continue;
    const eCell = e.pos[1] * C + e.pos[0];
    let ropes = 0, hasShoe = 0;
    for (const t of e.tools) { if (t === 'ロープ') ropes++; else if (t === '靴') hasShoe = 1; }
    const reachBuf = SCRATCH_REACH[i];
    fillReachMasks(reachBuf, eCell, ropes, hasShoe);
    const heldRanges = buildWeaponRangeList(e.weapons);
    const heldByRange = new Int8Array(6);
    for (const hr of heldRanges) heldByRange[hr.rid] = hr.dmg;
    const craftRanges = buildCraftableWeaponRangeList(e, heldByRange);
    const vReachBuf = SCRATCH_VREACH[i], vNonZero = new Uint8Array(6);
    if (craftRanges.length) {
      for (let r = 0; r < 6; r++) {
        const o = r * MASK_WORDS; let any = 0;
        for (let k = 0; k < 6; k++) { const v = reachBuf[o + k] & VILLAGE_MASK[k]; vReachBuf[o + k] = v; any |= v; }
        vNonZero[r] = any ? 1 : 0;
      }
    }
    let wSum = 0; for (const wn of e.weapons) wSum += baseItemValue(wn);
    const resTotal = e.res.squirrel + e.res.wood + e.res.iron + e.res.powder + e.res.crystal;
    const threatScore = e.heart * 2.0 + wSum * 0.5 + resTotal * 0.25 + (CENTER_DIST[eCell] === minEnemyCenterDist ? 1.5 : 0);
    const alreadyMoved = (i < playerIndex);
    const erc = ropes > 2 ? 2 : ropes;
    const nd = hasShoe ? (AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc] * 0.55 + AVG_NEXT_CENTER_DIST_SHOE[eCell * 3 + erc] * 0.45) : AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc];
    const r4ExpectedR5Dist = alreadyMoved ? nd : Math.max(0.5, nd - 1.8);
    enemies.push({
      index: i, player: e, cell: eCell, ropes, hasShoe, reachBuf, vReachBuf, vNonZero,
      heldRanges, craftRanges, turnsUntil: turnsUntil[i], turnMult: Math.pow(W.threatTurnDecay, turnsUntil[i] - 1),
      threatScore, resTotal, alreadyMoved, r4ExpectedR5Dist
    });
  }
  const r5CrownProbs = new Float32Array(13);
  if ((5 - (state.round % 5)) === 5) fillR5CrownWinProbs(enemies, 0, -1, null, r5CrownProbs);
  let topNeedRes = null, topNeedVal = 0;
  for (const k of R) { if (me.res[k] < 8) { const ev = expectedResourceValue(me.res, k); if (ev > topNeedVal) { topNeedVal = ev; topNeedRes = k; } } }
  return { aliveCount, minEnemyCenterDist, crownTieCount, enemiesLeftThisRound, myCrownGain, myCrownLossRisk, crownSwingValue, r5CrownProbs, enemies, topNeedRes, topNeedVal };
}
function hammerLandingPos(attPos, targetPos) {
  const dx = targetPos[0] - attPos[0], dy = targetPos[1] - attPos[1];
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  if (!sx && !sy) return [targetPos[0], targetPos[1]];
  let x = targetPos[0], y = targetPos[1];
  while (true) {
    const nx = x + sx, ny = y + sy;
    if (nx < 0 || nx >= C || ny < 0 || ny >= C || cellType(nx, ny) === 'water') break;
    x = nx; y = ny;
  }
  return [x, y];
}
function computePoachProb(ctx, targetIdx, targetCell) {
  let maxProb = 0;
  for (const other of ctx.enemies) {
    if (other.index === targetIdx || !other.heldRanges.length) continue;
    let hits = 0;
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      for (const hr of other.heldRanges) {
        if (masksIntersect(other.reachBuf, rOff, ATTACKERS_MASK, (hr.rid * CELL_COUNT + targetCell) * MASK_WORDS)) { hits++; break; }
      }
    }
    const prob = (hits / 6) * other.turnMult;
    if (prob > maxProb) maxProb = prob;
  }
  return maxProb;
}
function scoreSingleTargetHit(meRes, remWeapons, curTools, ec, r, isDuel, isCrownSoon, attPos, ctx) {
  const t = ec.player, kill = t.heart <= r.dmg, leaveOne = !kill && (t.heart - r.dmg === 1), aggro = isDuel ? W.duelAggroMult : 1.0;
  let s = r.dmg * W.atkDmgWeight;
  if (kill) {
    s += W.atkKillBonus;
    for (const k of R) {
      const gain = Math.min(8 - meRes[k], t.res[k]);
      if (gain > 0) s += gain * Math.max(0.5, expectedResourceValue(meRes, k) * 0.4) * W.atkLootResWeight;
    }
    s += (mergedBagUpgradeGain(remWeapons, t.weapons, 'weapon', 3) + mergedBagUpgradeGain(curTools, t.tools, 'tool', 2) * 0.8) * W.atkLootWeaponWeight;
  } else if (leaveOne) {
    if (isDuel) s += W.atkDuelLeaveOneBonus;
    else s -= computePoachProb(ctx, ec.index, ec.cell) * W.atkPoachRiskPenalty * (1 + ec.resTotal * 0.08);
  }
  s += ec.threatScore * W.atkTargetThreatWeight * (kill ? 1.4 : 0.45 * r.dmg);
  let knockPos = null;
  if (r.knock && !kill) {
    knockPos = hammerLandingPos(attPos, t.pos);
    const cp = manhattan(knockPos, center) - manhattan(t.pos, center);
    const sp = manhattan(knockPos, attPos) - manhattan(t.pos, attPos);
    if (cp > 0) s += cp * W.hammerKnockCenterWeight * (isCrownSoon ? 2.8 : 1.0);
    if (sp > 0) s += sp * W.hammerKnockSelfDistWeight;
  }
  return { score: s * aggro, kill, knockPos };
}
function bestAttackAt(pos, curRes, weapons, tools, ctx, isCrownSoon) {
  let best = null;
  const isDuel = ctx.aliveCount === 2;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi], r = recipes[wName];
    if (!r) continue;
    const wCost = baseItemValue(wName) * W.atkWeaponCostWeight;
    const remWeapons = weapons.filter((_, j) => j !== wi);
    if (r.range === 'bomb') {
      for (const d of cardinalDirs) {
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3;
        if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hitCount = 0, score = -wCost, firstTarget = -1, killedMask = 0;
        for (const ec of ctx.enemies) {
          if (Math.abs(ec.player.pos[0] - cx) + Math.abs(ec.player.pos[1] - cy) <= 1) {
            hitCount++; if (firstTarget === -1) firstTarget = ec.index;
            const res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx);
            score += res.score; if (res.kill) killedMask |= (1 << ec.index);
          }
        }
        if (hitCount > 0 && score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: firstTarget, dir: d, score, killedMask, knockEnemyIdx: -1, knockPos: null };
      }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitAt(pos, ec.player.pos, wName)) continue;
        const res = scoreSingleTargetHit(curRes, remWeapons, tools, ec, r, isDuel, isCrownSoon, pos, ctx);
        const score = res.score - wCost;
        if (score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ec.index, score, killedMask: res.kill ? (1 << ec.index) : 0, knockEnemyIdx: res.knockPos ? ec.index : -1, knockPos: res.knockPos };
      }
    }
  }
  return best;
}
function evaluateThreatAt(meHeart, pos, posCell, ctx, attack) {
  const caution = ctx.aliveCount >= 3 ? W.multiplayerCautionMult : 1.0;
  const killedMask = attack ? attack.killedMask : 0, knockIdx = attack ? attack.knockEnemyIdx : -1, knockPos = attack ? attack.knockPos : null;
  let penalty = 0, totalWeightedExpDmg = 0;
  for (const ec of ctx.enemies) {
    if (killedMask & (1 << ec.index)) continue;
    let ePos = ec.player.pos, isKnocked = false;
    if (ec.index === knockIdx && knockPos) { ePos = knockPos; isKnocked = true; }
    let expDmg = 0, lethalProb = 0;
    const heldRanges = ec.heldRanges, craftRanges = ec.craftRanges;
    if (heldRanges.length || (!isKnocked && craftRanges.length)) {
      if (isKnocked) {
        const kCell = ePos[1] * C + ePos[0], rc = ec.ropes > 2 ? 2 : ec.ropes, base = (kCell * 3 + rc) * 10;
        for (let r = 1; r <= 6; r++) {
          let maxD = 0;
          const s1 = (base + r) * MASK_WORDS, s2 = ec.hasShoe ? (base + r + 3) * MASK_WORDS : -1;
          for (const hr of heldRanges) {
            if (hr.dmg <= maxD) break;
            const aOff = (hr.rid * CELL_COUNT + posCell) * MASK_WORDS;
            if (masksIntersect(STOP_MASK, s1, ATTACKERS_MASK, aOff) || (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) maxD = hr.dmg;
          }
          if (maxD > 0) { expDmg += maxD / 6; if (maxD >= meHeart) lethalProb += 1 / 6; }
        }
      } else {
        for (let r = 0; r < 6; r++) {
          const rOff = r * MASK_WORDS; let maxD = 0;
          for (const hr of heldRanges) {
            if (hr.dmg <= maxD) break;
            if (masksIntersect(ec.reachBuf, rOff, ATTACKERS_MASK, (hr.rid * CELL_COUNT + posCell) * MASK_WORDS)) maxD = hr.dmg;
          }
          let rollDmg = maxD, rollLethal = maxD >= meHeart ? 1.0 : 0.0;
          if (craftRanges.length && ec.vNonZero[r]) {
            for (const cr of craftRanges) {
              if (cr.dmg <= maxD) break;
              if (masksIntersect(ec.vReachBuf, rOff, ATTACKERS_MASK, (cr.rid * CELL_COUNT + posCell) * MASK_WORDS)) {
                const eff = maxD + (cr.dmg - maxD) * W.enemyCraftThreatDiscount;
                if (eff > rollDmg) rollDmg = eff;
                if (cr.dmg >= meHeart && rollLethal < W.enemyCraftThreatDiscount) rollLethal = W.enemyCraftThreatDiscount;
                break;
              }
            }
          }
          if (rollDmg > 0) expDmg += rollDmg / 6;
          if (rollLethal > 0) lethalProb += rollLethal / 6;
        }
      }
      penalty += (expDmg * W.enemyMoveDmgPenalty + lethalProb * W.enemyMoveLethalPenalty) * ec.turnMult;
      totalWeightedExpDmg += expDmg * ec.turnMult;
    }
    let maxStatic = 0;
    for (const wn of ec.player.weapons) if (canHitAt(ePos, pos, wn)) { const d = recipes[wn].dmg; if (d > maxStatic) maxStatic = d; }
    if (maxStatic > 0) penalty += maxStatic * W.enemyStaticDmgPenalty * ec.turnMult;
    if (meHeart === 1) { const ed = manhattan(pos, ePos); if (ed <= 3) penalty += Math.max(0, W.enemyNearHp1Penalty - ed * 0.8) * ec.turnMult; }
  }
  if (totalWeightedExpDmg >= meHeart * 0.75) penalty += (totalWeightedExpDmg - meHeart * 0.75) * W.enemyMoveLethalPenalty * 0.5;
  return penalty * caution;
}
function evaluateNextTurnKillSetup(posCell, remWeapons, remTools, ctx, attack) {
  if (!remWeapons.length) return 0;
  const killedMask = attack ? attack.killedMask : 0, knockIdx = attack ? attack.knockEnemyIdx : -1, knockPos = attack ? attack.knockPos : null;
  const myRanges = buildWeaponRangeList(remWeapons);
  if (!myRanges.length) return 0;
  let ropes = 0, hasShoe = 0;
  for (const t of remTools) { if (t === 'ロープ') ropes++; else if (t === '靴') hasShoe = 1; }
  fillReachMasks(SCRATCH_MY_NEXT, posCell, ropes, hasShoe);
  let bestEV = 0;
  for (const ec of ctx.enemies) {
    if (killedMask & (1 << ec.index)) continue;
    const eCell = (ec.index === knockIdx && knockPos) ? (knockPos[1] * C + knockPos[0]) : ec.cell;
    let sum = 0;
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      for (const mr of myRanges) {
        if (masksIntersect(SCRATCH_MY_NEXT, rOff, ATTACKERS_MASK, (mr.rid * CELL_COUNT + eCell) * MASK_WORDS)) {
          sum += (mr.dmg >= ec.player.heart) ? 1.5 : 0.65 * mr.dmg; break;
        }
      }
    }
    if (sum / 6 > bestEV) bestEV = sum / 6;
  }
  return bestEV * W.nextTurnKillSetupWeight * (ctx.aliveCount === 2 ? W.duelAggroMult : 1.0);
}
function chooseBestVillagePlan(pos, posCell, player, curTools, ctx, isCrownSoon) {
  const baseCraft = greedyCraftFrom(player.res, player.weapons, curTools, null);
  const baseAtk = bestAttackAt(pos, baseCraft.res, baseCraft.weapons, baseCraft.tools, ctx, isCrownSoon);
  const baseThreat = evaluateThreatAt(player.heart, pos, posCell, ctx, baseAtk);
  let bestPlan = { craft: baseCraft, attack: baseAtk, threat: baseThreat, comboScore: baseCraft.netScore + (baseAtk ? baseAtk.score : 0) - baseThreat };
  for (const name of WEAPON_RECIPES) {
    const r = recipes[name];
    if (!canAfford(player.res, r.cost) || !ctx.enemies.some(ec => canHitAt(pos, ec.player.pos, name))) continue;
    const add1 = evalAddOrReplace(player.weapons, name, 'weapon', 3, null);
    if (add1.gain <= -1e17) continue;
    const res1 = { ...player.res }, cost1 = recipeResourceCost(r.cost, res1);
    for (const ck in r.cost) res1[ck] -= r.cost[ck];
    const net1 = add1.gain - cost1;
    const rest = greedyCraftFrom(res1, add1.nextBag, curTools, name);
    const c1 = {
      res: rest.res, weapons: rest.weapons, tools: rest.tools,
      made: [name, ...rest.made],
      discardWeapons: add1.discarded ? [add1.discarded, ...rest.discardWeapons] : rest.discardWeapons,
      discardTools: rest.discardTools,
      netScore: net1 + rest.netScore, spentResVal: cost1 + rest.spentResVal
    };
    const atk1 = bestAttackAt(pos, c1.res, c1.weapons, c1.tools, ctx, isCrownSoon);
    const th1 = evaluateThreatAt(player.heart, pos, posCell, ctx, atk1);
    const cs1 = c1.netScore + (atk1 ? atk1.score : 0) - th1;
    if (cs1 > bestPlan.comboScore) bestPlan = { craft: c1, attack: atk1, threat: th1, comboScore: cs1 };
  }
  return bestPlan;
}
function evaluatePlan(player, node, ctx, readyCraftVal) {
  const pos = [node.x, node.y], posCell = node.y * C + node.x, sqType = cellType(node.x, node.y);
  const shoeUses = node.shoeUses !== undefined ? node.shoeUses : (node.shoe ? 1 : 0);
  const ropeUses = node.ropeUses !== undefined ? node.ropeUses : (node.rope ? 1 : 0);
  let curTools = player.tools;
  if (shoeUses > 0 || ropeUses > 0) {
    curTools = [...player.tools];
    for (let s = 0; s < shoeUses; s++) { const i = curTools.indexOf('靴'); if (i >= 0) curTools.splice(i, 1); }
    for (let r = 0; r < ropeUses; r++) { const i = curTools.indexOf('ロープ'); if (i >= 0) curTools.splice(i, 1); }
  }
  const tc = 5 - (state.round % 5), isRound5 = (tc === 5), isRound4 = (tc === 1), isRound3 = (tc === 2), isCrownSoon = (isRound5 || isRound4);
  let score = expectedSquareGain(player, node.x, node.y), crafted, attack, threat;
  if (sqType === 'village') {
    const vp = chooseBestVillagePlan(pos, posCell, player, curTools, ctx, isCrownSoon);
    crafted = vp.craft; attack = vp.attack; threat = vp.threat;
    score += crafted.netScore + W.villageBase + (attack ? attack.score : 0) - threat;
  } else {
    crafted = { res: player.res, weapons: player.weapons, tools: curTools, made: [], discardWeapons: [], discardTools: [], netScore: 0, spentResVal: 0 };
    attack = bestAttackAt(pos, player.res, player.weapons, curTools, ctx, isCrownSoon);
    if (attack) score += attack.score;
    threat = evaluateThreatAt(player.heart, pos, posCell, ctx, attack);
    score -= threat;
  }
  const dCenter = CENTER_DIST[posCell];
  const killedMask = attack ? attack.killedMask : 0, knockIdx = attack ? attack.knockEnemyIdx : -1, knockPos = attack ? attack.knockPos : null;
  let remRopes = 0, remShoe = 0;
  for (const t of crafted.tools) { if (t === 'ロープ') remRopes++; else if (t === '靴') remShoe = 1; }
  let crownWinProb = 0, crownScore = 0, shoeCostMult = 1.0;
  if (isRound5) {
    if (killedMask !== 0 || knockIdx >= 0) { fillR5CrownWinProbs(ctx.enemies, killedMask, knockIdx, knockPos, tmpCrownProbs); crownWinProb = tmpCrownProbs[dCenter]; }
    else crownWinProb = ctx.r5CrownProbs[dCenter];
    let swingVal = ctx.crownSwingValue, postLossRisk = ctx.myCrownLossRisk;
    if (sqType === 'village' && crafted.made.length > 0) {
      postLossRisk = calcMyCrownLossRisk(crafted.res);
      swingVal = CP.crownBaseValue + ctx.myCrownGain * CP.crownGainScale + postLossRisk * CP.crownDefenseScale;
    }
    crownScore = crownWinProb * swingVal * CP.crownR5Scale;
    if (crownWinProb > 0.75) crownScore += Math.min(dCenter, 4) * CP.crownR5SafetyBonus;
    if (sqType === 'village' && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - postLossRisk) * CP.crownSpendDefenseMult;
    if (shoeUses > 0 && crownWinProb >= 0.55) shoeCostMult = Math.max(0.45, 1.0 - CP.crownShoeRelief * crownWinProb);
  } else if (isRound4) {
    crownWinProb = calcR4CrownProspect(posCell, remRopes, remShoe, ctx, killedMask, knockIdx, knockPos);
    let postLossRisk = ctx.myCrownLossRisk;
    if (sqType === 'village' && crafted.made.length > 0) postLossRisk = calcMyCrownLossRisk(crafted.res);
    crownScore = crownWinProb * ctx.crownSwingValue * CP.crownR4Scale;
    const rcCost = DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14;
    crownScore += (14 - Math.min(14, rcCost)) * 0.08;
    if (sqType === 'village' && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - postLossRisk) * CP.crownSpendDefenseMult * 0.55;
  } else if (isRound3) {
    const rcCost = DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14;
    crownScore = (14 - Math.min(14, rcCost)) * CP.crownR3Scale * Math.min(2.0, 0.5 + ctx.crownSwingValue / 14.0);
  } else {
    crownScore = (12 - dCenter) * W.crownNormalWeight;
  }
  score += crownScore;

  if (sqType !== 'village' && readyCraftVal > 0 && DIST_TO_VILLAGE[posCell] < 255) {
    score += readyCraftVal * W.villageApproachWeight / (1 + DIST_TO_VILLAGE[posCell] * 0.45);
  }
  if (ctx.topNeedRes && sqType !== 'village' && DIST_TO_RES[ctx.topNeedRes][posCell] < 255) {
    score += ctx.topNeedVal * W.resApproachWeight / (1 + DIST_TO_RES[ctx.topNeedRes][posCell] * 0.5);
  }
  const remWeapons = attack ? crafted.weapons.filter((_, idx) => idx !== attack.weaponIndex) : crafted.weapons;
  if (remWeapons.length && W.nextTurnKillSetupWeight > 0) score += evaluateNextTurnKillSetup(posCell, remWeapons, crafted.tools, ctx, attack);
  score += MOBILITY_SCORE[posCell] * W.mobilityWeight;
  score -= shoeUses * W.costShoe * shoeCostMult + ropeUses * W.costRope + (node.estimatedDistance || 0) * W.distPenalty;
  return { ...node, score, crownWinProb, crownScore, threat, craft: crafted.made, discardWeapons: crafted.discardWeapons, discardTools: crafted.discardTools, attack };
}
function chooseDiscard(player, kind, protectedName) {
  const bag = kind === 'weapon' ? player.weapons : player.tools;
  return pickBestDiscardIndex(bag, kind, protectedName || null);
}
async function trimPlayerOverflowCPU(p, plan) {
  if (plan && plan.discardWeapons && plan.discardWeapons.length) {
    for (const name of plan.discardWeapons) { if (p.weapons.length <= 3) break; const idx = p.weapons.indexOf(name); if (idx >= 0) { discardItem('weapon', idx, true); await wait(100); } }
  }
  if (plan && plan.discardTools && plan.discardTools.length) {
    for (const name of plan.discardTools) { if (p.tools.length <= 2) break; const idx = p.tools.indexOf(name); if (idx >= 0) { discardItem('tool', idx, true); await wait(100); } }
  }
  const protW = (plan && plan.attack) ? plan.attack.weapon : null;
  while (p.weapons.length > 3) { discardItem('weapon', chooseDiscard(p, 'weapon', protW), true); await wait(100); }
  while (p.tools.length > 2) { discardItem('tool', chooseDiscard(p, 'tool', null), true); await wait(100); }
}
async function executePlan(plan) {
  const p = state.players[state.current];
  const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
  for (let s = 0; s < shoeUses; s++) { if (p.tools.includes('靴')) { selectTool('靴'); await wait(160); } }
  for (const step of plan.path) {
    if (state.phase !== 'move') break;
    if (step.rope) { if (!p.tools.includes('ロープ')) break; state.tool = 'ロープ'; } else state.tool = null;
    await moveTo(step.x, step.y); await wait(AI.delay);
  }
  if (state.phase === 'move' && (cellType(...p.pos) === 'village' || (isEdgeStop(...p.pos) && state.moves === 1))) await stopMoving();
  if (state.phase !== 'action') return;
  if (cellType(...p.pos) === 'village') {
    for (const name of plan.craft) {
      const r = recipes[name];
      if (!r || !Object.entries(r.cost).every(([k, v]) => p.res[k] >= v)) break;
      makeItem(name);
      await wait(120);
    }
    if (p.weapons.length > 3 || p.tools.length > 2) await trimPlayerOverflowCPU(p, plan);
  }
  const tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc <= 1);
  const ctx = buildTurnContext(state.current);
  const attack = bestAttackAt(p.pos, p.res, p.weapons, p.tools, ctx, isCrownSoon);
  if (attack) {
    AI.nextBombDir = attack.dir || null;
    weaponSel.value = attack.weaponIndex;
    targetSel.value = attack.targetIndex;
    window.attack();
    AI.nextBombDir = null;
    await wait(AI.delay);
    if (!state.winner && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowCPU(p, null);
  }
}
function crownChoice(winner) {
  let best = null;
  for (const k of R) {
    let available = 0, leaderHeld = 0;
    for (const p of state.players) if (p !== winner && p.alive) { available += p.res[k]; if (p.res[k] > leaderHeld) leaderHeld = p.res[k]; }
    const capacity = 8 - winner.res[k], take = Math.min(capacity, available), waste = Math.max(0, available - capacity);
    const ev = expectedResourceValue(winner.res, k), sw = resourceStrategicWeight(k);
    const score = take * CP.crownChoiceTakeBoost * sw * (0.7 + ev * 0.16) + available * W.crownDenialWeight * CP.crownChoiceDenialMult * sw + leaderHeld * 0.28 * W.crownDenialWeight * sw - waste * W.crownWastePenalty;
    if (!best || score > best.score) best = { k, score };
  }
  return best.k;
}

// === v9.0 Step 3 エンジン: ValueNet v9 + PolicyNet + MaxN Chance-MCTS + タイマン真Min-Max ===
const S = {
  "multiSearchMode": "mcts",
  "duelSearchMode": "minmax",
  "mctsSimulations": 220,
  "mctsCrownSimulations": 280,
  "mctsDuelSimulations": 520,
  "mctsDuelMaxDepth": 6,
  "mctsCpuct": 1.35,
  "mctsInternalM": 3,
  "mctsInternalHold": 1,
  "mctsMaxDepth": 4,
  "mctsRootVnPriorWeight": 0.45,
  "mctsRootPolPriorWeight": 0.55,
  "mctsRootTemp": 0.08,
  "mctsPolicyTemp": 1.25,
  "mctsStaticTemp": 4.5,
  "mctsLeafRolloutPlies": 2,
  "mctsLeafRolloutWeight": 0.35,
  "mctsLcbBeta": 0.08,
  "mctsMinVisitsRatio": 0.12,
  "adaptiveRollout": 1,
  "rolloutTopK": 8,
  "crownExtraK": 2,
  "rolloutBudget": 160,
  "rolloutCount": 8,
  "rolloutMinPerCand": 3,
  "rolloutMaxPerCand": 54,
  "rolloutHorizon": 6,
  "crownHorizonMax": 9,
  "crownHorizonCap": 10,
  "ucbC": 13.5,
  "pruneMinSamples": 3,
  "pruneZ": 1.65,
  "pruneSigmaFloor": 7.5,
  "heuristicPrior": 0.08,
  "priorMaxPenalty": 1.25,
  "variantPriorMaxPenalty": 0.45,
  "timeBudgetMs": 240,
  "usePolicyNetPrior": 1,
  "usePolicyNetInternal": 0,
  "policyInternalWeight": 1.5,
  "duelTopK": 10,
  "duelChaseExtraK": 3,
  "duelUse2ndPly": 1,
  "duel2ndPlyRolls": 6,
  "duelOppTopM": 2,
  "duelOppTopMCritical": 3,
  "duelMyReplyTopM": 3,
  "duelIncludeOppHold": 1,
  "duelIncludeMyHold": 0,
  "duelOppChase": 0,
  "duelUsePruning": 1,
  "duelPrior": 0.02,
  "enableVariants": 1,
  "variantStopScanK": 5,
  "maxVariantExtrasMulti": 4,
  "maxVariantExtrasDuel": 4,
  "variantVnMargin": 5.5,
  "useVnCrownChoice": 1,
  "useVnDiscard": 1,
  "useVnCrownInRollout": 0,
  "crownStaticTieBreak": 0.02,
  "discardStaticTieBreak": 0.02
};
const ALT_WEAPON_ORDER = ['魔法の杖', '銃砲', '剣', '爆弾', 'ハンマー', '弓矢'];

// === v9.0 分離 Residual MLP ValueNet (Duel 123->96->96R->48->1 / Multi 246->128->128R->64->4) + PolicyNet ===
const VN9_MULTI_GLOBAL = 14, VN9_PLAYER_DIM = 46;
const VN9_MULTI_IN = 246, VN9_MULTI_H1 = 128, VN9_MULTI_H2 = 128, VN9_MULTI_H3 = 64, VN9_MULTI_OUT = 4;
const VN9_DUEL_GLOBAL = 11, VN9_DUEL_IN = 123, VN9_DUEL_H1 = 96, VN9_DUEL_H2 = 96, VN9_DUEL_H3 = 48;
const VN9_POL_IN = 28, VN9_POL_H1 = 32, VN9_ALPHA = 0.05;

function vn9UnpackInt16(b64, wLens, bLens) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const dv = new DataView(bytes.buffer);
  let off = 0;
  const weights = [];
  for (let i = 0; i < wLens.length; i++) {
    const len = wLens[i], scale = dv.getFloat32(off, true); off += 4;
    const arr = new Float32Array(len);
    for (let j = 0; j < len; j++) { arr[j] = dv.getInt16(off, true) * scale; off += 2; }
    weights.push(arr);
  }
  const biases = [];
  for (let i = 0; i < bLens.length; i++) {
    const len = bLens[i], arr = new Float32Array(len);
    for (let j = 0; j < len; j++) { arr[j] = dv.getFloat32(off, true); off += 4; }
    biases.push(arr);
  }
  return { weights, biases };
}

const VN9_DUEL_B64 = "Gq4TONv+5AQHA/73PPvw+Wb+eRJ57O7zhv9kEVTWLAaFEnMMBAtE6yn5l/WJF0gVqh8BCG35mPlqCBD+hPxEBVIQN/5yEFILZfYj+jHWpRnIEZf36er484rQswWaKs8F4wA7Bl4KSPKi/8cFugWT990GvRr+BdsMtg2R9ZMILRNJBwzzTxrrCAjg77R58ffpb//6zvrmcvbC6FfdtvAi5NwKkP1x8f4G7/kCBR8HY+XF7H3vPfU+/ID+2Ay09cMDmgmf6hMNFwT69Lj5FgixHQAKNOzLAcf3Qfk5F3QJ3vpU/mXY/s0lG9vwkAXUERYJjftb8dIK8NzMELTuSOys4tcBIAy58kPlAgaW+D7t3gIZ9U/49Qkt7ZEJp9iZ/4wD2BqZBErt2AXt4V/up/6d31juaf76BW8YcuK07z/9wQ9TDov35vYPDWwMe/nx9doIfBSrBq8LPu1Q/mYByur82wj+6urq2okNUBZCCjca8/auBEYA3vMHAvz/CgUYKgv7TTq+D6f0Gep0DKwg8vnw/fII+fugArD0zvsB7zn9AP6D98D0Oxly/J3PG/u+AXb94/XCAAsexvdAEej5AQN36ZjyvgVa7ScBgu4M/50LpA2R7YTaRgKJGKwLAP1w77QGauwABAb0R/Rf93oXWfUI6NgSuwsLDYnedgQF/joN/wd8AFgPOgN4Dgj1kQ8wA+nfQOgjN5bzMgZS+BQc8/IM6E30lvyMAz3yk/tQ+QcSpwAMF0cGoAxcDCYZ/vtT+o0CVwD062YHBAAxBK3qFv+L8rMK2v9/CV8N9P1hEPj23/LI784H7wMJ6TgETQec3FrxgxEx7uff/v2a97Xv4fLtCq3Z+w6F46/5APC01WffUxEhAmQBywVwCwYJgwpb+IcHrPM+EWwJWBSV/u4UjSFS+9vtAOo79oYZnfrI/ZgCJv1l9loQ9x3W8a73rfrb9tr4oeP17QEClhmy/TP/NxroHV3yaBhrBfAIV/M98pMaLPHBEAXlzgpgBAAN6efHAkAaIvm27xADl+Nn2wgGcAQnM38u7OoyC37u2vPq9w8IzAZ5BgYF1uuO7HEK+fnUBxoZ0f728uUIBOHe2h0OtwivHZnkpA4MDjcE5wCSB7YbOhEszJz5w/rL8dL3WAE4E7nEkP7+44wIoxhU+L77pL3W/JcTHdnx9g7yoPH2+oPTjQxZ+ELeP/0CAYUcDfCrGKoWE9Es6GEKh+vVBtj3JwqG58cNHCDn6UwA3fHhyq8TeglZ9fIVWPIGCKcAN/9JFa3dqcbU8OPk/AAM6C8VKQG5+q8TqAhy6roIhhfZEoz4Rgck+dAXbwq7EPkKeQAo/in9sAN+BA/q7A4iDET+r+P+DWz5ZPpbCSPq0wI6Cfr5hf/D/6gVDPJ49csjcABK9NQTkOks/VnljfRAA0j4WQY54s8JCw/u9WMi7RORErgMr/nrCNwGb/Hc1wEGJANx9jT0mxCd+jARFggiDpH2IPW/B0Tff+ItBcjZzPwxGrjwDQi99msmzupN/Gv/vQAp95sR9QYO/ivxQv1N/akKZwEt/IEH6vFw9y7/nwaIFZHy2AsnBqwBRBjR/KkNRvcqEPINAP6sAe0gXvgJ6KToyvBsGeAVrgT7CRcQZP4nDNEAFgEdA5/7Jem/FVjuXwp3B0MYcABPHtUFpg/+7tLIDRhGAFr8WNhbCGPlGQ3YKFIsS+l9EN4OlwuKFW4GYfUM92cAEhpvCvAE4/tD61AJbCJtCSQJ2t8F+sYB0/wc/hcIqwHH9dP2FwVk/O8KuQrCDbYCPwH6/U/yJvfLFYUCZf58/QX5xPvV6Ui/MsuZ8ZTPYQg8HFMKYvqjB8sFktpmzEb5qe5YAh4TyeydBucBowYoCz0N0gJUCJz2Hf2KD+IC3AkV+0/jRQil/pnx3eJsFQ4LLwBPC3oEaOyG6MTjUPxzFOMEaPiM8b74CQO/82IKQ/pqADn+hwixA+/9oQON/04UfQsZBWHzGRXECQUOIujA/iXoqgFLF3YDCuS9D57+HP9TCB4sbQqS/OsIUwAg+F7++wRJAvMAcgsBGxsHFgyZ7r0PoPYtAY8aCwRdCNIR7/U9BFQYShLmAxvuhBP1AXv8dQZK6A0J/xT2B5DnFA8b8hD9KCFKEA/sChMZDuPkUt1VC/DpYQan66rx5gBmB48Ljwb+AGf3VAgtCb3tkReK7SEB2/Rn/cftWiHP5UH10wOzEpPkWgQYBbftwB0A6X0VhPdZ8roIn/jX9KwI7PwHApQpXO3P/jsCARE+G937ovw0FbYG4gJQGKDZAAWe9nQLdQ6c8DPz9O6n/0js4PkY9RL7PfYZBWf83//rBOgH0ecF+ZYS4O299H75ofI+5XgXWPs36+cQjRg1AZUgqP5LGYgCqQDP/P7gVc8WBTIGMPWo47L6dPyT34D3UfOb+zUGJAtYAK31FvoaEpr1LgOR/Aj+9Oj29GHqL/eiAgP6twj29AMO6ujQBoEW1Q837PYT7f3o+Cz+v+Pf3G75ufP/9fsO5/jUGhXte/d6/BPqbwgd+g3rXAiWCnUEJgXg+oQH/QOi5lz3hBj2++MGgP1OzofpWuNuEdEbG/O4BrYYJPSRCVL7VQij9m0L0gpgBpf8y/N0GIIcvwTG5zIMOu2Q82cPo/ftB2QMmQXJ/vMK5PYo3iX+/wKI40oIUwKCCKi1u/rp9b4XyRC/CLD40fsOECoOB/cS6xARd+5r/jXuL/l9/UrVrvc0+UcLMvUW/kcTTPTG//r7cvaSACP2O/uy4mb9NAlm+4EV/vjvAnrb4hrSClvgHNkTBD4VIP7SCRQLeRxr/6/k4QXTC+Drv9bm9Nrty+8gEif71v454A0i4fTH+gPj2AFEHjz0dOxUA8b6DA4N6EEEJAVU9xfxZBQR5un02gsv6G7t1wC0+OMAoPa/D1cLGgV/8OH4TfrX+l/9DCA1G2QX3Qpe52n7xvamA44h0O+h+PYCoPukCZfuTPDB/VIE2PJhA8b8l+YNHfweiAmrBKzfuwE+EkzQ5xxf9dMLy/uT8lD6bvXnBZ330vTsBbYKBxV4+fT1HfxG+s4DMASw+IYLggv9F04BvPT8+VIM8elV+1gJchapA5Pt/BsD6koNu+MBElwZyvQ37QL50g159oQAUgRCG2sEkvtICO8Ld//aA9XnNvkX6gT9BxJD/lIJ6BE0+3Xr2/ZiCqH/5gOjHLDiyvYOFEANlv4ZCeX+ngEO9833Yu4lGI7o4AqZ+WDpKBFdBiL/v/l/7wMPv/wf204DCfSTHavyPQe67ZnogQtDGhf+v/Ob+Ob5BuGUGJEEIPCg2tHa1eFgAtL+2+fKCR7wv/W24h0xtQLuIO/8GwOhDFj5BP8E6twOHvkt+MgI+BOJ7D78kvysAfjaUiGxBVzpFPh77+wHpwMHBJjfCg025T4N1wDe8Kr5Fg0VFsb3y+4u+xjpqwBZ+akBXAZG+5f6dfZC+sb1rBdU+HX/nfbD/dX1KQ7uInP8De0OAlsFuAk5BjTpzxh4BUsR6RM9B0ACFh9rEzH04v+lCnPfKQax4tsCUPHr9xkKpwO296ro8vt/B6QcWPrw7tDqkP74CagNRQFEATb9rfqk6qjiR/1K6Mweju+4AYL1C/HA/OfUnwf/7mD+AfSGC38L9AT0738K7Pkt/68BcQpz6PTJgAGzBHnpQvqa5n71FgWGBg/uMifa8hwRufn2FD/wGQPlA0nkkvQTDyQIt/4//lv6MPKX/Brrvfi3+fAWGNgAAgEO6vRMDXYazPUH/M0UdfukGoEFv+4+D+cgcBHmDQECQwxN+VjoJxGsBEb1LgPY+PkKU//S9B3yrPzo7/wKt/1p+kXiqfe2/qnry/KG4vv/iw77/+4GUQYy+VTqHPS2DGTwGQNDGcDmIOyI/dP5tQ3s/f0KLP+o4AYIpP+w+J8Hmvkw98oC3god9UrwHgZ69YAPMe7j3QL/mPEl9HcBYPVA74cuc/4o/vwBvQBPElQJ5P6A8qfC6CC5BgTdV+zn2xz/UAc8HPYHlAwPGGT7zwDQGYLzR/y85Lvw39r2AIQSdQdd+bQVQvOFBTj8mP8C22XfoQqQ+ewP6fSN9AQI6Ocu/esZcvtAEDUrTPrk6lAHASOsBc0QlREO/C717Abc85Xmcf7G9T7x4QEUAioP2Pid/9f5cgc8C8Tj7vTU+Ib3EPAM/igAVPDj8mcIUfGc49f0LQn9CloD5AS5/5cBRvAK+hnVTQND+jHcz/9f8kH2vPmT7N3z1vuEHXIApfvjJz4K2A6cAnD8UPcJBZbmARO0CcETjBWP98UPU/ZsDrr+TvlDBKz2jA3L7NDNIOVq6Bv9XwUH2vUDRxomLN0dogSDDqTvjfQ/8gz7Bwb/+p3wEfTn9ev3pOrzEYsVmwma9uYJ2A+pGAgCpwerAjoIr/TuAkr5Q+YR+rQdz/2XBOUBt+j2+nYDsh8x/obqSPzNB3MJewUq6t8JpPms0vIFkfjoFQDvsAhO+QoGcvg48BL2XPGxFCoUZQUz9Pv44vRo8JkH4Pw1/4/7MxaSAhzxlhfJCU0DiAAH+UrwTiLFBx/qixaQ7b34ZvUC5LH3vwNX+GjoZxVZB//4mPlbBsoJIwKE78j+sA4t66oDMPoo9d0N1CJU/1wiuuMd61Hz2M7HA//rs/6DGh/UX/ld8ekLQfzK6oII4QU48Or8XfBiFHz/QBie9SvzvAN0D0j4rvh55An0SAl39bgsDws4/w793gqPFhPul/qj6cgDtRJJ7Hz6//yZ6j8boROrA3kR6Rf/8B0N7eu49TL8JQOs+WH9qQw07T4N1/v3GA36qfpl7JcLAAwP7ev2mOtY4Kn8xBBLBJv/cwP7ANQD4Rfa+30HvuWN/zEDzQ+ZAgb6bQpA5arK2RJl1kYWTP7EC8sI4gUG87P/fOJQ/loSxf4KCJYIDgaB8+Tmag3eGl3/Ce3VCmPsEP9U++n7lQiZDqnoPxve9kAITQ1VOHoMeyAX+usd1+s1IXIPnO37BD31BxF+GaTvs+1+BkMBOAmo9Z/5h/cBBJ0TOQ4yCEgKuP9XBMf5EfFu+Rn//vfEEcQMmQjk9vL9D+/hE+QK4xHHHewIqfcH8BrkU+IA/XkY09xRARH++QDa9tUYYfme6TkKtBGNBvPqxPNkE6/+o/rl53b8RArw+bgI+g9m9pj+UAL176AP8hTk/hnv5vvqCLUjuQLs7Z3y1d5z7KIGFAeV8JEDZvOk66z5qBSsNaAXdwOo/QL5RvS99UUElPuP96/6pQtU7W35c/2oEcH9u/TP9WAAJPgXAaj2wgtCC7H5HQlvC08qKf+3Or8EeR+pBMQdrPyi6UMEpODk7RoV6P5h8S8VsBqZ6SEGQQpn/GkRs/63/fYMxQM16Xz6YwlI1mcB/g4AFxnzJAbYA5sDzx5u+X7/yei8HXooNxshADH25usoE78UVvIABK0S1fAtD30TEwY+8EHzNOD37IHwSNxkB+cDYgTCDC8FDgyI5r4F0A2V9UL5cxHqA5cULQXs9DASrR+/+usDgBFxC5UP+fRHGNEZNtd8DfMLSxHGK0zgxgKwGK06c+rX+s3mIvMZ/WoHaxP2+bP0/RTS9Pz9Pvw9BWH+Nf9e90zvZwbABQ4KAxQhCa7wcvEvCpwxLBiwBvQDqgFO+KsVQPisE031+gSI+t4TxgHm+wfwLvUGBr4ECvjwJOnp4RQd8xcEpw4gBW7XzxCJD4wdxRCw9Gv4YwTW6e/7cvdZ+oX7ngw5/ikwURTcDiPl6NZjDvMV7++I9cLu3wraCufsaAhi/zsCgQI2/D0JqxOJ+SoJkQbdBy0AZxE76Ir4DfB/7Q/v+fmO/i4ILQeWCKcDku6j+wcQqPw77Y0MPxgwEUsGfACR6OX8IfvjB0TlAw53BqHsnvJHD7cN/AH2BAL7qP2G3y76o+lb/OYD0hvtBaEH6hslH6IAkBNJC4D3Mfhx+88PWPCf1jLg8/zECBAGXPkp+ksW5goHC3LsVvSb6BsQFO6iCWL0tPo0/0z/iyRhDND+lP7o5ZMBbAvMBary3AYCDE3uwu4Z/DT/ef8KExfc0u6vC0oN7fkS2XgAFhTLCiADrx5MEP0NowWN67wSYvpz+tYRpgegEE3+XQJXBFLrzBz+8w8WMBLuBNr88BmT70T7mQz9/I72jv8c9jz6owGLCnzvuumi6yEFthIZF/UDFu+89tvwS/ul9YP6MfIf8sb7yvY/7JUHCfy2BL0HkhtQGxH9zvXI7E0SMwyECd3tlejGG0MOvvaC+zECBRIu7fvnavOiB88H7u8ZB17lVOjKFE4R/QqDDLr6Hunl++b8bffy+3YEeAg/CcL2XSJE/FDmYwT3AH39QhiOGeEFa/Q3IxP4vAfs6Jf05P3TDFsVOg4XCrr3ov7r8goO8wH7/JL8fPLT+Iz9shpa+qkUUyL+CTIOJvBKCMz4/RcoA4AG7QAt/n0CEw9aCOIFRhsKFOgEtfLzCHQCTfQ3/PHvNAbx/ckLyAhnG/YDevui8woHWuMYB9oAq+5m7wAQQPkvCVABn/0/DoYA0/h59VUB9v7uCiL+I/2LCt4LbA2LDHMBmPoiCzACbxfJCUkDvfnOBtcP0+ph8iTZ7PAvIo0UYAWm8wS/W//y5NznUBN39s8QEQ0o/p7X9frSDIX+SAj++l4UgOgK+IoCyentAbHzVAmzAEr9EN38+gkT8/JXAw3q5+8v8dH86/+170MDcAIKDlTsuiiBCVQc4OW73Tu9OEFT+8zangRi6BcWYw2qCDwJ2QSzHMv+wOwvCm0UKghUEmAEjwAv9ZMSeOvKBUX2dBFH+tvy+/IU6n829gKV+kH0EBL/B5D3iSfPCtr9qfASAhUoA/Yz7iz2h/0aD4YLiPzA+2QtIuMl9Qbz6gOfBc8Xcf5RCibsyxcb8RftVfZ7/vD5ywKj2vIf5P6hAAsJaf+mzdsBavlvEffgjgoyB/EQ5AuJAbLw9AFsAs36mvREDUoFWQ7dACXw6RC8/pkDyglm/u8IGxgn8SX/hfmLArXqCxUa40MPlOtj777tjgRu+gX5lgKa9m4aYPiLF3kFI+fmHdoPwu+uBZT9YhYmAFgHa/WNBkwW/v4y8roM9RF858IdlPp36+IOt/6YGmPZqv0UEBgFqPtM+jPvufDC8G0O6x1S/jjWbRon6uD6+wAg7v7bbRn36CUPRf5QEZ4SHO6u1Wn7zv+t7x4GwAC5/jX/Rhbb8W/u2gntAi75sgQzE6YG2vxNLeb9EwPd6mcKNu2B+F75ugX63EgJyQu1/hHtE/0q8djx7P0DCWsWaCWzABoLNgazFsT8nwu09PrtOwZO+BIEOAg36Cv7TRrr6sT/M/NHBBIR7ulU+XLgrf1E9wvvJAI7+Tj2a/epBXv2Ru5635rypPyD/qz7m/JtCR/tthby7073l/xA6+/ycww28GQYzPmTCZALO/6Z8av4IQcrB8gIXP0+DIAMef1E9grzFQa/AYAPHQ6t/fcbc+9cC2QByAtxBsoIQvzuDjMlCgkd9pr6+QWW/UYZhBgGA4IMff2MApzn8Q3M24nogxGU+8QL1AI9AVQCrgIdHMgNJ/6t7P0SBAdW+zX1CPiaLezxz+tdCqINdO1LBsAXkQUoBg0Fsgo77xMO7vRnD5AGnBsL/aQMkvTi5zbsowcVCZIGwvBU+8UHnQQYADf+8vh6CUD29xVYCxn36QDt6F/xJhQX8Vj7ZhO04ZEbxgW66JX2nAzf/Pv96fqR/KIOfATJ5nfvjydmGewJ/fPJC8XrvwLNDt8L2A7bJEwChfVZ99YJlghv/VD8gwIMEP4Zfumz/hwI9fk9340GOxLVGc7yAuiu/9QKwQFIDX31whWI8gL9/+8QBoEiwCQr8/QLLgo99PUTg/hc/nYB+gJIE1wey/oQ78oEfAOQBQ38WOUe6XwKxx4F7lwmtvZf4LvaFvom7Nv47PlN+v4KTeXaBtDlmgPb+6EF1+la7RPquQCXAdcMhOJ+DS7u4/P0+VrzL/gQA6LvGPKV868csQUBBnTwRg9KDuP0xu4X+jgCo+3R7Mf1vfGPDsX83x43/7DhhuJn8KUL+vUS9XwNHBmFLj362wxV8SX0vAI6C6QUlxUw36oBA/y28ZwUEgdGBAMOQgWeDNIKHgSh/lr/ChTOAOINeuuHDTDc7hHq+HgRrhgj/HoN19aT1f/9B+zYBoMY8vikDen9zPz/8KkD9/RFB34HyAKB/dPuhOTL8MP/Iuwt/D/aIhDXCGPs0QEH8mz3JCDmBzA/zwJ0+owUWAPsAFz7v/MtAHENbRuU8rYFNuwT7gUIRvlFEwwQqxAS8uH1w/kGAZkG1v6KDhsIjvQaAcYR4ODT/fAEcAIR/r38lB64+RTogAYXDukIKxu7D/XMksKCDbnrVQlsAmgbmxBE8VvmFsgJA4vmmvoZ9Az8bf4RGVj4ufEf81v45fOLBe8AfAKl/1YJpfRW7iYPGg9mB+X0OQ4qI/T3y+rn92D4Zgpl19P37Aoi75oBSvGTDeb+8/wtIVMOuCOKCznz8/2q9SXy+AeD9jTvHwpdAmLmEAJtFjvqiA4I/j/psOlD7gkdKRQCuvj0tdw8AdTnnfO0ETLox/x398ruvvDQIEclpxBMF5EZo/rw9kv3TA2m/UL8eBzxChwCjAoZ+nEbKx6tCB0T8ACpErb9X/cDEgXnqPdb9DP/cApz+Nn/c+zECxTuYQcDDIbq/8+pAMXs3gbc2DoKwQKf57AF4v++CAcR9wgNDkAZOOyE7ycJjgTd9Pn7ihPY79XfBAEdDrPkBf/u6OEG0/Tk/9f3Iu97D4LuROY08OMMCgdd/jAPIhpwCw4Ryf7S8QDdJg4ZCnkAAPeFB+f/vgMDDhz0X/nU+Az84AnYB9b9hAduBsTsSQtMCs/ih/9dE+r/Uu5O0ksFnNur8LEVw/lF2gMVARpY4rfxmPCb97HnSuQA0hr5rwI39hn6tPivATXOsQx29Y/7HwjPF2D6MwZk/y72jQV653wIf/PP2FbiLxbU/Yn1BuQj+o8HsRTACGQL1/G59xbiYg847lb9df5L9UAAAf0TCkMK9x5zEsUImf/bGkwdSS58+yDqFf/KC3z7iAl48FcGiRAE+oTioAU1AsgE6P8ACGzxdgfq/7IOqPinC2/3rQT37djggAW4Iprc4QNS6tfQeNJOAz4N5eqU76fx3wePA0sFqvwFBDYLkAfABCsF/PswCZbyLAn/9u8Mov6h/3j7Tgyx9gDzkgRKM2796ggeC8wDPwnlIY/+EQKa/S3vz/KU814JSgP56/8XWPyJ6Nr4ZQEM8hwEBxDg+/fkAQyZ+XLj2gZgFbwAEgea8qb7ZAgv6x0A4/rPFHz2aBb9BH3q6Q+GB573CNUHGEAAUfkxBxv2rPenBdkEHPJC/+UIQfbwDjEQqQIOEOnzR/1UDK0KDw2C/Vj6Ig+Z/H4PU/F0/sgehQLI9U4gtffnHpzub9+ID67uyiO7BvUOjwHPBDj6OQiFAjMPUP/xHHr/KyR5El73C/xV/GESwP919ZAdtvcED7rzouzW80cErhGs+g4nB/w0G/v2iQEwELDx/O9nAAgyLwFO9YPrqfJDHF8ASxWWCjQgng4ZB4XrKPXl3cMAdwd1+xkbRvHSB3sC2eqm9Xv8LvG36YMX1ycoAEgHsSEwFngB9AQoFGEIwPsAAW3rtvvl/O0WBxmm7bgE9eE96PYaSd5f+tntFgr69JkOBOt2B+UE8wHB5sn/9/Lu9sbvL/PJ+40QMQo0BjQGfQ0n8IAEIgYKBCkNLBWh/hwKWAi/BNwH1fYJDtALKfucEsMe7P9jEPYZsOzaDB4CjPXLCGv1XOr3/HIJt/R2EToM1AkWFl35QemPCMYJ3RTO7MsCXu0fBVUOm/zfABsi4ArrAw3vQCYUu9TtygWJ/GftrOf/zxsHgfylBeXV6e3Y/xoA5gma7gwTxQf7+R3v8dytFdYMpQQVBrrt2wlN53INVwVT8nn9SORlAHv03RFx/K3dBtsBEqb5pRbn92r/cN9IEczwBzudBJjrk/urH/EcrQoX7HsR7RA83ScHGBSz+JgQoeKOC6XyGgY/CKjoNwnRAcQb+RTuCXEdiwua8Lz3HxxBB1Ttg9m9/i4KxfrYDJQKkPg78BvehfL2+VkWEwZpFpf4lf1MBQ/pLvTt4pcSAe9xBtTiIRK7A5oK6v+JAnblNfuIDyAS1fZ9Agr/3AgA/uv4dRVU5Tkjzw0u5M/XbPVO83f0l/b9DkEQ3xPk7on/c/iL7NQFQhes+rXppwisAbEBovyJC10G9xbk8ZwQnQBmA4HkeOXVB18JdxKVEhn/he5Q+6IPUfzlDkUKif2kGb8M0eKkCOki+yiREcj+gxdcAZv8NRY5AP3+aw2s+1oc3CBT9qUCNx7w8GUM3gUO/LrsJRS3CVIGROvQ/zDXTgWhHjbqufKm9tLgQf+4DXXzu/JfBtDxhQpF68/yrPv2BWYBNRBq5vr3nv0P8NXySAOs89LyHOuH6SH36wSY+Abx3fpOGqL1l+y1AyoH1QHU7en7ox0pAFf83wTRJvLZ7QIxDgAxbPes/fjvKQukAwQA7RJH/hkJSeg9/bIPnvjPFFX9Nw3EAAgHhPWi/ODu7vi49r7+SQROAUQGC/5VBN/0avS6A1j8HvuaCxfzkfutDYf3yhbz8EkvNits7gGAMMXVCqsEB/kgAybNKfo1DzHhYfAs96sHAe8/DeDqLBrFCfD+Qgy17jUZVhEn/w8d2vw4DcLbUgaSDLwgGgFyCoQJCOie+awDQA5o/VL1NAxB+t34NO6g/Nojbf+7A98KXQJ7BMAIGAU1CJTy7vjA+0P/9fEa+isPBwVBCZcBA/MD7jUFce+m/7TyZyPyF0wHVfbI3un9xAVaGHoPkQSH5Vrjivc8C9YFAPpB9AETJvurAYIJBPjdBnzzdOqw9RwEDfmmBQ3txwvbC2kJ9wCqGXf4ygMDFwTxZgYo84L6avcj7c0PahluADYUdPmSCeMHxf3L7vC/Af5d9Q3coODk5y7w+hDGFPfhhO2O+G7xmwRS7nPx4AikGecM0wOG4Y3sOgEPHQnv3gaZAY3/ePkLBBn0pQzxAr33j+0c763hGBSL+98OugOFEGT30+laEtnxjQtrFFIWZxO9Cd8IPSWSBFj6Sx9a5cb8exUZA6/4rupmBhISGwfQ8vsO7PLt+eMbAfMt9O0E2x3O7kn+zeIW67gsLPta/VH0sgmAFP7sUeVj/lECKue3DkcR4v/n9tIPBu24/gUMhxeu2GUB4fFYDzj5xgLeEKP+8whCFCn3yPpqA6j8Ww4BFjn4kx4ZCev0A/eg/OD1tAiM5QD+hM5f2JD+HvicGl742+PA/HsTPQY66Pv5jfyF96QBPBVoBDT1dOzM4z4DHuJp9ZHw9PEl5KwQ4yFlAA/7Mvqi42rtdwqZG/H2teJn8UYYnvyTB1r95fwS5F4BkfuU/QQIqPoZFp7tBAryDwUPbwYiAo70CAAW9n/4O/Hi69H+QAkn/lP8gBylCpvbqBmb/97v8wza9GYEiCDHB6vhyfq416Qd5wwXJHrvDPxO8xoJ5vk5BqDqZ/bW8rUOQ+o7+0T4x/Vr9R/qrAEO+NP/rhU8+oENW/cG7bslwQ79B5QIsgSUFwMHINwaBhwEnPwAEGrvXB448Yobke6N+fsXVxQZ8GgK2/Z57pISB/8cDfwGmQVW/1vztOohEqb0Fgcs93MYIgCbETvdIPB7/HIHIdnw/roC+voECy3qOA+Z+0b2XBcL+8MeWxK9BWcHdQGX/fHjyftEEXj6UPm4G9AFt/U2GWHzKvtd9WLzUf+49knxTg+/ASzzMOvIBTPuUwgZBCoZQ/RR4HsSMvvv7MzRhRFmIKY65gbeDpkCzgckE9X7EwETHwgTttn/4pnsowXk9ggGsu97/fUG0uSf7ff41AJk7F773ROYALL6jvuIADgF+wHZD/H1ifmkD+bx2ByaBKr3ggZL+zX1fgfY93rOj+oo82oJNfI+9uX8zO6GHKYU0yCn+bnq5yLT8twKE/WB+bUEU++E2/Dnq+C6EkIBRgpG/q3/gCRd/b8EKtTt85D+7+9dDGrk4g3FGpfSIvWJ8r0hw/LN7lP1fyZAEY0NLvcfFYkT7v0CELXWngifAaIAlQTsHGcAvQe589L9xw0a/XHnLvhr+pgFT/oK7PwTmAy210zpOQlZGMn6Mu2eCHMddPOJJVf1b/3KDIwHBOayCT8VchAdCAUSpvzn+QgBdBoBA7n4uAXFBoj79v7m6eQmHAf87YMJNOn6+Y72M/KwBz78Tyhi+EDyP+rTEAb7n+ryCmsPU/A/+g3m9PujAH30cQGI/WPmcwIB9u37jOftEsf7YfnFCH0BmhWqCL/9Q/8nDJ/zpe62/NYiuQkl7x3r9wucBSD/DwoR+D8BqAVJ9SwCvPAY8LDg7ATQ7EDvQwVgFajvjfGxAFv9jfSBDpMSRRY7DMXyBBAXCpHvcQQoClPyjfA+4ZHjhvCaF636PATz+bEPkxDQ7ev6QfBbxRbhQudS7tsDeA1gDpgCyQkNC6fzHgATBaYFsf+eDYjy/ffzAmToCvhjEcEALxBZ9ecX6AsH9Ifrm+8KBx/sg/UNDEr5cAhU+b/vdOn88KQIoPbmDEYPOPrc+QkxGhJm+M0VBvr0/T4HfgPw+XcHJgDy8TT+H/pi8CARNgzlI9cRtefXBZnbO/iqGRcP5wl4Fzj8NAn5/G8SPwud8abjRf3iEELotwWa9Yfr1gCy7qzC/QmNEhfwiwTJANnerNeA8mHzb/sM+anzIODNArfw1/Gv+fUHQ/5x/jXj0e+8IYURzPKu9icAJw5qBPMTqA0r7gvrwgWkMcsuM/NTAA3ufwJ8BOUBWPxlDkgMAwn5+UkLlgVc+7cTqwFACdEOmQB022IMKvmWH4v9qQxEDoANkAbICWoHFNrUDXHtAfiaDPAIUQAvFDXw1QXT+ajaZgCOCd0ayp5Q9xXn4in45kP3XRWH/34C2O0hD00NvwVfC2MP7ATQ7b4Pq/US/F78EPqI3/8hrv7o7O30Vf2p4Ef8K+eK6I8B7+y9C3sMxQ9WI6sANv4RDCsAu+vT8TXukf9QQFjz8PWn8wv2SAp9CwnpB/Lv/ULzDOhMATMDqAtw+q/vbAnA5xAdTQFx87zmRw4TDjLuy/+vAtnUnu1V9o4Uq/WqAykORRkF+jHhtQO1BTYQeO27FFsvIAxN+mMg+P3X/MTxjO9R/E0Lv/9A/EcMsQaaAA0QdAHzCSX8cvrO7zMUKfeDGJULBiTGB6H6uxE++GwOeP3F/t3kcc02+0bzAfiJ9w8HQgFOAIbsdgyu8EL5rQVx9i/6JvXAAwztwu7j+6UG8wRiBlcR6+WwI18mNgSe9a/l//Sl+agIDf+MDhv3H/e3Af0JfxIw9do7lwiR7cUO5Ph1CWX6wPRDGWkQpwvdETL6vhEy/WcANAKNCxgGKgWqCygQm/n27yMQIvDmAyQA9RS67kkKQQor9j4JogSrBTu/rv6g86no4hRKDnD+tR6pBlr2oRLAFe7xbfyLAGn9rf7cBqzzRvc3AqUQlfk89y75CPLx99Hrlwxc/4f/Z9rt87r8jAeZCCYKIQhh7MAM+fPMAOkd4u6PF1IZtzloCGEKUv59+af6HftEDc4ADw+l8ikAgxu7CYr/7ikq+mv6wPrXBPYZVvgB+R/oKx9M76jtOfb9BgX8dgyV++TypArm7bESCO0EEhMIcQ373/DKwADT/eAWyvNw1u/wPwbF9ZDhefWLEhgdTA7YH2MJTgjUBjEOgwDz5mD5gAgaHmX+OQxe+hcGxwai8cr9uAkiIdsV8hDW/iHWZQME/iL/jvTZ3aD8MgQW9zrsNwSh90f/gBTd8J0CjPNJC3bwdvPxFNvxhOpB/vsDledh/wsLEedjEwsFBQ6b9JP4CA59E+8AEeQB+9f+dPyX8BIPmuyIAjoMADnXEMPv4AVPBrP50xTP/0z4cvkkCnH7+QCjAhz8Ye7QAWr6lQwT85IEXQRNAwcN3/qMC3L4bA9SGmTplhpx8z/zLQi3/vwYavUEHTcCTOEg8hruewQd9qfz7QcB/boixA5P9aLqK/uQA9r4vwwz7FwFYBFL8WDqHwC04uPtwu5v4Zr8FeOj83X8KxG29WonQxF1IFfizhtb68QhA/pP7Cn35A7j9CIO5gDb31LKr/gMDz3sAwhFEygX+xVJBFn/wRlVCeb3RgAD+h4NSAEG/qfpsM+FHJf3tfDXAyf8LQAvBGIHmBgRESsSdhhP5QDuywXA9K/difpeAa0ESgl69G0AFP107QTvYRvf360MAv9oB+gFBulbGOkC1AUcGIQKSxot9esRXwvKCkkGRP38CUr1VOjbGt4EiP1v8vr0qgCe3+gMTBcrB4DhU/cM7Tryfg/j94QzeRaCBq0DBuu85FcNegtuAJgKGwz6EwPvaxJ6+OruVPF28LYEy+db91gANt5z/jr5qPw6KbEL/w5usWdi1OoIDUPyTfn6Ci0UXgDh/Wfx4ABSDuTl+/vAApYVjPq893ndaRPiCSL4YP3d990TPv9EDYv7SQPd/G8DoO56EDULOurrFQD4cgm2+jD7P/+5wdwDdRFa+AUJeu5sDRQIbNLB+bzzzg+DAJIBkxuuC40R0Ocv/cbVaQZ/+N7/pfWdGiTq2hb8BDMLYvnR8VMQv//yBrLr8O4k7/DnpQ0292oAQumV4f7f8xRm5X0HG/oXBMoFvOCi/k8l8hG0Gl0Lbfmf/EH9lfQA65f/agQzDCoDi/q2DskPpPS6+K8Wdva5DcvwBBH7/WsIfw95G87mbQctFm4RRhb0N+ActhS+E5/1mgv95MMK0v7LB7MBcwnB/Y4CtQZOGQAFsgySAb8EMN/s/CHluvK5Cxj2Huhl5pDtXxY9/Wzxf/bnF0f39PpT8oPwcRPWCGX8Vg+UCZDNZO1iEdTiY/3PF2f3hv9U+fT5t/uD/fH9o/2rB+wA4/QXB1EMhf2W/UgPnAZR+cX9KxGfC+jpuP+j8bQEFwWCAYoJvAFp9HcA3hL+6+EkGfxiH90AIgES7Db/jP3R8977MvxzGWf/KvcM9zgRIQZ9AZf/K9ZHAAv4LfXt8VYY0Q6p46f7RA71/+kP4wJO+nAMifbzEf3+ohBn9KzFOwTnFb/mlQck9zXvrv7A1xDqswCc9mr8WgJz7X7+yQjiCHv14fyfBj39H//3/SAAKvv5/C/70/b2/rvnGOQsCG8Dqxha/0Pv+QEHEsEDcfbfERwSp/YEB7UCVDVcBG0Jew2VAJcPPO8q+V4GhxEHCfX06PegAPkVxhI5DyMW9fq2CXj3eAtI9SURUQb6Eu72HBHBCP4ZlBEI6Y0Uu/akDIkAgOQR8cTw7vxc7OX1mx4NGP8UYBB77bP4sesD+rPzR/MZAD7yO/CfF/TsdvZwBvjqaAdp9Q7/ZPTd+58CfPB6AxoYKgw3/uMC3PyO8VIE7xn42B4clOAdAHX2t/FD8sMFIexS96QNy/cODNwKOOqdBSgH+AM2+2sPqQGH8xzt2QPg9y73iQiMG833vPdl9fUGYgnd7rfDRfYUA6EDXCDR8kADNvr/5WblAwgb9Q/meedH3ln+u/IK+pEEK/GZ/XTxL+3o/MIBwvv4IWn49ftR+Kvxc/Gb8Br7OA3/8O/9TQiO9ogFNAezEc7yVQSS7vsG6gcf0/TtYe0NA1TbNBrp/7TzEea07GTebgFq75UzkwdjEHUARAHt+xoEoA1V7GgBMgSl7hv0Iv0s9qzxO/Yb+jcBzhWkCfTVPwW5AosIvPPUHPgGKgYy42I4axBkEhMAfAa020P8dAr6+ynUx/Ak3pr8/fXEBa7qSu8RAxno3BbA86wd6PXL/w0IVfJP/NfycudN+OYRh/6k+TAD1BZV8XT8VgGYCaIaeOqLFPIgiS7D9mMV4PJRIEAEeOhnBc8SkALICHnbbOSHA3APXhaa/CX6Uw6V9Kfu4xIO/+r8RgV79vwVuuw+BpoIwu6LEVzo8hLoAAXt2/Y8Blr2C9poBdnrDBHB8evIjAwJCHAQ7/Ou9l8ILgHx2+4AP+8AARMZzf6n4sXy/QjNDZ31wBig+5EFDfGiAIQFF/ud+0z5WxU3F4vkqfos9AP/2QF4GoQ5mfyyDxEH7wHB3WcCt/yr+R0IWRLlBl/b8uwHAwsNCekDCZQQQxwb4uobMvyS9Z4KVQhcBVLtRQPWA78OG+9vFLL0CQOl/VTrFwNPBELVsArZFuvk+uUn+DcVj+A1ElvwABip6lYJpfdTAJQOv/WzAoMINhll6JD7F+on/VMDmv7z/k0IKQ7rE5vw2OqKDmT/BP4WAEwCPQw2/jwW2hicFEMPdvdC9q8aQe74IBcYtPnuGnkdThzkG0kZ1QH5+FoEbOt6FFf5pPQFAfcCgPqb+7L0jPs4A4HwzuFZ+bfoWfyhCFrpUByMDhruqg6uCQH8PhC/9/MVjAyQHZ4F1v0z8AH2/PV58+rpyvp4C2gFtQMu/FEWavTK/IfpExVG8YYVMBJ/9RQIIgMw9ZLhaQBuDxrvIekX/bb0FvYVBvIA3eXZCvgTlwVuEFyqc+yA/ioAMdAm2I3wsRKv/ikCPvSH9Pgj8vEQ9m304PnbA6cJ/v1y5d34IumnDmLtBg8o9Gn3BAacCLj6W/bM5hoECw2HAcDbLQBk6EjkCfi0/pT3mBOE9twp/+KrC3wEjREIFAo3ER1N/vYCdQA27orrYBUd/n8RlA3wBtkNuw7xGkIKzwWWC5n+uQgY7RQTavf07SIF8/ymBqsarwJkFRW8DxOt3a4a2vLfDo/8O/Y5CST5SOuYFX0LbQN2InMBHBAQ+WLaWR1CCvr8mApi+mYIkfkeFHgO494F/CrradGbCdEA/OqvDAjo9vkK/cL/ze+VAfv+LvPDAI4MaSOYETgaqQyL9n3wGwKKBPMLCwcq+kESBAN0EQfvCAFXGHQUbgEw6QfvZvqEAwUXWfGs/hcSNvLQ/Cb4LwdB/TDkpgVrB7bvNvxWCUvyT/sA4pDnrxV4Arj3hPKaxSofueGx/ekPAfO5+s8McQJ0Aob0wRI4AxsGLP4T6aILQvv14dv+P/xI8fUMhP0h9KoQWwE66lnplBFdBz06BgorBPkJJhDr+HcXIwDqBKkCNenwER4EMQxfB4b9BOYJ+8/7DQ/62+DtdPMB55IJBwdv81rbFhPc8h4IygcA9XcAP/isDKP6XREqBUjjzAdmHx/wEA0fBV32ct/m9aT8PfQwFnQNWA9ZH4MY5ASI/y4OUgkgGFr2o/B27IfziPw199kDJgO8CFQJNgkdBsX93uq4CEkFLw6E/Y4Tuwj7/0z+JfQ+F/31hAyn3nEQvOn9DxL2/BiwAcgUrQ9zGh7cTfxHB+0EgeU0DBH1ngDjAZ3qQhUA+doHyupo8gb7vRZP/dgHHQ4G/fkTkv7Z4YUFL/hp/M3FMuL4ENAdqgNa+MgYWPDNGbr/kAPi/Z4Jc/H3FwUONwodF90E/fceFPQNaAxG7qgAWAu/9ygU6wphE7XokOckD/oJGATg//wCZ/qWAJ8NpukWC0jto+Hu+kIQ7Smw6wEdChOADA0M7Qdb+tf+MQXr/9IehupODF3klOt4+IYV9PyE9U0FGOplDArx7PfAEkX7gvsz8FUXyRPdCAvongnu/24GNQsmAgzpofCV4yvWRf1CBYb1QPuF8Vr8l/yT+brrCf0HEB0JZPK98UIBiAFy+zDubxXjCNX2shN+8IzjuBfgANPm8eBqFFn+sgI/H7P5cRa57S8jrBhKAowG2/sN/RABjRAuCl8Xk/bgAH8GCgBz9UELR/WZ8R4KnBEi7KP9hPj49fcNKBWIFYH6GBGECef+4hKJ9KT6/OiOCNQW1xFkCnH8sv649pzfEwL7/RjqPdYLASgC0P9/BjEUowBS/PoRX+/hDv/45/xM+7n04u3T+CYDbvVlB2j3bhQD/o8SSQO97OLjVfzV90b08wFLD70PFAFM+pgTUvKA8/cJrQWeGAAIngqI/VDqHP9TEyACt/e5/+f0cvKX74cPS/Rk/enezBPPAsMOjw5yD+YZ/Pta7eP0lQqAGRX1xelgEdMEBvXz4zMJNw/V83boFOc+7X0Q4/y1GKP+2fNmHI4Dowly92P3rQe3B6YZt/aXJUgF4PDo8cf7/g+RCG0LyPtDA08DTBCi+nkH4ujQDy/vEQ7I86j2DA76+Jf+Ef6D/T72Buox5Q3Y/POq7SHpHfIy/BX9FO11AAcCJ9QT54nr7tei+EUMWA9vFhcIFAXA/fHyN+kG/LX94uUa8qkhGwtX+xkNuQvn5KT0rACkAhAFlgMt/l4HyehK8v35vgS0AJvuGwS9Ibz2gvp/EYLzyRJzIc/+gAGf4p7/O/QY9hoWvQ9YEf77+QtE4vbpURru+ozhiQIPIQ36feyuAb8fltQ47tveNQPA7EXdKgfc24kJGR87GKTdifP7B9AHawnJDufwfhoa3fQAm+5L7JsNsQBNCRP2RQH0D3z76Pkh9ivsL+bN/McazhJH+yD9N/ClCaP7d+pIAIURwvsd+2TwlzzW9SgV7u2o6zgGgwXGDfsVLekqEtTsJhS74Y37bhzhEl3dE+RY78wM6N4H4/L73R+uCVvzyhufBjj2VenjBuD9thdwBeAaZvxz8xPr1PWMA6jlfPlkEHLn4RTF96/j5N4aBTcHwgaDGADlPwgW/Kv1SAN7+aHrpgHN7677Bw+L377+PQM+7Nnq8QljBB3/kAZmB5LurvLY+aMGQR26IzEDmPPqAoj1ExJC4krtJ+3eCXERPxCm+kX3+gs9+xEDsRX05K8AQxIMAj0I7/Tl/YjwBO93/pEK4woaAA0BsgYz/9wKwPuE3koITw7lDTvrfAlkFmz4heYh8YfaNekEABTK8QwgF6n5ReLPDr4FyAouBfgQNheBF27vAgcIE34JDhrqFHj42+mYBSjsSwRV8wX3Cunr6GoMFf4K8FMNHQWD7XMGzgipDG4VIAOG8rL1sQywAw8EihDkC/kJ1AXZCzz0/ge5/uwWmwZD+NwC9/099Un3Tf8l9r0Rw/RK6b/pyOmRE5b/VvdA71/0DO7eLWgeAukEE3v3NBpDDfwJzxfs/UIaI/8rA4YP3wGSBGMVqBKiIxUmhu+V7PPicPuHAj4gG/OCDsP45/kvDwj6uPQx4FrhagBiDbD++yVhCwnv+A07ELQRkCP8CTIKz9IaBNbzsfcI/GX0zQdqCPICzPhHAvH1aw3N+3z45egGEJEZD/3T76fzZf0gAuwVSBolCNMKe/50Cab5NRit+Fwy3fPi9fT1cRhSA+0B8N0+GNP5OuvC7Ef4ofytK9HT0QztDLYG7Qt/CwP52/NZCg0RXAOzCRbxqhJF+Sj8sROF+RAB7AGfA64ScAXs6KgLCRvr+9z9fvjt+Rvi+SO7JiTrUwie4C7+aQmc/+n9LwHfF5P4pQojCAoQlwuJ9mX6Ifd1C1Le0eVCE0AR+vzpEK7+APb7BT34IdD//P8KUOPhBgTypg3yFDYb4gWRBXLlSvzW80YdJxt6Bh4ECRZCBR8VCgvC6Pb32Am+/qQUluurCez6SAXCAycZXft+7gD6Bem3/pH3YAEr//j4LOyY4mwDQRVsFNrmP+5S/3z4I/HB4EX3xRYS64LPbRi160UFcvt56GcAqP6WB/cDtfkb5jMPgfEB5HoLYvWqDMz5oucLCRrsNxByHS39QfT2D1UJvwzI9BcM1g0X01AF3OMb4EnfYfbpAzwLTwJjHGkL0fKz8a39r+lWFaDzUgS3/hQJ4P4W9Tf3zxjdCm/7df2AFrUFo/BR9dT24QHaAGoJQdtuB6Ttu/Rg+EwEHgR5I5ALU/r7/cXxHPBlA0ERHSDW6zsCOgh3AIT/CfTy4sAUdRBU8/nrNQ57BVkRdAfEA+D+tvo/8VjxIwG76rHuyuuVAkoUPgdVAhn7WvHZ+2f1UCH/92cdFv084IAbZQbi5xDtegZOBN7hlf7E/Azmw/W2ADLfAACiB0AHdvvT97MAbwZuDd8ZmQV497XxtAPQ7yf0xPht/w7u4fFtDLgJSCFdAXnkCg0+C9AcNw+cBXEAqPtbFKoDgfMC+rrv9+OL/Xcd9/Ma+0z2ZvJ9AJoEnv7z8Xb//P8l+4kDBO7N7JHZKuilGRMWPhOtJvEMKwFrAFHzqhcAEDvzkfGECKcML/cfD9gvPbsbEvvrtAwQ+7X/t/clBfftqPLr7z/7DO+xAOn/yRwh/GngAvGw/HgiG/lx8JUIUAUX96cH+P7jDWzyNwYI8Br++eTy5GggyBDS/yII1vjlGg0L8vUd+o/rmg35MGkMk/jtAQIXre+PB+8A/Pos7RL2dPiv9MwJ+QoLBHL6getQ3R37Twxj+Yjt8AUhDs/7uvpmFKoKdPO6MhLZeweUCyIl/gVnEULskPQk7OrywwTqGm/vQQxE+AEVXP8vD5sVGgAMAW/tufP98OrmjvF687EAW+Zv4hjs+Ro6AU3wwQpWB3T+awAS/U4JHfy+AZ0X/BE95RsXo/sX7FwEsRO0DV0Bwv9DCfH3musz8T4LSv+w9SP6hSAjELn9J9+3A8QKYwTe/ujxS+0fAt3/GPf2FYISguU0A7oWOQqM9qfx1x/3+yUE2OduFA8K0fxk7SQDdfdP6RMLIgO/EozygwgoG4cWs/kP/EvXlvhCB4wI6wwHD6UUfgHjCTIEbfg6FVoNwAjB89vsm8yLLILnENMl8SRbcOtq9bH0KxuT75YDDwM182kOdwwgCZkQ7/fH87IDkRxJAREPE/q/IDf+uRJ6Ct4FoxewAxT9uCYO8ff0igyM+t3yX/6D+fMKHAz9BJgPMOpz2ocXMhDfBaLY0Ry07VoJoPbSAosFiPlKB88ddxTzB37n9fbqDuP5lPaM+7MDRfgOAfPoH/4JAj8XiiWKCuEYahcQGGTzWeBhAzUbOu/y+lUNqdvIBJD/vxT7KAAUzgRWHCkepBUKEUzxqAxcFiMb1Oni/oAJwN84/AoHavzx+nT/RwTlEovm3QDrCrMU/A5fC2vvzu+nAJ3z4QZPEAbV7doEFBwpcvV1CSIAjBNt9v0UYwmH900VlvAZ60Dw7wo4Bvr3EPL1A1IM8+ntChvolOyhAHQOP/1JALH4RO+iA97+xhe4BKEHcQDd/XES2ATcC2noqf9aDCUAZQEK/6bsUMuo+58DTgj38q8Q/O2V3zkF+wclBVkPjwew8av5mBSLBIsMqP9BCsIBowRtBrQBzOtl/QQGaAA2C1EGzvl5BhEL8/+TE5MCEgfg/BAM+QqiLRoPMRHtFhD3N/wNDi3+1f5xDl4S4wXD+KXg6+4c9+/4BfIML4H+efuF7tkFLAwPBFT6VvXkBcL8Q+ylFQXpngaa70z5Nwsz3fjqZQgQAzfsp+pu+fTsWQtjDdMDR93IB2MQzA4d73oGKvwr/mMFshCYBqnwbAhk/MMFzPhG/rP0pPTyBIf0i/tw+SP6xvfW8BnusfJf42n9ePIE+J0c0fOm8TT4F9WeEmPj+QQB2F4I4fr59XcXdACE3KrvkPkaKWn30vVN8gbZk/KYCS8BjBGQ5+AFzPqcGPLvfwGuB8sAfv/49acDnvS98ij/y/HXGiEMs/wU8A4K3Pqo7n0QZvbuBZjrJPhYFjgeOQ844TcLLOOlDBLrugfq5ojvB/jR6eDkIPPL9t0R0AzL8Ub/pxLJ7wMIR+df9BEBsQvWCvnv0gAjBNwAO/scF0rvXvrvDVkHkRD9/6v6Ev+IB+oUIf0I+0vkS+/CBvAEO+8/AJT6B/XqD/UMJiFK6OzxswypG0D4uwY8/8UKGenK+TLzlNX9/dzmZPXmAeL2qANF/RP4UOiRCAzv5gY12dMCMxT49tL8n/i/+70Imw8gBVUPS/a075/u1AVl7/ABiweL3oAH+BGv/ssXa/mj6bAKvQWm94T5kgYOE+0ABOswCDoPchzwDV/+wQ7a+BMMNvV7+nsU0AiwIwPxy/7TBTfhVML1CDsWeBE8Bavz3AgV+sgchw9BDMrn2A9KCv36i/aXDqztEgsbszDdA85I4/0M+PvG7+DqgxzO7VfJ4OIt/r39lfUt9gvxDgsFGw3llQOqEM3zxgzDAdTxaON6E4IE8vuV60cI0NAtCobv6ATXG1L95O31FhX+BP/E3NrUDstm/cQEwBD83ykOfO50AdQMCgQUAYLq5vd++4v5xgE58aUQO/Rz964CLhrX4sIJvxEmFTn4Yxm2/PXyPfi//QUmaRGTExrsKQAdB+v77B9YATXw6f1D/zvoZQUD6ZsESQ1TAYTyE+mxD4UGEfsO+BbwU/aWGP8R3gAp/mj/DPcqDND7RQVV4kgBRBPr7dwD4AiGAwDw2AUj0eXz7yzOAlowQAB1AgMXTPOP6HD8JfZ++fAHMwo7+S7xvvlP/m0AnyztDRD9FAbU9S3tHACN7ev88/+MArgC8gcX8AcEdvWq6pL8q/3R/z4DvyKgCc35ugqpD2Ti5Qw08AwN3t7E8ckBFSgk4rsNV/+d8z8OnfksAyz/axkT7tAE/OFCE3z9QekV85fm/fp1BMXmm/OmEAgMuwGO9cvyZxYjw3v3nfizAIwM6vm/BPDw0xyR8vAJv/is/rjUg/xFIQICSDPM4BMEbQg4ELkQlwA7CckYnwfJEaryphXsGzPwxwXbEzDwSfVM7HMs1iVCztfqaBtTDRPncgdoHTbgKROCCaL//umx9XHs4PUn5Pr0k+qSBlv3w/2TAikR1eKD+zn+F+MMBDnyJPk3+Gb4DvNP/bL2Pgfx8qAahf/z/lX2axT+/mcB6xd8FgDSjQ+jBEv31OjiDgU4VerCBdIUZ/1AHKf7EgXOA7QATgfq8Y3veQmFBOsF/Po+91YHgfYR0uX+qNCa7envX/NG/44OxhCRIvXyLA2vDvDrUwI9DwfvbRXoE4v2D9yJ9qbzs/2j6L3tg/Hk/F0QiRgBBK7y1gJJFgkLZv639X3V2giqDmkOaQ56DrgSwAcJBgIY4wfl8NT8qxOCFkLpuhPnIKcBNeIcA58tJPboEpr3+wd2ENT0APHCA6YobAbs60AHiN0CAyf3VP7CCnT/9xEK+J73NO6HCcMRLgtb/kcA6hlBGUkXHgaS9z7y99SnCDQPcfzg91T8bxK9/PkNKh+v+DSymcUR8AfhiPzw8aIXfxLnAJj5jQXXAGkVKQN3ErUcVv8vBbLmLd4T0fIHEgSWG4X8fv69Aaj21PxTAN0FX+hxCZwELxIWAGf1Leko7k3z/ADxBssvjv6T/QUBPfaFAgbuFQ6SEoX9zAjY9noAjvYK+1LygwQP+pX1Qu7Y6DMIhOOl4SoDx/JEA1IV8vEc7pkadf8hCsfuZgABMi3SIBRQ7CwWT/HDDn8WlPsZ+knvkgXK/DgOcfi7+njruwKE8iECpvQ0EXb7EvkUAqDYKR4X/Snp9/sIDJUaBA+CJLsMxQIh+xkQhfJOE8Hy5/hGErP4lgULH7cNvdgY/xoIMAjP8HH/c/Pb/Ln5PPm9BWj3LwYY+H/wa/YCF9EOhQU/+SMGvg7Z6ncRdwRrBp31//eGDmsKBPns6+r7uP9i92/31QTcCbQRCepQ+d36twbPDPLzBy8B2dvsyuR8JVP28/Lp+u/8zQwK+of+CP35Brn7RPai9Gznr+xQHJMAPfQ3D8LTK/Qi/LXn0fQQ7N78cCpA+i/z8PRB+4Dnrgc/9KgBHgWNAPEWlhomFeb1BBW+9ML+JwfbEWntFh2A7B8O/AtsA40JEwHw/sgPkgaiEhMVUxCO98byfwMY8933lQNY40QP7wN9IlTo3vUhF8jsQfMp8R3lIRS7CZzw3uoyDrLkFt8n6uAPnQJi/DLlf/oa6vn+Ogp7BrX+Lgwo9vniGenp/g/ro+bM+vP8wwlK9TITM/wA/WntZv/1GOEFegFkAl/3DPUID4ARAgXiBDz5xA4Q88P1MQbv8W7h0ttY8c0fpfek3nYZTv5yCAb34wLf3w8RDBBi6jERYAye8lL9ZyYPBaTx1QiUCcn/T+fp65cPYPNiEg8UWwHa/PoEoPV9DTz1Wv+08int0gHFAzMh1P7iAAXvp/54DfMJmfMg4j3gBAEU6ZgQoxq+GwUD9hTgASzduBFX+0kXChhe+k/xhAWcEZ30JAld/zAEZSVn2MYBkRFmCNwD7uKSB/HwAw4T6Nzc2QcQ8U3bZRNrG1AMnQ3HCjHuuwNK+eP9jheG4NHxwvf3Am4RhuBl/EX9dwf58oIVQwEGK3kSwAbT/NH44gej/ZD4CwHz5Ar9Qfjn95b86ATX7Hz8TgCJ/pEEHBWj/MASa/L2ADj47/xW95Tt/g6BCGsIVuea9lsbFeIr2ufH4h2c7Y3ibPRU/IcYfvqlArsHwgBP/1/7p/d2GjYCSQRA54LsHxhgFz30D/G/Ab/+aRXkAkcNKgNIDTbdcfSS+PQBMAOiEo8YkuHAAVkBEvDP9EwOZvaTER8NcBUj/8f21Ayz97kfTv2fAi0AIRiF9FkIV/58AhkGTAbZB6kAKwKrCrLdTedpGjEE8/y9Bhj7JezmCsb53/uWFvQELhsr/C8H8wiR7awPYg4S6NLyvAzaCP7skvf5HcTrkwLw54wApPck/eT87BI1C4AD/xeb60ACYBNOEWsYJRFI41X76fJiA58MsexZAsTwR+5e808N9epVDnTWFwQ8DBLncfRC5YARbtra/I7hWP6O+vnwzxERBtkMg/NA4BkIzfKE9bQVEQAl8vfwAgoL8U8L9+5r8/MDkAJr/HzxiOzECS73BhBP9x/p59k8ApwMJQCZEmzx7SMGBOYEyfehCULulAPv+PDgiddLC3UDugHO7zj12hCr/KjrbQuJ7w//6+MZ8DkHSf5K+SoRDelS7bgbqwJkBOTVVfo3+f3oVutb+QT9N/qMAHT7wQuz+o3zSOeZCebtcQCf9TAdFNUcCzXprg0nBs8JfCU68h7vAB1Q820EF+9KAmoIUgii+a4UdN+g+d0Rag8Q8ycEDPjb6QfrbPlLCoD6/PzjAW0HqvceHuYAKA77CaUBhOJS6XTuVAO68jj3uvg35LwBVvRC6tz8K/036pkWj/SO/Uj48gjmF97+U/6DAIH2xumd7ljxygz5HEUHy/czD4/yq+6ZBlj9hAy8/f/m+/BqBLnqz+0+86/zq+bJBW0FUQ08DzYCA/r8E7T96RHcDWj18fTbC+YCtASF87YLufB1+6X6Z/AE7WrnoQ2V+1H4A/N99k8MDP/wCh0OyfW24zbwzhI3A84AFPnwDb7+TfG/DF4Le/OxCoTsG+hEFocXhwiR/rb0bAbx+QYBQgLvDw4cQfhGC1Lf4hCJAl5OFwslDGX7HxOpCmkOhgrz+Gz1XwOACWMXMPn98zn/vP4EAJAEIAgv9N/9lBJB4Dr6ihbQ9EHks/HVCmILIBNC/lcJXwQVAtbvQ/2FAEPeRRdiGkcAuRJu9rf8I82J9hPssBPsBacGeu617m3wlOAG4yQWqwJe94kNMw9DA/juCP7DBxQDaxP0/Mn0KxchD94IdwvNA14K9P616273xgqaCJ/5VQ+k/JoJSwtcBdDqQwdgELkPPOf+Ek8Fog2k8G3svu/h/GT/CgN5GRUQSvebBkMe3QTGBScOtPXk+rwILQ4L//cMRA1d7+8HjRGP5fYHeOlc9iTGEfkn51gBpviQ/+YNYQFe+Sv1lfTYz60HshGECsEEBfKvBmkCaA10+BYFiQR19lgO7gSfCgUP+AixBRnsa/OhBnMEoggJ+ScS1P7kBtQQdQCQDWP/hfVgIW8VQhqN9JD2xP5JBUAGZxj2GgsOXwQ8BwXuB+eo/IwQPP4QE938qAUwCk3syQAeA0kCYfKpBLrx6Qlv9yUD1RU7/YrrpP+n9bQNAg6dBGf3X+co+ijxjgRG+s38GQUb1QjcaQKp5zL9xPnW/vX3RQN299/jihZfAF8FYgNkBkkHHgavA0HvNO2KB8oGrQ8A9T/1Fv9zHqzsRt/t4LQR/gzb9F8PVgd6GzcGqAwA+XgR2/xDHIcACAMVBDUHp9pL6u0JoxIT5K8QTupyAL71vueF+RMLIA3dANcI/AF6ADP2Ov4eCNX5RAc/ID3d2egm7DscVQnV+XsQUQjNEYcQNvot+FceERN6AvLNnPrGIfX5j+S9BsUCKwCh/BXff9jRDkwD4PnOCOb7CO2dH08LvfMj68QOV+NT5rDvNOjXDqT5h+4QFQv6QCmRCrwWkflJC3cLMQ9E9BoSexJJ8p4EvRitCOv51//85PkJwQJa514FUf3J8YUEowcOIV/5eR/HF44JqhX9F2ABxv6R5rgCBgYkJ1EPj/pkD9YYZCXP2VIF3gA9DIcbqQIc2YwCN/6Q75sDYu2O8YcjugBNz7EKdAMyBIgOof5GB1UT6RtC87/0lQCb+RH5thje+i0AnwesAxHX7OfgHCDSLAmOINb/GLJK+Mb3DQmKCoYVJxQn+Fn6hRu09fj49hN/+UMEHPBn+cUQDdd16EPsS/wL9VcQRwZS+X8BWd9xHBMPfQr8CevtpQT+7uj/uuOw6KUawQLo78Hs5MzHBov64xGlEF8tOyhcBS4J2vZeELf3i/vM8q/10gAr+AEDcgV8DBTxtwU4D6X7ggN/4ATXmw3sDj4Qqexa7/DT0uum9ZPyGgLDAEv/axCF/mXnoQbv/NEdZAvnFZD8//8W8tcJ6fr1F+z6/fgZ+f8XrxmPA7/teQKm2fkfrAg5GrIRMNnF2fENR/lFCkv/OhRWDxIBjBXaBSXclcsP7RvO1/zF+dbTRQc77xbwRuZ1/MgW3f3p+/PhfP2ZDXIX+ABH9TkOJe66/3ftOvdE/xoA8Pwx+dn6efpWGdPX6geY6jPwqAi5D5T3PQXw+lUFUAew8yDndwtbGXf9SvTmCJAAkP7w8XDzqwNoA4r8oxSrDU745iYn8JnuYwmC35UBETNI7qUBSOoYBIkTLAKW6oTxDfZmHqH1uPWCHH8DqxD1AH/t2P9V79cM2PPX5BX/cPGm6p8aTvRuCeUPwwTTG5LmKfcTF1ENEPvrAqv0KQJLCPLyMBC99Ub5yOH7613WjANw3xELmwa7/K4ESv09CpcCePLXNWUiOftREOztXwxBBgnbkvI26Vfo4xLmCtDvJur93ov2BANqAYnnTgmF+QD3ZfxBJ4L2S/bB+krSUwN0DPm8c/GlATbzZ/di3rP3aPpU+xb6evotAart9eJ77asDEg1M+EHvQfta/OwC1vimBzIirxAs93sMHwfK9uoM2QNABXjoKuEx9On/Dtym7k0JcQ0P5F3xmx2sNOUHsPKSJPy8iC5E/Q333wXnEmPqVAft/4oIm94wCksJHgcgEbAHmgxfE2b38wFE9uH6MvaE7xXthge6CJX5zgTYBNwTyu5m9DMBdQj/8dsKp0Wp4/rmmRIDFWQRNBC99xo+VwCqEdcPIxTP9xYFjgesBv37X+0SC4f2sP2a+I79ygeP3X8G5fbM+gwE3+lF+8P9iOIU7cMEL/FhDurrbwUN3drjfgdX79sKjQam+Drs0ekk6UvISw6j5xYMMRI4FPARlwvH8nkGwQzF71Pr3hPx/Ab4c/NLEGIgc/7Z+mgCuu0vAcwFuvriDcvwBwb2GK4ER/VVAy4AUwo8Ge85vfB5MIfmaOs9+GrkKQmyAtvzegNS+sQCNf9Q9N0KIeZk/x/8VA3F/h0PKgAzBOIKVfNYA/MQNPxeApzpjBTFAbL3YP+BBEQID/8Z+CnoT/bbCLwAuP8q+RvnqN2XAiwHEhbjBboKxQo0900C3AUw8AsGwQoD+ygF2w81A14DLfI2/VMFdRWA+af00gYy+bXr1AdKAM7wGArx//T0bwEFBOoRAwPLCOL9bPzvEoo/bwUkBEz8rf/XECATkvvyEhMMeuro9ZniXATsAFzvrgcaAEXu6/zRCMPs9hWjBr7u/+Rf/yMBUfDDAq4B7x2I8ovmKxd0LFX6lg3xBz4NFPV57kICUgKd/pf6+O6qHAMIxgj08zgDzw6B8YECIB24BmLt2AlBC00ReRgvA5LjDeDrEpIFgh3hIBkQOPdN8sfsvxjoAcAAuggiG93fKixNEBP5zt0A7RTzdPZq8FEMawv/EKkIoP55AqbwaQs+EE8DfPRzAXfwGRLdAHsa+iJ/8tzo3f/++Z4NTejVBRYC1Qkg+fnrcfo/+6AAKxJXDCEKzwY9EBcCyQPQANAF9t9u+FL+XwYMDzv23PKoHOL04hhd88HwFAPv/wIAuAAZEdX6Wfjg9yQCWfvPBJrv8/ZYBW71euyUGib7zCUg6crYLPQQ8t/sWvli8qwLliBI7cLmKvMM8hIUof/S8nrzzOk7BuHsnPrq+Ebp7/B249YI6RCo/Asdde+O85TzTf36BAPw2vAtEn0KIul2BNT0gviW7AzuaPSS+I/0ViBq+RHqsvZE9moQsux5E7z7vh3NC/ECcA5aEdYBoQvnA5YCqQ165urzvfhw9gYVsfUZAM3wSiMRD3X72xUfDz3WBQFJCF4A6fqnBJDYfuLR8Mb68RUB8bP3xRACALIFygBA8aoSIOwD2On58wNGBtQS1/zSBf31Jv0j42MbCAJ12ygTkOoP80gKZAZ1ADMASjPj6D7mpSEvF1LaD+tm/9kndwiE/3vvD/k9DuYDxwKABPrrMOgS+3PoCPWE3ZARkfFZFKzrUREN7aT8s+tPAjP4OwP+BgXxmTuBBzoFmgDbEmjl7P9e4CEJvgpZCGPipQDB/2EUBuv7BqT+Lh8q/gv4B/8BB9AEpuh86OMIBwHR/w/w8Ofe+HbvGQghBfkjzCjH8WsI0t82+DXy6AGm53f8GApe9tcsiQM0C3Xpl+iO8oAMMgS8LYAKCQgD6FDztiV96nkCa/rdGYsKZ/kg9zLpuRF286fjawPQ9KYEvxce/gIA+vMwDRP+PvTM+qX///Tx7bb30AdMDjVG+AyFvg+6UPjSKuTLUfJTEH3xivxj7yIEtgmV/SX+QwU6/w36Oe8l9MX6owYNEoQBMQHzAwT9oA0WFkwE/P7n94b+yBbr/ncFJvEwGSPynwKpIIf6PPxP/S4XS/8/9gL/CkAA7fgXLOiOE5Dxef3dGNwJuPCc7ckLHe6jBwoWrvM8C74COfyt/pv6/AtrCusACQjc5x8BwwQ4BXgK2xJtA0f6BAeV9w4b9wIwAAQASPdVCjYCkwA9CYALRfCBJ5YIZCBq+WDmYhHB+kj6yguG9+fsbOpOHYEHdgTW+ej3MwapFYoSPQwWCMDzkuZlBL0a7wJ8DyD/a/lmBhQuIQpiAEP6IfDzB6UAGvi7DuMiHitB9a4WuPLuBEH+evoo81rv2wxQCBAFJfk8EB0FDtxUBJoKryE+6IkK3CyTBZz66O0mGuAIQhTtFrz1nBhr04wWhAcmxR7/Meq/83cKpfxo+W3gJfRG817vtxHR+Z3vtw47BmH9dAAG4gYUCgUa/4sSs+0996cBMAkWAX4DE/Je9zv5GgGO/jkOiAF9EBMClNy/D0X/th9287YRUuydAeTvzgKa82IGDv3JHP8W2wPv9nno4v8oDeIJJfr0/Ff6twskJU4Ejf3/95AaYvkH9yjfSv4iLNbqcS8e6lMF5wPqHJkmP/9G/lb/YxwgB08Y2PfSBqYBMOsVA5rjoAgU9hDq4wU7Ahf42QIr9YkCePHk/vDz1gyU9GX7z+GYDF32Yerk39QDhPdbEQsf3xuQChPwMQg6BDbyqPhiBaMKh7l35XD2oPYj+ykEIixUD54ENuzs+VT7tfYVBdPwuggdFDAMiu0wABT8w/znFo/4ogeM9l0GwADI5+n3de6E2QjTKehQEXUcOw6lCKHrew1U8CARsNVb6DPns+2WCs4GbhJ7AC73GwdqEJwISDOM99fx8/A0EavxCvzQCcMUue7t7Bvk7u2t+tUFqgK85ssADfWfG77mDwkI/JwKUvf+4xYUCfpk7C/1+ftbL8HkEv1U/5wOIvf+Er3lkBg577TvteiH734C1AaSDFL/s+uH3fn6dQJK6mPzvuirARgJsgBcEFwMWAfpBxH+pviRBjQAjQ5R+Bb3AuwO9voKc/5zEFgMGfbG/lH99+o+AuwIcwVzBCXdjO4bAUUEeeq3/Bv4a/6mCSoSwASx/ov5INxt7CAF2/p5BOrxyAfgCdftEQa0BFHq2wIEAnIED/zH8iXSTu3pKgURahbrCd/eLNni70wLlg0U9Xv0jwJS60YCV/TAGcME6hvFARX4nwRH/+jw6wbn8rTuKOAM4uEUtAerFPULT/Xe5P7/mgxx/IgDt+Sd8bHu//1n95UIZvJx/yH04v566f7paQ0wGOj6VwtK/vb5oQC97SkU2QsEGjwDZ/XB/i7+I/cQ9tICeiMxDE7yPP96+pX5MODnB8sGrh0A74kIagD49l76YOHGC0H7hQQK/yb45/S/+2LyFBPJGL376fKS9tgCHRIB9J0RLv2kD0bsRwiLJaD2kRJt8qbXXfQr88r4TwA29bL71hDl4RTwWPkQCusCHQor/HTQEeOY7RYHefOo6w8P5wVBDgf9TQH9/RvsZf6lBBsRLvOTF8jiLgRc6vwemu/CI4PmTAnqIQH49wTACGnu8A09ANYLXBU6/HHzBRbt8xoerwzq+O8DpPczAN4EXPHy8ijhFgV989kNcyKX4C3jvQ40+EEKZwMi9Y8ZKvNqHSn+b/oiBo7zKx+QMi739x811YMJt/v86iUeA+9zFlvxl81lBP35Hedz63bd3fdU+V7xW/7qBRXsTAIYAqrr2gfO/DLjmwQ1CFsCWiI+CcsGRAe5FJP9Tg2v+wzTVfJMCs0APe3W6VLpGOt068/vNBGY+kXsUx+DDscFi/mXKCTziBzICaL/lvli8MDnkftxBvoSpPhB/7XjqvH2Dwv9OROc9t/hffWc954lIfLu4mAE3QCo09323u842HX4EQhN87gJHP/77zT2S+QG+fYHlAYp/In1Sf4IBd33efiyFRsUlBB8BF0NlQSGFxDvLP9f6fQLnALRBrbuUvbi9Tcafv19+OwPBwH+/CITB/629RHxiQEjFq/6oPnfBFICFPiqGssByBQ4IKUbCfu6BWgJpgt4A+zzEBWQA9L61g1d/zPxJPMlCL/67iUIEMIGaAGW/xDs8vyIBuET3+3n/OMGB+1EBVHtogiBByQKCyZQE7f9lPtl9jXv1O+lETv18/qh/kj+lQVt9F/3zQyEGqQLgO7p1DQGougb+G0OBOKsFuYIngrl9Q8VnwqD65D1Ngz5z9roT+oZ2qkCewgS8/Xb7eQjBEf6VRBuBF4OYe2b9h0IPAAZAocBj+8OGQgJ6xXsA8v1FfzT3zb59e7l+FYHlAaF8lnvVO9BI7EaY/35+FIFNxUXBCL4xRUVCtEMMQFN8iYGPfT48GH9JNh565jqowPl/370hfHUC6IENuelEswKzfV25TEK3RDtCnsO6uDW6a4TNxQB7w3yZxKMA1ASfgOR6Tn/relP1MzsFt2eDsruXh7a+oL2LvTM9OQBz/OiB/X+GAY3DyZikzcT7X4VSAkfJIzsUv72BpMeCOfxCnoFkOgz9FcAuMvD6EMAS/AGGF/mtL/L6B8Imt7X4goQXv3I8VzKL++DAQwLtfwMAS4Uwd4VA0H7FuXP+hf+NtZ66jwoYAV44BUA9vMc+hr0kRgtCV3ahCJy8F0JHgyDBnQUFPj+/Y0MYv6V9TsKd/Us8yjttgLd234HieisAWYY/grU6Cci8+U4BfH5jgr/683ZGOqi+3kiOgS8FVXxiPdV2Ufgvvq6A/X3igZG+mTvUgHX4fkVpewDG77jesQ1AlESTv069SoUoCM14fEVce9L6BnxxxICE9ztTPlN+/u0tAABDq35ahfcMbXnnEV1EyXsdcX+JY4EsPK9EfnxUvEF5fTpSyn9Ags4J/+HKsEg59snDl0OH+GE7IwDpfvX/joXnOkc/7XgqwAP/BwMIRi4x9PoMyM96XchRQwwIhXtZuHPAfXE7vCy4dMJ+wIs6KlPtNiUKJDlAiWYszwOHT/08bYNevKPDPkE5/1TEvwCbBdaCqD82u1JBLHifQX1EhkQMf0KEhPejxjx8aInGxz3+yX5dvSg0LbxgeNc8hkCFvul3Nsh1vi96rXl/SLPHOEDcetHCTwD3x1i/YjdugYQ+y8FjRtVL14DnwEpFs1GyDRi6yIQhhAl3EDRGf9TH60P4BDMFLQtOQ0T5N0DLNVbB7H1pCcsB6ryrhuZx0v7bN+r/ioQL//A8JEZtAvw31YcVRUWFVsDYQUZD+n+bf4kItkkrvyiBHYICuS+G74PeeCIBUAYDw60E7PUzhoOFqsVLP7T/CTyS/aCNYQYCvM1EuHx9AGE7C7lbdNZB0AI4x8/4t7shbJzEoj6QTh/wZDq0gBw+kXVAtQH/uIOxt9LA7cVf3zkKrcIh/U8NUX5aFVfETYN9guUCZ3Sq/E2QJ/8HAbpH1H2IOw/17ETqwzC4GnadgH+4kndmeYDCRv1cwCNJn3megjizwX74gUpBN4OIfT8Gt84sNmMBji7MA3hBAoOAf3T9hfmgr+lF+Td//peLqoH3BuBCNcEEc6RCtsCTQI9+yUU/v/pBlkX/dU83E8TvwoNB1wGiNt/6uD+bO153B4GQztzB1z8FutUB6Y0JAODCK0WZeYKCWEYJwp/25kNtuaK+z0TGwUl1J3qzCgG62MMcAb8BBIf986//LEfseblCvL50eguEtoAUuqSEDO8rh5MJeIN5hJJ/8IEpx2yx6jpNSHo4Ir3bxEhCMr5Bu0U0swONNwjJLACpv+yKugoGNZ9MqMDd87U+VvkHBcyGggM/weGC8P6N+xCDvT9QcvVCeQWM+oM8HfpuQLO55r6v+FgBDT5IwVOHxAOot6NtlEI+kLy+6kB+P9A+OfyfBL8BPfngxirFWnlvBHvJV49IiQ0xbMCKzmA5zcwriPl7BkZR++Z5PsX9uq9C+Ige+spKkMsKPWn4K/q6PShAtrnc88L+lfXrv7wK3ICUg407xv5QyoiDsIVbBhBGKfRzebFATAxjPnm6HQMLuWI+Tr8Z+ASLHTZotMIKBfirRf3BXshMi+/J3UA++XzDSjvNirO/aUdkvgU5J/lgQCH1EHafvaJ5ozWNc8L9XAScwY3/gDbnAAQGCkC6gLtKfAQlCCcBdQVqw+oHxAF/RQ19rvx8/dJ+DeqqfEw6+cBtAdj1YnywvDVGtoYysGJCjwOP/KeELMtcPHSBKjE9yQKBTMHkSNhHIwBBumL/ETls/bh+moC1iAk4tbhjwOjN2rLuhvY3DgEt/xK8q/1uyaK/nYKiuRhAPD2AQ03B/EZPQxYJBMUgxo7HWIP1ReQ/+nl4NUk6sP5DMJi9HD4UcnGDUf4urYgJ6wbuczn5ckCHwy4wsjqJ/538q73OO8aIyUixOfG4wbt4O/cFsIbXPHSJAsIad5a0zDxzQ8UBJwmJ1VZBDb1oiMnEPzuc/VYKwvjKBbUNWYXauBwx+7jBf2TJAETQvkP8vkR+uOhGhTntjRbEh/qJhytAjLplguOKbLZXPiLGgUq87G0G2nz/cX9FB70bfEXHtHPp9Do8aIqyygCujwAwfwz0ZwLQgs+vL/3JfHp6bDimewkByoCQRGrwhPmouWozXL1rRMABQIDT+uevrMOJBEvzeL5+vZh+AIEkCO2NmELl7wL8QLoDRChJgkQYutNTVz6cAPDAGpRPO3x5kkPWyGo97q+w9D4vKDZkvjJGeUkfjPl2fvhqOAi3r85duOeEAfsHgAQAn/hrs9M2dr47fEV1in3YTEs0iUHYBt99cIwVpr/FXsWoSFE1v72+MsRytLUpN5H9FEW3N584OwBKgop4g0d6iUkBY8GENjOCpbgQQbZ79PjffAX70XrzBfW2mINACH74zDMahGo2CYK9uQ56UT+9+ed4Uv2rOQK71fuXgTs8FHyLQWuMETy2SqmCaDfQuv/BT3w0sgyFqjrct/VEVMOCABvB84Xrsbt6ZTxMvWB6DQGwvOI2XAqGdauz9XwlgpxI2D2EggtzvLlm9DsyOD0yuo0BzP+ouspDL0HfSE8+/f/mufU/zwIhweW4QP9oesyoYAQ5xAA+BELPOkT8AUSbPRqDJbmFgGZBrjsWTFh2Eokpz5SH8APGjIdxpUuqRlD34jShQIK2MUPmxGXGcb7IvcQKy7giNEA3c/shtDy4U79r97F1iz4cOHPC2gUvgL1Qioa3tk50aokoAYyEWPRURPlHNvSABNCIaW/Eg7NCfcEWeQkzTHC7uzO9eIR7+bjS9/bzSJpINLgeez+8NkX9/vRA+gbtD5KDGLiEfE03t8nKRH4/bUe1yIBgND/wd9l43P+UunMB6UReN0RCd75dQ71Bqbk7AweCj3ptReBD5XtKyDdAuEL5fn78oPoKw/i/dLllwa8CR056/m99ybgZPcq2v1OhBwODaoGbCNMz6X97xWE6jPihADYBnH2juAq1MkFZ+LfGIgQsxwXBNEHKeCI8fHkvBsHIk34bAPa+HXjVPtiDFMMA9xFCXoVfgEaEKQAywjRHn8JLe2mK7cRBdqn5hj1VSyH3LTh1xJUDhADPfAl9HkIkRit2ZL7ugDt768P4OSmAiQLfu3SCsT64/tNAYsHkfxBD1ICmRW+CIz8UyyC9SYGouSi3hkEWuyiBXvLChvjGj0SBv+fBJr5E+0OAZzs+gFp/Urgz+Sp7OMLcuqFDRHs4wMLB7nz0RKIDIQJYve5CUX1Kix5+sX45gzj14P2svqU7ZIOkBW1+/wnYOUGC2ANh9D9EcHjIPwD8y/UTQDGIjncSAqTDJQcExIDHHjySuetAcbfrCCuzSU3QgQZEl3YMiXY+w8NOxbQ6S/pkeq/ByIUOBed5yM7l/YDGZ/vixtt4/vmuf9sBAzzkfxmCskNEhbj9QEChxd597wE0wlrCrrvA/X2+6cHaRTn7C/6LQJkBWgODvsVyNoC5f6vFyQGbusVEIrx1wegE776Arg/LuoD+Ql8BZYWrxgiBaf6BD9P8Sjv511J8UbUjhCuwjQT3AGy3jcUWgrE907om/aR/sEdwBaa/S8gIQ4Z+ID44vsI9c76rDGoFakAFx7B8BUL9RX0ybsRGBz37sIR3/nAJkE17te1B00lSv7eF64CuQlLNWkftyqSmTgTmhXY4mj6X/VrzP7gBgPfCaDoje5Zy4/iSAphDyzvBO3J8jzqk/A0CJH/Qvi1znLzaQxnEzcLnehL1jcNC+pdI6TtPsYZH67sXAtqDtbSWBTC/fQClRDl91DzO8+6B5ry4uysIuwO0A9YHWncONCMBCDlIQYFILw08vDdFun3bf7kD6oUNBJLCTHhswr69pbi4NHD09PgEgGwHGASByhO+ckcHP1U/Sa2U+6z704mghlX85EVCvWP3zUDf95+7msFUxBc6yMgm+jM+T3X8BVFDI/r1PDu+0L+MPeVLV/1//joptP6gwzw9lXjFwxZ6KzzNPvJworpORHJ5V4dYRDF+ms43OgVGO8g6Qt22lgF+/SIAyn1bwM27YdeL/8VJf38E8VS4K34yJhX14r31iNT1x0rKvTWHiwjFQ6W5CQNjPCmuIYsb96i700C1DU4GDJIxw3cEdcm/xifXPcWMbO86ZQAFNF3+B4Lt/PpzkoLJCz1+P4Rqukl8FLst+sgA+O7mwUe7hbAVSfwCB3gowlLGGkUm/IqTOL3N/ZBEMwJBxB4+iMdru/82KMRPwWlFQwnsx+KGjsfivkO0mb/qCdIChnnOPfuAw7rm/cRA71AP1iX0MPtXww/I82/SvohG+ztkiJa/3lE4eBe4AHUPRNuCDbdhP0w0qg6Twx3DD4EdU1773XCcxRw6mjyzjc+MiYoiwbJ1QTUpwuCCUkDVBPfDEf1pil4CPcVLyCYEKfustBACcXeYg0iBTcN4wv0Cb4dS/ADEYgF4SPyGzf4JSUZEjbuRRYHubUBNgdB+fIPA/uUPbMb7AiXDEzts/KsLlQgyMRhHBkKgCc2HhcGgvUZCiUPDRpDEdIATCEYKvTqlASpE4wIl+8//gI/X/O69PIDgv/9Dx7BXipMH4ocJhbx3rkCMgQiAIn0sRhu6jIKvweJ/w3wxP/j9qIMMC4XKazypAmCDJgIa+tnG/PrHfLDzPEhU+7E7ML13QaXE7vbU+PO7JHjWtvbF2HqKeFo0UcJpcYAJeD3sP24/Bf0PQiZLPz97/SzGiIH+e4IytnR+AT/9WnmtxScDkkBnuCdG6bvnxBVE4wMyQmF4rjspQy29u8JuAqXA4wHzgzC2jrsi+in8DHujNjcEwjby+NAFYTk//+eBubpt+K1COn+5xLMASIEfPlCGufzEgUZFp36deZaH5YRqQx9HQD7jPge0n/+LveBD+v9fDB/Isb/TOAq+OoUHTEI5KwP99KO5Z4R7feIGDQIeAfgE+gIgQD0C1kOteYo2loj0jWmDhUvURGtCgnpP/a9C0Tgmho2HnfwDPacD9skqOiJ3A/kK+dN8RPk7iQ9OBkAN+m6GDQHoPts/qj587MlHUX9t/FR6UIhMOlQQ8LcowIr3DPvDQrJ7KsI1fL00gf3I+8pEc0W5PmfBf/cT+zX3UMQQRi5JP/3//+S5dMN6jrRCLv58fmMDcIO697oEzXv0/SH9djoZhCx45cLM/UB0e0A0gTL70jcjPPsDc9Be/atD33dLtZK3NvZrvgNBBEGrQUR8d4XZRFf8rrhJgLuDaYLDPX/6nsEfPDPFMoKJMF53ershCOByyz9MvZGKMMdwPXU/Z3sGi+U3XQXCh6g3aX4ZukV1uAOaEklGNrJevOJJSLesOL8IGPi/fx6A/gUhPxLBMkkK8yD+I7o/BGNDCIHLe8v9dv6iOikJpYcRPbZAqD+xBz53l8DpQRs7xjgVwWHyocWWRXl+W/jov0z35rVwQBU9ZP+DSLD57IKjQuT9EQXgw3fBo/3DPtUAb0BNdwWDfjY+uWN6AMdIRzPEF8YqP/XAdML1NwB17D4cRPl7wMfrSqr7mnRAhFSAaXl2umWD5vSvfzZ5fLuWPYpJOQK/vxD/NbTX/7TEmr06/trASUc0w+V3NH9FhZ28kn6GL0ZQp3lSyAtCZkVLwvZ7pAS9AvU9Y4BvAKj7ezZch0J2VL+xiBgClzz8/FN5yQMVSqJK8fOWxCO+vH32yH+2ZXs1AaOBgPOacqpycUKuCQxBXYNMPHr59keKhw4CUTaNSCsDFA3SrX0JN8Q6g0gCyj68hP+tv7QW/zVzYgV8BqH8M0MIew55x73fAlz7ekRnxfwCRHt6uhF4U/2tRxf8YYFRPxpBgcA1/FKGCXK1dbC8IbYMiaKy3ocoTkXDqoPyPDG9BjvEfNNC9Y5UuGoBVQM/ReV7/DnlAgiDhja3MM1FU0iJ9JUbv/XZw4p8oT4kOXKzfPv5MsP7uPsBwFe+E8YqSJu/gX2xent2gvshxv3EI8vtu/28k/Aa/RJ+kUQnMLa4XkTdhEP4jLw5N+vDAH2YzpJFhvend1B8yQgXQtl/f0ly+wJC+n9SjjICVv12/KZ7drnEQ7tu3cApcg2HDH3PyPpt1AUwyTlDtoXLtwuCpoBmd3H8qniLCjEQRQE1A7A++YMGO75DN39kQZK4C7lNe3SA4jw/P68IrS6Uxr10pnfEvyuEa8l7hczJhv+ycfa5IUr3UNkEJnaMBo2pM8gkg2TNhsRrgScGOHvauca6fD8ZxFz9YDuB/Km0PkHaCgewDQ8PSCiG/Hobgr69uD/vh8bPJrmRvLU4yEK1NOz+PomRuqm/0cDQRNvQEQJXNecFQoIoxdd/ZUpggA07E8I++hhB6Dt8Q3DyK/0Nvom2SGx6BWC2BMPVQxYDnk17vp7wWr3eNUhJ5P89QGI+CjXrh8Y9A0DQg+QCPgeJhSiCJDMTCE8zskCw/qmFPT+t/JL0g/39TyH/LXmVeojN72+zwJrCKkC29IZBhsBRP+09Fiy9gN87jwUCQso6tYJuSIGISAAU/F903oMiuNtyFoU9QvWwLsBVirWzE4ARtEl7QXjduRBA6cWR9sV6xgZhi2yElgq7xPfMekQkyOyIKIQINtaJ4f2lvX4Bf0YWPhf0D05Kg65DF8HGjn299W/gglFEy0QtvPw4l4bfOpY6HEi6jDhBtM8fOPt5/vvHgt0CwIRdu2DBH0B9vu4RjD5BgPoJNfd6NNFAsbrZOQm2jjP5vKi1dMN7whS5CDYvSIw/VXoQyh9BB7DefZ+ED/x3/ccGhkSGdTLH+gIa+m2NxoZIedJ8M0b9euH4FTf1gCPGhEqDBMA/CXw+t0SCEQo8bSr/CTyuP8S+MEANgzWGK4Uew2283L3P/7C7inZo/1SGUThqgQtA8fuJuxdFOMfYD7WEeL3Px/s/rjkaAdRF+8TNwh0DCjOcesh8jkFDvOu9NYbW/7nEJLwmy7uDyj6sjPM8dojGRKa8Ovp8b/D9NsACvRC8/3n3QJDFDr3oAcpCYIhpe//KJUU4fpQAcjmshelAMIfuwcGRsj8Fe1GRlj3XOCtJ9ooovAbI2D0MSoJs2byXSK8EFMVAv1qARoqKeJDBXoNCAfj4lbVhtWJ+yIKhBhOJhcL7xI+/Dj8dvHD+D7C7h1I26oSnPeOFHgoDcL73gUABBaLxDsIfhDy+Pz3BP+lA6kf0M0X9McDw+Yz+gMDFSmiFuka+NA257PUpgAw96X/sBvMBxvif758IwzjmfWMAogz9t2s6/P/dQkJCp/MGPqkCLUUPRo2CkvV6QpM8EO9jgihNGQvbRW4+1Lwnw/MIO7m7URiFTLhJdFO/+/xMP+9HyQIYfFMDFT2bw9HCNzLLe9m//zPSATL2bf1dB9QCPz0nign9SIhdA6O5woU6tIC0EvU7kOaDPmuthh2/4oMmetZ5KT5RvRk99slPf6B29MWuucsBUv+4P6rGJUJXwHq3OIVfglU/BMgoRwhMYUdPvLC96b/gxbaBtf+tRfe3Sv0YegT9Ysj5CmW9p3eV/b/B4z4kx+T1ZD1+NeByJ0v0fgdFY/8cPYTBYfQcTNsK78FRtjC3WTcw+LK8Ez7RvOqAEAC6fpiAc8WB0GxG739IxOu3T7yJABH+/4p7OSf9bMlC+oUIkDoxfpbxr5DOBK87cjrEOiz0QL9+duLwZwGp/as4745xNnwDu8BH/Ub4LzhrwMIEMJDQwWd8VEK8tsLUcvVsP6/MqMElPiuRhMbkdyNEZcCgBvpzzUNxP3rGfUINDaoG7gAujdD6VDvHhFhGjPMv957ID8owh98E/f7xRrUK1ILXyjvHkIOUswMGOf57NvD/qcZjw9C0a/vTxNfFfEfvvhRH5n5g+qd0rAJg/vW+6rUWv5pMB4Gaw1M4fj0+BQ2+/XJF9faBQwIijGh+4ocOybk47QKbCdP5ecTuQ4D6oziVuUw06AP1cBNH37thPUCE88sIwMv51wMnQfMBB/rwhRfAbseyT0dCx0oqPLT/aTcbeimBPW0UwDV0fvu1xpMJacAOi1L1KrtlPhF9ensyhDS90Pz6gdnAwMo++JAK73ta+VtPNwkad5xBtr7vd+Zw+b4RyPJyicAqAj/+6f1xexl+bf5WME77oQfvjHS6GD/ICSr89rY1c3t34i3ISh70s7vKv62IM3EHRBk+pgBnfr8Hfcf6wFQ/r+96ONcBJEKNeUxKtHJ+gLXJCTqygniHRri4cPN+bjNkSVPD/8IWOtO4YfhHj3HFcsJzFRmFOsCuSRFBEnxifq1DaIRPv5X65rhkfAUEcUrmxJXuDEee+mf6NL+Cs6IEUA7uugz9XP3r/IA63cCfgqg4uEHkRKlFqz117zL/6D17w9R9sEco/oSBevlrvHS/+HzRv/TDaYaFSTp+j4C/PkH+xkqJfCBASf3axBmAwrwyeAG/oQRvgb7EhbcwhMFC4j6V805KCILUwlD5Pfac/4NBr8B9+cDL5DPPfaBKSgFnwf4+sz3FhbsBtnnRcqn08r0zOHt+5n3lR4xFpMKbRoyHUXjauUU2Nvt+FDW/wD6fwFjIg0ghQ1g+5MMMvMHFODzgevUzSLhjfxO2g8YPyBH5yzr/jfqBWAVKANmAOP+v9DEIXUR2OLDAa78nBcz+ujsJiGAFzIhryBW3gPkPeke5BngRQspKUYLcQ7T5DYSYwLK7woi5PyrFbX9Ue5PFT0PsiJNBesNkBG8AF/hUP4130P1uwXmAzrgcvV79YMJav//4LzzlPPVJVQOTesIFzzu5OJx9wL33t6YKVwJbiMm+PgG9NAb858EGv7E2UwGCwptCEE0o//qBKoKmRf4JBs3LBJv3zsBmQfv9svksgrf8Fno8Bi9Lza99PxmB7UaDfUNFSYL0dh5IlQDRRZVEWYC4vlLC3YZBjjA8VLjHQQIFUjmKtqEHzgYogIaDoYGPu1b1ejepAGzG2P8ASMK848a4v4iG4vsNSvs3a34nRgH9qcQykpFK5u5D/JzBqwAqcVT8ybpWe9qApUKWujLOPfxgdl4Bdv6qCKNCbMU8D6t//gSOybiG7QWhPyo7gsBWPABEzUiP+aOz2oJJhC6/g70Wwvlzf8Zogkkv6w9JvYg3eER8g+fEZbemRKFXp4MUAoZFaYBsvj6F0Hvpf7Z/GH56ws4ytPMsgoAGkvgFe7oATnKLujh88wPOR+A8DkJwSlD99wTQurM+MgB9RaeJOz0w/s87A8eN+Z+E/4HAwv9Dfr84Pq5/cbsyPVR8iwkYcWsIfH4OgaeQK5a5dDj+vXtgtoAHqgKwferOSrek1hxJ5nyyPtV9Rjhbee3+pztMhmADg/0hPNY+r3AOdwK9Rreme8TAlvnbuSz0dguiSh0Cgb4lRiHSqYERs5/I0cRBSMfBm37muzbBvA52USw7S69vz1d7Nzh/2LL1gsDtud/8h4P/+Zv49EPJfeDGp0KKM7w96/yxy0VJ0LbZfybQlcMYiTw/ozzHdm0AUwDfwHIEpPo8SDfBMMDtQsQ/eH1VQ0MBM0rDhL7IPDhBdkVAWzf4vkI83ocv+Sb8pQMsh0xDwQ3qiEn3a/lqORa7u/QNOOuPSjkWvF/BJcP8yFIBSwUCvjAJNc9qiFeF6sddeObCHAeRIvVLzIHHzgJ6Drp+hXd0BcLjg4W4cr8OP1PBS0EuguZC4DmJz/ABrwY6e/0/n8FmRbq+6XDZuJ1JIAMwxI/9fgdxvq9AaoC8/gN5bngfOshBIIEudQ33VUaDvPg+AzkCf5y3+jlpPGSs+IWMe6TBv34O9lt+MH93yks88tYzyp86QL/PNknOOIRYuuS52Ad9x02FTf7FtJ9HYEa1P4i8CP4jvm7+eHvmil89Ov+EgQLBXwQrBSd8cUEqPdnEAsU/zGL0A761QYMJqrTvSuQBIkOmwxD0XjwSgsy4PcxCgAuC6/awvFM2jcJvivH7xH4j/3NIU4VOgvA9+QDK/3A6tf+Kgb97pomHu2pAwXmkfLi1DIfaxCjCooYTdMaD6T0OftxBRgsoxy2AYYEgQ6+9Wv9qA+A7LQJejO59K33nS42CGAHIR5B70ESYBBe0eYSwBZr+10LgvXF8X8gl/0x/ZDPlfvwFegl/QiMAW8Gjdyi+PMTBgb6MmIOwOboFpP+nwS93Z7ifARuFczsJRd81rgGaNBwKQn1hA5m6VvpuvHGHffwUhKk/AL7cfauHU0VO++6tEcM6AoBB8r+chOX7SwMv/QaA+o1JQvC/EXV6fqd/jD/cR5a8hgoKe4W03H3xxeBCWc1CP3YEQYAUOGL77I0eiDo5nYFSR5BBtnlehSN7uYHxfoiOhDWmC35/CIBKBiF52cS+dxjLC8HAuqL1qERKAzk5DEcDf3vJ+MGEQwAAgsij+nY7zX/xg6mCzsnveeR1134vuKEH4MEUPuMBQQL9M9C+bPn8+/W9X0dugRwFsUjugbcHe0C8vJs2Qbog9ZwBdUlut3H8pcjKBVv8EgOjv4M6BYQ3Au5/eLXYwl6FikrBgRW9VbsMgbV3K/uvBnB9XwF0CKbK73ytSTsEEHaUfYyAPYjBvfP4/r/TPTg9gb/+u955LsAmyCFEzgZ1xGiGNfRV/Z9C+AZWRGH7n3fif8p6XG/aerNC8LgfxIo38j9rN8LNIP3mRdSITYgie7yBRPywBJUFCYOTh0XB2b//vimFfEkG+woDN0I4+c7BkgGfcImI8kJfP+H79nnMgDl6H0APfz5CMn01E5gAwLaxtPW+GoKgOvwJ+UbZSrfC08Ghx2sKzQTpPJlHdfzxdfg3gkZVipn6UnafS1dF1EgMfTtCboSS/Jo2NMSwj5QF2QS7QPh7fsCDf8XAIb0/gWSJh/xkAa6+HsTBfci6ufPeiSXKB4MgOlsBGj3qveYFykePwOAKR4Mvw9q/af2L+zB2ub9qfUs8RMW8d9k4xXzxQK07K3/TeM1D7fyXfCH8I4LWdo8HqMdEQyD7ofhtgRuJj/l2ftBDijIVA6o/dcX1OQlDcYgJ+J6+50RAxpI+FoL6xnpEsIJmeCwBE0a781X1EzmjBcB4UUI0u2S4sMu1fE99O76DSlk9wEQ+Bui5kod7O07SfMvjxkOF7MXKev9HUP/kRq1Oi3cyw5TA5v17fBfuuLgG+wy/Ea5dhJNMq8PweyDwuYU6z2l9LH2RhNNBbsR47fW+wEIjRIAKoj6N/qzEBAWuTEeuY8cpCM46QbiUUHp/lsPoe5s/+QM2vv37p8sGP5PIKs01O7KCNraHRDd9hL1wyqkMVPziOtmtiH2/vx5CHX/+f3R47YoKPUarIs0E/Vl1kAE6eumD84LDg4dDy4QagBqRYcKX9SJ7GAaouMWUP0hJfynzRzXH/1EKE3dIix57bf5vQxrAev/GbPv4/YDiwB6IcL0LOaW8nL6avl77I4Xf9Ca5lDpsyuN7yktNfz8GpwHg9na7pYcOPK+1vUG++pjCc0U1v+M6w78PUS+52EjBgrW+fsH8Agw4DX99RH7CtHalQVi0+IT4AUjGYfmbPkQHzcOg9nFCDHtReD5FuvpvzaU/2cGoxPlG38C7PQdEL0LCee1AYjE2wJhLMLsnwXx8U3bEuwd89QKnQsMHMPN6gbBApjzXfN+8agKSBIt6Brs1QC8BdDlkeJ0DbgBOwcAFasCwhEFyNsUc9YWGmswUf6oze3/0PMVKU4WxQNF7t8/qQYFD0bveCQWDsnWjfto+8EvmfZi2x4RnQ0j07jrgfSo5mb1KfyD8yrAXCK5GlgATCv670wtKMs9E14NLdomHr37uR+W6LookhVlAhkiwAuECuH4F0JuBBIHetAO2Gz8vwdaSNcEEOnmBdgr5xJu8yT8CRtnFlMAxv0R6Lfzp/2Y8V/3VQFQ6tzbC/0T+gkMwheH5wrX2RWB+inlmPk28jzqEv1zCuz0XRgANoIV1RPtKBkITsZpCVoADfZjF1AjdyGb79HzAA3H87P9Kfg/zXYQSQz3MwPvUP44zW8Fnh3jIfD92DC65nMRrwTeHB3fRheFQdUcVB2mF9Y+qOIp5zEdjOeM9TEI1wa3JQUQWveD4Q/vbDgr+hAJsPWQ7SzoJQLY3FQTDAKJAL32iBz6EzsAdijl3M4HRtUBVdvPZgW64UHzV+02Bz4Zbu5GB+vaWe70DzYRfAB01QX9rhzW7YEGdBmq3/AHrfY/45/3pPT8/bfs3QFHxP0UaBjGHBsgwNM9Rfb22ewe1t8PzkBR7PsVRsu+72rjuBZyESYL/dOp2S3IPNok97BGAAMjyNhPNOZP8mNGYeEMJZe5oQ8eDBUP1gGyypj9HRF4+wTtCxCR6DIW5TqD7p7O+xX77Uf4JO69Dxz57hQMKvYw6N7rMD06bc/2qFog4wci9EfXvzue9XYd+QSy85EQQhMRHh0B1iawCRD+JhP98pfU2vsxFE0WEsjQ4/8R5SWTNw30KRq5CdsebMugHjQBKQWV+MYCAiGm/QMNnxik3IgKkfAi9IX20exa/PAdqCH+EPsP58z18nftWhyJIsD/C/SY4DroUf+c4AbdvSkwEvDY6d9Y9SX5WSZW+aYPeA5vE2P3fdjQCAPyPMuVE/VFKOz70QQdy8qV7Kbss9/e8sD82fhT7WYW0gNkE68ZqvuHCF0bEwDzERcPmuQq4XoPTupT/cELz+NvEnwMhewB/UgbZvDxCYL/y/mX7iwZ0xEN/xH0ah0xEgjhbeKaGJUeYQ1DD70fSAq0EXElLf3Z7T30a/6JFBHTnhtN6uPlugb39Z/zIBtaLpr9VRFSIVE43R/4CoEHzBHc/7Qcue2/2Q7agB2R/ZwI8v7x6+YHp/cL9X4K/db42OTe2f+tDUnkf/S45ssfs/JrNszpUQaPKKcVv+Hz8wnmMPzJ8zUbchNpP9ncLteFKyDGd+Mi0Of4hCO19M/34wjcHKvmwuyH8CPdywI/2HbnWPOzB4Quif6B3jz7U0w+9uj7tQs4EG/9iAln90gCLPBaFw71He/T9i74Lihj7c4Dqvfk5uQOFgjFGHLqNf5PJOoES/tt0WYlTQWsFmhFHeUoCRfn/QWORRfLsuSv9Qf9bez4OIweEPno6TQCbvkWLjfzWeQ5+FXgN+N+2Sfj/OaePtIR4CPCFPoCpNYeSTcKwM1wDNkWuugp8OkHRNNz6E4Wz+vP5W/7c/hiARnmpOos/ZrizOFMAAcSAMbbO3oZ3uOaMvoAOh8CDYboDPZa8KD0RQVA6hMfHQCDKqUB1OfF2SXa9eob+8Tr7NmnEabux/U3DHHL5uvx+t73JACp5xDoLQpOBnzkvPet9LLrNwyM2xTjMSY3Ir8CsPRMDub9O+4M9nkJYCWdIjcRHRXL6avmdANwy5ro9ONx7aMWxw75LrH8iOsJ2YgBOR4JHQzyaNcI7rn8cwJBAFcUrf5I6qoFX87//mYRSRnKttUPtPev6xH55TKtJUDzRRi3BG3yXxLX4GsVqxBF/oUOFjG2/NsbEvC8DhMmBgnKP1rkdfZ7IkXblM9xAMT57iZB7+cA4+Wa+yMiMiKR4gbz9+fX9GAFNfMOAhhDOgU0ynkyVCwgAEgWcuzx+FjVIhfKO0nWCe9yCCcC/+MN7MjW6v8TCff7K/sdIODvggvQEOQUGQh3/Fr1OBLTIlMIBvp0JKEBvuZa80souffX2xvuFsq76xoodDrHEIEEgvmO50bdPcpjHojvFemiBRYGYgTXKMQhbDZ+6fb8Cg15JM3zHA6fCMcCYMHtD+b+HAzv+coZBTQS1vjyxRuWByHwpgTXHAD6ofrl6kXUdw0AE8vq4QOaDM36B/qPAoH5/ANONmXYuTPvJd8SAgTe7AD28cowFwzRABpe5Yn28gueEBv2oPl9GhgbeQrFESMl7wfg5CP3dgup9U3pA/H3tHfd2yQQFXkEDAK9JYsGVf4ZDg8NOPCl7AgH4g8gw58Qy/OJCZruSQ9NAgL/uS4FA1bEx+RB4VDfEzNMFIQTp+3V66wN0hqbJVz2ojDbEWH+7NnYNHQAs/758ecf7vRi9wfokCnfH40Z0vb5F3Tk5Q8bA54OOcL62gQCeQ44B8ILcPdwCPcnFOs7H5rc+CQAHMjaa+9x7e3p7eu6+NsOaAtxJwoGnvon9kwNnO8O7UMnkydl7CoYPRpTGiP4ZQgBFmoeWdh4I5kaz/Jr+ILp6gtaJvLq7vNjtp/sSfh0FGoFhRouQLTS9xHdGF7lIuI+EkPekx0/Aw3/WQ64BW4B4wsB85Hx5Qde7Vb/FArK9WfmlfW5+eYKrOjcLLTWLAEc/zXkHhOV4Z8IgC+f/F0RugAEK/MAWgJ0D/0x+/VL+vH5+QcE40Tg9PJl1mm+//vrBrPTgQB9+n6zv/w9Hkfon+Pv/0j9V/FG0AjafRRgA5H37AVVDULYOtiG67rhWv8bAkMcNP0i+p/RhNIm4FwM/SHU5GoQO98r9bQYsveoGOIRFNGy6m0CUuTmzcgQkwqS+jZAwzMgyiI+XyKSETMH8jDuAln9fxT621UR/eQd++INueAT/WHp0PeI7LoClhkG4Ynj+/e/BgPftA9LIgIqYPJC9+8Bxe3oBG4MJ/UM/GDI1vvrHEcu8AogLA3mXACu6A/XKR171DUuUwfFzt/yhBC/FjIK5vKbGQANk+iYBW74xssoDbP+zhhs3wQiYwjf4QYc7u4G0h/51RE7+oIFTB3RFdbhcwG/2YTZ+fvn/9ssvQbMB9QK7/JK9T4Hf+fC+SMYh+uPIKbx+evg4aTuqNw5/s/92iRrEzzTaATe8CAM4hwiLbXs2c3CHS71TBhp88bgd/JO/o0DGRYWFArgfC6DHNbxHz9N+j0JEfn2vqXSJ+qk3N/8lPjcEbXYMwGK3Eb2QiO65Jseta3wAMn899zQ0J0D0t86FDayzkMXJDjMmwwrznfZxhRl/5PkxBwsAdsaKgk8H9UO6+U9MwUdhxA9KvkPfyDpFy7iQ9rkHjMBgfoB9VMKIxDyHq4ApBSA/RznmQgj78EPgfBz8o3+iQ3a/9L+T+qACAXjheKFEsr6GgrjLEUPVsyaG8b0jSAPIlwodko0DK/dESaO+LX+6u3L4TwGyOgsRcbvzxjXODktIfKGAoIXXfjW9eHYQBvw/FLrZg47DTkchBTFIAn3ih443+v0mtBT6JHmWxBeFUcW3gi89w8O4+Bd+aPw0gGV4BTtcN3M2abc5gO+7X0fH9KlBTHp1eCj+T30I+NJCq/+MwNo55PwGA0A/x77JxR/+vf+8vDd7MgZLu9fCtPydfZcIgTihO6M2cYxx8Ns9d0G1zZM/MX+AhD690L4hvYzBUAeeAmf53sgmh5/DPHg5jEYEWrkSAsk6MXjh/rWDPrr6dUSDHr+LPHZ+tb6BRhABsMEWxDdFZPW3/kI2XffgQeJAeHgNQThKonsw9tbIppRhs8vzej3CzHpNFf18OSv+O7xNS+MPbU5gCQm/W/tIgvm9lkPCQvSCagUfRTE+3sGrggYC5wGIxkPI8vEAgqJ9Nz3iRWKB50SKvS7IhwBuxl6A0YPaAUF//H6t7+lG8j18zm8A/wc6AYHAwIUywx/DkMVJ96G/OEIN/P44xHf1QunCHkJlAJnBHnVgPCn7h7hvwsk6j//cRuh9e87WgwkETQhTOmzLr/b+QX88TP+Bfv2C+YsacnKFsPxCM4wy4HoxfWZAaz3BBePDIfx1QVXypzsNF+p1lTp6Ohs/JvVOgInIkjl4fI178ICQLNB3M0YBiXSGYDykvvs4/AIzd567sHmhgpx5IcTgAy29XAX6/50A2ENOggo6vMXxRqVA5H97flbwdf8mQHDPz0EfNLx4nEt+QoCCwfquRHVEU0BWDHa/gUBfA5NH6UFZCX+69kfAvH87CgVfdLj1J/9FR5vDlrW8w37EDj4cSR9EI4Z3dMv5PkcBQs++7sUiAcWGbziSCo6Gi0b1fY9GEvm4h1gOCwKX+JyWF3grdfXAJgGzN3CRtDoljj/40f2bvozBWHicg61/lniUOYY37QzPgxwzthHTQbO/ikwkQM940ouBtpk6awNWgdnJJbhzRhO4d0M6c0n/3ofHt1rKYUKrRVu81rdJ+9/DqL09QFtz3oSSLwD1QYrrf6T6ufvFdV18WwqTvtwyjH6/AYoIH4Rz/w3F9vQxBzbO3Mc1/YvrJwkaNTT5O0fmgN2/b3j0Rzu9TEE3QxwnVH89NszMvrs2OlD14wbrAQvElsIG+kIDo3WUCS8G0UMMgfM/8fZBfjcFXUFgNSGAVjhcBMO4x1AKxC/F4YAiSDZ9Zz1MiHICQ/jXs0J//oV2Cno90nE7xd6/0UGFwSSFgkWd+kXMUzu+hK5+qb4JzIL30b8jCPYClUNlNY51Y33EO9Y/qcC3t/3BKksXQeN6WwPXNw6K7QKKTWA/DS0c/bQ9NYLRhZtKCbtfyUUDJkATSEUA/UI9QR6/Q7kiuU+GNoNWfWP8lA34giR+T4Yy7j9Fc8JhblIH98AxdfRCWbGDCCf49tIcfrFNTjv+O5F7Efo9P/VBLn8fxKOHSsbHg0M/rT19/5N7OYXyPDt7ggEwAduApn8WgoGsocJhw5UCCXrlhttEyDZN87p3bIGXSG1AgMPxfUJKCIxdiFj4cYuswQ1D1X1kd4IIq//Be1p6bYdEQQ0MncaaAIO+vbHakeD+d/kWxFi69Ic5fGe+yQF2h3sDDHWhOiEFjklhglt+hAJfvQ2Jr7VacOV/GX8u/Ce5koAENjSFFIu8xAvTnTi2lOM/rDmJPOk0XX2RC/UADwX+vvm7WkYHuNj1GH4aSNM7M4DB9Po9B0n8fPM+xL2Md8V+APa6xNK6vsBuxEaD+dOCCLaLoMI4jSj5CABDhvGB5jsxeKI8VMM1UgHBLMBZPrFxxsbB9yw8fwVkevbCkj0KuaK8D/yO/hlKZ4DyyVFITETQvkCGcYxGu1W3EzmzTswCEXrWjJLFPWQP/NN5FP897gW5RwaOxjoBhwOCuqFHOXhOf6U4IUPkv5KKjbjgStw1BX4Oxsw7WwM2PhINYwFiOZzHL7aj/G+K+8Nlf25/UXhc+1E39jtFfvq9QP+ZfHECQfSE/G6+8YP3yIkEB0quyan5HoH/8wK5X8HjNwtED4UM+pq5+AVtq4/NMsT1RLN/A8L7t2EAF4AsMo30Dzb0xsa713rlP3X/c4PJfngCHEBHhxLzqD+g/0D+2wqVio7Eg7/gdSMJhsWAt7j5usIwP1840zyiuG08vIsJwbS5wzpjRiu+5IHqv/0BtYTY/zyItoFQyVl4sDx1Ngz9gE+nAgS4K0yD/DDB07wagY582r5UgdP+sEHwfw3D/ER2AVKFQbDnh05EF0MNP1JBTPvshogv43nKtns6lT95fDtG0cslfwVBg38U/1W15QSD8y1Bacp6wM77BXqd/2P75XW1PTmApgDPuPrKUcEhgQxv3oFzeVVABv4MPPq86M2EeM/2Iv5JvOVGJXlVvQ+0acLC8oPK2nQMgsdDeHpNArgE1/pWOnj2hk1KgWGL+sZCAM/GeIRgeBSKioTmPmPEy7sbQX89Qz9/Aq6AX0FdBuN9d/DB/YI/QzKDuzl7IPaux4Lwb/nEjkHGmYWiS7q/hcC/Q2T94oK1NWiyEnkujkp7MwUaunz6X7Um/i2EnDc9/6RDMr55hAG8CL9V/Sr8gjpOfX47rvYNAAEBJ3xhhBP89bv6t3au3Uj9Qcu76baHuLX9y7k4wDQ7KPOCNykErAAbuTpAIr+BN+54I8mQ+s4BczarPYH/wvrK/0sysv3tw+T9hIBj/y8IMfb3wV/BeT5A9k5/ucMAwro/q4fK/9zCfAUuQ/d+mvuJPzz9J4S+fBv8Z0fLeyN9g7hOPCd/oj+gCDZxF0lOPyS+czZ9dhfA/T+OfPq9uEmmBaCQDjtWwN2CtXRcP9r77XwoOxqJ+cKX0aA7in/XwZ9JdMAB8nMHD3pZ+HDRjr/nurL4Z3d8xqOBnIIj9vcLzbrEBzRAd8NpxsZ99b+luSe7Noe8B6ZCiHkUggLAIUN+c8LIrgDBT6yB2PfdgCC8HP4u/O15vX5tQSlLtMCmDb1+AccKhHj7rcFRvew+4YQrA+Q9PH+Gtw4G0XqVy6vJVvXzdcu9F0eUvMfEZE5F/O0AYQE5PujIYDJSOdxKuvTB/Ym7rAHZvKh4nPtB93rJK4+ZwHjBCoyotvF+z8HiPJM4yLFZwVc4pX2iCec1A7xswyh/e/uwhwm4NnhR7dJBfLf6u3kAqTsnQH35EHtUMYhH88vd+kq358U1dbotJLj8Q8aulPnY+Lv9rEWlefEGpXQoQHu/pk8wgSxIuH/sA4xFhP/CAkSBbzxFAgB8Qs6DwiLIKsJdvvBEXXvtb29w/DCnzHlH03f/xYv22gDzh2wCVEIWiR71r8Y8uGd2LD6qPe4JFLtMAJf9Aa4vcXq/dnuygh0G1r9RCEWDhffD/AnFXRTogaIK6P4N/kq6H7nmv+lMYQMUPmRIerxqRgu1h3Ck9z8Ecn8AgkX7+QRlf5S4IoExDAEKD36rTuWCnzddELJMCfmph2sHbnNm+zd3Dv0Gg/T+W8DawOTC8/XReuo5LoRbhSO0BPrzxPczOQ3XhM+zgoeHAGb8FoIpwkUCPoMUytgDmnv5dh1Ok8Qqt6rEkT2/+ap61XvYvYNCsMMEf7eIcMF0gkNAPnmGOT0IeohqAyq8J4muAEE+VUJn/ReADXmUy9FF3j+th6y/WsJ1fx0BZ3r3xfM8SoOJwKdD+nezCMqJsL9JdRuBTcHNiEHCbYGQ8cNKPgPqvNTF3gToOuLyDnko+7uA+f0Lj4c3Rsk4/BG9fAXg9BJtn0EzOWEC+oadSG3LLwk8ARn8/E7Jfy/1+UZhfGW8HYFWfco3XPsgvy2BZQKegeW/6bTn+TZ1Lva/uUdA+Qn6epF+OgrgxXS5csL3yWkE0DbTMUuDdDoN+4GwcwwAu896dLz2woGAI7eaieQ7JDpBPZAO0ci0hL9qMQP8AdKBET/7A/jGbgIxBR6CesONur/VTuwe+D+Mugf0D/h8YAlzrF59JkA5iPzBM0Z3AGD3ecD5R5F+VTwwg62BUAlJ/4K5qoYKgLSEmsiVvcKE5vqxuV1BkXYGxaG0PcIkQBsICH8KfyW7q0HQSfuJSD5kQJpxeHGgQE2HNgkiu2wHd36xvJYAfroPdRQ+a725ADR90vVd+45xcIN0/IoErX3VwCeEVoRKf+q5YX1RcmgH9gIeB54CmYTYvJSB14FRB4jEI+9TiThMPZItBv/61EF8gvqRPf1Ve35+ADzGmNDG1n8nwGkCqIRd+zVBFzzP9uG+6bzkuDL9wwO6/vE2mIN4QGG9s342xbbHnj6MzY75aQ89AWMAzbcSfSuEjcRqw+w8en8cBH/LmEMPRDZpsE8EwBRx3cGt+zrEIELieGlC0URVQ5RGzP2QjV0I8LoVf7Y9IES0S6+B3kKB+L0A/ULaiqEC4AQ8hTKxy4b6O5vFZ39Mv8OF7D2TRQjGLTwcBaS9pseCMlLFtgJCB0yAUrQ3u8oNTP89/VXAKT8tR44+cYOzQa+BroRh+qM33T85PJAzZkasAgVBLzkb/zO6pn6nBMe7mbc+AR19wXiTvrzN1ACUhJ4JgTRc0OC6y7vaeQuE6Xi+QeD8/75Cuby7QAZMvt3Br0BgxCSCUQMDvd08CTpIvw++5H5Iuhi51HauhH04aoAofQE+OEzgBigLOcl9Ai1IO7gmzWaIDL+Duh6Asr6hdaTFD3sVP0hCOohPvKfDXbIqssM+HXkAgkxAsAg4NphKC3rtwDs974URxNE1FLjk9uWJYXcSPJ9EYf5fO976f4jNO6365cIzP2g6a3q5/pG8XgKnAd7DoEtpBE+CY/zeQLvASEf9ws081r7tPjQETT7igYHCjkRQdfbKloWyBj0PB3zNfWQ5usMfSGTFCL0Uto+A9/6CzC+Aaf+NfvG/nkL/viVBYcXaRQV8OwUOu9evg/3ig5z+4HJrDSFC2H6+/WW/s0qFgYV2G/82zAWs6XrhuzE+m4FGRkzFT7jqtpg6GHLxvGu+gkF/ghh8YokbNyFABzxmtLg1lHpAd+fB7UcDu0SMWgEEito/rAFvxajADLteN6FHZnLq+9Jz4cXw/n0GGfWXhZVGvn1IiYtM3s9i+YQFgvvfADX5F33YBJg4zXeSA6sFLkCx9wb8DgM+A+g/l4WUPVV9woiXRI8GzXcu+9a8fntNvhf+jDd/+cLHGIVOhgAF90VR/ygExb3g/vNGYr+WvkzATAOORUq9gLjn/907obhDBGL6HT78wRxyQsdkQdBCQ8cY/pp/CP9Pv5E47kI7P7UEwYFWRvdAyz+9xar+Xr7nuvdCpIXXAER4E73y/VTHIH2J/mc7PAG9veyBsP3EOFN8Nr4/yZ2FTv66AolF1zxsOwa4LoVSvsi5NL+JuhTDc3cRQy6ERf8hdOS7aoXThD/8Tv91/288T7nQhNfC+YlYg2b8WD3Ctp3/Zc4G+/rEdT5cBKX8ZL0wBmbIuQpUReS/rH/jx4/GF8RawRiBU/nGveVBVM4Gwkg5d4SUQImBywUntRdKRIO3gKYxDkF3wNA/NnNtwX691P2+cj15/wIgCAqIFkYUThR6gXq+P1R/rUQCM4IA87covnl8rkOwgo65a/dcPk694L2Dhfx+W/3FjFqG2zWZ8BTJDjvPear/RPuyePk9EH4kesi7gUX5cJj65QqzvRtDX8jICIQBqAO7ffaykkpT+sIIlUE8+DK8VT+uBYW544BiO+D7w3t2fdz8x8Rm+06HSnQXUNtHBjgfvQw9tvlC+8s+Z4RhCMX6/T6jBYDClMCcOTF66oPD+MD43X84NHyBUL3EQrmQ8PkLiuI/MLjTyGntd3uKfqcHW0HWxOB5ggxGgFVBfzAqP358WjL+ehyGxoEcgCSBukBRQNkF+gYrs1v6O00cPDUIcH9xs/p4doS9wChIs8AhxGmCeP24PBI2g/0Pi6LyBoGIfVS3SG8p8BzDFv6cNsUCQ460eybMjkX1P3QEtIIeBBBAskLG+XCB5zkqAxfH3UXXSPz9DndwAMp6g/sd/2Z7G7dtD/zH9LgHtpX8E/p8gQY3t4StA8eE9IIGxo29yYqBCMP5QkM8NhfGyP92/SgBDXrhB277Dsl9kSiAzwfdeEAReMougyhEL4cqv3x/G/mIRRV5ATwtRse5dQZhvwfDi/uSQfoCxcdmQcb+RIfHgAHCcYLXgCu7EsfwTLzAEXusNqB9/rxJRX2FUYvhe8wHtMIve4G7ckec/9k+rwCQOUVHYLe2dJY6v7kxAdMvbMrSeJS+I7gNhK93O8h1P4HGsrf7tgj2Aflai0i//XVBP5BOInbSiqzIo7h0vwWLUAVhRb/DlLIQwWc1jMBffghGOX8c/8mBWgxAfxY9u0phRWu4WwKwOAJ2NMkew9iB6QRQgFy7SUQXNJA1wgUHuu7+/8N9gtK8hICdP4sB2sX2gn+4oz3xzD2CYLn69XzD9kT6R/yx1cP5Tg78CftRPHuBmHZYPbSTbQCCQ8a5YztRNrJ4jsBpBFi+ZMh3QrGAgoJEzfp59giXBAeDhfvi/752hUG5Pf9Ixf+fKig/w/+Lu/p7BMag+Rv76HnwwaiI5EKxRBi8vrkv+Ay6BwS/uDZ9ITmqLtXKpYcsQBYFvP6191dKiP2R+Gc42MOtiBO5vfrAvK9AsgQhxCgGfL7wBhEMDEEceUB2o3wbPqWArr64+TQJyftKhoI5EAJHu0T3Q0TzPyH/3DzP8uP/3gkIQDa6WUHjRxS/CPgQO8d9cAZ9OMd6gL4ato1Cgb6oSIYKRP9RtzARr8A/vCH3dqz0OKlwzXxNRzP1+Uo7Kxevakfl+8+yvQJod11EeQILCVdPADxzfvnz33PkPyLwN7tFOV/6LrovEq79pseU/6IN6AFMerZN+bKStCmL2vZUPXMCqAN++MJ8fQbQuJv7twc2R7pKOYGVg37zm0nZx5gF6fquRGMBZL9oOpY5FsbMzWM81X2ZOJaIJyjAsWmIH4cTfri9g4ytxXq89nxw+S+5AjgMCFTH4jNDRcPCi/33vhvERQeXRLBFkfM1jUdzzr8TsvT52EIfR4zEEYmzftRH/oA76PSFXD/Q+k8+SUlvPoI7//n2hZ67e8BPu8nLkgBmh/LEXr+u+q84Ff7vvPwHtAK2BfAHRLjawXmqEXl4L5p0jr/ifQIDIXokCY/8x3c+/V05GYIPyVMAngSP/uBEKflcvkpBuX1sCRwBrQl5ibZ6JT3xRCd+ojfLQ178IXYr+ok6pftmeFzDrq/uAnI4E/atw029TMYpOTWIXrGVO3q4k4Ittyw4PACR++sGh8Hyw+GJOQLjwPrE1P2EETaBhfl0/OsP5cNQlrD9oj3Igtq6UHwL+hxP8woQP2/AzoPIvdnAZMJyvHxH335/t8g8Tz7NBgR47PqU+5JCPsS9yKBFuwDEwnvHTD/JQM+574fFyyWFGLpC+lTF8P07/egw84OdjzP+VdRcOIV+TgINeYvGEIg4vbnCScelx6E8evuARZ6/uXgvR0VElj87/X3Lof+BOC4BMMVMChAB9ThW9GtMBAWuRgiALYDJOL88IW/HgcE/T4f0Q2aCWQUJiiDBLo0xv13AbXjhx2nx9kJPdN11z/wOv9dBC/Wew1R/27nlvZPCYHrOenqEMsOzAzyA/ckUdViRHE7v+cqDTnuh9W98/D5sis78HAAaxMQIyT5zACs/LovS/PY93EBqQd16c8AF9qI9rXyW/0YDl/7FCX//QAIvP9DHLzrTA25BxzklAqc8m/40tjO4aXTDeAs86n6mSV+8o6z8y2x70gNJhQ+uinvFv1mDMD5Y9l954wwsPX48dD5IgiDuSf5SjUkBLMKzgvWCPT9qz1jAVvWHdO376P5vtH17Ar5lOh358cI1BGD+MP4Dg7OHmb4x9aL9WsOChQ4BtYMUSnn4jsOAzcWBGgSMuuhB/j7Pw8JEjoPpwMbBWoRAiNuDB7xQducHzf5Ui8p7AdBt+2k/SokjAZR6lomfQQxAC4VIPEHECvtPeFkJpzRuhyjDmMQpAJbHM8wSeoHFS3rrfws50oCAuQxENgATRp9OFYpsxCk//zoJ/2vCzLm1OPQJJseUOX4HN4m+ucbJj7gRAou/k4vZRXI27sL8yL56m08Guaa2vq6WQek7PcT8AKi+FDXvw1sGchFGSZL/VAbNOCv7IoFtuqy5bXyWCJt9EDTTgEpO7EadPhyv4zglf9S+Ykdu7NU4Wb6kTJD+DoUIh5eDTwO1gVn9tIqdiSxNWAR0dYU+QAGgu90Be8mohmzAonkUyNQ7ccBDxxlAAIHLA+0Olf1RiHOy2LHtNxQ6C72qsjeCHnxfe0c75PtV9FiDkv17e4w9erhrjCk/KMCOQ99/hYIg9X+IgX2FBuL9qQBqQkNERTlcfPpBFz3i+lE/8QAxAoh1DLvdgCq3wAGJAoxBVHviA73Jtf0tjRwCgr2Svz46agL7PtsDqU7OwyQDW7mJRcaELj8Ex3euAj9dvCnJ5wS0twu4XT9Fflj+576QNDrAxrvkBf7MKwAvCItNmghf/xGEL/yUtUOBsQFyNzlBmbLPA6q8p8L8ehY4wfxwiQeFs0xeuUPD2T/gNq1Wu8RFUNn7VIVaex821gR6+59/K0MCCQtDwLRqB4tJFECawoeAerTQQrp7xQHQvJ36rcDRhCjAFv2kwTNGbXzT/Nm677/nArk6s4EigEx7aDQ1QMZz+r98RrnDlP1LNLg6gcN/ufEDIrzwPfe5xUElhskCNHgMwFs99fzoyUq/0PjTTVK29rcOeyt0zj9Y9DFJJjeYhrQDM0FVCLoCLAPuwD1Cxj9yNpJ/zXqNja7wGnyziSI+9cGywJfz7f56QI3B7MCmApGE24ItwEOFQAAjQAcASb8c/gN7dgdJvV0DpvniwLG9A/Tdgei83P9SzwVJH4IMAbF2bv1jgem9RAdIfFJCFgAZvhQ/VgRtfOPEbgVzxAbJZsccAx17BIWyAWkFqL+v/cY5skgC+qm7+oCOgZNK9MdMycrBs0ncRyV5Gv4r/Ho1h/wHxANDdIQIfPcIoDUavEQBNH/4/i3EpPPuBgpBTzzLSXfAkUA5RO39FMOWeWsHsArJwqYBL0jPN8/6AHfCxE+CtcRy0LQ2VPvNKMUDXzmTSpeKpjpfipVFDwWUv/ow9QGEPzRDV0NwwXA4kcRH9Uc9sbFXul/+3MIQw9dA5ymAvLiCeIUP9wQ+iEfYPNB4jAI9whZ8pzpNeruI5Apau3/Bgf/Bud7AeHnrA/o0h/v9v2L4f0WbfUU31DSPOFd8mjm6fDXI+oThQJ191j/rxYT7NP2CPjVBin6pvraDbHvq95m1yEwIBqaANQTNQjms2f+SrKB//UDekAaALjb4DhBCZT4pAU7v/3qr9NOzY8feR1IM0MKuQq1BawEBPxhCNrZaBpf9ZUXNRGrGPsRGP4C+VK5iQ3h9BHwjgkp5L4EPtUGE0b549kTDEwFetdr09LARSLWG9wDDhewEtL8Bfta6JriFwvjGwAzz/r531oHpBMV+T7q9P5IBusKTwFmCGXmjvh3A+IJgh3G69ji+dYrLK2rO/1W/9ojGBpxJQrGptrS3DLph+D650bxTxVXBvgJV9upF1f6KbyS5G4AyiaVQrk3Dftc7nnARuK4DfHtFxCG6pYJcRcQ8z3U+yWmE7UBPMtk848DTtph9Pn0nRwxAsQlwC7o9qL8gAMN2x3pcALzDR8VWtT+6fpGBdtvK3P4NuvIATfpH/dT8bINUQU9A2znGSn35ZgJY/3JEfDqgtpH4H/U5OMU26YE/F/2EZLmYB4Kygq51+Xt/wfyfSlt+3sG/w4C2McolvdkRmYAxwhfGQL2EjLSBKRDgyivDzgsHKy9yqbymQ2gCMQOk/bT/n4EVhdM7cwStfiF+LEFAQRLNmkh/fKE0SsTI+9OI+TaguGnBsEDHeh5xGrzwAP0J3z97g1JIaz/1g44+tvcnuYW/eEIWxSHCt/maAXHF8AtBdoxFq4XBfkSBdkJO/hx3MsbJPcGNSMCU+vpFTvmzBBVG5sOCStJEHsh+rL8JI4lVtn+DCcCbP907Lwc7BCn0nrumxrQItzuiRu1CtUXAgXP0/X+UuSv9BH11QLYSnPexRo/woMegvlECWzuOOIZClLm1RIG+5D8vPb37zHIpBDX51bxcdQl3rEQNw1q8i0dpwWs/8UEByZqF2IZ70jnDEDu9w9AGf8JLjOzBl38wRnX9XUED/UzErPpXADEGtcNxuKH1ETrXOqm/WP07/CeMJDICQYa62H1MR7U4+ERPcSIFmbNTxzKDnzwVhYW/Q74YeTlIwz/A+mjA5zy9xEFBRwRH+F2DeTqHi8J8Q3dtynRy+frlia14bAfHRIu9VA3mBXe8Ib4+Oi8FV0e3eEp/XQNDwM9/5f1s0le9LUmyQgGIvwQy+va7BPP9OhPLuj3afqxFZj63Nb39hLCng/5Nl7fEP92AvgiitQzNxYVaz6g6Lwm9ShG4pwIIAGyF/Tk1u0VFsDuc+F4JS4RpRmwHHcHQ+BBK/0KWQoqy+7z5wBoFEDuCQGpzsn8G+zR4v4hO+djBx0DVAoTDWY6HCtCGe/jWd72MgtOAAHr8JzycN7L/Bcybz7D5rrXL+te/nLlIDoN6Yb7Bwce/77eOwnT0Twf30aCx8cX8wgIIfEFQyNSS1/8gMwV2rrr5eW0/s7mxwPe5evmceyP/hXsvBIp9cLfxx18E+LyHenp+P3k9gRLB4EU8j3NKHkAqzJLIEDGeQQl9hoH9twQGdEGSwtPELhAHvGvChc5D+wC3DvqjSyZE4Po5/Vj9m7v/+/jE5z1Ww7E2Eg8vOaz2Kz3Xg6S4eLzMO3ZKIQLGOFrGBTrAOZ5DF0gkxtMtUcSiP8F69AFdP/b6ctRexxXFcYWyv4E08X3eRDJ0pYf0PMAKkMDNvfpH+j718oIDkQdmv60D2z18wp89X7grTBeAaXO2vq+8LHm9bcf1w8TFODQ8zFL5bx75ooUve7yzsDA/v6vAt3ycuvN5WIQReGfKOIHpNtvIygw6+SaCun1SALl3pAAYAOAH5cVhvaS+VjREvLnB+j3L/9t4ZYnE+U7BU8tte1f81T9vtnq+k/t1OFJyMn4ethb+20fJgApJ/UdGuj7Cpbs6srpCp38dwenPBLK9dCR2IrJ0/4e3WHzhd2FJSPvw/xMy3ERE/IHF5EWAPVrFiAwdgE38WAD4zorJNr/fQpGGkDZIRFP1+LFIN6s8WPqOv1EJXcalOxJ8Nv/yterFBfiUxMxBTsOAQzq3vcibCadCGPZ9+Eh7qshNeRw9w0onBIMAV7oSeBhFFXmEife/x0McxIiuCHiQgobDW7b8BGi6ucy6vKe0hnk/ianAyAI5/scHWnyWOvHE8v5eBt8Q7JdosIYCIv/wghpAAkQ0xs5GvzdbUAP/EDqzhjU2tQVdAX96vcSXuZ4AIr7EAPiTyn+K+rRFKoUJQY58ZzebSHSHuMa1P/W/psJN/qE5qICMNxjEY4L1PiA/vrhYQbX6rDoS/3B7qPphwiCHO0aKicmEwD0+R8uARvQjsvp7TkXbemy8aX25uYd6S78pfUO+9fqbeNtIlX6Ihia9z3b7QBG10vrpfCf+M/2jAs+B2oQZfFQEpG/Bff7C0r52ysqCYgcxP0v4HgDcPwP3q4YmQrX6T3u7RDO3P0ESP5iQab6geTeF3DzwQeF6HH1EAIv6pX9i+XvCQAjLetQ5PvfvPV+7SAKt+E2MHwAC/gNCyHc6y7FwsIA0BANNBsBlf2iBU/knxOuQfUQmtwO/CIJeejy7YEDpxDVFQTcmSQd9KbvDvMtB64RUyCSBvUAmubE5kXxOv/xDIsIjNk2JUPfOgDOK1QcQPmsWalCA/EIBoUZetcCAoYCRPlD/msEEfloCm/JU+8RCLsH7fJe+xkqGujxHtUIGw43+Gb5I7yzy5QRiQdE3NgGzOTjySYcavzCCAkLmu508wkLyeU6+iL+MwAa4fTR/v8cCUkcy9tqFZLcAwWt9qW5hOYoA9ru//889fMWk9OK7eAF8iGbMCjxxAAwDL7Uc/b6+DUTX/hG+23k/8TA/of1nBWU8wUb5RFZDCzXPQmD78cJ1ACEFLoDeADnGQoHtuyP8u0heuURFRgI7w6EATjZURvv4VsGxgd9AxI5Yu5yBLfi7/0VH6cQcxgzJNL0PfErAZzyeRmA+aEBbypcq9gHcCDeESrVy+KpDyv+UxslBnv3Wv1WAK4mCysb6rbtpvWq8fX2HAB/7BfHHPBdERkAnsdsCFEAZvlD+KYFc9r56lnmUNnS4NHiKvBNPqH+QAiX7PXzfAhKDcL9QN4GxiYn9eXm47jqVemDGqzti9tH5rn7XezBEIMrRgc+5mvZafVZ8cXtAPVz76khQQTk4fjz9vhR/TsJa/69G+T4TTetBqXkfOQjIkcO/fc/Dcwx0vjK+rUKLg3qDgfyLe2bJSy6Iz3N2k/BCPzgy4jzZAawCXYHqjRC7dMHQvnIIhT6JhM/1OLEl+hK/KzWAdYvFqUdqQIf99gM3zzS40sCXAYU3QocB/8ADThFafdH5P0GqSbm/E8WyO5DDrX0FBfF3xVDVCbR9usQHu6h2Q8RRiN4CWskvyyz+tkCbSVg5+zGGgcg/Mr3WQMiKbjuMAaG1kjrfCbBD6/lmAkAxI3r2eIvA63i8vKD/IbrPQEc3W4SbPtc9nEEUfCo8BDxvAFx+Kke5/+v19gLKcnQLG0CgxfYIK7tSv3J6p72Teo4DIfpz/+/AiMcAPk48Rvu+ARMHyAdR9hLATv2ps18+2MpHdKUDT09Ohz48XPefhNYDVvf7QSh8+0q1ArF58UtIfsO+1PHlvFQ4tkRgAft9/v6I93a163StAhl9h7Avi4i0Pb+ww/0yv8cHw+5KnEPpAibDV3n8Ql3KtUTQfgnGR/6lfGa9aUjtPuBCvH0OQCDGEoUF+brHID+Iwu6CAcAVv6qBnD+mBI30mMIEAK8FUL+4dW29R3+UiQj7tkZGhEJ5MvSAS9a9Tny1wohBs/kXzBXMd30DhlI8hn6XwEhAG0d9Az2GGXmfwNP8C/42xix70f6pAAj9j/36/oZ9Tz1rCgy0/gEF/zoEgcOnAuf6+7avDcyD4Hm7vHFwO/rmBFH7EQOiuSOEprwINnSHYnzlANe6rf+dSCU5EENWxitu/UWUfCcAWH6VvFEHPg2jOVj7RoZKwzqFD/6JtiR+1QFg+Imy3oo4+VqGecB9QEzHIgLMQ9XCdgbYM8GMDcODSkS+5oFpBKK3KkJURC467kh4SX/DXkdj/jdECj10dUCO6X9JP0l/R0fCSQe7nn40OtBKanw0hR/7rLfB+vUBGg72Pfl92v8RMrkAAIW7wViGaft2PHW6tb9HewLBcj6CvUB4usXZRbO8MYYshQ47eEtlRUj+y7e7RiNFTnvb+lW++Qk7QfsILIGl8mZ7aEXL/RyJskxMeKGAWwhyyA6EKgj7bsiIPEMxud/2szHqgjM9kT2MRDU3uHv6SW1+zAqF/8WSogEA+kKBXsDr/B13kwVwfabFgELGSDL6TjkUTI6JNgAVPfg8uX2QPVx6v0n3/8Q+DAfjOOJCXHQNQRg3bDg/Qf2JcvrEvDO64LWaddyDa/t9e9VBTABbf00IZjSLhlK8VP7mjGxIgjZQyZ6D5PovRcnFb8k7Pjf7YkMTxr7Gv7dTkUc8CfsAvIjA+3jJBPsDlvdPw4W/B3PZ/Gh+tP8WdloJU3iih0d3dsShP/n1akOlxGR5CkaiCuVB0DhlzwcByQcifUPD3g5NRbbBpMHcMuv5qki2wUECz3hFgWU1XXHKfqS89LJIf2vNDgdFPRsBwnA5CDF41UCzvfj7hgBSPHhKYDW7hQvzq0JFRFt69EIFvBJ+BTmLD2LF6bxdN2K3lP6X9Mk8BsCJ/oxDHzt/hb0/9wrUeR2C4Tr8/aSHUwQYAnYC9XjZwXh28XGDeTnALYDUgGbzevVEujjIhUQhtt4x8sLsBjFCIQpLvNb3UgqfBDW1Q8I6hVADBYh1vWe2Q7J7Q6u9gEgTkEZFh79qwBm7Nf0Si8k7gz5m9wd7+QIi+tEIHZODAnUDCLaEQO5ERPXGxT5Ce7hGO8H3NAmMvcf3KIg9QtMElEY0/DD+tLKpRviC63uvfsUG5roXvHd//AkEf3U73gd+vc+C2MZqT7GAV/zlAT4+anIO+84G88A3Qu5AUXsShsUOjHqTvOaJRsHgO6xCYPT0NDdJ7MGCLhZ1jXVZAAAFJjY+wU/uETsuB/N9vP/muCCCg/rWh1v+vX+9CAaGIsL1vM3/HvniRFk6QfVe/F+D04cpdnZ66jeu+kQ3z8iCQaeJZ31Ifh589LB++/q197vZji45Mor7QGY7B0aLunoCPXx7/0g6MkAVrpu4GEGCBOe8PEDXc0eDmY0kiIzJ8H9H9ihBGP6FgNH604bd+Zd2uDoQgyRGhwC6wuSE4EWZ9vqxPrng/848HT7UBFZ9SQEwPnb9O7PEf6p9Wjhyv5R9F0Mexe047QCtOwQ9ZAAlQaOtcXmvddF3OINthdq+f/zMcow8cTOCdOm5E3wjwzK/f35pgfM/iXzwB/d7kAAjQj8C/9/FPGdBT87YOVr3n7ytQ9TC7Qpp9wHMdMldAJjFe3gVM/ZEIAFguFEGaAJA+BkGFgQ0jJ8CG/cOggVQpjt+QT2BGzw8uwHzZL31yKz7d/mTtIN09jzkRAXATXxCeDVGiEkcw4zIvXk/+P1OBnK8eiPIncPbAsR3cosaBeNC4AOGB6Q8Pbzuumq/FEfcBldGoXyigUiBlv4WhjK1WMh8vbwC8H1dgvq0LQDr9ei/QYIZN0d3VYlAvLzC1ILjR+h/LzjA+206639Yv28AjTl2Ob7JigS6NWXtnINRwtN2jYQERWGGObIpxJ0FajxEhgLFt3b8RnR5wvr5Rr+A8gIh/bpCobvGv57D5r6LAhpIwP6A/tj9vsSgd+r++gGNwah5o4DLBS4+oRIcfAr7FwLNtHmCHb6uwv37qPxINXyOuII5SadK34IyDRpB14SQyOY5v4OI/zuISMaheWwAjkAx/Zv8yr6RuaDDSAHvhGs00j/0+bd9L4QsfetCX3xYNkaCIL8mBdFI/f7cgbI9sgKkQNvIa7+Lv0M3AQVAflhAi4DNfg3F6HiJxBP42v9qezS9SkAotyH6ZPsRwCT45j4fv8c7WwJ0O7K8ADHhi4gJNYPZPi2BDgK2yXC9PTxBgU35CwjRSpvGmILWycxEq4HCyn+IHUIuSUkXCS9tvCh6wTRyRkH72bwbxKIEsIt2wssEDz0mwO/Bg8Ok8m39P3jV/9EFpEYm8JlqHL5G/WqBJYO+A+K80QAY/NnO3EnTQvvGOAJY/YE3eMLue84E6AWrv6rGsYIHBYMBKD5CDMlKwAKhPtpCnXrny7v83sFoADsGKQGCxJDADhB4O272VT7LgvX0P4gvyoP6v/1IB1GB/Qv/A3T1sHhijT3IAoUMeNG82XNVimIzFHb//yju5YA2uKU/6nHJPUM6AEYCBgh+un2sOurHME/XPOd/5L/xOMHBQfmICcbE0wlvtnH74wVwxFOEi4fDCVzAYDdZg9t1ZwqbeTFGNb1cRWU2/8DOwxk4PngyDAi013Zkxx80GTvDSY66wQw9eGz3K4TevHXz8QN7CL6CDAgcd5jCtz8lzI5Da/fISfI653+PxqA9O314QScJ4kC1erd+/wH8+Np/xg13c3YCdHZuQynDMnzAxCHzEn9dgdkERDyYAfq8i/2KvtyDebi/NjU+zgGC9tMAOAgBwWeCIfM5Nqx/v70k/ijJ3sYmhkLJrX06/0Y3BwVgANQEYcMMyDv9VnkKd/eBIQP7ygvGMcTc/uQ9IT4fyGfD/LT8gy4xd/wYwWJIEkPZzKVzI3QLxHp8TU4ptRcC/bzZPw8AxLwS9YqFKcX2uoB8OAelhy56XLUJz215fcDZvC56/EfvfEw8yP7b/zsIDzouMbIAZHrbASLE3rvZP1l6GX+N/bmH6gSCfli1i7+jiUt2hkN+xT9GLzUb//6HrbtLda+HtfSyfCu24XW6QLhvjrYXg9k/IHMdNU8AvH2T8QiET33RPakE+TzjBAWOAHj3Ath6CoKkPco4pYY0g4hCvoDhf7VLATw5gmZBCEDReVc5fPTBAytMHgH//zw7wsOae2iBM3YAPXEG0UoN9xG5mna7e/tE/IGWfDtJTvw+xPc9gYRtvs08tMP2PAIDCfkSwPX9SQQjvUKEJnJ4g/qAqIRSuA0AbUNXvRq6qkN/ypvEdoMWgggC+HtGg1YBU7v7ghsA87uERvuBKsH5Q+q2ujkIu2mNLYYut6XRa/bYPuZFnsimeThBezoDRuHCU0WChcj7SQCij2UALEOtQriGEcuVDIU/WErqSWE8/UMPeyRIUUNWgCfAVLuEC2rL+cclQvFCTU7guhU8w/orhy55yYEDuBiGmQM+RunBhALEgjYw5AF0OURHjAqO+o2EVv/tgOk+/4AvO0aCB35tPMt2CrBRSh7/6v4P/5fK3kEYfjW5enavBXTyo/gviSaDGkGeREWCEQH2QQw3iUalgds8M37APGc2McPIBpb6rlHzA9LHYUCo/+qC5EFpQV/1cv3+sQV4ybjIgGUB9b9HCt6/u7bgfe58tfgiCSS4bYC7+VvIsvv1ev+yT4sptuFDQYyDCf+9lMB0Q/G5VcYS9ByGqjjfhyn71EQaehw73cXgwvD/vT9PS7c9yAcVjHfHmD3dNOrQ/0gl+so/EAScv/g+SoT/AQ1BSkyXCAkBMwK2eUbOW8OawkxJTYnDBr38v3I8AOW1X30BADI+3T3WfQx9rocawrCGAEG/f0G+nbxCwQ0C+vavgTW48D6+t4KFhgeOQp5CyUFBAMUzOgVWupD/EXZIc+kF1wOZgS7D4w7cSWBCmwB7OR9AEolcgEb5I3muyiEBzsEs9oI97kTjhn1FJXDyPdBJJPS9v/MHVvmKxhW50LUFQ1esawiwBqwAcTodfBS50rnXvXN40D2MRO8GE8D6OAK4HHLeRos6lkIyQtE5WMqDe7LCOfxPu0x5fIWntgk0i82gv7k8+fWARgi4BgbcwEgD4XYoPfk1L0CIPcq5ljQBg3L/2veeb5w5C/3vNxDICQHqcd5+rEpeCbX67P1zuKF/kD49xl0BQAgfQuGC+v7DL20yFoDfRb0CEA9/fVpBUun4ONdIgsVJOON4hwEFQ4g3+ULGvYf7YH6yQrkLboT+SNkCWT+TQV9MzzJjuhWOJIFANB67rvl6hE1GJ4bHge/HQsy0f+x0BgRR/MqJFXzhw7pAQwS/hAd/Yr/8OrG8tD8RQDi18YYgusLw9XbGf4j9AvhQt32DLwodexJBRQeytxa6SX4y/wc6mwGyyOk9STiQBst2wIQegxqyyIQ0/7WCg00YRrZ+ucNlwphOxwNzfFtH5Ye+eBf2evtOOmbCV7ye/q12NDkviK6BbP+/gtgQuwQyOXv7PH9jOEuKyklKefa+nv9fQum9YQA2yBEPa4GHRVZIp7lz8WX0OUmICvt1Vvsntc2PCgbJiAtDxEPYRkQ/tvn8QaKMhLzaeKs8PIzicyi/NvmSgBWKVUdTw1d6gcqJe7ADvfvI8MM4+Hk8Prz8ggXVhUxLQHNgt89Fe8BsfyfFenzWgsBDwL58+BF5tcXWjLSFCz+4vfkEOLelAtY4TIKOh1tAGDomA2U/9n52yco9s3O+SfmxR/3ifNG9j7Xiu035pfqUQdg7GgKOAplFNTzUCV2/HIJEQtNGYQSFv7MEH8JjcvK3rvxtgd+B13kWMuODDchhbt8Fl36ogkd7Dz+RdRh3NkVkxlQU+Hv/OJE36YOX/MH05YPlQ6x/dD6dP+6/iP5RgGj7j4J3u3Z6ITB6N8M/RnmKuzRCl73FBuCyTL8M7p8F8T9fuGsIRIj1+Nv6+4btPpPDDsTJvcoLRQ6nPgzCufYce504MIAK+UsAFcck/WFCw7jwRO8/VLwV9BmMknzEvYHKgMD1dhX5QERWyM64h7Z2g/397TWVfMYw3DjGOp2FZkBpCCACTvh9hmS53ft3OFrACDqOP4Fztf98PnRDQITUvoYHvgI6RKoQoLlagcN9hIQiBI97ODbEftU3asPPg0c2trR0gtT7TjkvzUnA3YHAABtFz35aATDBHIzNiEJNyfsLxH9+M7RQg/oFBvSp/rwIEjwHuy8B1Mk5RHJHTMLTQOhCk3uYAhv85vxNex5/iTbueUsJn31Efk9+LrtPywa6QP+SROWJY0CcgJfJN8iaBY++7AJnKtoDHUm3vfkA+katOluDsopmgtI6irwx+WgIzjJNho25hEyIB0A8cMDQgnu8VL/dPaJGwM0Uyh06Kz/Q/8zBOYHeSPH3yDy3x5hC4H0iRqW8i4Rl/7HLgLbM+dJHK7xer3rDlbg9CR23BnTMQunG3QTUBCp4q0EewZeDWz9DBU434j/8NCe/2YpsOdX4j70sfbIBG7SCxgj9+vd7BFi/mO6zBlN6voI6NlW96bqcTQYA836vw1d9sgF7RP7zYAMRg+dDV/9dP4M+n75MRUs5VpDqRWw9rEh+UVr93AUth67AgL7jwTmBTzvFvO4CngCMgqe2YAaVw00Csz2SPgL9mr0EAQ0BCHsF+M+BS33nQfO8jwmXfWjDVIWqO8eC1n2bN9cFcz/ew+7+HMJPfGWFpEjpuXHB+U84O58FM8JbATy+vAcDf48FJPb+B+HDfgsJzCpC/nuyvsw8LMO0fj+FIsYZRxsFQUMjuiZ4pwi/9oc6GkEie6d2L7mOfX5Ar/mh886FD071OWU9a0Lwh6a6aAG+y3MAmELZzJBBGHyEN3KOq8m2Pvt63/6P/7S9E3z5hicLjvbb9j2BUwOnfEv+p4Z1Ox/zN4NtOwwMi7lu842H2reFdrwBUUuRvm3LgbtMRRt5Ljug+UTBb/6w+dLCasJhdLIDLzwnueOBUkZGRs+E/LZYvULACbidyAeF5/Fmwmp6KftWfqFDAIpctUPDvf7+Ba2OcwJIrUv7Ga7YPV/+zLjnNGf/pnZOwnkxgn0zyOd0EXpuMuC+Be7DhN/AV/hWQvGGTbcfAWMNc0UN881x0wEajC4IX35VRh7AcUD/eDAEDTgy/CMDwwVLDEiFVPYbAG01BwmpzEnHFUJnOslARz8kA5EDGgrmb4H6Jzp/+nx+OclrQuO9t3LF/2mE28iufMf8FgW89/tw1fq5QjZCmQFkf2dC3bx8O5r+J4K+QmpASb+nhRY8CjrQNewF6vl6hkU5LsEZwJXDgkPQxjDEJTuSwAR/B8JXQ0nCyMI0QzLHWcagutG1woqpSOZAusCjs8M9SIy8MeF4NH8AgN67wgIIQ6m9MghexrB+YIP7Q563EQCM+x/9RDqNiTiALb51h4s8xQnDL/PFvnwqvkmBGLm2+pe3FwrKs1wKZgD9wfN7aImHw73/cC1AO5w+1eUjA8qEYCq0ik+Ej/2/vBF4JHAmxtXBnJFagFVBI3/cNNE7Kfm+Tmd4BvE0B0WwCYI1hho0goOBel2IrHs5gJ5DW3tIgiP+TkRtu1OBRDiAEY2Ahn93uwQ+f4TgQ5AzaTxAvPx9mMA7Nvg8c/9HA/lzyYo9hofIaEBDRqP/igXydP7xUQeEvHLCn/jtxKm/g3rbAfb59wLKQB8/3j15fcxA+8kRCHX93fou9ctALjk4+Jk0/3upAQW5XPgahYXFAX0qe1N2ZAO/DI34YkWOwas7J78N/NvFVv1uvhP5dkdbMju9yfbvQVSCDjpuQk3C88JvxW+IdMhuvvYI8IbFzE0G43vJQsB+fPrSw+KDxfpIiPcK6szMOOlEoDsrOQB6jHwlQdq80vlgAwlALDkTtV1B6ARZOl6AzgesPedFWAO2f2CGX4atvTSGRXszwQUI5f3xjq/DK4ExhRCOo3TovLoHWMd5PdhDnfr78+zCBAUVAar6+ElSfuX3IXgO/ydMjba0giw9BT3kynJDzRKNvl46es5XQCN2jkSMfRO5YTeABgtCd/QFQKH1zL9dwQ7Cu0IowS7rp0bG/U/CXv8e+g5G/nuUwTm3A8HUx815CIsr9tE4B4hP++f5pAuXd7MGSTzpRUf/pQNdfbk884B69oP2lg+ofdwA3ntrNsaJC3gcfes3u3IlNLr9MUGByMM/78iuxI1ASLwMv1z23/7Sg54/t7mDAgS2IYa3gBD71ADMgGMHoz0fxut7g7QfvYWBz0EoeVMAjsIaPxR+4rZbATC/E4419t99wQPGwupyU4HGRbyCLcFHOW8Gajx4efh+XDZlgdx1HINPvHy98XjhhBrF98HG+pv/KL9quSY8b0D9vlu+0sF1fcA3XkB5eR478vugwYACLX7vO1zLUUW7xaqHrHzl+lnDgH22dXZ9NQPlyHv+S0bI/HHA3D8EP5KAsw+7/1N9jAK8O6KEB4QQOgL+Q4MqBolA00O6xO697YJIfQC/SPxjhC7BkI3JAXg8YwBm94YBfMl1PRqCnPTVxiS6Or8LgaG/U7ddAdBQyg8kR8nSW8f/AH/6ZgW9AWxFVj8/y4GE1n/vv/SB3wO4BQ2MK8osugrEO4ID/wq/RLZwA0j4+QYMzgBKTMMJuxmAj3iwPa1/CPc3esa/HEIjO0+y6ARvfKl0k4Hh+pHE4AAGACwCHIWkbQ5C6Yh/CsBBNHglhB40YMwri8tDWHOsjuIHyvVZ9lL7tcOLOqYGsktEBGWC9fm0vEuEEHzCwgr6UDa/+z6+sX7zw9b2ykJY+fSJ3D7t+5PBBAiyi+T+usG9OI/CcItr/i4Csr5uM5x6nIIjAgpoIP5VuW2A30Qiv2w+ljqEuzdHD3wJxcD/EDsLACkH9rr6T8B4hTjWi3pK984Qg60HS/pai5D0C+pzflN5VkD6gsNGPtDwR+h9sYWAwKyNoL/ku6iAQwIDPc1vwjvWO9Zz50ILfOD/D31P+6O+uoawuk0DofmMzGh+zocWQHE9vsQQOYzJAbsueNGDtgRTCpzBdPJgRe4B14aOwKuIG0KVeq+GwjitQqx+ALvctvKCUvddOmOx9A8zhRS5fUc7tAE2Usbye0eDe/8QACE/0UINT118foCDO59++r7JPzY7oL1EQUFHQUXDh0tAT7ezTxW3wf+RSwsJo7bMQahTg7Xlx4DBML8jA3x49bbY9QR0lgaDShQB74prg2KDVbMwvK1H9sZC/iOMMb61d/2MBkB9ASnJjsDFC7eIv008fJBBVjQIAIPMAgjJviLFK4hpt2k75j9GNKGBHTZIvoGABrKgv2kF4T8lRsjHPH50u5g+BUIlPpVDTQQVhBjUKrjbx9IVx/vJiMW+dsbnu7o/yYd6/ea480lEOJQ55ECQQow+lXCwRhICbrztPBM9dXFkACTMwDzDMBa/qoBwBVK6KbGMxHC7WUUzQKNDv0SgP4sGCPaFeQdCHTRbPlt/TQTiPui8SsO7hnfBq4ZqCFp2zQMQwor8eLzjSn90rkpDuOSHu0xKBA39Vjyeuyx6GgizqxavkMP9+0fBgMHFwa0OH0PWOT59+LoAxQoGHMK+xRyyVr74CX+8n85FPek+EcZSRCu6c7Vo/+8B7fh1wVt+UXxVez1FKH2AfNGrVXkiO7BIpsbT/CjO9jqBhgt7qoKYyiFzSPoHhRj6DwC6PTD0xBJY9bH8PoFMwOh2ngGEvraAiwCV/4X32T9cAmJIePcwtbJ+R8vGRxqCFfezPxR/EPtKMSp54kzQdwXDPYQr/9qGknpiShP5jT8nhkDFtXjXvpsHFE2yhLFETsHPeotyHHMR92r4AwP4gqA+Gjjugo/CmTyiN1u3GgBQibMCfwB5fCIx5L2wPfMNb8O8wLR8ZEL/xdHBVf5aKt9JeoZXeJYJsEKLww02Ez/g/MuGiUV/6EgN7fcdD/MwYtJUkFAFOOzqwGnGs7oBOCKGDLvRPKeyZkbKN9K39PwbzUa8gb3OlJuobb67gcOWnLfezigsTf6UZFoOPry4/avNF5Jw9/HovTzoNLo0/9/uomcy2o0oEIH2PJVujs2+Qe6gEtgPBotaTyKQZM8JhFFvA7NlbyOpzC9nVfJPHPibLpbDY67kEvcu21HCT0a5bY8nCklPMgA2jzo2Ou7pRWAPGcmPDyJpGw8ucK6u4yPpTqdBke8odIZO1WgDLzj/I27QaLavLC7iT3iMa68nuq0Oi/+iDys7707G8XMPDkOYTxRQk89rxIKvCDnmDxyp9K8xbS/PEqKnTwT6A48T0yXPJZiazu2fKc8yanfO9+7tbvCHqU8w8QUPaCPyrxiy2y85a2evEfCDz1WUqy8OI3vO4QJ3rsiRZU8FFQQPbO+xroRt7o8KsnGvPLMwzwiJ7S8N5FvvDDt6jqWHsk7vAKdvF6MQL1k4m47P422OwSjsrzqxZ88qR0TvPHfrLy88pK9kgaJOx0ErLuVlf2863+yPK72ZT0vs3s8RGxRPGE527prqAu8hYomvbOcgrvknUK98fCzPBuF1L3qii484XjDOxm/VbqprPe8ZFZtPW6d5TzWfP489GhFPSuPHL3uBsS7xxjGOowj7zoGnMw8LHf/PCapnTxkhEe9SlE9vcdOoL29F4s8gM+PPJDSH73xe4I8LFDjuxKeHTwBknm7C5PaPJbePr0whC08pPqsO+kxRDyS0Z86iEx9u7G+sry/Jp28kL7vOnsvGT0pb6w7TAahvTigszxFu268B0rmO1abqbwjNs68lGOIvL1YtTx9kt47fWWRuWB4k7xV2IG8jroLPQid5zyG30K8LeFLPN8Nj7sKHRk9bhgBvRa7Eb3uPfW8lnfXPP7m57zo8wK9jDohPfXPVjyU/c+8BXaSPNvtpbz66Sq8novwPGSwCjy4QCw8sUDCO8bZUj14Ap+8iSTtPA//Ar0r7eW7fNpZvR5ST7kOEB067lgkPbI5sTxNYyC9CGxsPMvR4jwBfKG8zg6Cu7v3CD3+oos8e9nrvLgnsLudCI88Wjjpu0B5Ubyn9IM84nkZPFyel7tEMWe8C4cSPCYeODw9cFC8fcC5O2zBlrwqpt47Y0D3O37/ST3lO1A8Wgr3PKKezzzr6+O85vMBvY+UKD3M0su7Ayf1OxcI6DzwWAA9RDFPvJAYIT1fwpc8KklBPYUOtbwB7s28KGTrPKUN7bxSp968caeRPLeqEj3vRWc82AF8PI4ERr37Fl699n3YOzlEFT0//Qy9n3FZuZ3wN737i/K7FoYovcFFqTz9H9m8y0ifPCmbb73cJSE8hzYkPIH9pjzeje88w4ExvMUVtjzi2jU9tuNJPZm0jDw4+dk8RympPF/g2Lw=";
const VN9_MULTI_B64 = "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";
const VN9_POL_B64 = "pgKIOF3mlxEKNa5IMwW1+eAHpQMcBG0xEOcJ82DuZ8YsDD0H9tjd30EUVBzy5s3vthSgFXYEl/TV/+sE2AVCwWb60RQF89MAhOg9BB0G/+ds8rX7RSAE9Xf4gfHJ2/TKoitmC+EprPQOB5v4zTjJ63HmSu3YMu0eBCrE/ZTX1exBHGzqyTAVyOoW4vIu9tvYiQ8sBpMc5PBN90XfDw/b+C4a6PlrFM/mF/L08xgX9Qf09JMIM9Ez95/D2Sc55Nb9aO0LB4/69yNLAhQFZNbty0sAHszHLQcj43j22qM2Ak0L+3kmEBPLIAr84/ifCnb09gQRApPcJxXC9q72wRGa9kXgigXz8/byohNPIkwzqxnw6rD/2wTM/j3/leWx90sKTvPvGDk51SzO5xYNnO+NJen4s+aqBKwSTAp/JSwCWwko+cIG589SAdzYHvl543DxFh4p8iLpBAGR9uAEl+2w0wI3AwGd8BX8kwze/obwve9n94/tdQLs6fziDQR6OdYIadmlFY4S1Diq32gbPzoU/y0KIQ9cF6b0Q/U81i8SJvQ05OkHNvkbAZMEIBMH/hIfgwqGG3UQzTJsBX33iPWwhdToygaL6nMFrgSxLe4XJgIbHkYL6OgI7c0GFu/ODdoiaPNV+97mXcSS9ZTskc4R1HwJZRRW2lnrUwzwIQL4M+Ys6w8AK+fV3Kgr7dom5Tfd+AjWBHXcsf155ETw3RNLNIn+rgzlPb4D7doz7Iru0xQfBnMarheYAP793rSjIx4KLhBbHjoIrRbp8i78xgOWBwvmrQ9BETLr+AY7DK2n0OxJ9Qv7DP+HE60B1AD05MjWJOYa7FwApRXwJTI+lRFaFYcD//Wz4NAIdOEc/2LcXtuX4KcGBhZbFRAcDwf/DAnh5ABz9W/9WvOeBtg9ywve8sIl+B2s6Dr0XwVKBxoG/xXhBCkE9wLCFYT3uw5SBiGSXqS5/TX5TxV4CekP6Ryt+S31xgHZC34IVO77GQjiRQrOFtHp+wCRDdj87BThCe3JGx6F8SbpUeQrEZv3JTV7++Tt1SNp+KkGEduzFT3KCOZs4n4SXAWBNdj41OK0DnUdBe7Q63XZ7Qbe8s0c8iRU9xwk9PmM0P3+Vgw8DqEWXAsoAsUKS6+d6KbYKBsDGw0U0f2KD7b3zfsoBVbgOgjRF/kXribH+DvJKzpp+n0d1AwlAZoBfvZrC34I/RuM/V0aQdH+9AvnEfBk/KMCAvnsBuznNwELDLERdvQg60LHqvuaz3EynhqjYY/ur0amIg/7XRCgC//129dG2LX9NfCF7Tr66QXW+/L93BlzCQX/AfKQ7AXmChdgIhpXZ/vHJ+kbcs0R1lcavwBx5j/PIgqyNvDt5ymYGTsdlwJS/XTz6fx1yWn5kxsp5ZEMBfaj5YhEMwyR7m31uNtC/MzmM/6yQRoMKtIjG/cFeB7r2EX9xgR4DxoFZSPxEUr5vvrvHV0tnQgEGG0Jmi2Z9V8OQwumGmzPhgK5GLIQvSzbFmoy4hiL6TkEURVtHG3xUhFqAPrzJdE2/gYbkejwFvv0OenGB7wOBvaxApj80/MO+NoI+uUf9WgQ1whx630YrfMNJv8lfQAHAfXUWuzhBugETgR7+90pQibYJ5YLuNEbCvcILwNQ4p7nQdlrBt7TxO8t5o3f9PxT3UHj7NytKt8D4OIO2Evj5gdc9nfMTxzLGuIzVTX7/yn0wwbvAAfq4vR4+NUqhAnF0Loj7hlnDpsBvfZP+xL1LStRBiD1bdY79rT+FwOJCU4fWjFn9yoOMQH+5mv/5QF0H3j3yAAd64AusgCuAEz8EhzxA7v3sP0j+o0IpP6uulHL/vyv1DvzPBQFFZMDRwH1H7o2zUq3APwvfP/13kreHvUJ7/e/gh3gxV3IP+YlCJf1M/xC7efL+cmL4Jr0QxEVFDPqpSKCD1wCVA34CSgZhCKQ/mYHrPxW4sLSjOLp9moP9vG3qLrbCAgv48IQu/WvCPz2+BX405sH/RAn9/9/fQSdF+4Q9PdjDPz/cxfz/y8ot/8N5p3RWeqF+l0d9u9oCS754wE7JNLxvPVI7guhTNOi/14iRPUe/OH0dgPsADb23uxHGQj56SPiGVbt0uguBskdKOeqJZgOx+xWAljiD+p4Gr/NHdduAq8XtBwsD1wXOeKQ6p7jk94yM7f5lhauAhbwGffvz8rdx/3m5Arx+uPN6AgE/xJIAHv2fgyeCHjReBdjNRPbnfU3BYnvYOi75Gj33AX5+TkpHeFX63oojNLoJdrXK+ofAlUSWgF5Eu8trftDIw4FXQFRJuAP4QPNCWL7eqZp94IZwvguFvf82vJ/+gEGChlbCK8U0QPRA9APGurB+PDvYP0TCO8Qrx7cG5/+VhTe3wT0Dc2EH64WjPX7ukY4j8Jl2D4kpSnE6DdPgs5GWKGwW8k+ZIvLv4xWVfMwzXVOPMkoAYC3vYAvaMnTzgjchEhd2Co0fhy+G0U9n1Ev9KCYwr1JA1i+cBnGO9Xchr56M5k+XYllvbWtx77bBYg+GacHP54bFz7U9z4/2oECP0ng4D7aIca+UFvIvrpBsL7GT84+gnnbPrwgrT1ZCXS+aB2nPhvXMDwXdw++X+U4PiHEFb+4nkM++LtAPikAtT3uvi0+/oqhPsc5lb0PvJE+tvrkPw==";

const VN9_BUNDLE = (function() {
  const d = vn9UnpackInt16(VN9_DUEL_B64, [VN9_DUEL_H1*VN9_DUEL_IN, VN9_DUEL_H2*VN9_DUEL_H1, VN9_DUEL_H3*VN9_DUEL_H2, VN9_DUEL_H3], [VN9_DUEL_H1, VN9_DUEL_H2, VN9_DUEL_H3, 1]);
  const m = vn9UnpackInt16(VN9_MULTI_B64, [VN9_MULTI_H1*VN9_MULTI_IN, VN9_MULTI_H2*VN9_MULTI_H1, VN9_MULTI_H3*VN9_MULTI_H2, VN9_MULTI_OUT*VN9_MULTI_H3], [VN9_MULTI_H1, VN9_MULTI_H2, VN9_MULTI_H3, VN9_MULTI_OUT]);
  let policy = null;
  if (VN9_POL_B64) {
    const p = vn9UnpackInt16(VN9_POL_B64, [VN9_POL_H1*VN9_POL_IN, VN9_POL_H1], [VN9_POL_H1, 1]);
    policy = { W1: p.weights[0], W2: p.weights[1], b1: p.biases[0], b2: p.biases[1] };
  }
  return {
    duel: { W1: d.weights[0], W2: d.weights[1], W3: d.weights[2], W4: d.weights[3], b1: d.biases[0], b2: d.biases[1], b3: d.biases[2], b4: d.biases[3] },
    multi: { W1: m.weights[0], W2: m.weights[1], W3: m.weights[2], W4: m.weights[3], b1: m.biases[0], b2: m.biases[1], b3: m.biases[2], b4: m.biases[3] },
    policy
  };
})();

const VN9_DIST_COST_FLAT = new Uint8Array(CELL_COUNT * CELL_COUNT);
VN9_DIST_COST_FLAT.fill(255);
(function() {
  for (let s = 0; s < CELL_COUNT; s++) {
    if (cellType(s % C, (s / C) | 0) === 'water') continue;
    const base = s * CELL_COUNT;
    VN9_DIST_COST_FLAT[base + s] = 0;
    const buckets = Array.from({ length: 64 }, () => []);
    buckets[0].push(s);
    for (let d = 0; d < 64; d++) {
      const list = buckets[d];
      for (let i = 0; i < list.length; i++) {
        const u = list[i];
        if (VN9_DIST_COST_FLAT[base + u] < d) continue;
        const adj = ADJ_NORMAL[u];
        for (let j = 0; j < adj.length; j++) {
          const nd = d + adj[j].cost, v = adj[j].to;
          if (nd < VN9_DIST_COST_FLAT[base + v] && nd < 64) { VN9_DIST_COST_FLAT[base + v] = nd; buckets[nd].push(v); }
        }
      }
    }
  }
})();

const VN9_RES_SW = new Float32Array([0.90, 0.92, 1.35, 1.25, 1.85]);
const vnReachBuf = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const vnCells = new Int16Array(4), vnPosX = new Int8Array(4), vnPosY = new Int8Array(4), vnHearts = new Int8Array(4);
const vnWMask = new Uint8Array(4), vnCraftMask2 = new Uint8Array(4), vnCraftMask1 = new Uint8Array(4), vnDistCenter = new Int8Array(4);
const vnRopes = new Uint8Array(4), vnHasShoe = new Uint8Array(4), vnAlreadyMoved = new Uint8Array(4), vnNextCenterDist = new Float32Array(4);
const vnVillageRolls = new Uint8Array(4), vnResArr = new Int8Array(20), vnSumResAll = new Int16Array(5);
const vnCrownBestGain = new Float32Array(4), vnCrownBestK = new Int8Array(4), vnCrownExpLoss = new Float32Array(4), vnCrownLossIfLose = new Float32Array(4), vnCrownNetSwing = new Float32Array(4);
const vnPairDmgSum = new Float32Array(16), vnPairKillRolls = new Uint8Array(16), vnPairCraftExtraDmg = new Float32Array(16), vnPairCombKillRolls = new Uint8Array(16);
const vnOutDmgSum = new Float32Array(4), vnOutKillRolls = new Uint8Array(4), vnOutCraftKillRolls = new Uint8Array(4);
const vnDistEq = new Float32Array(4 * 13), vnDistGt = new Float32Array(4 * 13), vnCrownProb = new Float32Array(4);
const vnSharedPF = new Float32Array(4 * VN9_PLAYER_DIM), vnSharedDmgPot = new Float32Array(4), vnSharedWLen = new Uint8Array(4), vnSharedShoe = new Uint8Array(4), vnSharedRope = new Uint8Array(4), vnSharedSumRes = new Uint8Array(4);
const vnMultiFeats = new Float32Array(VN9_MULTI_IN), vnDuelFeats = new Float32Array(VN9_DUEL_IN), vnSlots = new Int8Array(4);
const vnMultiH1 = new Float32Array(VN9_MULTI_H1), vnMultiH2 = new Float32Array(VN9_MULTI_H2), vnMultiH3 = new Float32Array(VN9_MULTI_H3), vnMultiLogits = new Float32Array(VN9_MULTI_OUT);
const vnDuelH1 = new Float32Array(VN9_DUEL_H1), vnDuelH2 = new Float32Array(VN9_DUEL_H2), vnDuelH3 = new Float32Array(VN9_DUEL_H3);
const vnSlotProbs = new Float32Array(4), vnOutProbs = new Float32Array(4), vnPolH1 = new Float32Array(VN9_POL_H1);

function vn9CanHitBit(fc, tc, rid) {
  return (ATTACKERS_MASK[(rid * CELL_COUNT + tc) * MASK_WORDS + (fc >>> 5)] & (1 << (fc & 31))) !== 0;
}

function vn9ExtractFeatures(sim, outFeats, outSlots) {
  const cur = sim.current & 3;
  let aliveCount = 0;
  for (let k = 0; k < 4; k++) { const idx = (cur + k) & 3; if (sim.players[idx].alive) outSlots[aliveCount++] = idx; }
  let deadPos = aliveCount;
  for (let k = 0; k < 4; k++) { const idx = (cur + k) & 3; if (!sim.players[idx].alive) outSlots[deadPos++] = idx; }
  if (aliveCount <= 1) return aliveCount;

  let totalResAll = 0, minCenterDist = 99, doneCount = 0, remInThisRound = 0;
  vnSumResAll.fill(0);
  for (let s = 0; s < aliveCount; s++) {
    const pIdx = outSlots[s], p = sim.players[pIdx];
    const px = p.pos[0], py = p.pos[1], cell = py * C + px;
    vnPosX[s] = px; vnPosY[s] = py; vnCells[s] = cell; vnHearts[s] = p.heart;
    const dc = CENTER_DIST[cell]; vnDistCenter[s] = dc; if (dc < minCenterDist) minCenterDist = dc;
    const moved = pIdx < cur ? 1 : 0; vnAlreadyMoved[s] = moved;
    if (moved) doneCount++; else remInThisRound++;
    const rSq = p.res.squirrel, rWd = p.res.wood, rIr = p.res.iron, rPw = p.res.powder, rCr = p.res.crystal;
    const ro = s * 5;
    vnResArr[ro] = rSq; vnResArr[ro+1] = rWd; vnResArr[ro+2] = rIr; vnResArr[ro+3] = rPw; vnResArr[ro+4] = rCr;
    vnSumResAll[0] += rSq; vnSumResAll[1] += rWd; vnSumResAll[2] += rIr; vnSumResAll[3] += rPw; vnSumResAll[4] += rCr;
    const sRes = rSq + rWd + rIr + rPw + rCr; vnSharedSumRes[s] = sRes; totalResAll += sRes;
    let shoeCnt = 0, ropeCnt = 0;
    for (let i = 0; i < p.tools.length; i++) { if (p.tools[i] === '靴') shoeCnt++; else if (p.tools[i] === 'ロープ') ropeCnt++; }
    const rc = ropeCnt > 2 ? 2 : ropeCnt;
    vnRopes[s] = rc; vnHasShoe[s] = shoeCnt > 0 ? 1 : 0; vnSharedShoe[s] = shoeCnt; vnSharedRope[s] = ropeCnt;
    vnNextCenterDist[s] = shoeCnt > 0 ? (AVG_NEXT_CENTER_DIST_NO_SHOE[cell*3+rc]*0.5 + AVG_NEXT_CENTER_DIST_SHOE[cell*3+rc]*0.5) : AVG_NEXT_CENTER_DIST_NO_SHOE[cell*3+rc];
    fillReachMasks(vnReachBuf[s], cell, ropeCnt, shoeCnt > 0);
    let wm = 0;
    for (let i = 0; i < p.weapons.length; i++) {
      const w = p.weapons[i];
      if (w === '剣') wm |= 1; else if (w === '棍棒' || w === 'ハンマー') wm |= 2; else if (w === '弓矢') wm |= 4;
      else if (w === '魔法の杖') wm |= 8; else if (w === '銃砲') wm |= 16; else if (w === '爆弾') wm |= 32;
    }
    vnWMask[s] = wm;
    let cm2 = 0, cm1 = 0;
    if (rIr >= 1 && rWd >= 1 && rSq >= 1) cm2 |= 1;
    if (rCr >= 2 && rIr >= 1) cm2 |= 8;
    if (rCr >= 1 && rPw >= 1 && rIr >= 1) cm2 |= 16;
    if (rWd >= 1 || rIr >= 2) cm1 |= 2;
    if (rWd >= 1 && rSq >= 1) cm1 |= 4;
    if (rPw >= 2 && rWd >= 1) cm1 |= 32;
    vnCraftMask2[s] = cm2; vnCraftMask1[s] = cm1;
  }
  let crownLeaderCount = 0;
  for (let s = 0; s < aliveCount; s++) if (vnDistCenter[s] === minCenterDist) crownLeaderCount++;
  const crownRem = (5 - (sim.round % 5)) % 5;
  const pliesToCrown = crownRem * aliveCount + remInThisRound;
  let maxCrownPool = vnSumResAll[0];
  for (let k = 1; k < 5; k++) if (vnSumResAll[k] > maxCrownPool) maxCrownPool = vnSumResAll[k];

  if (crownRem === 0) {
    vnDistEq.fill(0);
    for (let s = 0; s < aliveCount; s++) {
      const off = s * 13;
      if (vnAlreadyMoved[s]) { vnDistEq[off + (vnDistCenter[s] <= 12 ? vnDistCenter[s] : 12)] = 1.0; }
      else {
        const base = (vnCells[s] * 3 + vnRopes[s]) * 10, sh = vnHasShoe[s];
        for (let r = 1; r <= 6; r++) {
          let dNo = MIN_CENTER_DIST_STOP[base + r];
          if (dNo > 12) dNo = vnDistCenter[s] <= 12 ? vnDistCenter[s] : 12;
          if (!sh) vnDistEq[off + dNo] += 1.0 / 6.0;
          else { let dSh = MIN_CENTER_DIST_STOP[base + r + 3]; if (dSh > dNo) dSh = dNo; vnDistEq[off + dNo] += 0.5 / 6.0; vnDistEq[off + dSh] += 0.5 / 6.0; }
        }
      }
      let gt = 0; for (let d = 12; d >= 0; d--) { vnDistGt[off + d] = gt; gt += vnDistEq[off + d]; }
    }
    for (let s = 0; s < aliveCount; s++) {
      let winP = 0; const sOff = s * 13;
      for (let d = 0; d <= 12; d++) {
        const pMe = vnDistEq[sOff + d]; if (pMe <= 1e-7) continue;
        let dp0 = 1.0, dp1 = 0, dp2 = 0, dp3 = 0;
        for (let e = 0; e < aliveCount; e++) {
          if (e === s) continue;
          const eOff = e * 13, pBeat = vnDistGt[eOff + d], pTie = vnDistEq[eOff + d];
          const nd0 = dp0*pBeat, nd1 = dp1*pBeat + dp0*pTie, nd2 = dp2*pBeat + dp1*pTie, nd3 = dp3*pBeat + dp2*pTie;
          dp0 = nd0; dp1 = nd1; dp2 = nd2; dp3 = nd3;
        }
        winP += pMe * (dp0 + dp1 * 0.5 + dp2 * (1.0 / 3.0) + dp3 * 0.25);
      }
      vnCrownProb[s] = winP;
    }
  } else {
    let maxNeg = -1e9;
    for (let s = 0; s < aliveCount; s++) { const v = -(vnNextCenterDist[s] - (vnAlreadyMoved[s] ? 0.0 : 0.75)) * (crownRem === 1 ? 0.72 : 0.35); vnCrownProb[s] = v; if (v > maxNeg) maxNeg = v; }
    let eSum = 0; for (let s = 0; s < aliveCount; s++) { const e = Math.exp(vnCrownProb[s] - maxNeg); vnCrownProb[s] = e; eSum += e; }
    const inv = eSum > 0 ? 1.0 / eSum : 1.0 / aliveCount; for (let s = 0; s < aliveCount; s++) vnCrownProb[s] *= inv;
  }

  for (let s = 0; s < aliveCount; s++) {
    const ro = s * 5; let bestGain = 0, bestK = 0;
    for (let k = 0; k < 5; k++) {
      const myAmt = vnResArr[ro + k], otherSum = vnSumResAll[k] - myAmt; if (otherSum <= 0) continue;
      const take = (8 - myAmt) < otherSum ? (8 - myAmt) : otherSum;
      const val = (take * 1.1 + otherSum * 0.55) * VN9_RES_SW[k];
      if (val > bestGain) { bestGain = val; bestK = k; }
    }
    vnCrownBestGain[s] = bestGain; vnCrownBestK[s] = bestK;
  }
  for (let s = 0; s < aliveCount; s++) {
    const ro = s * 5; let expLoss = 0;
    for (let e = 0; e < aliveCount; e++) { if (e === s || vnCrownBestGain[e] <= 0) continue; const k = vnCrownBestK[e]; expLoss += vnCrownProb[e] * vnResArr[ro + k] * VN9_RES_SW[k]; }
    const loseProb = 1.0 - vnCrownProb[s];
    vnCrownExpLoss[s] = expLoss; vnCrownLossIfLose[s] = loseProb > 1e-4 ? (expLoss / loseProb) : 0;
    vnCrownNetSwing[s] = vnCrownProb[s] * vnCrownBestGain[s] - expLoss;
  }

  vnPairDmgSum.fill(0); vnPairKillRolls.fill(0); vnPairCraftExtraDmg.fill(0); vnPairCombKillRolls.fill(0);
  vnOutDmgSum.fill(0); vnOutKillRolls.fill(0); vnOutCraftKillRolls.fill(0); vnVillageRolls.fill(0);
  const nV = VILLAGES.length;
  for (let a = 0; a < aliveCount; a++) {
    const wm = vnWMask[a], cm2 = vnCraftMask2[a], cm1 = vnCraftMask1[a], hasCraftW = (cm2 | cm1) !== 0, reachA = vnReachBuf[a];
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS; let bestDmgRoll = 0, canKillRoll = 0, canCombKillRoll = 0, reachVBits = 0;
      for (let vi = 0; vi < nV; vi++) { const vc = VILLAGES[vi]; if ((reachA[rOff + (vc >>> 5)] & (1 << (vc & 31))) !== 0) reachVBits |= (1 << vi); }
      if (reachVBits !== 0) vnVillageRolls[a]++;
      if (wm === 0 && (!hasCraftW || reachVBits === 0)) continue;
      for (let t = 0; t < aliveCount; t++) {
        if (t === a) continue;
        const tCell = vnCells[t]; let dmgVsT = 0;
        if (wm !== 0) {
          if (wm & 25) {
            if ((wm & 1) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (0*CELL_COUNT+tCell)*MASK_WORDS)) dmgVsT = 2;
            else if ((wm & 8) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (3*CELL_COUNT+tCell)*MASK_WORDS)) dmgVsT = 2;
            else if ((wm & 16) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (4*CELL_COUNT+tCell)*MASK_WORDS)) dmgVsT = 2;
          }
          if (dmgVsT === 0 && (wm & 38)) {
            if ((wm & 2) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (1*CELL_COUNT+tCell)*MASK_WORDS)) dmgVsT = 1;
            else if ((wm & 4) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (2*CELL_COUNT+tCell)*MASK_WORDS)) dmgVsT = 1;
            else if ((wm & 32) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (5*CELL_COUNT+tCell)*MASK_WORDS)) dmgVsT = 1;
          }
        }
        let combDmgVsT = dmgVsT;
        if (hasCraftW && reachVBits !== 0 && dmgVsT < 2) {
          for (let vi = 0; vi < nV; vi++) {
            if ((reachVBits & (1 << vi)) === 0) continue;
            const vc = VILLAGES[vi];
            if (cm2 !== 0 && combDmgVsT < 2) {
              if (((cm2 & 1) && vn9CanHitBit(vc, tCell, 0)) || ((cm2 & 8) && vn9CanHitBit(vc, tCell, 3)) || ((cm2 & 16) && vn9CanHitBit(vc, tCell, 4))) { combDmgVsT = 2; break; }
            }
            if (cm1 !== 0 && combDmgVsT === 0) {
              if (((cm1 & 2) && vn9CanHitBit(vc, tCell, 1)) || ((cm1 & 4) && vn9CanHitBit(vc, tCell, 2)) || ((cm1 & 32) && vn9CanHitBit(vc, tCell, 5))) combDmgVsT = 1;
            }
          }
        }
        const pi = a * 4 + t;
        if (dmgVsT > 0) { vnPairDmgSum[pi] += dmgVsT; if (dmgVsT >= vnHearts[t]) { vnPairKillRolls[pi]++; canKillRoll = 1; } if (dmgVsT > bestDmgRoll) bestDmgRoll = dmgVsT; }
        if (combDmgVsT > dmgVsT) vnPairCraftExtraDmg[pi] += (combDmgVsT - dmgVsT);
        if (combDmgVsT > 0 && combDmgVsT >= vnHearts[t]) { vnPairCombKillRolls[pi]++; canCombKillRoll = 1; }
      }
      vnOutDmgSum[a] += bestDmgRoll; vnOutKillRolls[a] += canKillRoll; vnOutCraftKillRolls[a] += canCombKillRoll;
    }
  }

  vnSharedPF.fill(0);
  for (let s = 0; s < aliveCount; s++) {
    const p = sim.players[outSlots[s]], cell = vnCells[s], base = s * VN9_PLAYER_DIM;
    let cClub = 0, cBow = 0, cHammer = 0, cSword = 0, cBomb = 0, cStaff = 0, cGun = 0;
    for (let i = 0; i < p.weapons.length; i++) {
      switch (p.weapons[i]) {
        case '棍棒': cClub++; break; case '弓矢': cBow++; break; case 'ハンマー': cHammer++; break;
        case '剣': cSword++; break; case '爆弾': cBomb++; break; case '魔法の杖': cStaff++; break; case '銃砲': cGun++; break;
      }
    }
    const dmg2Cnt = cSword + cStaff + cGun, dmg1Cnt = cClub + cBow + cHammer + cBomb;
    vnSharedDmgPot[s] = dmg2Cnt * 2 + dmg1Cnt; vnSharedWLen[s] = p.weapons.length;
    const ro = s * 5, rSq = vnResArr[ro], rWd = vnResArr[ro+1], rIr = vnResArr[ro+2], rPw = vnResArr[ro+3], rCr = vnResArr[ro+4];
    const sumRes = vnSharedSumRes[s];
    const canCraft2 = (rCr >= 2 && rIr >= 1) || (rCr >= 1 && rPw >= 1 && rIr >= 1) || (rIr >= 1 && rWd >= 1 && rSq >= 1);
    const missStaff = (rCr < 2 ? 2 - rCr : 0) + (rIr < 1 ? 1 : 0);
    const missGun = (rCr < 1 ? 1 : 0) + (rPw < 1 ? 1 : 0) + (rIr < 1 ? 1 : 0);
    const missSword = (rIr < 1 ? 1 : 0) + (rWd < 1 ? 1 : 0) + (rSq < 1 ? 1 : 0);
    let minEnemyDist = 24, survProb = 1.0, combSurvProb = 1.0, inDmgSum = 0.0;
    for (let e = 0; e < aliveCount; e++) {
      if (e === s) continue;
      const md = Math.abs(vnPosX[s] - vnPosX[e]) + Math.abs(vnPosY[s] - vnPosY[e]); if (md < minEnemyDist) minEnemyDist = md;
      const pi = e * 4 + s;
      survProb *= (1.0 - vnPairKillRolls[pi] / 6.0); combSurvProb *= (1.0 - vnPairCombKillRolls[pi] / 6.0);
      inDmgSum += vnPairDmgSum[pi] / 6.0;
    }
    const dv = DIST_TO_VILLAGE[cell], dcry = DIST_TO_RES.crystal[cell], rcCost = DIST_COST_TO_CENTER[cell] < 14 ? DIST_COST_TO_CENTER[cell] : 14;
    const lossExp = Math.max(rCr*1.85, rIr*1.35, rPw*1.25, rWd*0.92, rSq*0.90);
    vnSharedPF[base+0]=1.0; vnSharedPF[base+1]=p.heart===1?1.0:0.0; vnSharedPF[base+2]=p.heart===2?1.0:0.0; vnSharedPF[base+3]=p.heart>=3?1.0:0.0;
    vnSharedPF[base+4]=cClub/3.0; vnSharedPF[base+5]=cBow/3.0; vnSharedPF[base+6]=cHammer/3.0; vnSharedPF[base+7]=cSword/3.0; vnSharedPF[base+8]=cBomb/3.0; vnSharedPF[base+9]=cStaff/3.0; vnSharedPF[base+10]=cGun/3.0;
    vnSharedPF[base+11]=p.weapons.length/3.0; vnSharedPF[base+12]=dmg2Cnt>0?1.0:0.0; vnSharedPF[base+13]=vnSharedShoe[s]/2.0; vnSharedPF[base+14]=vnSharedRope[s]/2.0;
    vnSharedPF[base+15]=rSq/8.0; vnSharedPF[base+16]=rWd/8.0; vnSharedPF[base+17]=rIr/8.0; vnSharedPF[base+18]=rPw/8.0; vnSharedPF[base+19]=rCr/8.0;
    vnSharedPF[base+20]=canCraft2?1.0:0.0; vnSharedPF[base+21]=Math.min(sumRes,16)/16.0; vnSharedPF[base+22]=vnDistCenter[s]/12.0;
    vnSharedPF[base+23]=vnDistCenter[s]===minCenterDist?(1.0/crownLeaderCount):0.0; vnSharedPF[base+24]=(dv<15?dv:15)/15.0; vnSharedPF[base+25]=MOBILITY_SCORE[cell];
    vnSharedPF[base+26]=(dcry<15?dcry:15)/15.0; vnSharedPF[base+27]=(minEnemyDist<16?minEnemyDist:16)/16.0;
    vnSharedPF[base+28]=vnOutKillRolls[s]/6.0; vnSharedPF[base+29]=(vnOutDmgSum[s]/6.0)/2.0; vnSharedPF[base+30]=1.0-survProb; vnSharedPF[base+31]=(inDmgSum<4.0?inDmgSum:4.0)/4.0;
    vnSharedPF[base+32]=vnAlreadyMoved[s]?1.0:0.0; vnSharedPF[base+33]=rcCost/14.0; vnSharedPF[base+34]=Math.min(vnNextCenterDist[s],12.0)/12.0;
    vnSharedPF[base+35]=vnCrownProb[s]; vnSharedPF[base+36]=Math.min(lossExp,12.0)/12.0;
    vnSharedPF[base+37]=1.0-missStaff/3.0; vnSharedPF[base+38]=1.0-missGun/3.0; vnSharedPF[base+39]=1.0-missSword/3.0;
    vnSharedPF[base+40]=vnVillageRolls[s]/6.0; vnSharedPF[base+41]=vnOutCraftKillRolls[s]/6.0; vnSharedPF[base+42]=1.0-combSurvProb;
    vnSharedPF[base+43]=Math.min(vnCrownBestGain[s],16.0)/16.0; vnSharedPF[base+44]=Math.min(vnCrownLossIfLose[s],12.0)/12.0;
    vnSharedPF[base+45]=Math.max(-1.0,Math.min(1.33,vnCrownNetSwing[s]/12.0));
  }

  if (aliveCount === 2) {
    outFeats.fill(0, 0, VN9_DUEL_IN);
    outFeats[0]=Math.min(sim.round,60)/60.0; outFeats[1]=crownRem===0?1.0:0.0; outFeats[2]=crownRem/4.0; outFeats[3]=Math.min(totalResAll,40)/40.0;
    outFeats[4]=crownRem===1?1.0:0.0; outFeats[5]=Math.min(pliesToCrown,16)/16.0; outFeats[6]=Math.min(maxCrownPool,16)/16.0; outFeats[7]=doneCount*0.5;
    outFeats[8]=Math.min(vnSumResAll[4],12)/12.0; outFeats[9]=Math.min(vnSumResAll[2],16)/16.0; outFeats[10]=Math.min(vnSumResAll[3],12)/12.0;
    outFeats.set(vnSharedPF.subarray(0, 2*VN9_PLAYER_DIM), VN9_DUEL_GLOBAL);
    const b = VN9_DUEL_GLOBAL + 2*VN9_PLAYER_DIM;
    const md = Math.abs(vnPosX[0]-vnPosX[1]) + Math.abs(vnPosY[0]-vnPosY[1]), rc = VN9_DIST_COST_FLAT[vnCells[0]*CELL_COUNT+vnCells[1]];
    outFeats[b+0]=(md<24?md:24)/24.0; outFeats[b+1]=(rc<24?rc:24)/24.0;
    outFeats[b+2]=vnPairKillRolls[1]/6.0; outFeats[b+3]=vnPairDmgSum[1]/12.0; outFeats[b+4]=vnPairCombKillRolls[1]/6.0; outFeats[b+5]=vnPairCraftExtraDmg[1]/12.0;
    outFeats[b+6]=vnPairKillRolls[4]/6.0; outFeats[b+7]=vnPairDmgSum[4]/12.0; outFeats[b+8]=vnPairCombKillRolls[4]/6.0; outFeats[b+9]=vnPairCraftExtraDmg[4]/12.0;
    outFeats[b+10]=(vnHearts[0]-vnHearts[1])*0.5; outFeats[b+11]=(vnSharedWLen[0]-vnSharedWLen[1])/3.0; outFeats[b+12]=(vnSharedDmgPot[0]-vnSharedDmgPot[1])/6.0;
    outFeats[b+13]=(vnSharedShoe[0]-vnSharedShoe[1])*0.5; outFeats[b+14]=(vnSharedRope[0]-vnSharedRope[1])*0.5; outFeats[b+15]=(vnSharedSumRes[0]-vnSharedSumRes[1])/16.0;
    outFeats[b+16]=vnCrownProb[0]-vnCrownProb[1]; outFeats[b+17]=(vnDistCenter[0]-vnDistCenter[1])/12.0; outFeats[b+18]=(vnNextCenterDist[0]-vnNextCenterDist[1])/12.0;
    outFeats[b+19]=Math.max(-1.5,Math.min(1.5,(vnCrownNetSwing[0]-vnCrownNetSwing[1])/12.0));
    return 2;
  }

  outFeats.fill(0, 0, VN9_MULTI_IN);
  outFeats[0]=0.0; outFeats[1]=aliveCount===3?1.0:0.0; outFeats[2]=aliveCount===4?1.0:0.0; outFeats[3]=Math.min(sim.round,60)/60.0;
  outFeats[4]=crownRem===0?1.0:0.0; outFeats[5]=crownRem/4.0; outFeats[6]=Math.min(totalResAll,40)/40.0; outFeats[7]=crownRem===1?1.0:0.0;
  outFeats[8]=Math.min(pliesToCrown,16)/16.0; outFeats[9]=Math.min(maxCrownPool,16)/16.0; outFeats[10]=doneCount/aliveCount;
  outFeats[11]=Math.min(vnSumResAll[4],12)/12.0; outFeats[12]=Math.min(vnSumResAll[2],16)/16.0; outFeats[13]=Math.min(vnSumResAll[3],12)/12.0;
  outFeats.set(vnSharedPF.subarray(0, aliveCount*VN9_PLAYER_DIM), VN9_MULTI_GLOBAL);
  let pOff = VN9_MULTI_GLOBAL + 4*VN9_PLAYER_DIM;
  for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) {
    if (i < aliveCount && j < aliveCount) {
      const md = Math.abs(vnPosX[i]-vnPosX[j]) + Math.abs(vnPosY[i]-vnPosY[j]), rc = VN9_DIST_COST_FLAT[vnCells[i]*CELL_COUNT+vnCells[j]];
      outFeats[pOff]=(md<24?md:24)/24.0; outFeats[pOff+1]=(rc<24?rc:24)/24.0;
    }
    pOff += 2;
  }
  for (let a = 0; a < 4; a++) for (let t = 0; t < 4; t++) {
    if (a === t) continue;
    if (a < aliveCount && t < aliveCount) {
      const pi = a*4 + t;
      outFeats[pOff]=vnPairKillRolls[pi]/6.0; outFeats[pOff+1]=vnPairDmgSum[pi]/12.0; outFeats[pOff+2]=vnPairCraftExtraDmg[pi]/12.0;
    }
    pOff += 3;
  }
  return aliveCount;
}

function predictWinProbs(sim) {
  vnOutProbs[0]=0; vnOutProbs[1]=0; vnOutProbs[2]=0; vnOutProbs[3]=0;
  if (sim.winner !== null && sim.winner !== undefined) { vnOutProbs[sim.winner]=1.0; return vnOutProbs; }
  let ac = 0, lastIdx = -1;
  for (let i = 0; i < 4; i++) if (sim.players[i].alive) { ac++; lastIdx = i; }
  if (ac === 0) return vnOutProbs;
  if (ac === 1) { vnOutProbs[lastIdx] = 1.0; return vnOutProbs; }
  if (ac === 2) {
    vn9ExtractFeatures(sim, vnDuelFeats, vnSlots);
    const { W1, b1, W2, b2, W3, b3, W4, b4 } = VN9_BUNDLE.duel;
    for (let i = 0; i < VN9_DUEL_H1; i++) { const o = i*VN9_DUEL_IN; let s = b1[i]; for (let j = 0; j < VN9_DUEL_IN; j++) { const x = vnDuelFeats[j]; if (x !== 0) s += W1[o+j]*x; } vnDuelH1[i] = s>0?s:s*VN9_ALPHA; }
    for (let i = 0; i < VN9_DUEL_H2; i++) { const o = i*VN9_DUEL_H1; let s = b2[i]; for (let j = 0; j < VN9_DUEL_H1; j++) s += W2[o+j]*vnDuelH1[j]; vnDuelH2[i] = (s>0?s:s*VN9_ALPHA) + vnDuelH1[i]; }
    for (let i = 0; i < VN9_DUEL_H3; i++) { const o = i*VN9_DUEL_H2; let s = b3[i]; for (let j = 0; j < VN9_DUEL_H2; j++) s += W3[o+j]*vnDuelH2[j]; vnDuelH3[i] = s>0?s:s*VN9_ALPHA; }
    let z = b4[0]; for (let j = 0; j < VN9_DUEL_H3; j++) z += W4[j]*vnDuelH3[j];
    const p0 = 1.0 / (1.0 + Math.exp(-Math.max(-20, Math.min(20, z))));
    vnOutProbs[vnSlots[0]] = p0; vnOutProbs[vnSlots[1]] = 1.0 - p0;
    return vnOutProbs;
  }
  vn9ExtractFeatures(sim, vnMultiFeats, vnSlots);
  const { W1, b1, W2, b2, W3, b3, W4, b4 } = VN9_BUNDLE.multi;
  for (let i = 0; i < VN9_MULTI_H1; i++) { const o = i*VN9_MULTI_IN; let s = b1[i]; for (let j = 0; j < VN9_MULTI_IN; j++) { const x = vnMultiFeats[j]; if (x !== 0) s += W1[o+j]*x; } vnMultiH1[i] = s>0?s:s*VN9_ALPHA; }
  for (let i = 0; i < VN9_MULTI_H2; i++) { const o = i*VN9_MULTI_H1; let s = b2[i]; for (let j = 0; j < VN9_MULTI_H1; j++) s += W2[o+j]*vnMultiH1[j]; vnMultiH2[i] = (s>0?s:s*VN9_ALPHA) + vnMultiH1[i]; }
  for (let i = 0; i < VN9_MULTI_H3; i++) { const o = i*VN9_MULTI_H2; let s = b3[i]; for (let j = 0; j < VN9_MULTI_H2; j++) s += W3[o+j]*vnMultiH2[j]; vnMultiH3[i] = s>0?s:s*VN9_ALPHA; }
  let maxZ = -1e30;
  for (let i = 0; i < ac; i++) { const o = i*VN9_MULTI_H3; let s = b4[i]; for (let j = 0; j < VN9_MULTI_H3; j++) s += W4[o+j]*vnMultiH3[j]; vnMultiLogits[i] = s; if (s > maxZ) maxZ = s; }
  let eSum = 0; for (let i = 0; i < ac; i++) { const e = Math.exp(vnMultiLogits[i]-maxZ); vnSlotProbs[i] = e; eSum += e; }
  const inv = eSum > 0 ? 1.0 / eSum : 1.0 / ac;
  for (let s = 0; s < ac; s++) vnOutProbs[vnSlots[s]] = vnSlotProbs[s] * inv;
  return vnOutProbs;
}

function vn9ForwardPolicyLogit(feats, featOff) {
  const pol = VN9_BUNDLE.policy;
  if (!pol) return 0;
  const { W1, b1, W2, b2 } = pol;
  for (let i = 0; i < VN9_POL_H1; i++) {
    const o = i * VN9_POL_IN; let s = b1[i];
    for (let j = 0; j < VN9_POL_IN; j++) { const x = feats[featOff + j]; if (x !== 0) s += W1[o+j]*x; }
    vnPolH1[i] = s > 0 ? s : s * VN9_ALPHA;
  }
  let z = b2[0]; for (let j = 0; j < VN9_POL_H1; j++) z += W2[j] * vnPolH1[j];
  return z;
}

const vn9TmpActFeats = new Float32Array(64 * VN9_POL_IN);
function vn9ScorePlansWithPolicyNet(plans, sim, playerIndex, outLogits) {
  const M = plans.length;
  if (M === 0 || !VN9_BUNDLE.policy) return;
  let topScore = -1e18, secScore = -1e18, topIdx = 0, minThreat = 1e18;
  for (let i = 0; i < M; i++) {
    const sc = plans[i].score;
    if (sc > topScore) { secScore = topScore; topScore = sc; topIdx = i; } else if (sc > secScore) { secScore = sc; }
    const th = plans[i].threat || 0; if (th < minThreat) minThreat = th;
  }
  if (secScore < -1e17) secScore = topScore;
  const me = sim.players[playerIndex];
  let aliveCount = 0; const ex = [], ey = [];
  for (let i = 0; i < 4; i++) { const q = sim.players[i]; if (!q.alive) continue; aliveCount++; if (i !== playerIndex) { ex.push(q.pos[0]); ey.push(q.pos[1]); } }
  const nE = ex.length, crownRem = (5 - (sim.round % 5)) % 5;
  const isCrownSoon = crownRem <= 1 ? 1.0 : 0.0, isDuel = aliveCount === 2 ? 1.0 : 0.0;
  const meHp1 = me.heart === 1 ? 1.0 : 0.0, meWLen = me.weapons.length / 3.0;
  const meResSum = Math.min(16, me.res.squirrel + me.res.wood + me.res.iron + me.res.powder + me.res.crystal) / 16.0;
  const buf = M <= 64 ? vn9TmpActFeats : new Float32Array(M * VN9_POL_IN);
  for (let i = 0; i < M; i++) {
    const pl = plans[i], o = i * VN9_POL_IN;
    const cell = pl.cell !== undefined ? pl.cell : (pl.y * C + pl.x), tid = CELL_TYPE_ID[cell], th = pl.threat || 0, atk = pl.attack;
    let atkDmg = 0, atkLeavesOne = 0;
    if (atk) {
      const wn = atk.weapon; atkDmg = (wn === '剣' || wn === '魔法の杖' || wn === '銃砲') ? 2 : 1;
      if (!atk.killedMask && atk.targetIndex >= 0 && sim.players[atk.targetIndex] && sim.players[atk.targetIndex].heart - atkDmg === 1) atkLeavesOne = 1.0;
    }
    let minED = 16; for (let e = 0; e < nE; e++) { const d = Math.abs(pl.x - ex[e]) + Math.abs(pl.y - ey[e]); if (d < minED) minED = d; }
    const marginRef = (i === topIdx) ? secScore : topScore;
    buf[o+0]=Math.max(-2.0,(pl.score-topScore)/20.0); buf[o+1]=i===topIdx?1.0:0.0; buf[o+2]=Math.max(-1.0,Math.min(1.0,(pl.score-marginRef)/10.0));
    buf[o+3]=Math.min(th,30.0)/15.0; buf[o+4]=Math.min(th-minThreat,30.0)/15.0; buf[o+5]=atk?1.0:0.0; buf[o+6]=(atk&&atk.killedMask)?1.0:0.0;
    buf[o+7]=atkDmg*0.5; buf[o+8]=atk?Math.max(-1.0,Math.min(3.0,atk.score/20.0)):0.0; buf[o+9]=(atk&&atk.knockEnemyIdx>=0)?1.0:0.0;
    buf[o+10]=atkLeavesOne; buf[o+11]=tid===4?1.0:0.0; buf[o+12]=(pl._crafted&&pl._crafted.netScore)?Math.min(2.0,pl._crafted.netScore/15.0):0.0;
    buf[o+13]=(pl.craft?pl.craft.length:0)/3.0; buf[o+14]=tid===2?1.0:0.0; buf[o+15]=tid===3?1.0:0.0;
    buf[o+16]=pl.crownWinProb||0.0; buf[o+17]=Math.min(2.5,(pl.crownScore||0)/15.0);
    buf[o+18]=pl.shoeUses!==undefined?pl.shoeUses:(pl.shoe?1.0:0.0); buf[o+19]=(pl.ropeUses!==undefined?pl.ropeUses:(pl.rope?1.0:0.0))*0.5;
    buf[o+20]=CENTER_DIST[cell]/12.0; buf[o+21]=minED/16.0; buf[o+22]=isDuel; buf[o+23]=isCrownSoon;
    buf[o+24]=meHp1; buf[o+25]=meWLen; buf[o+26]=pl._isVariant?1.0:0.0; buf[o+27]=meResSum;
    outLogits[i] = vn9ForwardPolicyLogit(buf, o);
  }
}


const CELL_TYPE_ID = new Uint8Array(CELL_COUNT);
const MOUNTAIN_RES_IDX = new Int8Array(CELL_COUNT).fill(-1);
const RES_TO_IDX = { squirrel: 0, wood: 1, iron: 2, powder: 3, crystal: 4 };
for (let cell = 0; cell < CELL_COUNT; cell++) {
  const x = cell % C, y = (cell / C) | 0, t = cellType(x, y);
  if (t === 'water') CELL_TYPE_ID[cell] = 1;
  else if (t === 'forest') CELL_TYPE_ID[cell] = 2;
  else if (t === 'mountain') { CELL_TYPE_ID[cell] = 3; MOUNTAIN_RES_IDX[cell] = RES_TO_IDX[mountainResource(x, y)]; }
  else if (t === 'village') CELL_TYPE_ID[cell] = 4;
  else if (t === 'crown') CELL_TYPE_ID[cell] = 5;
}

const VICTIMS_MASK = new Uint32Array(6 * CELL_COUNT * MASK_WORDS);
for (let rid = 0; rid < 6; rid++) {
  for (let tc = 0; tc < CELL_COUNT; tc++) {
    const aOff = (rid * CELL_COUNT + tc) * MASK_WORDS, tw = tc >>> 5, tb = 1 << (tc & 31);
    for (let w = 0; w < MASK_WORDS; w++) {
      let bits = ATTACKERS_MASK[aOff + w];
      while (bits !== 0) {
        const lsb = bits & -bits, fc = (w << 5) + (31 - Math.clz32(lsb));
        if (fc < CELL_COUNT) VICTIMS_MASK[(rid * CELL_COUNT + fc) * MASK_WORDS + tw] |= tb;
        bits ^= lsb;
      }
    }
  }
}

const WEAPON_META = {};
for (const name of WEAPON_RECIPES) {
  const r = recipes[name];
  WEAPON_META[name] = { name, rid: RANGE_TO_ID[r.range], dmg: r.dmg, knock: !!r.knock, isBomb: r.range === 'bomb', cost: r.cost };
}
function canHitCellFast(fc, tc, rid) {
  return (ATTACKERS_MASK[(rid * CELL_COUNT + tc) * MASK_WORDS + (fc >>> 5)] & (1 << (fc & 31))) !== 0;
}

const SCRATCH_E_DMG2 = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_DMG1 = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_CDMG2 = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_CDMG1 = [0,1,2,3].map(() => new Uint32Array(6 * MASK_WORDS));
const SCRATCH_E_STATIC2 = [0,1,2,3].map(() => new Uint32Array(MASK_WORDS));
const SCRATCH_E_STATIC1 = [0,1,2,3].map(() => new Uint32Array(MASK_WORDS));
const SCRATCH_BASE_THREAT = new Float32Array(CELL_COUNT);
const SCRATCH_BASE_THREAT_STAMP = new Int32Array(CELL_COUNT);
let baseThreatStamp = 0;
const SCRATCH_MY_HIT_MASK = new Uint32Array(MASK_WORDS);
const SCRATCH_TMP_STOP0 = new Uint32Array(MASK_WORDS);
const SCRATCH_TMP_STOP1 = new Uint32Array(MASK_WORDS);
const SCRATCH_TMP_STOP2 = new Uint32Array(MASK_WORDS);
const tmpPolLogitsB = new Float32Array(64);
const EMPTY_MADE = [];

function createBlankSimState() {
  return {
    players: [0,1,2,3].map(i => ({ index: i, pos: [0,0], heart: 3, res: { squirrel:0, wood:0, iron:0, powder:0, crystal:0 }, weapons: [], tools: [], alive: true })),
    current: 0, round: 1, winner: null
  };
}
function copyStateInto(dst, src) {
  for (let i = 0; i < 4; i++) {
    const sp = src.players[i], dp = dst.players[i];
    dp.pos[0] = sp.pos[0]; dp.pos[1] = sp.pos[1]; dp.heart = sp.heart; dp.alive = sp.alive;
    dp.res.squirrel = sp.res.squirrel; dp.res.wood = sp.res.wood; dp.res.iron = sp.res.iron; dp.res.powder = sp.res.powder; dp.res.crystal = sp.res.crystal;
    dp.weapons.length = sp.weapons.length; for (let j = 0; j < sp.weapons.length; j++) dp.weapons[j] = sp.weapons[j];
    dp.tools.length = sp.tools.length; for (let j = 0; j < sp.tools.length; j++) dp.tools[j] = sp.tools[j];
  }
  dst.current = src.current; dst.round = src.round; dst.winner = src.winner !== undefined && src.winner !== null ? src.winner : null;
  return dst;
}
function cloneStateFast(src) { return copyStateInto(createBlankSimState(), src); }
const SIM_POOL = Array.from({ length: 14 }, createBlankSimState);

function createRng(seed) {
  let a = seed >>> 0;
  return function() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fastEnumerateStops(player, roll) {
  const sx = player.pos[0], sy = player.pos[1], startIdx = sy * C + sx;
  let hasShoe = 0, ropeCount = 0;
  for (const t of player.tools) { if (t === '靴') hasShoe = 1; else if (t === 'ロープ') ropeCount++; }
  const rcMax = ropeCount > 2 ? 2 : ropeCount, results = [], base0 = (startIdx * 3) * 10;
  const off0_0 = (base0 + roll) * MASK_WORDS;
  for (let w = 0; w < MASK_WORDS; w++) {
    const m0 = STOP_MASK[off0_0 + w]; SCRATCH_TMP_STOP0[w] = m0; let bits = m0;
    while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
  }
  if (rcMax >= 1) {
    const off0_1 = (base0 + 10 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m1 = STOP_MASK[off0_1 + w]; SCRATCH_TMP_STOP1[w] = m1; let bits = m1 & ~SCRATCH_TMP_STOP0[w];
      while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
    }
  }
  if (rcMax >= 2) {
    const off0_2 = (base0 + 20 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m2 = STOP_MASK[off0_2 + w]; SCRATCH_TMP_STOP2[w] = m2; let bits = m2 & ~SCRATCH_TMP_STOP1[w];
      while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
    }
  }
  if (hasShoe) {
    const mv1 = roll + 3, off1_0 = (base0 + mv1) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m0 = STOP_MASK[off1_0 + w]; let bits = m0 & ~SCRATCH_TMP_STOP0[w];
      while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
      SCRATCH_TMP_STOP0[w] |= m0;
    }
    if (rcMax >= 1) {
      const off1_1 = (base0 + 10 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) {
        const m1 = STOP_MASK[off1_1 + w]; let bits = m1 & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w];
        while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
        SCRATCH_TMP_STOP1[w] |= m1;
      }
    }
    if (rcMax >= 2) {
      const off1_2 = (base0 + 20 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) {
        const m2 = STOP_MASK[off1_2 + w]; let bits = m2 & ~SCRATCH_TMP_STOP2[w] & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w];
        while (bits !== 0) { const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0; results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) }); bits ^= lsb; }
      }
    }
  }
  return results;
}

function weaponsToRangeBits(weapons) {
  let b1 = 0, b2 = 0;
  for (let i = 0; i < weapons.length; i++) { const m = WEAPON_META[weapons[i]]; if (!m) continue; const bit = 1 << m.rid; b1 |= bit; if (m.dmg >= 2) b2 |= bit; }
  return b1 | (b2 << 6);
}
function buildThreatMaskFromReach(reachBuf, rOff, rangeBits, outMask, outOff) {
  outMask[outOff]=0; outMask[outOff+1]=0; outMask[outOff+2]=0; outMask[outOff+3]=0; outMask[outOff+4]=0; outMask[outOff+5]=0;
  if (rangeBits === 0) return;
  for (let w = 0; w < MASK_WORDS; w++) {
    let bits = reachBuf[rOff + w];
    while (bits !== 0) {
      const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb));
      if (cell < CELL_COUNT) {
        let rb = rangeBits;
        while (rb !== 0) {
          const rlsb = rb & -rb, rid = 31 - Math.clz32(rlsb), vOff = (rid * CELL_COUNT + cell) * MASK_WORDS;
          outMask[outOff]|=VICTIMS_MASK[vOff]; outMask[outOff+1]|=VICTIMS_MASK[vOff+1]; outMask[outOff+2]|=VICTIMS_MASK[vOff+2];
          outMask[outOff+3]|=VICTIMS_MASK[vOff+3]; outMask[outOff+4]|=VICTIMS_MASK[vOff+4]; outMask[outOff+5]|=VICTIMS_MASK[vOff+5];
          rb ^= rlsb;
        }
      }
      bits ^= lsb;
    }
  }
}

function buildTurnContextFast(playerIndex) {
  const me = state.players[playerIndex];
  let aliveCount = 0, minEnemyCenterDist = 99, enemiesLeftThisRound = 0, crownTieCount = 0;
  for (let i = 0; i < 4; i++) {
    const q = state.players[i]; if (!q.alive) continue; aliveCount++;
    if (i !== playerIndex) {
      const dc = CENTER_DIST[q.pos[1] * C + q.pos[0]];
      if (dc < minEnemyCenterDist) { minEnemyCenterDist = dc; crownTieCount = 1; } else if (dc === minEnemyCenterDist) crownTieCount++;
      if (i > playerIndex) enemiesLeftThisRound++;
    }
  }
  const turnsUntil = [0,0,0,0]; let step = 0;
  for (let off = 1; off <= 3; off++) { const idx = (playerIndex + off) % 4; if (state.players[idx].alive) turnsUntil[idx] = ++step; }
  const resEV = new Float32Array(5); let topNeedRes = null, topNeedVal = 0;
  for (let i = 0; i < 5; i++) { const k = R[i], ev = expectedResourceValue(me.res, k); resEV[i] = ev; if (me.res[k] < 8 && ev > topNeedVal) { topNeedVal = ev; topNeedRes = k; } }
  const myCrownGain = calcMyCrownGain(me.res, playerIndex), myCrownLossRisk = calcMyCrownLossRisk(me.res);
  const crownSwingValue = CP.crownBaseValue + myCrownGain * CP.crownGainScale + myCrownLossRisk * CP.crownDefenseScale;
  const myHeldBits = weaponsToRangeBits(me.weapons), myHeldR1 = myHeldBits & 63;
  SCRATCH_MY_HIT_MASK.fill(0);
  if (++baseThreatStamp >= 0x7ffffff0) { SCRATCH_BASE_THREAT_STAMP.fill(0); baseThreatStamp = 1; }
  const threatCacheStamp = baseThreatStamp;

  const enemies = [];
  for (let i = 0; i < 4; i++) {
    if (i === playerIndex) continue;
    const e = state.players[i]; if (!e.alive) continue;
    const eCell = e.pos[1] * C + e.pos[0]; let ropes = 0, hasShoe = 0;
    for (const t of e.tools) { if (t === 'ロープ') ropes++; else if (t === '靴') hasShoe = 1; }
    const reachBuf = SCRATCH_REACH[i]; fillReachMasks(reachBuf, eCell, ropes, hasShoe);
    const heldRanges = buildWeaponRangeList(e.weapons), heldByRange = new Int8Array(6); let hBits1 = 0, hBits2 = 0;
    for (const hr of heldRanges) { heldByRange[hr.rid] = hr.dmg; if (hr.dmg >= 2) hBits2 |= (1 << hr.rid); else hBits1 |= (1 << hr.rid); }
    const craftRanges = buildCraftableWeaponRangeList(e, heldByRange); let cBits1 = 0, cBits2 = 0;
    for (const cr of craftRanges) { if (cr.dmg >= 2) cBits2 |= (1 << cr.rid); else cBits1 |= (1 << cr.rid); }
    const vReachBuf = SCRATCH_VREACH[i], dmg2Buf = SCRATCH_E_DMG2[i], dmg1Buf = SCRATCH_E_DMG1[i], cDmg2Buf = SCRATCH_E_CDMG2[i], cDmg1Buf = SCRATCH_E_CDMG1[i];
    const hasHeld = heldRanges.length > 0, hasCraft = craftRanges.length > 0;
    if (hasHeld || hasCraft) {
      for (let r = 0; r < 6; r++) {
        const o = r * MASK_WORDS;
        if (hasHeld) { buildThreatMaskFromReach(reachBuf, o, hBits2, dmg2Buf, o); buildThreatMaskFromReach(reachBuf, o, hBits1, dmg1Buf, o); }
        if (hasCraft) {
          let anyV = 0; for (let k = 0; k < 6; k++) { const v = reachBuf[o+k] & VILLAGE_MASK[k]; vReachBuf[o+k] = v; anyV |= v; }
          if (anyV) { buildThreatMaskFromReach(vReachBuf, o, cBits2, cDmg2Buf, o); buildThreatMaskFromReach(vReachBuf, o, cBits1, cDmg1Buf, o); }
          else { for (let k = 0; k < 6; k++) { cDmg2Buf[o+k] = 0; cDmg1Buf[o+k] = 0; } }
        }
      }
    }
    const st2 = SCRATCH_E_STATIC2[i], st1 = SCRATCH_E_STATIC1[i]; st2.fill(0); st1.fill(0);
    for (let rb = hBits2; rb !== 0; ) { const lsb = rb & -rb, rid = 31 - Math.clz32(lsb), vOff = (rid * CELL_COUNT + eCell) * MASK_WORDS; for (let k = 0; k < 6; k++) st2[k] |= VICTIMS_MASK[vOff+k]; rb ^= lsb; }
    for (let rb = hBits1; rb !== 0; ) { const lsb = rb & -rb, rid = 31 - Math.clz32(lsb), vOff = (rid * CELL_COUNT + eCell) * MASK_WORDS; for (let k = 0; k < 6; k++) st1[k] |= VICTIMS_MASK[vOff+k]; rb ^= lsb; }
    for (let rb = myHeldR1; rb !== 0; ) { const lsb = rb & -rb, rid = 31 - Math.clz32(lsb), aOff = (rid * CELL_COUNT + eCell) * MASK_WORDS; for (let k = 0; k < 6; k++) SCRATCH_MY_HIT_MASK[k] |= ATTACKERS_MASK[aOff+k]; rb ^= lsb; }
    let wSum = 0; for (const wn of e.weapons) wSum += baseItemValue(wn);
    const resTotal = e.res.squirrel + e.res.wood + e.res.iron + e.res.powder + e.res.crystal;
    const threatScore = e.heart * 2.0 + wSum * 0.5 + resTotal * 0.25 + (CENTER_DIST[eCell] === minEnemyCenterDist ? 1.5 : 0);
    const alreadyMoved = (i < playerIndex), erc = ropes > 2 ? 2 : ropes;
    const nd = hasShoe ? (AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc] * 0.55 + AVG_NEXT_CENTER_DIST_SHOE[eCell * 3 + erc] * 0.45) : AVG_NEXT_CENTER_DIST_NO_SHOE[eCell * 3 + erc];
    enemies.push({ index: i, player: e, cell: eCell, ropes, hasShoe, reachBuf, heldRanges, craftRanges, hasHeld, hasCraft, dmg2Buf, dmg1Buf, cDmg2Buf, cDmg1Buf, st2, st1, turnsUntil: turnsUntil[i], turnMult: Math.pow(W.threatTurnDecay, turnsUntil[i] - 1), threatScore, resTotal, alreadyMoved, r4ExpectedR5Dist: alreadyMoved ? nd : Math.max(0.5, nd - 1.8) });
  }
  const r5CrownProbs = new Float32Array(13);
  if ((5 - (state.round % 5)) === 5) fillR5CrownWinProbs(enemies, 0, -1, null, r5CrownProbs);
  return { aliveCount, minEnemyCenterDist, crownTieCount, enemiesLeftThisRound, myCrownGain, myCrownLossRisk, crownSwingValue, r5CrownProbs, enemies, topNeedRes, topNeedVal, resEV, myHeldBits, myHitMask: SCRATCH_MY_HIT_MASK, threatCacheStamp };
}

function addResCap(p, k, n) { const v = p.res[k] + n; p.res[k] = v > 8 ? 8 : v; }
function trimSimInv(p, protW) {
  while (p.weapons.length > 3) p.weapons.splice(pickBestDiscardIndex(p.weapons, 'weapon', protW || null), 1);
  while (p.tools.length > 2) p.tools.splice(pickBestDiscardIndex(p.tools, 'tool', null), 1);
}
function hammerLandingPosDir(attPos, targetPos, overrideDir) {
  let sx, sy;
  if (overrideDir) { sx = overrideDir.dx; sy = overrideDir.dy; }
  else { const dx = targetPos[0] - attPos[0], dy = targetPos[1] - attPos[1]; sx = dx > 0 ? 1 : dx < 0 ? -1 : 0; sy = dy > 0 ? 1 : dy < 0 ? -1 : 0; }
  if (!sx && !sy) return [targetPos[0], targetPos[1]];
  let x = targetPos[0], y = targetPos[1];
  while (true) { const nx = x + sx, ny = y + sy; if (nx < 0 || nx >= C || ny < 0 || ny >= C || cellType(nx, ny) === 'water') break; x = nx; y = ny; }
  return [x, y];
}
function smartHammerDirSim(sim, target) {
  let best = cardinalDirs[0], bestScore = -1e9;
  for (const d of cardinalDirs) {
    const [x, y] = hammerLandingPosDir(target.pos, target.pos, d); let nearest = 99;
    for (const p of sim.players) if (p.alive && p !== target) { const md = Math.abs(p.pos[0] - x) + Math.abs(p.pos[1] - y); if (md < nearest) nearest = md; }
    const sc = nearest * 2 + Math.abs(x - 6) + Math.abs(y - 6);
    if (sc > bestScore) { bestScore = sc; best = d; }
  }
  return best;
}
function computePoachProbFast(ctx, targetIdx, targetCell) {
  const tw = targetCell >>> 5, tb = 1 << (targetCell & 31); let maxP = 0;
  for (const other of ctx.enemies) {
    if (other.index === targetIdx || !other.hasHeld) continue;
    let hits = 0; for (let r = 0; r < 6; r++) { const idx = r * MASK_WORDS + tw; if (((other.dmg2Buf[idx] | other.dmg1Buf[idx]) & tb) !== 0) hits++; }
    const prob = (hits / 6) * other.turnMult; if (prob > maxP) maxP = prob;
  }
  return maxP;
}
function scoreSingleTargetHitV9(meRes, remWeapons, curTools, ec, meta, isDuel, isCrownSoon, attPos, ctx, overrideDir) {
  const t = ec.player, kill = t.heart <= meta.dmg, leaveOne = !kill && (t.heart - meta.dmg === 1), aggro = isDuel ? W.duelAggroMult : 1.0;
  let s = meta.dmg * W.atkDmgWeight;
  if (kill) {
    s += W.atkKillBonus;
    for (const k of R) { const g = Math.min(8 - meRes[k], t.res[k]); if (g > 0) s += g * Math.max(0.5, expectedResourceValue(meRes, k) * 0.4) * W.atkLootResWeight; }
    s += (mergedBagUpgradeGain(remWeapons, t.weapons, 'weapon', 3) + mergedBagUpgradeGain(curTools, t.tools, 'tool', 2) * 0.8) * W.atkLootWeaponWeight;
  } else if (leaveOne) {
    if (isDuel) s += W.atkDuelLeaveOneBonus;
    else s -= computePoachProbFast(ctx, ec.index, ec.cell) * W.atkPoachRiskPenalty * (1 + ec.resTotal * 0.08);
  }
  s += ec.threatScore * W.atkTargetThreatWeight * (kill ? 1.4 : 0.45 * meta.dmg);
  let knockPos = null;
  if (meta.knock && !kill) {
    knockPos = hammerLandingPosDir(attPos, t.pos, overrideDir);
    const cp = manhattan(knockPos, center) - manhattan(t.pos, center), sp = manhattan(knockPos, attPos) - manhattan(t.pos, attPos);
    if (cp > 0) s += cp * W.hammerKnockCenterWeight * (isCrownSoon ? 2.8 : 1.0);
    if (sp > 0) s += sp * W.hammerKnockSelfDistWeight;
  }
  return { score: s * aggro, kill, knockPos };
}
function bestAttackAtV9(pos, posCell, curRes, weapons, tools, ctx, isCrownSoon, useHeldMask) {
  if (!weapons.length) return null;
  if (useHeldMask && (ctx.myHitMask[posCell >>> 5] & (1 << (posCell & 31))) === 0) return null;
  let best = null, seenMask = 0; const isDuel = ctx.aliveCount === 2;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi], meta = WEAPON_META[wName]; if (!meta) continue;
    const wb = 1 << (meta.rid + (meta.knock ? 6 : 0)); if (seenMask & wb) continue; seenMask |= wb;
    const wCost = baseItemValue(wName) * W.atkWeaponCostWeight;
    let rem = null; const getRem = () => rem || (rem = weapons.filter((_, j) => j !== wi));
    if (meta.isBomb) {
      for (const d of cardinalDirs) {
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3; if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hit = 0, score = -wCost, firstT = -1, km = 0;
        for (const ec of ctx.enemies) if (Math.abs(ec.player.pos[0] - cx) + Math.abs(ec.player.pos[1] - cy) <= 1) {
          hit++; if (firstT === -1) firstT = ec.index;
          const res = scoreSingleTargetHitV9(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null);
          score += res.score; if (res.kill) km |= (1 << ec.index);
        }
        if (hit > 0 && score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: firstT, dir: d, score, killedMask: km, knockEnemyIdx: -1, knockPos: null };
      }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitCellFast(posCell, ec.cell, meta.rid)) continue;
        if (meta.knock && posCell === ec.cell && ec.player.heart > meta.dmg) {
          for (const d of cardinalDirs) {
            const res = scoreSingleTargetHitV9(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, d), score = res.score - wCost;
            if (score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: d, score, killedMask: 0, knockEnemyIdx: ec.index, knockPos: res.knockPos };
          }
        } else {
          const res = scoreSingleTargetHitV9(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null), score = res.score - wCost;
          if (score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: (meta.knock && posCell === ec.cell) ? cardinalDirs[0] : null, score, killedMask: res.kill ? (1 << ec.index) : 0, knockEnemyIdx: res.knockPos ? ec.index : -1, knockPos: res.knockPos };
        }
      }
    }
  }
  return best;
}
function enumerateAttacksAtV9(pos, posCell, curRes, weapons, tools, ctx, isCrownSoon) {
  const list = []; if (!weapons.length) return list;
  const isDuel = ctx.aliveCount === 2; let seenMask = 0;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi], meta = WEAPON_META[wName]; if (!meta) continue;
    const wb = 1 << (meta.rid + (meta.knock ? 6 : 0)); if (seenMask & wb) continue; seenMask |= wb;
    const wCost = baseItemValue(wName) * W.atkWeaponCostWeight, rem = weapons.filter((_, j) => j !== wi);
    if (meta.isBomb) {
      for (const d of cardinalDirs) {
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3; if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hit = 0, score = -wCost, firstT = -1, km = 0;
        for (const ec of ctx.enemies) if (Math.abs(ec.player.pos[0] - cx) + Math.abs(ec.player.pos[1] - cy) <= 1) {
          hit++; if (firstT === -1) firstT = ec.index;
          const res = scoreSingleTargetHitV9(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null);
          score += res.score; if (res.kill) km |= (1 << ec.index);
        }
        if (hit > 0) list.push({ weapon: wName, weaponIndex: wi, targetIndex: firstT, dir: d, score, killedMask: km, knockEnemyIdx: -1, knockPos: null });
      }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitCellFast(posCell, ec.cell, meta.rid)) continue;
        if (meta.knock && posCell === ec.cell && ec.player.heart > meta.dmg) {
          const seenDest = new Set();
          for (const d of cardinalDirs) {
            const res = scoreSingleTargetHitV9(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, d);
            const dk = res.knockPos[0] * 16 + res.knockPos[1]; if (seenDest.has(dk)) continue; seenDest.add(dk);
            list.push({ weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: d, score: res.score - wCost, killedMask: 0, knockEnemyIdx: ec.index, knockPos: res.knockPos });
          }
        } else {
          const res = scoreSingleTargetHitV9(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null);
          list.push({ weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: (meta.knock && posCell === ec.cell) ? cardinalDirs[0] : null, score: res.score - wCost, killedMask: res.kill ? (1 << ec.index) : 0, knockEnemyIdx: res.knockPos ? ec.index : -1, knockPos: res.knockPos });
        }
      }
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}
function evaluateThreatFastB(meHeart, pos, posCell, ctx, attack) {
  const km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  if (km === 0 && ki < 0 && SCRATCH_BASE_THREAT_STAMP[posCell] === ctx.threatCacheStamp) return SCRATCH_BASE_THREAT[posCell];
  const caution = ctx.aliveCount >= 3 ? W.multiplayerCautionMult : 1.0, pw = posCell >>> 5, pb = 1 << (posCell & 31), disc = W.enemyCraftThreatDiscount;
  let penalty = 0, totalWeightedExpDmg = 0;
  for (const ec of ctx.enemies) {
    if (km & (1 << ec.index)) continue;
    const isK = (ec.index === ki && kp), ePos = isK ? kp : ec.player.pos;
    let expDmg = 0, lethalProb = 0;
    if (isK) {
      if (ec.hasHeld) {
        const kc = ePos[1] * C + ePos[0], rc = ec.ropes > 2 ? 2 : ec.ropes, base = (kc * 3 + rc) * 10;
        for (let r = 1; r <= 6; r++) {
          let maxD = 0; const s1 = (base + r) * MASK_WORDS, s2 = ec.hasShoe ? (base + r + 3) * MASK_WORDS : -1;
          for (const hr of ec.heldRanges) { if (hr.dmg <= maxD) break; const aOff = (hr.rid * CELL_COUNT + posCell) * MASK_WORDS; if (masksIntersect(STOP_MASK, s1, ATTACKERS_MASK, aOff) || (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) maxD = hr.dmg; }
          if (maxD > 0) { expDmg += maxD; if (maxD >= meHeart) lethalProb += 1.0; }
        }
        expDmg /= 6; lethalProb /= 6;
      }
      let ms = 0; const kc = ePos[1] * C + ePos[0];
      for (const hr of ec.heldRanges) { if (hr.dmg <= ms) break; if (canHitCellFast(kc, posCell, hr.rid)) ms = hr.dmg; }
      if (ms > 0) penalty += ms * W.enemyStaticDmgPenalty * ec.turnMult;
    } else {
      if (ec.hasHeld || ec.hasCraft) {
        for (let r = 0; r < 6; r++) {
          const idx = r * MASK_WORDS + pw; let maxD = 0;
          if (ec.hasHeld) { if ((ec.dmg2Buf[idx] & pb) !== 0) maxD = 2; else if ((ec.dmg1Buf[idx] & pb) !== 0) maxD = 1; }
          let rd = maxD, rl = maxD >= meHeart ? 1.0 : 0.0;
          if (ec.hasCraft) {
            let cd = 0; if ((ec.cDmg2Buf[idx] & pb) !== 0) cd = 2; else if ((ec.cDmg1Buf[idx] & pb) !== 0) cd = 1;
            if (cd > maxD) { const eff = maxD + (cd - maxD) * disc; if (eff > rd) rd = eff; if (cd >= meHeart && rl < disc) rl = disc; }
          }
          if (rd > 0) expDmg += rd; if (rl > 0) lethalProb += rl;
        }
        expDmg /= 6; lethalProb /= 6;
      }
      let ms = 0; if ((ec.st2[pw] & pb) !== 0) ms = 2; else if ((ec.st1[pw] & pb) !== 0) ms = 1;
      if (ms > 0) penalty += ms * W.enemyStaticDmgPenalty * ec.turnMult;
    }
    if (expDmg > 0 || lethalProb > 0) { penalty += (expDmg * W.enemyMoveDmgPenalty + lethalProb * W.enemyMoveLethalPenalty) * ec.turnMult; totalWeightedExpDmg += expDmg * ec.turnMult; }
    if (meHeart === 1) { const ed = Math.abs(pos[0] - ePos[0]) + Math.abs(pos[1] - ePos[1]); if (ed <= 3) penalty += Math.max(0, W.enemyNearHp1Penalty - ed * 0.8) * ec.turnMult; }
  }
  if (totalWeightedExpDmg >= meHeart * 0.75) penalty += (totalWeightedExpDmg - meHeart * 0.75) * W.enemyMoveLethalPenalty * 0.5;
  const out = penalty * caution;
  if (km === 0 && ki < 0) { SCRATCH_BASE_THREAT[posCell] = out; SCRATCH_BASE_THREAT_STAMP[posCell] = ctx.threatCacheStamp; }
  return out;
}
function evaluateNextTurnKillSetupFastB(posCell, remWeapons, remTools, ctx, attack, preBits) {
  if (!remWeapons.length) return 0;
  const bits = preBits >= 0 ? preBits : weaponsToRangeBits(remWeapons);
  const r2Bits = bits >>> 6, r1Bits = (bits & 63) & ~r2Bits;
  if (!r2Bits && !r1Bits) return 0;
  const km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  let ropes = 0, hasShoe = 0; for (const t of remTools) { if (t === 'ロープ') ropes++; else if (t === '靴') hasShoe = 1; }
  const baseStop = (posCell * 3 + (ropes > 2 ? 2 : ropes)) * 10;
  let bestVal = 0;
  for (const ec of ctx.enemies) {
    if (km & (1 << ec.index)) continue;
    const eCell = (ec.index === ki && kp) ? (kp[1] * C + kp[0]) : ec.cell, eh = ec.player.heart;
    let a2_0=0,a2_1=0,a2_2=0,a2_3=0,a2_4=0,a2_5=0, a1_0=0,a1_1=0,a1_2=0,a1_3=0,a1_4=0,a1_5=0;
    for (let rb = r2Bits; rb; ) { const l = rb & -rb, off = ((31 - Math.clz32(l)) * CELL_COUNT + eCell) * MASK_WORDS; a2_0|=ATTACKERS_MASK[off]; a2_1|=ATTACKERS_MASK[off+1]; a2_2|=ATTACKERS_MASK[off+2]; a2_3|=ATTACKERS_MASK[off+3]; a2_4|=ATTACKERS_MASK[off+4]; a2_5|=ATTACKERS_MASK[off+5]; rb^=l; }
    for (let rb = r1Bits; rb; ) { const l = rb & -rb, off = ((31 - Math.clz32(l)) * CELL_COUNT + eCell) * MASK_WORDS; a1_0|=ATTACKERS_MASK[off]; a1_1|=ATTACKERS_MASK[off+1]; a1_2|=ATTACKERS_MASK[off+2]; a1_3|=ATTACKERS_MASK[off+3]; a1_4|=ATTACKERS_MASK[off+4]; a1_5|=ATTACKERS_MASK[off+5]; rb^=l; }
    const v2 = 2 >= eh ? 1.5 : 1.3, v1 = 1 >= eh ? 1.5 : 0.65; let ps = 0;
    for (let r = 1; r <= 6; r++) {
      const s1 = (baseStop + r) * MASK_WORDS;
      let m0=STOP_MASK[s1],m1=STOP_MASK[s1+1],m2=STOP_MASK[s1+2],m3=STOP_MASK[s1+3],m4=STOP_MASK[s1+4],m5=STOP_MASK[s1+5];
      if (hasShoe) { const s2 = (baseStop + r + 3) * MASK_WORDS; m0|=STOP_MASK[s2]; m1|=STOP_MASK[s2+1]; m2|=STOP_MASK[s2+2]; m3|=STOP_MASK[s2+3]; m4|=STOP_MASK[s2+4]; m5|=STOP_MASK[s2+5]; }
      if (r2Bits && ((m0&a2_0)|(m1&a2_1)|(m2&a2_2)|(m3&a2_3)|(m4&a2_4)|(m5&a2_5))) ps += v2;
      else if (r1Bits && ((m0&a1_0)|(m1&a1_1)|(m2&a1_2)|(m3&a1_3)|(m4&a1_4)|(m5&a1_5))) ps += v1;
    }
    const ev = ps / 6; if (ev > bestVal) bestVal = ev;
  }
  return bestVal * W.nextTurnKillSetupWeight * (ctx.aliveCount === 2 ? W.duelAggroMult : 1.0);
}
function craftWithSeedItemB(initRes, initWeapons, initTools, seedName, protectSeed) {
  const r = recipes[seedName]; if (!r || !canAfford(initRes, r.cost)) return null;
  const isW = r.kind === 'weapon';
  const add1 = evalAddOrReplace(isW ? initWeapons : initTools, seedName, r.kind, isW ? 3 : 2, null);
  if (add1.gain <= -1e17) return null;
  const res1 = { ...initRes }, cost1 = recipeResourceCost(r.cost, res1);
  for (const ck in r.cost) res1[ck] -= r.cost[ck];
  const rest = greedyCraftFrom(res1, isW ? add1.nextBag : initWeapons.slice(), isW ? initTools.slice() : add1.nextBag, (isW && protectSeed) ? seedName : null);
  return { res: rest.res, weapons: rest.weapons, tools: rest.tools, made: [seedName, ...rest.made], discardWeapons: (isW && add1.discarded) ? [add1.discarded, ...rest.discardWeapons] : rest.discardWeapons, discardTools: (!isW && add1.discarded) ? [add1.discarded, ...rest.discardTools] : rest.discardTools, netScore: add1.gain - cost1 + rest.netScore, spentResVal: cost1 + rest.spentResVal };
}
function craftCrownDumpB(initRes, initWeapons, initTools) {
  const res = { ...initRes }; let weapons = initWeapons.slice(), tools = initTools.slice();
  const made = [], discardWeapons = [], discardTools = []; let netScore = 0, spentResVal = 0;
  for (let g = 0; g < 5; g++) {
    let bestC = null, bestM = 0, bestN = 0, bestCo = 0, bestR = null;
    for (const name of CRAFT_PRIORITY) {
      const r = recipes[name]; if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon', ev = evalAddOrReplace(isW ? weapons : tools, name, r.kind, isW ? 3 : 2, null);
      if (ev.gain < -0.5) continue;
      let ds = 0; for (const ck in r.cost) ds += r.cost[ck] * resourceStrategicWeight(ck) * (res[ck] >= 2 ? 1.8 : 1.0);
      const co = recipeResourceCost(r.cost, res), m = ev.gain + ds * 1.4;
      if (m > bestM) { bestM = m; bestN = ev.gain - co; bestCo = co; bestC = name; bestR = ev; }
    }
    if (!bestC) break;
    const r = recipes[bestC]; for (const ck in r.cost) res[ck] -= r.cost[ck];
    if (r.kind === 'weapon') { weapons = bestR.nextBag; if (bestR.discarded) discardWeapons.push(bestR.discarded); }
    else { tools = bestR.nextBag; if (bestR.discarded) discardTools.push(bestR.discarded); }
    made.push(bestC); netScore += bestN; spentResVal += bestCo;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}
function getToolsAfterMoveB(player, node) {
  const su = node.shoeUses || 0, ru = node.ropeUses || 0; if (!su && !ru) return player.tools;
  const ct = player.tools.slice();
  for (let s = 0; s < su; s++) { const i = ct.indexOf('靴'); if (i >= 0) ct.splice(i, 1); }
  for (let r = 0; r < ru; r++) { const i = ct.indexOf('ロープ'); if (i >= 0) ct.splice(i, 1); }
  return ct;
}
function scorePlanComponentsB(player, node, ctx, readyCraftVal, crafted, attack, isVariant, isUnchW) {
  const pos = [node.x, node.y], posCell = node.cell !== undefined ? node.cell : (node.y * C + node.x);
  const tid = CELL_TYPE_ID[posCell], isV = (tid === 4);
  const su = node.shoeUses || 0, ru = node.ropeUses || 0, tc = 5 - (state.round % 5), isR5 = (tc === 5), isR4 = (tc === 1), isR3 = (tc === 2);
  let score = 0;
  if (tid === 2) score = W.forestGainMult * (ctx.resEV[1] + ctx.resEV[0]) * 0.5 - ((player.res.wood > 6 ? player.res.wood - 6 : 0) + (player.res.squirrel > 6 ? player.res.squirrel - 6 : 0)) * 0.5 * W.overflowPenalty;
  else if (tid === 3) { const ri = MOUNTAIN_RES_IDX[posCell], am = player.res[R[ri]]; score = W.mountainGainMult * ctx.resEV[ri] - (am > 6 ? am - 6 : 0) * W.overflowPenalty; }
  if (isV) score += crafted.netScore + W.villageBase;
  if (attack) score += attack.score;
  const threat = evaluateThreatFastB(player.heart, pos, posCell, ctx, attack);
  score -= threat;
  const dCenter = CENTER_DIST[posCell], km = attack ? attack.killedMask : 0, ki = attack ? attack.knockEnemyIdx : -1, kp = attack ? attack.knockPos : null;
  let remR = 0, remS = 0; for (const t of crafted.tools) { if (t === 'ロープ') remR++; else if (t === '靴') remS = 1; }
  let crownWinProb = 0, crownScore = 0, shoeCostMult = 1.0;
  if (isR5) {
    if (km !== 0 || ki >= 0) { fillR5CrownWinProbs(ctx.enemies, km, ki, kp, tmpCrownProbs); crownWinProb = tmpCrownProbs[dCenter]; }
    else crownWinProb = ctx.r5CrownProbs[dCenter];
    let sw = ctx.crownSwingValue, pl = ctx.myCrownLossRisk;
    if (isV && crafted.made.length > 0) { pl = calcMyCrownLossRisk(crafted.res); sw = CP.crownBaseValue + ctx.myCrownGain * CP.crownGainScale + pl * CP.crownDefenseScale; }
    crownScore = crownWinProb * sw * CP.crownR5Scale;
    if (crownWinProb > 0.75) crownScore += Math.min(dCenter, 4) * CP.crownR5SafetyBonus;
    if (isV && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - pl) * CP.crownSpendDefenseMult;
    if (su > 0 && crownWinProb >= 0.55) shoeCostMult = Math.max(0.45, 1.0 - CP.crownShoeRelief * crownWinProb);
  } else if (isR4) {
    crownWinProb = calcR4CrownProspect(posCell, remR, remS, ctx, km, ki, kp);
    let pl = ctx.myCrownLossRisk; if (isV && crafted.made.length > 0) pl = calcMyCrownLossRisk(crafted.res);
    crownScore = crownWinProb * ctx.crownSwingValue * CP.crownR4Scale + (14 - Math.min(14, DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14)) * 0.08;
    if (isV && crafted.made.length > 0) crownScore += (1.0 - crownWinProb) * Math.max(0, ctx.myCrownLossRisk - pl) * CP.crownSpendDefenseMult * 0.55;
  } else if (isR3) {
    crownScore = (14 - Math.min(14, DIST_COST_TO_CENTER[posCell] < 255 ? DIST_COST_TO_CENTER[posCell] : 14)) * CP.crownR3Scale * Math.min(2.0, 0.5 + ctx.crownSwingValue / 14.0);
  } else crownScore = (12 - dCenter) * W.crownNormalWeight;
  score += crownScore;
  if (!isV && readyCraftVal > 0 && DIST_TO_VILLAGE[posCell] < 255) score += readyCraftVal * W.villageApproachWeight / (1 + DIST_TO_VILLAGE[posCell] * 0.45);
  if (ctx.topNeedRes && !isV && DIST_TO_RES[ctx.topNeedRes][posCell] < 255) score += ctx.topNeedVal * W.resApproachWeight / (1 + DIST_TO_RES[ctx.topNeedRes][posCell] * 0.5);
  const remW = attack ? crafted.weapons.filter((_, idx) => idx !== attack.weaponIndex) : crafted.weapons;
  if (remW.length && W.nextTurnKillSetupWeight > 0) score += evaluateNextTurnKillSetupFastB(posCell, remW, crafted.tools, ctx, attack, (isUnchW && !attack) ? ctx.myHeldBits : -1);
  score += MOBILITY_SCORE[posCell] * W.mobilityWeight;
  score -= su * W.costShoe * shoeCostMult + ru * W.costRope + (node.estimatedDistance || 0) * W.distPenalty;
  return { x: node.x, y: node.y, cell: posCell, shoe: su > 0, shoeUses: su, rope: ru > 0, ropeUses: ru, estimatedDistance: node.estimatedDistance, score, crownWinProb, crownScore, threat, craft: crafted.made, discardWeapons: crafted.discardWeapons, discardTools: crafted.discardTools, attack, _crafted: crafted, _isVariant: !!isVariant };
}
function chooseBestVillagePlanV9(pos, posCell, player, curTools, ctx, isCrownSoon) {
  const baseCraft = greedyCraftFrom(player.res, player.weapons, curTools, null);
  const baseAtk = bestAttackAtV9(pos, posCell, baseCraft.res, baseCraft.weapons, baseCraft.tools, ctx, isCrownSoon, false);
  const baseThreat = evaluateThreatFastB(player.heart, pos, posCell, ctx, baseAtk);
  let bestPlan = { craft: baseCraft, attack: baseAtk, threat: baseThreat, comboScore: baseCraft.netScore + (baseAtk ? baseAtk.score : 0) - baseThreat };
  for (const name of WEAPON_RECIPES) {
    const meta = WEAPON_META[name]; if (!canAfford(player.res, meta.cost)) continue;
    if (!ctx.enemies.some(ec => canHitCellFast(posCell, ec.cell, meta.rid))) continue;
    const craftObj = craftWithSeedItemB(player.res, player.weapons, curTools, name, true); if (!craftObj) continue;
    const atk = bestAttackAtV9(pos, posCell, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, false);
    const threat = evaluateThreatFastB(player.heart, pos, posCell, ctx, atk);
    const cs = craftObj.netScore + (atk ? atk.score : 0) - threat;
    if (cs > bestPlan.comboScore) bestPlan = { craft: craftObj, attack: atk, threat, comboScore: cs };
  }
  return bestPlan;
}
function evaluateBasePlanV9(player, node, ctx, readyCraftVal) {
  const pos = [node.x, node.y], posCell = node.cell !== undefined ? node.cell : (node.y * C + node.x);
  const curTools = getToolsAfterMoveB(player, node), tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc === 1);
  if (CELL_TYPE_ID[posCell] === 4) {
    const vp = chooseBestVillagePlanV9(pos, posCell, player, curTools, ctx, isCrownSoon);
    return scorePlanComponentsB(player, node, ctx, readyCraftVal, vp.craft, vp.attack, false, false);
  }
  const crafted = { res: player.res, weapons: player.weapons, tools: curTools, made: EMPTY_MADE, discardWeapons: EMPTY_MADE, discardTools: EMPTY_MADE, netScore: 0, spentResVal: 0 };
  const attack = bestAttackAtV9(pos, posCell, player.res, player.weapons, curTools, ctx, isCrownSoon, true);
  return scorePlanComponentsB(player, node, ctx, readyCraftVal, crafted, attack, false, true);
}

function applyDamageSim(sim, targetIdx, dmg, attacker) {
  const q = sim.players[targetIdx]; if (!q.alive) return; q.heart -= dmg;
  if (q.heart <= 0) {
    q.heart = 0; q.alive = false;
    for (const k of R) { addResCap(attacker, k, q.res[k]); q.res[k] = 0; }
    for (const w of q.weapons) attacker.weapons.push(w); for (const t of q.tools) attacker.tools.push(t);
    q.weapons.length = 0; q.tools.length = 0; trimSimInv(attacker, null);
  }
}
function staticCrownScoreSim(sim, winnerIdx, k) {
  const winner = sim.players[winnerIdx]; let available = 0, leaderHeld = 0;
  for (let j = 0; j < 4; j++) { const p = sim.players[j]; if (j !== winnerIdx && p.alive) { available += p.res[k]; if (p.res[k] > leaderHeld) leaderHeld = p.res[k]; } }
  const cap = 8 - winner.res[k], take = Math.min(cap, available), waste = Math.max(0, available - cap);
  const ev = expectedResourceValue(winner.res, k), sw = resourceStrategicWeight(k);
  return { available, score: take * CP.crownChoiceTakeBoost * sw * (0.7 + ev * 0.16) + available * W.crownDenialWeight * CP.crownChoiceDenialMult * sw + leaderHeld * 0.28 * W.crownDenialWeight * sw - waste * W.crownWastePenalty };
}
function crownChoiceStaticSim(sim, winnerIdx) {
  let bestK = R[0], bestS = -1e18;
  for (const k of R) { const s = staticCrownScoreSim(sim, winnerIdx, k).score; if (s > bestS) { bestS = s; bestK = k; } }
  return bestK;
}
function crownChoiceValueNetSim(simSrc, winnerIdx) {
  let firstAlive = -1; for (let i = 0; i < 4; i++) if (simSrc.players[i].alive) { firstAlive = i; break; }
  if (firstAlive < 0) return R[0];
  const sim = SIM_POOL[10]; let anyAvail = false, bestK = R[0], bestVal = -1e18;
  for (const k of R) {
    const stInfo = staticCrownScoreSim(simSrc, winnerIdx, k); if (stInfo.available <= 0) continue;
    anyAvail = true; copyStateInto(sim, simSrc);
    const winP = sim.players[winnerIdx]; let got = 0;
    for (let j = 0; j < 4; j++) if (j !== winnerIdx && sim.players[j].alive) { got += sim.players[j].res[k]; sim.players[j].res[k] = 0; }
    addResCap(winP, k, got); sim.round = simSrc.round + 1; sim.current = firstAlive;
    const val = predictWinProbs(sim)[winnerIdx] * 100.0 + stInfo.score * S.crownStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestK = k; }
  }
  return anyAvail ? bestK : crownChoiceStaticSim(simSrc, winnerIdx);
}
function crownChoiceV9(winner) {
  const wIdx = state.players.indexOf(winner);
  if (wIdx < 0) return crownChoice(winner);
  return S.useVnCrownChoice ? crownChoiceValueNetSim(state, wIdx) : crownChoiceStaticSim(state, wIdx);
}
function chooseDiscardV9(player, kind, protectedName) {
  const bag = kind === 'weapon' ? player.weapons : player.tools;
  if (!S.useVnDiscard || bag.length <= 1) return pickBestDiscardIndex(bag, kind, protectedName || null);
  const pIdx = state.players.indexOf(player);
  if (pIdx < 0) return pickBestDiscardIndex(bag, kind, protectedName || null);
  let protCount = 0; if (protectedName) for (const x of bag) if (x === protectedName) protCount++;
  const candIndices = [], seen = new Set();
  for (let i = 0; i < bag.length; i++) {
    if (protectedName && bag[i] === protectedName && protCount <= 1) continue;
    if (seen.has(bag[i])) continue; seen.add(bag[i]); candIndices.push(i);
  }
  if (candIndices.length === 0) return bag.length - 1;
  if (candIndices.length === 1) return candIndices[0];
  let nextCur = pIdx, nextRound = state.round;
  if (!protectedName) {
    let nxt = pIdx; do { nxt = (nxt + 1) % 4; } while (!state.players[nxt].alive && nxt !== pIdx);
    if (nxt !== pIdx) { nextCur = nxt; if (nxt <= pIdx) nextRound = state.round + 1; }
  }
  const sim = SIM_POOL[11]; let bestIdx = candIndices[0], bestVal = -1e18;
  for (const idx of candIndices) {
    copyStateInto(sim, state);
    const sp = sim.players[pIdx], sBag = kind === 'weapon' ? sp.weapons : sp.tools;
    sBag.splice(idx, 1); sim.current = nextCur; sim.round = nextRound;
    const val = predictWinProbs(sim)[pIdx] * 100.0 + bagValue(sBag, kind) * S.discardStaticTieBreak;
    if (val > bestVal) { bestVal = val; bestIdx = idx; }
  }
  return bestIdx;
}
function runCrownSim(sim, rng) {
  let minD = 99; const alive = [];
  for (const p of sim.players) { if (!p.alive) continue; alive.push(p); const d = CENTER_DIST[p.pos[1] * C + p.pos[0]]; if (d < minD) minD = d; }
  if (alive.length <= 1) return;
  const cands = alive.filter(p => CENTER_DIST[p.pos[1] * C + p.pos[0]] === minD);
  const winner = cands.length === 1 ? cands[0] : cands[Math.floor(rng() * cands.length)];
  const k = S.useVnCrownInRollout ? crownChoiceValueNetSim(sim, winner.index) : crownChoiceStaticSim(sim, winner.index);
  let got = 0; for (const p of sim.players) if (p !== winner && p.alive) { got += p.res[k]; p.res[k] = 0; }
  addResCap(winner, k, got);
}
function withSimState(sim, fn) { const orig = state; state = sim; try { return fn(); } finally { state = orig; } }
function chooseFastPlanSim(sim, playerIndex, roll) {
  return withSimState(sim, () => {
    const player = sim.players[playerIndex], ctx = buildTurnContextFast(playerIndex);
    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
    const stops = fastEnumerateStops(player, roll); if (!stops.length) return null;
    let best = null;
    for (let i = 0; i < stops.length; i++) { const pl = evaluateBasePlanV9(player, stops[i], ctx, readyCraftVal); if (!best || pl.score > best.score) best = pl; }
    return best;
  });
}
function pickTopMPlansSim(sim, playerIndex, roll, topM, includeHold) {
  return withSimState(sim, () => {
    const player = sim.players[playerIndex], ctx = buildTurnContextFast(playerIndex);
    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
    const stops = fastEnumerateStops(player, roll); if (!stops.length) return [];
    const top = [];
    for (let i = 0; i < stops.length; i++) {
      const pl = evaluateBasePlanV9(player, stops[i], ctx, readyCraftVal);
      if (top.length < topM) { top.push(pl); let j = top.length - 1; while (j > 0 && top[j].score > top[j-1].score) { const t = top[j]; top[j] = top[j-1]; top[j-1] = t; j--; } }
      else if (pl.score > top[topM-1].score) { top[topM-1] = pl; let j = topM - 1; while (j > 0 && top[j].score > top[j-1].score) { const t = top[j]; top[j] = top[j-1]; top[j-1] = t; j--; } }
    }
    if (includeHold && top.length > 0 && top[0].attack && !top[0].attack.killedMask) {
      top.push(scorePlanComponentsB(player, top[0], ctx, readyCraftVal, top[0]._crafted, null, true, false));
    }
    return top;
  });
}
function applyPlanSim(sim, cur, plan, rng, expectedSquare) {
  const p = sim.players[cur];
  if (plan) {
    const su = plan.shoeUses || 0, ru = plan.ropeUses || 0;
    for (let s = 0; s < su; s++) { const i = p.tools.indexOf('靴'); if (i >= 0) p.tools.splice(i, 1); }
    for (let r = 0; r < ru; r++) { const i = p.tools.indexOf('ロープ'); if (i >= 0) p.tools.splice(i, 1); }
    p.pos[0] = plan.x; p.pos[1] = plan.y;
    const pCell = plan.y * C + plan.x, tid = CELL_TYPE_ID[pCell];
    if (tid === 2) {
      if (expectedSquare) { addResCap(p, 'squirrel', 1); addResCap(p, 'wood', 1); }
      else { const d = 1 + Math.floor(rng() * 6); addResCap(p, (d & 1) ? 'squirrel' : 'wood', Math.ceil(d / 2)); }
    } else if (tid === 3) {
      const mk = R[MOUNTAIN_RES_IDX[pCell]];
      if (expectedSquare) addResCap(p, mk, 1);
      else { const d = 1 + Math.floor(rng() * 6); if (d > 1) addResCap(p, mk, d <= 3 ? 1 : d <= 5 ? 2 : 3); }
    } else if (tid === 4 && plan.craft && plan.craft.length) {
      for (const name of plan.craft) { const r = recipes[name]; if (!r || !canAfford(p.res, r.cost)) continue; for (const ck in r.cost) p.res[ck] -= r.cost[ck]; (r.kind === 'weapon' ? p.weapons : p.tools).push(name); }
      if (plan.discardWeapons) for (const dn of plan.discardWeapons) { if (p.weapons.length <= 3) break; const i = p.weapons.indexOf(dn); if (i >= 0) p.weapons.splice(i, 1); }
      if (plan.discardTools) for (const dn of plan.discardTools) { if (p.tools.length <= 2) break; const i = p.tools.indexOf(dn); if (i >= 0) p.tools.splice(i, 1); }
      trimSimInv(p, plan.attack ? plan.attack.weapon : null);
    }
    if (plan.attack) {
      const atk = plan.attack; let wi = atk.weaponIndex;
      if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
      if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
        const meta = WEAPON_META[atk.weapon]; p.weapons.splice(wi, 1);
        if (meta.isBomb) {
          const dir = atk.dir || cardinalDirs[0], bx = p.pos[0] + dir.dx * 3, by = p.pos[1] + dir.dy * 3;
          if (bx >= 0 && bx <= 12 && by >= 0 && by <= 12) for (let j = 0; j < 4; j++) { if (j === cur) continue; const q = sim.players[j]; if (q.alive && Math.abs(q.pos[0] - bx) + Math.abs(q.pos[1] - by) <= 1) applyDamageSim(sim, j, meta.dmg, p); }
        } else {
          const ti = atk.targetIndex, t = sim.players[ti];
          if (t && t.alive && canHitCellFast(pCell, t.pos[1] * C + t.pos[0], meta.rid)) {
            const dx = t.pos[0] - p.pos[0], dy = t.pos[1] - p.pos[1];
            applyDamageSim(sim, ti, meta.dmg, p);
            if (meta.knock && t.alive) {
              const dest = hammerLandingPosDir(p.pos, t.pos, (dx === 0 && dy === 0) ? (atk.dir || smartHammerDirSim(sim, t)) : null);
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
  let next = cur; do { next = (next + 1) % 4; } while (!sim.players[next].alive && next !== cur);
  if (next <= cur) { if (sim.round % 5 === 0) runCrownSim(sim, rng); sim.round++; }
  sim.current = next;
}
function evaluateStateValue(sim, meIdx) {
  const me = sim.players[meIdx];
  if (sim.winner === meIdx) return 100.5 - sim.round * 0.004;
  if (!me.alive) return -0.5 + sim.round * 0.004;
  return predictWinProbs(sim)[meIdx] * 100.0;
}
function evaluateStateProbsVecB(sim, outVec) {
  if (sim.winner !== null && sim.winner !== undefined) { outVec[0]=0; outVec[1]=0; outVec[2]=0; outVec[3]=0; outVec[sim.winner]=1.0; return outVec; }
  const p = predictWinProbs(sim); outVec[0]=p[0]; outVec[1]=p[1]; outVec[2]=p[2]; outVec[3]=p[3]; return outVec;
}
function planSignatureB(pl) {
  const cr = (pl.craft && pl.craft.length) ? pl.craft.join(',') : '';
  const ak = pl.attack ? (pl.attack.weapon + ':' + pl.attack.targetIndex + ':' + (pl.attack.dir ? pl.attack.dir.n : '')) : 'NONE';
  return pl.x + ',' + pl.y + ',' + (pl.shoeUses || 0) + ',' + (pl.ropeUses || 0) + '|' + cr + '|' + ak;
}
function generateVillageVariantsB(player, base, ctx, readyCraftVal, isCrownSoon, pushVariant) {
  const resSum = player.res.squirrel + player.res.wood + player.res.iron + player.res.powder + player.res.crystal;
  if (resSum <= 0) return;
  const pos = [base.x, base.y], posCell = base.cell, curTools = getToolsAfterMoveB(player, base);
  const seen = new Set([(base.craft || []).join(',')]);
  const tryCraft = craftObj => {
    if (!craftObj) return; const ck = craftObj.made.join(','); if (seen.has(ck)) return; seen.add(ck);
    const atk = bestAttackAtV9(pos, posCell, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, false);
    pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, craftObj, atk, true, false));
    if (atk && !atk.killedMask) pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, craftObj, null, true, false));
  };
  tryCraft({ res: { ...player.res }, weapons: player.weapons.slice(), tools: curTools.slice(), made: [], discardWeapons: [], discardTools: [], netScore: 0, spentResVal: 0 });
  if (canAfford(player.res, recipes['靴'].cost)) tryCraft(craftWithSeedItemB(player.res, player.weapons, curTools, '靴', false));
  if (canAfford(player.res, recipes['ロープ'].cost)) tryCraft(craftWithSeedItemB(player.res, player.weapons, curTools, 'ロープ', false));
  for (const wn of ALT_WEAPON_ORDER) {
    if (!canAfford(player.res, recipes[wn].cost)) continue;
    if (base.craft && base.craft.length > 0 && base.craft[0] === wn) continue;
    tryCraft(craftWithSeedItemB(player.res, player.weapons, curTools, wn, false));
  }
  if (isCrownSoon && (base.crownWinProb || 0) < 0.45 && resSum >= 2) tryCraft(craftCrownDumpB(player.res, player.weapons, curTools));
}
function selectCandidatesV9B(ranked, player, playerIndex, ctx, readyCraftVal, roll) {
  const aliveCount = ctx.aliveCount, baseK = aliveCount === 2 ? S.duelTopK : S.rolloutTopK;
  const selected = ranked.slice(0, baseK), pickedSig = new Set(selected.map(planSignatureB)), rest = ranked.slice(baseK);
  if (rest.length > 0) {
    if (aliveCount >= 3) {
      const crownRem = (5 - (state.round % 5)) % 5;
      if ((crownRem === 0 || crownRem === 1) && S.crownExtraK > 0) {
        const scored = [];
        for (const c of rest) { if ((c.crownWinProb || 0) < 0.15) continue; scored.push({ c, s: (c.crownWinProb || 0) * 26.0 - (c.threat || 0) * 0.45 + (c.attack ? c.attack.score * 0.35 : 0) }); }
        scored.sort((a, b) => b.s - a.s);
        let added = 0; for (let i = 0; i < scored.length && added < S.crownExtraK; i++) { const sig = planSignatureB(scored[i].c); if (!pickedSig.has(sig)) { selected.push(scored[i].c); pickedSig.add(sig); added++; } }
      }
    } else if (aliveCount === 2 && S.duelChaseExtraK > 0) {
      const opp = state.players.find((q, i) => i !== playerIndex && q.alive);
      if (opp) {
        const myHas2 = player.weapons.some(wn => WEAPON_META[wn] && WEAPON_META[wn].dmg >= 2);
        if (player.heart > opp.heart || (player.heart === opp.heart && myHas2 && player.weapons.length >= opp.weapons.length)) {
          const scored = rest.map(c => ({ c, s: -(Math.abs(c.x - opp.pos[0]) + Math.abs(c.y - opp.pos[1])) * 2.5 - (c.threat || 0) * 0.6 + (c.attack ? c.attack.score * 0.5 : 0) })).sort((a, b) => b.s - a.s);
          let added = 0; for (let i = 0; i < scored.length && added < S.duelChaseExtraK; i++) { const sig = planSignatureB(scored[i].c); if (!pickedSig.has(sig)) { selected.push(scored[i].c); pickedSig.add(sig); added++; } }
        }
      }
    }
  }
  if (!S.enableVariants || selected.length === 0) return selected;

  const tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc === 1);
  const variantPool = [], variantSigs = new Set(pickedSig);
  const pushVariant = pl => { if (!pl) return; const sig = planSignatureB(pl); if (variantSigs.has(sig)) return; variantSigs.add(sig); variantPool.push(pl); };
  const scanCount = Math.min(selected.length, S.variantStopScanK);
  let villageScanned = false;
  for (let si = 0; si < scanCount; si++) {
    const base = selected[si], crafted = base._crafted, pos = [base.x, base.y], posCell = base.cell;
    if (base.attack && (!base.attack.killedMask || (player.heart <= 2 && base.threat >= 8.0))) pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, null, true, false));
    const allAtks = enumerateAttacksAtV9(pos, posCell, crafted.res, crafted.weapons, crafted.tools, ctx, isCrownSoon);
    if (allAtks.length > 0) {
      const baseAtk = base.attack;
      if (!baseAtk) pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, allAtks[0], true, false));
      else {
        const addedTargets = new Set([baseAtk.targetIndex]); let addedAltW = false, addedAltDir = false;
        for (const a of allAtks) {
          if (a.weapon === baseAtk.weapon && a.targetIndex === baseAtk.targetIndex && ((a.dir ? a.dir.n : '') === (baseAtk.dir ? baseAtk.dir.n : ''))) continue;
          if (!addedTargets.has(a.targetIndex)) { addedTargets.add(a.targetIndex); pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, a, true, false)); }
          else if (a.targetIndex === baseAtk.targetIndex && a.weapon !== baseAtk.weapon && !addedAltW) { addedAltW = true; pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, a, true, false)); }
          else if (a.weapon === baseAtk.weapon && a.dir && (!baseAtk.dir || a.dir.n !== baseAtk.dir.n) && !addedAltDir) { addedAltDir = true; pushVariant(scorePlanComponentsB(player, base, ctx, readyCraftVal, crafted, a, true, false)); }
        }
      }
    }
    if (CELL_TYPE_ID[posCell] === 4) { villageScanned = true; generateVillageVariantsB(player, base, ctx, readyCraftVal, isCrownSoon, pushVariant); }
  }
  if (!villageScanned) for (let si = scanCount; si < selected.length; si++) if (CELL_TYPE_ID[selected[si].cell] === 4) { generateVillageVariantsB(player, selected[si], ctx, readyCraftVal, isCrownSoon, pushVariant); break; }

  const gateRng = createRng((state.round * 2654435761 + playerIndex * 131 + roll * 17) >>> 0);
  const sGate = SIM_POOL[9]; let bestBaseVn = -1e18;
  for (const c of selected) {
    copyStateInto(sGate, state); applyPlanSim(sGate, playerIndex, c, gateRng, true);
    if (sGate.winner === playerIndex) return [c];
    const v = evaluateStateValue(sGate, playerIndex); c._vn1 = v; if (v > bestBaseVn) bestBaseVn = v;
  }
  if (variantPool.length > 0) {
    const scoredV = [];
    for (const vp of variantPool) {
      copyStateInto(sGate, state); applyPlanSim(sGate, playerIndex, vp, gateRng, true);
      if (sGate.winner === playerIndex) return [vp];
      const v = evaluateStateValue(sGate, playerIndex); vp._vn1 = v;
      if (v >= bestBaseVn - S.variantVnMargin) scoredV.push({ vp, v });
    }
    scoredV.sort((a, b) => b.v - a.v);
    const maxExtras = aliveCount === 2 ? S.maxVariantExtrasDuel : S.maxVariantExtrasMulti;
    for (let i = 0; i < scoredV.length && i < maxExtras; i++) selected.push(scoredV[i].vp);
  }
  return selected;
}

function computeActionPriorsB(plans, sim, cur, isRoot) {
  const M = plans.length, priors = new Float32Array(M);
  if (M === 1) { priors[0] = 1.0; return priors; }
  const polP = new Float32Array(M);
  if (S.usePolicyNetPrior && VN9_BUNDLE.policy) {
    vn9ScorePlansWithPolicyNet(plans, sim, cur, tmpPolLogitsB);
    const invT = 1.0 / Math.max(0.1, S.mctsPolicyTemp); let maxZ = -1e30;
    for (let i = 0; i < M; i++) { const z = tmpPolLogitsB[i] * invT; polP[i] = z; if (z > maxZ) maxZ = z; }
    let eSum = 0; for (let i = 0; i < M; i++) { const e = Math.exp(polP[i] - maxZ); polP[i] = e; eSum += e; }
    for (let i = 0; i < M; i++) polP[i] /= eSum;
  } else {
    const invT = 1.0 / Math.max(0.5, S.mctsStaticTemp); let maxS = -1e30;
    for (let i = 0; i < M; i++) if (plans[i].score > maxS) maxS = plans[i].score;
    let eSum = 0; for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-12, (plans[i].score - maxS) * invT)); polP[i] = e; eSum += e; }
    for (let i = 0; i < M; i++) polP[i] /= eSum;
  }
  if (!isRoot || plans[0]._vn1 === undefined) { for (let i = 0; i < M; i++) priors[i] = polP[i]; return priors; }
  const vnP = new Float32Array(M), invTvn = 1.0 / Math.max(0.01, S.mctsRootTemp); let maxV = -1e30;
  for (let i = 0; i < M; i++) { const v = (plans[i]._vn1 || 0) * 0.01; if (v > maxV) maxV = v; }
  let eSum = 0; for (let i = 0; i < M; i++) { const e = Math.exp(Math.max(-12, ((plans[i]._vn1 || 0) * 0.01 - maxV) * invTvn)); vnP[i] = e; eSum += e; }
  for (let i = 0; i < M; i++) vnP[i] /= eSum;
  const wV = S.mctsRootVnPriorWeight, wP = S.mctsRootPolPriorWeight, wSum = wV + wP;
  for (let i = 0; i < M; i++) priors[i] = (wV * vnP[i] + wP * polP[i]) / wSum;
  return priors;
}

function searchMultiplayerMaxNMCTSB(rootSim, playerIndex, aliveCount, candidates, budgetMs) {
  const t0 = Date.now(), K = candidates.length;
  const baseSeed = ((Date.now() & 0xffffff) ^ (rootSim.round * 2654435761) ^ (playerIndex * 97)) >>> 0;
  const mRng = createRng(baseSeed);
  const crownRem = (5 - (rootSim.round % 5)) % 5;
  const totalSims = (crownRem <= 1) ? S.mctsCrownSimulations : S.mctsSimulations;
  const cpuct = S.mctsCpuct, maxDepth = S.mctsMaxDepth;
  const leafRollH = S.mctsLeafRolloutPlies || 0, leafRollW = S.mctsLeafRolloutWeight || 0.35;
  const leafProbs = new Float32Array(4), rollProbs = new Float32Array(4);

  function makeShuffledDice() {
    const a = [1,2,3,4,5,6];
    for (let i = 5; i > 0; i--) { const j = Math.floor(mRng() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }
  function evalLeaf4P(sim) {
    if (sim.winner !== null && sim.winner !== undefined) { leafProbs[0]=0; leafProbs[1]=0; leafProbs[2]=0; leafProbs[3]=0; leafProbs[sim.winner]=1.0; return leafProbs; }
    evaluateStateProbsVecB(sim, leafProbs);
    if (leafRollH > 0) {
      const rSim = copyStateInto(SIM_POOL[12], sim);
      for (let ply = 0; ply < leafRollH && rSim.winner === null; ply++) {
        const cur = rSim.current, p = rSim.players[cur]; if (!p.alive) break;
        const d = 1 + Math.floor(mRng() * 6);
        if (d === 1) { const ex = 1 + Math.floor(mRng() * 6); addResCap(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }
        const pl = chooseFastPlanSim(rSim, cur, d);
        applyPlanSim(rSim, cur, pl, mRng, false);
      }
      evaluateStateProbsVecB(rSim, rollProbs);
      const w1 = 1.0 - leafRollW;
      for (let i = 0; i < 4; i++) leafProbs[i] = w1 * leafProbs[i] + leafRollW * rollProbs[i];
    }
    return leafProbs;
  }
  function createChanceNode(sim) {
    const term = (sim.winner !== null && sim.winner !== undefined);
    let termProbs = null; if (term) { termProbs = new Float32Array(4); termProbs[sim.winner] = 1.0; }
    return { simState: sim, terminal: term, termProbs, visits: 0, dieOrder: term ? null : makeShuffledDice(), dieNodes: term ? null : [null,null,null,null,null,null] };
  }
  function createDecisionNode(sim, cur, roll, actions, isRoot) {
    const M = actions.length;
    return { simState: sim, cur, roll, actions, priors: computeActionPriorsB(actions, sim, cur, isRoot), children: new Array(M).fill(null), childN: new Int32Array(M), childW: new Float64Array(M * 4), totalN: 0 };
  }

  const rootNode = createDecisionNode(rootSim, playerIndex, 0, candidates, true);
  const pathNodes = [], pathActs = [];
  for (let simIdx = 0; simIdx < totalSims; simIdx++) {
    if ((simIdx & 15) === 0 && simIdx >= K && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    pathNodes.length = 0; pathActs.length = 0;
    let dNode = rootNode, depth = 0, leafVal = null;
    while (true) {
      const cur = dNode.cur, M = dNode.actions.length, sqrtN = Math.sqrt(dNode.totalN + 1);
      let bestA = 0, bestScore = -1e18;
      for (let a = 0; a < M; a++) {
        const n = dNode.childN[a];
        const q = n > 0 ? (dNode.childW[a * 4 + cur] / n) : (dNode.totalN > 0 ? (1.0 / aliveCount) : 0.25);
        const sc = q + cpuct * dNode.priors[a] * sqrtN / (1 + n);
        if (sc > bestScore) { bestScore = sc; bestA = a; }
      }
      pathNodes.push(dNode); pathActs.push(bestA);
      let cNode = dNode.children[bestA];
      if (!cNode) {
        const nextSim = cloneStateFast(dNode.simState);
        applyPlanSim(nextSim, cur, dNode.actions[bestA], mRng, true);
        cNode = createChanceNode(nextSim); dNode.children[bestA] = cNode; cNode.visits = 1;
        leafVal = cNode.terminal ? cNode.termProbs : evalLeaf4P(nextSim);
        break;
      }
      cNode.visits++;
      if (cNode.terminal) { leafVal = cNode.termProbs; break; }
      depth++;
      if (depth >= maxDepth) { leafVal = evalLeaf4P(cNode.simState); break; }
      const roll = cNode.dieOrder[(cNode.visits - 2) % 6];
      let nextDNode = cNode.dieNodes[roll - 1];
      if (!nextDNode) {
        const rolledSim = cloneStateFast(cNode.simState), nextCur = rolledSim.current;
        if (roll === 1) { const ex = 1 + Math.floor(mRng() * 6); addResCap(rolledSim.players[nextCur], ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }
        const subPlans = pickTopMPlansSim(rolledSim, nextCur, roll, S.mctsInternalM, !!S.mctsInternalHold);
        if (!subPlans.length) { leafVal = evalLeaf4P(rolledSim); break; }
        nextDNode = createDecisionNode(rolledSim, nextCur, roll, subPlans, false);
        cNode.dieNodes[roll - 1] = nextDNode;
      }
      dNode = nextDNode;
    }
    const v0 = leafVal[0], v1 = leafVal[1], v2 = leafVal[2], v3 = leafVal[3];
    for (let pi = 0; pi < pathNodes.length; pi++) {
      const dn = pathNodes[pi], a = pathActs[pi], wo = a * 4;
      dn.totalN++; dn.childN[a]++;
      dn.childW[wo] += v0; dn.childW[wo+1] += v1; dn.childW[wo+2] += v2; dn.childW[wo+3] += v3;
    }
  }
  let maxN = 0; for (let a = 0; a < K; a++) if (rootNode.childN[a] > maxN) maxN = rootNode.childN[a];
  const minReqN = Math.max(1, Math.floor(maxN * S.mctsMinVisitsRatio));
  let bestIdx = 0, bestVal = -1e18;
  for (let a = 0; a < K; a++) {
    const n = rootNode.childN[a]; if (n < minReqN) continue;
    const sc = (rootNode.childW[a * 4 + playerIndex] / n) - S.mctsLcbBeta / Math.sqrt(n);
    if (sc > bestVal) { bestVal = sc; bestIdx = a; }
  }
  const bn = rootNode.childN[bestIdx];
  const winPct = bn > 0 ? Math.max(0, Math.min(100, (rootNode.childW[bestIdx * 4 + playerIndex] / bn) * 100.0)) : 25;
  return { best: candidates[bestIdx], winPct, mode: 'VN9-MCTS×' + rootNode.totalN + '(最有力' + bn + '回)' };
}

function searchDuelMinMaxExpectimax(rootSim, playerIndex, candidates, budgetMs) {
  const t0 = Date.now();
  let oppIdx = -1; for (let i = 0; i < 4; i++) if (i !== playerIndex && rootSim.players[i].alive) { oppIdx = i; break; }
  if (oppIdx < 0) return { best: candidates[0], winPct: 100, mode: 'duel' };
  const rng = createRng((rootSim.round * 2654435761 + playerIndex * 97) >>> 0);
  const topScore = candidates[0].score, K = candidates.length;
  const priors = new Float64Array(K), order = new Array(K);
  for (let ci = 0; ci < K; ci++) { const c = candidates[ci], mp = c._isVariant ? S.variantPriorMaxPenalty : S.priorMaxPenalty; priors[ci] = Math.max(-mp, Math.min(0, S.duelPrior * (c.score - topScore))); order[ci] = ci; }
  if (S.duelUsePruning) order.sort((a, b) => ((candidates[b]._vn1 || 0) + priors[b]) - ((candidates[a]._vn1 || 0) + priors[a]));
  const meP = rootSim.players[playerIndex], oppP = rootSim.players[oppIdx];
  const isCrit = (meP.heart <= 1 || oppP.heart <= 1 || manhattan(meP.pos, oppP.pos) <= 5);
  const oppTopM = isCrit ? S.duelOppTopMCritical : S.duelOppTopM, myTopM = S.duelMyReplyTopM;
  const secondRolls = S.duel2ndPlyRolls >= 6 ? [1,2,3,4,5,6] : S.duel2ndPlyRolls <= 2 ? [3,4] : [1,3,4,6];
  const nSec = secondRolls.length, V_MIN = -0.5, V_MAX = 100.5, usePrune = !!S.duelUsePruning;
  const s1 = SIM_POOL[1], sOppBase = SIM_POOL[2], sOppAfter = SIM_POOL[3], sMeBase = SIM_POOL[4], sMeAfter = SIM_POOL[5];
  let best = candidates[order[0]], bestTotal = -1e18, bestWinPct = 50;
  for (let oi = 0; oi < K; oi++) {
    const ci = order[oi], cand = candidates[ci];
    if (oi > 0 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    copyStateInto(s1, rootSim); applyPlanSim(s1, playerIndex, cand, rng, true);
    if (s1.winner === playerIndex) return { best: cand, winPct: 100, mode: 'duel-win' };
    const reqExpVal = bestTotal - priors[ci]; let sumOpp = 0, prunedCand = false;
    for (let oppRoll = 1; oppRoll <= 6; oppRoll++) {
      const remOpp = 6 - oppRoll, oppCutBelow = usePrune ? (reqExpVal * 6.0 - sumOpp - remOpp * V_MAX) : -1e18;
      copyStateInto(sOppBase, s1); if (oppRoll === 1) addResCap(sOppBase.players[oppIdx], 'iron', 1);
      const oppPlans = oppTopM <= 1 ? [chooseFastPlanSim(sOppBase, oppIdx, oppRoll)].filter(Boolean) : pickTopMPlansSim(sOppBase, oppIdx, oppRoll, oppTopM, !!S.duelIncludeOppHold);
      if (!oppPlans.length) { sumOpp += evaluateStateValue(sOppBase, playerIndex); continue; }
      let minVal = V_MAX + 1.0;
      for (let opi = 0; opi < oppPlans.length; opi++) {
        copyStateInto(sOppAfter, sOppBase); applyPlanSim(sOppAfter, oppIdx, oppPlans[opi], rng, true);
        let valForOpp;
        if (sOppAfter.winner === oppIdx || !sOppAfter.players[playerIndex].alive) valForOpp = -0.5 + sOppAfter.round * 0.004;
        else if (sOppAfter.winner === playerIndex) valForOpp = 100.5 - sOppAfter.round * 0.004;
        else if (!S.duelUse2ndPly) valForOpp = evaluateStateValue(sOppAfter, playerIndex);
        else {
          let sumMe = 0, betaCut2 = false;
          for (let ri = 0; ri < nSec; ri++) {
            const mr = secondRolls[ri], remMe = nSec - 1 - ri;
            if (usePrune && (sumMe + (remMe + 1) * V_MIN) >= minVal * nSec) { betaCut2 = true; break; }
            copyStateInto(sMeBase, sOppAfter); if (mr === 1) addResCap(sMeBase.players[playerIndex], 'iron', 1);
            let bestR;
            if (myTopM <= 1) { const myNext = chooseFastPlanSim(sMeBase, playerIndex, mr); copyStateInto(sMeAfter, sMeBase); applyPlanSim(sMeAfter, playerIndex, myNext, rng, true); bestR = evaluateStateValue(sMeAfter, playerIndex); }
            else {
              const myPlans = pickTopMPlansSim(sMeBase, playerIndex, mr, myTopM, false);
              if (!myPlans.length) bestR = evaluateStateValue(sMeBase, playerIndex);
              else {
                bestR = -1e18; const meCutAbove = usePrune ? (minVal * nSec - sumMe - remMe * V_MIN) : 1e18;
                for (let mpi = 0; mpi < myPlans.length; mpi++) { copyStateInto(sMeAfter, sMeBase); applyPlanSim(sMeAfter, playerIndex, myPlans[mpi], rng, true); const rv = evaluateStateValue(sMeAfter, playerIndex); if (rv > bestR) { bestR = rv; if (bestR >= meCutAbove) break; } }
              }
            }
            sumMe += bestR; if (usePrune && (sumMe + remMe * V_MIN) >= minVal * nSec) { betaCut2 = true; break; }
          }
          valForOpp = betaCut2 ? minVal : (sumMe / nSec);
        }
        if (valForOpp < minVal) { minVal = valForOpp; if (usePrune && minVal <= oppCutBelow) { prunedCand = true; break; } }
      }
      if (prunedCand) break;
      sumOpp += minVal;
    }
    if (!prunedCand) { const expVal = sumOpp / 6.0, total = expVal + priors[ci]; if (total > bestTotal) { bestTotal = total; best = cand; bestWinPct = Math.max(0, Math.min(100, expVal)); } }
  }
  return { best, winPct: bestWinPct, mode: 'VN9-MinMax(' + oppTopM + '×' + myTopM + ')' };
}

function choosePlanV9(player, roll) {
  const playerIndex = state.players.indexOf(player);
  const ctx = buildTurnContextFast(playerIndex);
  const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
  const ranked = fastEnumerateStops(player, roll).map(n => evaluateBasePlanV9(player, n, ctx, readyCraftVal)).sort((a, b) => b.score - a.score);
  if (!ranked.length) return null;
  const candidates = selectCandidatesV9B(ranked, player, playerIndex, ctx, readyCraftVal, roll);
  let chosen = candidates[0], searchMeta = '';
  if (candidates.length > 1) {
    const rootSim = copyStateInto(SIM_POOL[7], state);
    const budget = S.timeBudgetMs;
    const res = ctx.aliveCount === 2
      ? searchDuelMinMaxExpectimax(rootSim, playerIndex, candidates, budget)
      : searchMultiplayerMaxNMCTSB(rootSim, playerIndex, ctx.aliveCount, candidates, budget);
    chosen = res.best;
    searchMeta = ' [' + res.mode + ' 勝率' + res.winPct.toFixed(1) + '%]';
  }
  const ordered = [chosen, ...ranked.filter(c => c !== chosen)];
  for (const plan of ordered) {
    const su = plan.shoeUses || 0;
    const path = findExactPath(player.pos, plan, roll + su * 3);
    if (path) return { ...plan, path, searchMeta };
  }
  return null;
}

async function trimPlayerOverflowV9(p, plan) {
  if (plan && plan.discardWeapons && plan.discardWeapons.length) for (const name of plan.discardWeapons) { if (p.weapons.length <= 3) break; const i = p.weapons.indexOf(name); if (i >= 0) { discardItem('weapon', i, true); await wait(100); } }
  if (plan && plan.discardTools && plan.discardTools.length) for (const name of plan.discardTools) { if (p.tools.length <= 2) break; const i = p.tools.indexOf(name); if (i >= 0) { discardItem('tool', i, true); await wait(100); } }
  const protW = (plan && plan.attack) ? plan.attack.weapon : null;
  while (p.weapons.length > 3) { discardItem('weapon', chooseDiscardV9(p, 'weapon', protW), true); await wait(100); }
  while (p.tools.length > 2) { discardItem('tool', chooseDiscardV9(p, 'tool', null), true); await wait(100); }
}

async function executePlanV9(plan) {
  const p = state.players[state.current];
  const su = plan.shoeUses || 0;
  for (let s = 0; s < su; s++) { if (p.tools.includes('靴')) { selectTool('靴'); await wait(160); } }
  for (const step of plan.path) {
    if (state.phase !== 'move') break;
    if (step.rope) { if (!p.tools.includes('ロープ')) break; state.tool = 'ロープ'; } else state.tool = null;
    await moveTo(step.x, step.y); await wait(AI.delay);
  }
  if (state.phase === 'move' && (cellType(...p.pos) === 'village' || (isEdgeStop(...p.pos) && state.moves === 1))) await stopMoving();
  if (state.phase !== 'action') return;
  if (cellType(...p.pos) === 'village') {
    for (const name of plan.craft) { const r = recipes[name]; if (!r || !Object.entries(r.cost).every(([k, v]) => p.res[k] >= v)) break; makeItem(name); await wait(120); }
    if (p.weapons.length > 3 || p.tools.length > 2) await trimPlayerOverflowV9(p, plan);
  }
  const atk = plan.attack;
  if (atk) {
    let wi = atk.weaponIndex;
    if (wi < 0 || wi >= p.weapons.length || p.weapons[wi] !== atk.weapon) wi = p.weapons.indexOf(atk.weapon);
    if (wi >= 0 && wi < p.weapons.length && p.weapons[wi] === atk.weapon) {
      const r = recipes[atk.weapon]; let valid = false;
      if (r && r.range === 'bomb') { const d = atk.dir || cardinalDirs[0], bx = p.pos[0] + d.dx * 3, by = p.pos[1] + d.dy * 3; valid = (bx >= 0 && bx <= 12 && by >= 0 && by <= 12); }
      else if (r) { const t = state.players[atk.targetIndex]; valid = !!(t && t.alive && canHitAt(p.pos, t.pos, atk.weapon)); }
      if (valid) {
        AI.nextBombDir = (r.range === 'bomb') ? (atk.dir || null) : null;
        AI.nextHammerDir = (r.knock) ? (atk.dir || null) : null;
        weaponSel.value = wi; targetSel.value = atk.targetIndex;
        window.attack(r.knock ? (atk.dir || null) : null);
        AI.nextBombDir = null; AI.nextHammerDir = null;
        await wait(AI.delay);
        if (!state.winner && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowV9(p, null);
      }
    }
  }
}

async function takeTurnV9() {
  if (cpuBusy || state.winner) return;
  const p = state.players[state.current];
  if (!p || !p.isCPU) return;
  cpuBusy = true;
  try {
    if (state.phase === 'roll') await rollDice();
    await wait(15);
    const plan = choosePlanV9(p, state.moves);
    if (plan) { log(p.name + 'のv9.0探索 ' + plan.score.toFixed(2) + (plan.searchMeta || '') + '：' + key(plan.x, plan.y) + 'へ移動'); await executePlanV9(plan); }
    else { log(p.name + 'は停止可能マスを見つけられませんでした。'); if (state.phase === 'move') { state.moves = 0; state.phase = 'action'; await resolveSquare(); } }
    if (!state.winner && state.players[state.current] === p && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowV9(p, null);
    if (!state.winner && state.players[state.current] === p && state.phase === 'action') await endTurn();
  } catch (e) {
    console.error(e); log('CPUエラー：' + e.message);
    if (state.players[state.current] === p) await endTurn();
  } finally { cpuBusy = false; queueCPU(); }
}

AI.enumerateStops = fastEnumerateStops; AI.choosePlan = choosePlanV9; AI.chooseDiscard = chooseDiscardV9;
AI.takeTurn = takeTurnV9; AI.crownChoice = crownChoiceV9; AI.findExactPath = findExactPath;
AI.predictWinProbs = predictWinProbs; AI.searchConfig = S;
window.MaterialSurvivalAIs = window.MaterialSurvivalAIs || {};
window.MaterialSurvivalAIs['v9.0'] = AI;
window.MaterialSurvivalAI = AI;
})();

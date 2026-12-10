/* 素材サバイバル CPU v8.4 (高速ビットマスク評価 + タイマン真Min-Max Expectimax + 複線探索・全判断ValueNet) */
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
const AI = { id: 'v8.4', label: 'v8.4(激強)', version: '8.4.0-step2-minmax', delay: 280, weights: W, crownParams: CP, nextBombDir: null, nextHammerDir: null };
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
let activePersona = null;
function personaResNeed(amt) {
  if (amt >= 7) return 0;
  if (amt >= 5) return 0.12;
  if (amt >= 3) return 0.40;
  if (amt >= 2) return 0.72;
  return 1.0;
}
function computePersonaPlanBonus(persona, player, x, y, crafted, attack, shoeUses, ropeUses, dCenter, threat, isCrownSoon, ctx) {
  if (!persona) return 0;
  let b = 0;
  const t = cellType(x, y), posCell = y * C + x;
  let heldFavW = 0, hasFavReadyCraft = false;
  if (persona.items) {
    for (const w of player.weapons) if (persona.items[w] > 0) heldFavW++;
    for (const nm in persona.items) {
      if (!(persona.items[nm] > 0)) continue;
      const r = recipes[nm];
      if (!r || !canAfford(player.res, r.cost)) continue;
      if (r.kind === 'weapon' ? (player.weapons.length < 3 || heldFavW < 2) : (player.tools.length < 2)) {
        hasFavReadyCraft = true; break;
      }
    }
  }
  const gatherScale = (heldFavW >= 2 || player.weapons.length >= 3) ? 0.20 : hasFavReadyCraft ? 0.30 : heldFavW === 1 ? 0.65 : 1.0;
  if (persona.terrain) {
    if (t === 'forest' && persona.terrain.forest) {
      const wantsW = !!(persona.res && persona.res.wood > 0), wantsS = !!(persona.res && persona.res.squirrel > 0);
      const nw = personaResNeed(player.res.wood), ns = personaResNeed(player.res.squirrel);
      const fNeed = (wantsW && !wantsS) ? nw : (!wantsW && wantsS) ? ns : (nw + ns) * 0.5;
      b += persona.terrain.forest * fNeed * gatherScale;
    } else if (t === 'village' && persona.terrain.village) {
      b += persona.terrain.village * (hasFavReadyCraft ? 1.35 : 0.45);
    } else if (t === 'mountain') {
      const mk = mountainResource(x, y);
      const mNeed = personaResNeed(player.res[mk]);
      if (persona.terrain[mk]) b += persona.terrain[mk] * mNeed * gatherScale;
      if (persona.terrain.mountain) b += persona.terrain.mountain * mNeed * gatherScale;
    }
  }
  if (persona.approachRes && t !== 'village') {
    for (const rk in persona.approachRes) {
      const need = personaResNeed(player.res[rk]);
      if (need <= 0) continue;
      const d = DIST_TO_RES[rk] ? DIST_TO_RES[rk][posCell] : 255;
      if (d < 255) b += persona.approachRes[rk] * need * gatherScale / (1 + d * 0.6);
    }
  }
  if (hasFavReadyCraft && t !== 'village' && DIST_TO_VILLAGE[posCell] < 255) {
    b += 2.6 / (1 + DIST_TO_VILLAGE[posCell] * 0.5);
  }
  if (persona.items && crafted && crafted.made && crafted.made.length) {
    for (const nm of crafted.made) if (persona.items[nm] > 0) b += Math.min(5.0, persona.items[nm] * 0.45);
  }
  if (attack) {
    if (persona.aggro && persona.aggro !== 1) b += (attack.score || 0) * (persona.aggro - 1) * 0.55;
    if (persona.items && persona.items[attack.weapon] > 0) b += 2.8 + Math.min(4.2, persona.items[attack.weapon] * 0.35);
  } else if (heldFavW >= 1 && ctx && ctx.enemies && ctx.enemies.length) {
    let minED = 99;
    for (const ec of ctx.enemies) {
      const d = Math.abs(ec.player.pos[0] - x) + Math.abs(ec.player.pos[1] - y);
      if (d < minED) minED = d;
    }
    const prefDist = persona.prefDist !== undefined ? persona.prefDist : 2;
    b += (1.6 + Math.min(1.8, heldFavW * 0.8)) * (persona.aggro || 1.0) / (1 + Math.abs(minED - prefDist) * 0.65);
  }
  if (persona.threatScale !== undefined && persona.threatScale !== 1 && threat > 0) {
    b += threat * (1 - persona.threatScale);
  }
  if (persona.crownBonus && persona.crownBonus !== 1) {
    b += (12 - dCenter) * (persona.crownBonus - 1) * (isCrownSoon ? 0.55 : 0.22);
  }
  if (persona.toolEager && persona.toolEager !== 1) {
    b += (shoeUses * 2.2 + ropeUses * 1.4) * (persona.toolEager - 1);
  }
  return b;
}
function personaSearchAdjust(cand, persona) {
  if (!persona) return 0;
  let d = (cand._personaBonus || 0) * (persona.searchBias || 0);
  if (persona.noise) d += (Math.random() - 0.5) * persona.noise;
  return d;
}
function rawBaseItemValue(name) {
  const m = { '魔法の杖': W.val_staff, '剣': W.val_sword, '銃砲': W.val_gun, '爆弾': W.val_bomb, '弓矢': W.val_bow, 'ハンマー': W.val_hammer, '棍棒': W.val_club, 'ロープ': W.val_rope, '靴': W.val_shoe };
  return m[name] !== undefined ? m[name] : 2.0;
}
function baseItemValue(name) {
  let v = rawBaseItemValue(name);
  if (activePersona && activePersona.items && activePersona.items[name]) v += activePersona.items[name];
  return v;
}
function bagValue(items, kind) {
  const n = items.length;
  if (!n) return 0;
  let sum = 0;
  if (kind === 'weapon') {
    sum += W.bonusFirstWeapon;
    for (let i = 0; i < n; i++) {
      sum += baseItemValue(items[i]);
      const dupScale = (activePersona && activePersona.items && activePersona.items[items[i]] > 0) ? 0.45 : 1.0;
      for (let j = 0; j < i; j++) if (items[j] === items[i]) { sum -= W.duplicateWeaponPenalty * dupScale; break; }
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
  if (activePersona && activePersona.res && activePersona.res[k]) v += activePersona.res[k] * personaResNeed(res[k]);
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

// === v8.4 Step 2 高速ビットマスク評価 & タイマン真Min-Max Expectimax エンジン ===
const S = {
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
  "duelUse3rdPly": 0,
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

// === v8.1 拡張 Value Network (159 -> 96 -> 48 -> 4, Masked Softmax) ===
const VN_GLOBAL_DIM = 11, VN_PLAYER_DIM = 37, VN_IN_DIM = 159;
const VN_H1_DIM = 96, VN_H2_DIM = 48, VN_OUT_DIM = 4, VN_ALPHA = 0.05;
const VN_B64 = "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";
const VN_NET = (function() {
  const bin = atob(VN_B64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const dv = new DataView(bytes.buffer);
  const total = bytes.length >>> 2;
  const flat = new Float32Array(total);
  for (let i = 0; i < total; i++) flat[i] = dv.getFloat32(i * 4, true);
  let off = 0;
  const sl = n => { const a = flat.slice(off, off + n); off += n; return a; };
  return {
    W1: sl(VN_H1_DIM * VN_IN_DIM), b1: sl(VN_H1_DIM),
    W2: sl(VN_H2_DIM * VN_H1_DIM), b2: sl(VN_H2_DIM),
    W3: sl(VN_OUT_DIM * VN_H2_DIM), b3: sl(VN_OUT_DIM)
  };
})();

const vnReachBuf = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const vnCells = new Int16Array(4), vnHearts = new Int8Array(4), vnWMask = new Uint8Array(4), vnDistCenter = new Int8Array(4);
const vnRopes = new Uint8Array(4), vnHasShoe = new Uint8Array(4), vnAlreadyMoved = new Uint8Array(4), vnNextCenterDist = new Float32Array(4);
const vnPairDmgSum = new Float32Array(16), vnPairKillRolls = new Uint8Array(16);
const vnOutDmgSum = new Float32Array(4), vnOutKillRolls = new Uint8Array(4);
const vnDistEq = new Float32Array(4 * 13), vnDistGt = new Float32Array(4 * 13), vnCrownProb = new Float32Array(4);
const vnFeats = new Float32Array(VN_IN_DIM), vnSlots = new Int8Array(4);
const vnH1 = new Float32Array(VN_H1_DIM), vnH2 = new Float32Array(VN_H2_DIM), vnLogits = new Float32Array(VN_OUT_DIM);
const vnSlotProbs = new Float32Array(4), vnOutProbs = new Float32Array(4);

function vnExtractFeatures(sim, outFeats, outSlots) {
  outFeats.fill(0);
  const cur = sim.current & 3;
  let aliveCount = 0;
  for (let k = 0; k < 4; k++) { const idx = (cur + k) & 3; if (sim.players[idx].alive) outSlots[aliveCount++] = idx; }
  let deadPos = aliveCount;
  for (let k = 0; k < 4; k++) { const idx = (cur + k) & 3; if (!sim.players[idx].alive) outSlots[deadPos++] = idx; }
  if (aliveCount === 0) return 0;

  let totalResAll = 0, minCenterDist = 99, doneCount = 0, remInThisRound = 0;
  let sumSq = 0, sumWd = 0, sumIr = 0, sumPw = 0, sumCr = 0;
  for (let s = 0; s < aliveCount; s++) {
    const pIdx = outSlots[s], p = sim.players[pIdx];
    const cell = p.pos[1] * C + p.pos[0];
    vnCells[s] = cell; vnHearts[s] = p.heart;
    const dc = CENTER_DIST[cell];
    vnDistCenter[s] = dc;
    if (dc < minCenterDist) minCenterDist = dc;
    const moved = pIdx < cur ? 1 : 0;
    vnAlreadyMoved[s] = moved;
    if (moved) doneCount++; else remInThisRound++;
    sumSq += p.res.squirrel; sumWd += p.res.wood; sumIr += p.res.iron; sumPw += p.res.powder; sumCr += p.res.crystal;
    totalResAll += p.res.squirrel + p.res.wood + p.res.iron + p.res.powder + p.res.crystal;
    let shoeCnt = 0, ropeCnt = 0;
    for (let i = 0; i < p.tools.length; i++) { if (p.tools[i] === '靴') shoeCnt++; else if (p.tools[i] === 'ロープ') ropeCnt++; }
    const rc = ropeCnt > 2 ? 2 : ropeCnt;
    vnRopes[s] = rc; vnHasShoe[s] = shoeCnt > 0 ? 1 : 0;
    vnNextCenterDist[s] = shoeCnt > 0 ? (AVG_NEXT_CENTER_DIST_NO_SHOE[cell * 3 + rc] * 0.5 + AVG_NEXT_CENTER_DIST_SHOE[cell * 3 + rc] * 0.5) : AVG_NEXT_CENTER_DIST_NO_SHOE[cell * 3 + rc];
    fillReachMasks(vnReachBuf[s], cell, ropeCnt, shoeCnt > 0);
    let wm = 0;
    for (let i = 0; i < p.weapons.length; i++) {
      const w = p.weapons[i];
      if (w === '剣') wm |= 1;
      else if (w === '棍棒' || w === 'ハンマー') wm |= 2;
      else if (w === '弓矢') wm |= 4;
      else if (w === '魔法の杖') wm |= 8;
      else if (w === '銃砲') wm |= 16;
      else if (w === '爆弾') wm |= 32;
    }
    vnWMask[s] = wm;
  }
  let crownLeaderCount = 0;
  for (let s = 0; s < aliveCount; s++) if (vnDistCenter[s] === minCenterDist) crownLeaderCount++;

  const crownRem = (5 - (sim.round % 5)) % 5;
  const pliesToCrown = crownRem * aliveCount + remInThisRound;
  const maxCrownPool = Math.max(sumSq, sumWd, sumIr, sumPw, sumCr);

  if (crownRem === 0) {
    vnDistEq.fill(0);
    for (let s = 0; s < aliveCount; s++) {
      const off = s * 13;
      if (vnAlreadyMoved[s]) {
        vnDistEq[off + (vnDistCenter[s] <= 12 ? vnDistCenter[s] : 12)] = 1.0;
      } else {
        const base = (vnCells[s] * 3 + vnRopes[s]) * 10, sh = vnHasShoe[s];
        for (let r = 1; r <= 6; r++) {
          let dNo = MIN_CENTER_DIST_STOP[base + r];
          if (dNo > 12) dNo = vnDistCenter[s] <= 12 ? vnDistCenter[s] : 12;
          if (!sh) vnDistEq[off + dNo] += 1.0 / 6.0;
          else {
            let dSh = MIN_CENTER_DIST_STOP[base + r + 3];
            if (dSh > dNo) dSh = dNo;
            vnDistEq[off + dNo] += 0.5 / 6.0;
            vnDistEq[off + dSh] += 0.5 / 6.0;
          }
        }
      }
      let gt = 0;
      for (let d = 12; d >= 0; d--) { vnDistGt[off + d] = gt; gt += vnDistEq[off + d]; }
    }
    for (let s = 0; s < aliveCount; s++) {
      let winP = 0; const sOff = s * 13;
      for (let d = 0; d <= 12; d++) {
        const pMe = vnDistEq[sOff + d];
        if (pMe <= 1e-7) continue;
        let dp0 = 1.0, dp1 = 0, dp2 = 0, dp3 = 0;
        for (let e = 0; e < aliveCount; e++) {
          if (e === s) continue;
          const eOff = e * 13, pBeat = vnDistGt[eOff + d], pTie = vnDistEq[eOff + d];
          const nd0 = dp0 * pBeat, nd1 = dp1 * pBeat + dp0 * pTie, nd2 = dp2 * pBeat + dp1 * pTie, nd3 = dp3 * pBeat + dp2 * pTie;
          dp0 = nd0; dp1 = nd1; dp2 = nd2; dp3 = nd3;
        }
        winP += pMe * (dp0 + dp1 * 0.5 + dp2 * (1.0 / 3.0) + dp3 * 0.25);
      }
      vnCrownProb[s] = winP;
    }
  } else {
    let maxNeg = -1e9;
    for (let s = 0; s < aliveCount; s++) {
      const v = -(vnNextCenterDist[s] - (vnAlreadyMoved[s] ? 0.0 : 0.75)) * (crownRem === 1 ? 0.72 : 0.35);
      vnCrownProb[s] = v;
      if (v > maxNeg) maxNeg = v;
    }
    let eSum = 0;
    for (let s = 0; s < aliveCount; s++) { const e = Math.exp(vnCrownProb[s] - maxNeg); vnCrownProb[s] = e; eSum += e; }
    const inv = eSum > 0 ? 1.0 / eSum : 1.0 / aliveCount;
    for (let s = 0; s < aliveCount; s++) vnCrownProb[s] *= inv;
  }

  vnPairDmgSum.fill(0); vnPairKillRolls.fill(0); vnOutDmgSum.fill(0); vnOutKillRolls.fill(0);
  for (let a = 0; a < aliveCount; a++) {
    const wm = vnWMask[a];
    if (wm === 0) continue;
    const reachA = vnReachBuf[a];
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      let bestDmgRoll = 0, canKillRoll = 0;
      for (let t = 0; t < aliveCount; t++) {
        if (t === a) continue;
        const tCell = vnCells[t];
        let dmgVsT = 0;
        if (wm & 25) {
          if ((wm & 1) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (0 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 2;
          else if ((wm & 8) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (3 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 2;
          else if ((wm & 16) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (4 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 2;
        }
        if (dmgVsT === 0 && (wm & 38)) {
          if ((wm & 2) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (1 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 1;
          else if ((wm & 4) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (2 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 1;
          else if ((wm & 32) && masksIntersect(reachA, rOff, ATTACKERS_MASK, (5 * CELL_COUNT + tCell) * MASK_WORDS)) dmgVsT = 1;
        }
        if (dmgVsT > 0) {
          const pi = a * 4 + t;
          vnPairDmgSum[pi] += dmgVsT;
          if (dmgVsT >= vnHearts[t]) { vnPairKillRolls[pi]++; canKillRoll = 1; }
          if (dmgVsT > bestDmgRoll) bestDmgRoll = dmgVsT;
        }
      }
      vnOutDmgSum[a] += bestDmgRoll;
      vnOutKillRolls[a] += canKillRoll;
    }
  }

  outFeats[0] = aliveCount === 2 ? 1.0 : 0.0;
  outFeats[1] = aliveCount === 3 ? 1.0 : 0.0;
  outFeats[2] = aliveCount === 4 ? 1.0 : 0.0;
  outFeats[3] = Math.min(sim.round, 60) / 60.0;
  outFeats[4] = crownRem === 0 ? 1.0 : 0.0;
  outFeats[5] = crownRem / 4.0;
  outFeats[6] = Math.min(totalResAll, 40) / 40.0;
  outFeats[7] = crownRem === 1 ? 1.0 : 0.0;
  outFeats[8] = Math.min(pliesToCrown, 16) / 16.0;
  outFeats[9] = Math.min(maxCrownPool, 16) / 16.0;
  outFeats[10] = doneCount / aliveCount;

  for (let s = 0; s < aliveCount; s++) {
    const p = sim.players[outSlots[s]];
    const cell = vnCells[s], base = VN_GLOBAL_DIM + s * VN_PLAYER_DIM;
    let cClub = 0, cBow = 0, cHammer = 0, cSword = 0, cBomb = 0, cStaff = 0, cGun = 0;
    for (let i = 0; i < p.weapons.length; i++) {
      switch (p.weapons[i]) {
        case '棍棒': cClub++; break; case '弓矢': cBow++; break; case 'ハンマー': cHammer++; break;
        case '剣': cSword++; break; case '爆弾': cBomb++; break; case '魔法の杖': cStaff++; break; case '銃砲': cGun++; break;
      }
    }
    let shoeCnt = 0, ropeCnt = 0;
    for (let i = 0; i < p.tools.length; i++) { if (p.tools[i] === '靴') shoeCnt++; else if (p.tools[i] === 'ロープ') ropeCnt++; }
    const rSq = p.res.squirrel, rWd = p.res.wood, rIr = p.res.iron, rPw = p.res.powder, rCr = p.res.crystal;
    const sumRes = rSq + rWd + rIr + rPw + rCr;
    const canCraft2 = (rCr >= 2 && rIr >= 1) || (rCr >= 1 && rPw >= 1 && rIr >= 1) || (rIr >= 1 && rWd >= 1 && rSq >= 1);
    let minEnemyDist = 24, survProb = 1.0, inDmgSum = 0.0;
    for (let e = 0; e < aliveCount; e++) {
      if (e === s) continue;
      const ep = sim.players[outSlots[e]];
      const md = Math.abs(p.pos[0] - ep.pos[0]) + Math.abs(p.pos[1] - ep.pos[1]);
      if (md < minEnemyDist) minEnemyDist = md;
      const pi = e * 4 + s;
      survProb *= (1.0 - vnPairKillRolls[pi] / 6.0);
      inDmgSum += vnPairDmgSum[pi] / 6.0;
    }
    const dv = DIST_TO_VILLAGE[cell], dcry = DIST_TO_RES.crystal[cell];
    const rcCost = DIST_COST_TO_CENTER[cell] < 14 ? DIST_COST_TO_CENTER[cell] : 14;
    const lossExp = Math.max(rCr * 1.85, rIr * 1.35, rPw * 1.25, rWd * 0.92, rSq * 0.90);

    outFeats[base + 0] = 1.0;
    outFeats[base + 1] = p.heart === 1 ? 1.0 : 0.0;
    outFeats[base + 2] = p.heart === 2 ? 1.0 : 0.0;
    outFeats[base + 3] = p.heart >= 3 ? 1.0 : 0.0;
    outFeats[base + 4] = cClub / 3.0; outFeats[base + 5] = cBow / 3.0; outFeats[base + 6] = cHammer / 3.0;
    outFeats[base + 7] = cSword / 3.0; outFeats[base + 8] = cBomb / 3.0; outFeats[base + 9] = cStaff / 3.0; outFeats[base + 10] = cGun / 3.0;
    outFeats[base + 11] = p.weapons.length / 3.0;
    outFeats[base + 12] = (cSword + cStaff + cGun) > 0 ? 1.0 : 0.0;
    outFeats[base + 13] = shoeCnt / 2.0; outFeats[base + 14] = ropeCnt / 2.0;
    outFeats[base + 15] = rSq / 8.0; outFeats[base + 16] = rWd / 8.0; outFeats[base + 17] = rIr / 8.0; outFeats[base + 18] = rPw / 8.0; outFeats[base + 19] = rCr / 8.0;
    outFeats[base + 20] = canCraft2 ? 1.0 : 0.0;
    outFeats[base + 21] = Math.min(sumRes, 16) / 16.0;
    outFeats[base + 22] = vnDistCenter[s] / 12.0;
    outFeats[base + 23] = vnDistCenter[s] === minCenterDist ? (1.0 / crownLeaderCount) : 0.0;
    outFeats[base + 24] = (dv < 15 ? dv : 15) / 15.0;
    outFeats[base + 25] = MOBILITY_SCORE[cell];
    outFeats[base + 26] = (dcry < 15 ? dcry : 15) / 15.0;
    outFeats[base + 27] = (minEnemyDist < 16 ? minEnemyDist : 16) / 16.0;
    outFeats[base + 28] = vnOutKillRolls[s] / 6.0;
    outFeats[base + 29] = (vnOutDmgSum[s] / 6.0) / 2.0;
    outFeats[base + 30] = 1.0 - survProb;
    outFeats[base + 31] = (inDmgSum < 4.0 ? inDmgSum : 4.0) / 4.0;
    outFeats[base + 32] = vnAlreadyMoved[s] ? 1.0 : 0.0;
    outFeats[base + 33] = rcCost / 14.0;
    outFeats[base + 34] = Math.min(vnNextCenterDist[s], 12.0) / 12.0;
    outFeats[base + 35] = vnCrownProb[s];
    outFeats[base + 36] = Math.min(lossExp, 12.0) / 12.0;
  }
  return aliveCount;
}

function predictWinProbs(sim) {
  vnOutProbs[0] = 0; vnOutProbs[1] = 0; vnOutProbs[2] = 0; vnOutProbs[3] = 0;
  if (sim.winner !== null && sim.winner !== undefined) { vnOutProbs[sim.winner] = 1.0; return vnOutProbs; }
  const aliveCount = vnExtractFeatures(sim, vnFeats, vnSlots);
  if (aliveCount === 0) return vnOutProbs;
  if (aliveCount === 1) { vnOutProbs[vnSlots[0]] = 1.0; return vnOutProbs; }

  const { W1, b1, W2, b2, W3, b3 } = VN_NET;
  for (let i = 0; i < VN_H1_DIM; i++) {
    const off = i * VN_IN_DIM;
    let sum = b1[i];
    for (let j = 0; j < VN_IN_DIM; j++) { const x = vnFeats[j]; if (x !== 0) sum += W1[off + j] * x; }
    vnH1[i] = sum > 0 ? sum : sum * VN_ALPHA;
  }
  for (let i = 0; i < VN_H2_DIM; i++) {
    const off = i * VN_H1_DIM;
    let sum = b2[i];
    for (let j = 0; j < VN_H1_DIM; j++) sum += W2[off + j] * vnH1[j];
    vnH2[i] = sum > 0 ? sum : sum * VN_ALPHA;
  }
  let maxZ = -1e30;
  for (let i = 0; i < aliveCount; i++) {
    const off = i * VN_H2_DIM;
    let sum = b3[i];
    for (let j = 0; j < VN_H2_DIM; j++) sum += W3[off + j] * vnH2[j];
    vnLogits[i] = sum;
    if (sum > maxZ) maxZ = sum;
  }
  let expSum = 0;
  for (let i = 0; i < aliveCount; i++) { const e = Math.exp(vnLogits[i] - maxZ); vnSlotProbs[i] = e; expSum += e; }
  const invSum = expSum > 0 ? 1.0 / expSum : (1.0 / aliveCount);
  for (let s = 0; s < aliveCount; s++) vnOutProbs[vnSlots[s]] = vnSlotProbs[s] * invSum;
  return vnOutProbs;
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
  dst.current = src.current; dst.round = src.round; dst.winner = src.winner || null;
  return dst;
}
const SIM_POOL = Array.from({ length: 12 }, createBlankSimState);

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
    const m0 = STOP_MASK[off0_0 + w]; SCRATCH_TMP_STOP0[w] = m0;
    let bits = m0;
    while (bits !== 0) {
      const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
      results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
      bits ^= lsb;
    }
  }
  if (rcMax >= 1) {
    const off0_1 = (base0 + 10 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m1 = STOP_MASK[off0_1 + w]; SCRATCH_TMP_STOP1[w] = m1;
      let bits = m1 & ~SCRATCH_TMP_STOP0[w];
      while (bits !== 0) {
        const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
        results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
        bits ^= lsb;
      }
    }
  }
  if (rcMax >= 2) {
    const off0_2 = (base0 + 20 + roll) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m2 = STOP_MASK[off0_2 + w]; SCRATCH_TMP_STOP2[w] = m2;
      let bits = m2 & ~SCRATCH_TMP_STOP1[w];
      while (bits !== 0) {
        const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
        results.push({ x, y, cell, shoe: false, shoeUses: 0, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
        bits ^= lsb;
      }
    }
  }
  if (hasShoe) {
    const mv1 = roll + 3, off1_0 = (base0 + mv1) * MASK_WORDS;
    for (let w = 0; w < MASK_WORDS; w++) {
      const m0 = STOP_MASK[off1_0 + w];
      let bits = m0 & ~SCRATCH_TMP_STOP0[w];
      while (bits !== 0) {
        const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
        results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: false, ropeUses: 0, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
        bits ^= lsb;
      }
      SCRATCH_TMP_STOP0[w] |= m0;
    }
    if (rcMax >= 1) {
      const off1_1 = (base0 + 10 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) {
        const m1 = STOP_MASK[off1_1 + w];
        let bits = m1 & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w];
        while (bits !== 0) {
          const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
          results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: true, ropeUses: 1, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
          bits ^= lsb;
        }
        SCRATCH_TMP_STOP1[w] |= m1;
      }
    }
    if (rcMax >= 2) {
      const off1_2 = (base0 + 20 + mv1) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) {
        const m2 = STOP_MASK[off1_2 + w];
        let bits = m2 & ~SCRATCH_TMP_STOP2[w] & ~SCRATCH_TMP_STOP1[w] & ~SCRATCH_TMP_STOP0[w];
        while (bits !== 0) {
          const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb)), x = cell % C, y = (cell / C) | 0;
          results.push({ x, y, cell, shoe: true, shoeUses: 1, rope: true, ropeUses: 2, estimatedDistance: Math.abs(x - sx) + Math.abs(y - sy) });
          bits ^= lsb;
        }
      }
    }
  }
  return results;
}

function weaponsToRangeBits(weapons) {
  let b1 = 0, b2 = 0;
  for (let i = 0; i < weapons.length; i++) {
    const m = WEAPON_META[weapons[i]];
    if (!m) continue;
    const bit = 1 << m.rid; b1 |= bit; if (m.dmg >= 2) b2 |= bit;
  }
  return b1 | (b2 << 6);
}

function buildThreatMaskFromReach(reachBuf, rOff, rangeBits, outMask, outOff) {
  outMask[outOff] = 0; outMask[outOff+1] = 0; outMask[outOff+2] = 0; outMask[outOff+3] = 0; outMask[outOff+4] = 0; outMask[outOff+5] = 0;
  if (rangeBits === 0) return;
  for (let w = 0; w < MASK_WORDS; w++) {
    let bits = reachBuf[rOff + w];
    while (bits !== 0) {
      const lsb = bits & -bits, cell = (w << 5) + (31 - Math.clz32(lsb));
      if (cell < CELL_COUNT) {
        let rb = rangeBits;
        while (rb !== 0) {
          const rlsb = rb & -rb, rid = 31 - Math.clz32(rlsb), vOff = (rid * CELL_COUNT + cell) * MASK_WORDS;
          outMask[outOff] |= VICTIMS_MASK[vOff]; outMask[outOff+1] |= VICTIMS_MASK[vOff+1];
          outMask[outOff+2] |= VICTIMS_MASK[vOff+2]; outMask[outOff+3] |= VICTIMS_MASK[vOff+3];
          outMask[outOff+4] |= VICTIMS_MASK[vOff+4]; outMask[outOff+5] |= VICTIMS_MASK[vOff+5];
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
    const q = state.players[i];
    if (!q.alive) continue;
    aliveCount++;
    if (i !== playerIndex) {
      const dc = CENTER_DIST[q.pos[1] * C + q.pos[0]];
      if (dc < minEnemyCenterDist) { minEnemyCenterDist = dc; crownTieCount = 1; }
      else if (dc === minEnemyCenterDist) crownTieCount++;
      if (i > playerIndex) enemiesLeftThisRound++;
    }
  }
  const turnsUntil = [0,0,0,0]; let step = 0;
  for (let off = 1; off <= 3; off++) { const idx = (playerIndex + off) % 4; if (state.players[idx].alive) turnsUntil[idx] = ++step; }
  const resEV = new Float32Array(5); let topNeedRes = null, topNeedVal = 0;
  for (let i = 0; i < 5; i++) { const k = R[i], ev = expectedResourceValue(me.res, k); resEV[i] = ev; if (me.res[k] < 8 && ev > topNeedVal) { topNeedVal = ev; topNeedRes = k; } }
  const myCrownGain = calcMyCrownGain(me.res, playerIndex);
  const myCrownLossRisk = calcMyCrownLossRisk(me.res);
  const crownSwingValue = CP.crownBaseValue + myCrownGain * CP.crownGainScale + myCrownLossRisk * CP.crownDefenseScale;
  const myHeldBits = weaponsToRangeBits(me.weapons), myHeldR1 = myHeldBits & 63;
  SCRATCH_MY_HIT_MASK.fill(0);
  if (++baseThreatStamp >= 0x7ffffff0) { SCRATCH_BASE_THREAT_STAMP.fill(0); baseThreatStamp = 1; }
  const threatCacheStamp = baseThreatStamp;

  const enemies = [];
  for (let i = 0; i < 4; i++) {
    if (i === playerIndex) continue;
    const e = state.players[i]; if (!e.alive) continue;
    const eCell = e.pos[1] * C + e.pos[0];
    let ropes = 0, hasShoe = 0;
    for (const t of e.tools) { if (t === 'ロープ') ropes++; else if (t === '靴') hasShoe = 1; }
    const reachBuf = SCRATCH_REACH[i]; fillReachMasks(reachBuf, eCell, ropes, hasShoe);
    const heldRanges = buildWeaponRangeList(e.weapons);
    const heldByRange = new Int8Array(6); let hBits1 = 0, hBits2 = 0;
    for (const hr of heldRanges) { heldByRange[hr.rid] = hr.dmg; if (hr.dmg >= 2) hBits2 |= (1 << hr.rid); else hBits1 |= (1 << hr.rid); }
    const craftRanges = buildCraftableWeaponRangeList(e, heldByRange);
    let cBits1 = 0, cBits2 = 0;
    for (const cr of craftRanges) { if (cr.dmg >= 2) cBits2 |= (1 << cr.rid); else cBits1 |= (1 << cr.rid); }
    const vReachBuf = SCRATCH_VREACH[i], dmg2Buf = SCRATCH_E_DMG2[i], dmg1Buf = SCRATCH_E_DMG1[i];
    const cDmg2Buf = SCRATCH_E_CDMG2[i], cDmg1Buf = SCRATCH_E_CDMG1[i];
    const hasHeld = heldRanges.length > 0, hasCraft = craftRanges.length > 0;
    if (hasHeld || hasCraft) {
      for (let r = 0; r < 6; r++) {
        const o = r * MASK_WORDS;
        if (hasHeld) { buildThreatMaskFromReach(reachBuf, o, hBits2, dmg2Buf, o); buildThreatMaskFromReach(reachBuf, o, hBits1, dmg1Buf, o); }
        if (hasCraft) {
          let anyV = 0;
          for (let k = 0; k < 6; k++) { const v = reachBuf[o+k] & VILLAGE_MASK[k]; vReachBuf[o+k] = v; anyV |= v; }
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
    enemies.push({
      index: i, player: e, cell: eCell, ropes, hasShoe, reachBuf, heldRanges, craftRanges, hasHeld, hasCraft,
      dmg2Buf, dmg1Buf, cDmg2Buf, cDmg1Buf, st2, st1,
      turnsUntil: turnsUntil[i], turnMult: Math.pow(W.threatTurnDecay, turnsUntil[i] - 1),
      threatScore, resTotal, alreadyMoved, r4ExpectedR5Dist: alreadyMoved ? nd : Math.max(0.5, nd - 1.8)
    });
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
    const [x, y] = hammerLandingPosDir(target.pos, target.pos, d);
    let nearest = 99;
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
    let hits = 0;
    for (let r = 0; r < 6; r++) { const idx = r * MASK_WORDS + tw; if (((other.dmg2Buf[idx] | other.dmg1Buf[idx]) & tb) !== 0) hits++; }
    const prob = (hits / 6) * other.turnMult; if (prob > maxP) maxP = prob;
  }
  return maxP;
}
function scoreSingleTargetHitV84(meRes, remWeapons, curTools, ec, meta, isDuel, isCrownSoon, attPos, ctx, overrideDir) {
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
function bestAttackAtV84(pos, posCell, curRes, weapons, tools, ctx, isCrownSoon, useHeldMask) {
  if (!weapons.length) return null;
  if (useHeldMask && (ctx.myHitMask[posCell >>> 5] & (1 << (posCell & 31))) === 0) return null;
  let best = null, seenMask = 0; const isDuel = ctx.aliveCount === 2;
  for (let wi = 0; wi < weapons.length; wi++) {
    const wName = weapons[wi], meta = WEAPON_META[wName]; if (!meta) continue;
    const wb = 1 << (meta.rid + (meta.knock ? 6 : 0)); if (seenMask & wb) continue; seenMask |= wb;
    const rawWVal = rawBaseItemValue(wName);
    const isFavW = !!(activePersona && activePersona.items && activePersona.items[wName] > 0);
    const wCost = rawWVal * W.atkWeaponCostWeight * (isFavW ? 0.45 : 1.0);
    const favAtkBoost = isFavW ? Math.min(2.6, 0.9 + activePersona.items[wName] * 0.16) : 0;
    let rem = null; const getRem = () => rem || (rem = weapons.filter((_, j) => j !== wi));
    if (meta.isBomb) {
      for (const d of cardinalDirs) {
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3; if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hit = 0, score = -wCost + favAtkBoost, firstT = -1, km = 0;
        for (const ec of ctx.enemies) if (Math.abs(ec.player.pos[0] - cx) + Math.abs(ec.player.pos[1] - cy) <= 1) {
          hit++; if (firstT === -1) firstT = ec.index;
          const res = scoreSingleTargetHitV84(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null);
          score += res.score; if (res.kill) km |= (1 << ec.index);
        }
        if (hit > 0 && score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: firstT, dir: d, score, killedMask: km, knockEnemyIdx: -1, knockPos: null };
      }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitCellFast(posCell, ec.cell, meta.rid)) continue;
        if (meta.knock && posCell === ec.cell && ec.player.heart > meta.dmg) {
          for (const d of cardinalDirs) {
            const res = scoreSingleTargetHitV84(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, d);
            const score = res.score - wCost + favAtkBoost;
            if (score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: d, score, killedMask: 0, knockEnemyIdx: ec.index, knockPos: res.knockPos };
          }
        } else {
          const res = scoreSingleTargetHitV84(curRes, getRem(), tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null);
          const score = res.score - wCost + favAtkBoost;
          if (score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: (meta.knock && posCell === ec.cell) ? cardinalDirs[0] : null, score, killedMask: res.kill ? (1 << ec.index) : 0, knockEnemyIdx: res.knockPos ? ec.index : -1, knockPos: res.knockPos };
        }
      }
    }
  }
  return best;
}
function enumerateAttacksAtV84(pos, posCell, curRes, weapons, tools, ctx, isCrownSoon) {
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
          const res = scoreSingleTargetHitV84(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null);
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
            const res = scoreSingleTargetHitV84(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, d);
            const dk = res.knockPos[0] * 16 + res.knockPos[1]; if (seenDest.has(dk)) continue; seenDest.add(dk);
            list.push({ weapon: wName, weaponIndex: wi, targetIndex: ec.index, dir: d, score: res.score - wCost, killedMask: 0, knockEnemyIdx: ec.index, knockPos: res.knockPos });
          }
        } else {
          const res = scoreSingleTargetHitV84(curRes, rem, tools, ec, meta, isDuel, isCrownSoon, pos, ctx, null);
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
          for (const hr of ec.heldRanges) {
            if (hr.dmg <= maxD) break;
            const aOff = (hr.rid * CELL_COUNT + posCell) * MASK_WORDS;
            if (masksIntersect(STOP_MASK, s1, ATTACKERS_MASK, aOff) || (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) maxD = hr.dmg;
          }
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
  const _personaBonus = computePersonaPlanBonus(activePersona, player, node.x, node.y, crafted, attack, su, ru, dCenter, threat, isR5 || isR4, ctx);
  score += _personaBonus;

  return { x: node.x, y: node.y, cell: posCell, shoe: su > 0, shoeUses: su, rope: ru > 0, ropeUses: ru, estimatedDistance: node.estimatedDistance, score, _personaBonus, crownWinProb, crownScore, threat, craft: crafted.made, discardWeapons: crafted.discardWeapons, discardTools: crafted.discardTools, attack, _crafted: crafted, _isVariant: !!isVariant };
}
function chooseBestVillagePlanV84(pos, posCell, player, curTools, ctx, isCrownSoon) {
  const baseCraft = greedyCraftFrom(player.res, player.weapons, curTools, null);
  const baseAtk = bestAttackAtV84(pos, posCell, baseCraft.res, baseCraft.weapons, baseCraft.tools, ctx, isCrownSoon, false);
  const baseThreat = evaluateThreatFastB(player.heart, pos, posCell, ctx, baseAtk);
  let bestPlan = { craft: baseCraft, attack: baseAtk, threat: baseThreat, comboScore: baseCraft.netScore + (baseAtk ? baseAtk.score : 0) - baseThreat };
  for (const name of WEAPON_RECIPES) {
    const meta = WEAPON_META[name]; if (!canAfford(player.res, meta.cost)) continue;
    if (!ctx.enemies.some(ec => canHitCellFast(posCell, ec.cell, meta.rid))) continue;
    const craftObj = craftWithSeedItemB(player.res, player.weapons, curTools, name, true); if (!craftObj) continue;
    const atk = bestAttackAtV84(pos, posCell, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, false);
    const threat = evaluateThreatFastB(player.heart, pos, posCell, ctx, atk);
    const cs = craftObj.netScore + (atk ? atk.score : 0) - threat;
    if (cs > bestPlan.comboScore) bestPlan = { craft: craftObj, attack: atk, threat, comboScore: cs };
  }
  return bestPlan;
}
function evaluateBasePlanV84(player, node, ctx, readyCraftVal) {
  const pos = [node.x, node.y], posCell = node.cell !== undefined ? node.cell : (node.y * C + node.x);
  const curTools = getToolsAfterMoveB(player, node), tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc === 1);
  if (CELL_TYPE_ID[posCell] === 4) {
    const vp = chooseBestVillagePlanV84(pos, posCell, player, curTools, ctx, isCrownSoon);
    return scorePlanComponentsB(player, node, ctx, readyCraftVal, vp.craft, vp.attack, false, false);
  }
  const crafted = { res: player.res, weapons: player.weapons, tools: curTools, made: EMPTY_MADE, discardWeapons: EMPTY_MADE, discardTools: EMPTY_MADE, netScore: 0, spentResVal: 0 };
  const attack = bestAttackAtV84(pos, posCell, player.res, player.weapons, curTools, ctx, isCrownSoon, true);
  return scorePlanComponentsB(player, node, ctx, readyCraftVal, crafted, attack, false, true);
}

function applyDamageSim(sim, targetIdx, dmg, attacker) {
  const q = sim.players[targetIdx]; if (!q.alive) return;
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
    const val = predictWinProbs(sim)[winnerIdx] * 100.0 + stInfo.score * S.crownStaticTieBreak + ((activePersona && activePersona.res && activePersona.res[k]) ? got * activePersona.res[k] * 1.5 : 0);
    if (val > bestVal) { bestVal = val; bestK = k; }
  }
  return anyAvail ? bestK : crownChoiceStaticSim(simSrc, winnerIdx);
}
function crownChoiceV84(winner) {
  const prev = activePersona;
  activePersona = (winner && winner.storyPersona) || null;
  try {
    const wIdx = state.players.indexOf(winner);
    if (wIdx < 0) return crownChoice(winner);
    return S.useVnCrownChoice ? crownChoiceValueNetSim(state, wIdx) : crownChoiceStaticSim(state, wIdx);
  } finally { activePersona = prev; }
}
function chooseDiscardV84(player, kind, protectedName) {
  const prev = activePersona;
  activePersona = (player && player.storyPersona) || null;
  try {
    const bag = kind === 'weapon' ? player.weapons : player.tools;
    if (!S.useVnDiscard || bag.length <= 1 || activePersona) return pickBestDiscardIndex(bag, kind, protectedName || null);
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
  } finally { activePersona = prev; }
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
    for (let i = 0; i < stops.length; i++) { const pl = evaluateBasePlanV84(player, stops[i], ctx, readyCraftVal); if (!best || pl.score > best.score) best = pl; }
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
      const pl = evaluateBasePlanV84(player, stops[i], ctx, readyCraftVal);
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
function runSingleRollout(rootSim, playerIndex, cand, rollSeed, H) {
  const rRng = createRng(rollSeed), sim = copyStateInto(SIM_POOL[0], rootSim);
  applyPlanSim(sim, playerIndex, cand, rRng, false);
  for (let ply = 0; ply < H && sim.winner === null && sim.players[playerIndex].alive; ply++) {
    const cur = sim.current, p = sim.players[cur]; if (!p.alive) break;
    const d = 1 + Math.floor(rRng() * 6);
    if (d === 1) { const ex = 1 + Math.floor(rRng() * 6); addResCap(p, ex <= 2 ? 'squirrel' : ex <= 4 ? 'wood' : 'iron', 1); }
    const pl = chooseFastPlanSim(sim, cur, d);
    applyPlanSim(sim, cur, pl, rRng, false);
  }
  return evaluateStateValue(sim, playerIndex);
}
function computeDynamicHorizon(sim, playerIndex, aliveCount) {
  let H = S.rolloutHorizon; const crownRem = (5 - (sim.round % 5)) % 5;
  if (crownRem <= 1) {
    let remAfterMe = 0; for (let i = playerIndex + 1; i < 4; i++) if (sim.players[i].alive) remAfterMe++;
    const pliesAfterMe = crownRem * aliveCount + remAfterMe;
    if (pliesAfterMe >= 1 && pliesAfterMe <= S.crownHorizonMax) { const needed = Math.min(S.crownHorizonCap, pliesAfterMe + 1); if (needed > H) H = needed; }
  }
  return H;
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
    if (!craftObj) return;
    const ck = craftObj.made.join(','); if (seen.has(ck)) return; seen.add(ck);
    const atk = bestAttackAtV84(pos, posCell, craftObj.res, craftObj.weapons, craftObj.tools, ctx, isCrownSoon, false);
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
function selectCandidatesV84B(ranked, player, playerIndex, ctx, readyCraftVal, roll) {
  const aliveCount = ctx.aliveCount, baseK = aliveCount === 2 ? S.duelTopK : S.rolloutTopK;
  const selected = ranked.slice(0, baseK), pickedSig = new Set(selected.map(planSignatureB)), rest = ranked.slice(baseK);
  if (rest.length > 0) {
    if (aliveCount >= 3) {
      const crownRem = (5 - (state.round % 5)) % 5;
      if ((crownRem === 0 || crownRem === 1) && S.crownExtraK > 0) {
        const scored = [];
        for (const c of rest) { if ((c.crownWinProb || 0) < 0.15) continue; scored.push({ c, s: (c.crownWinProb || 0) * 26.0 - (c.threat || 0) * 0.45 + (c.attack ? c.attack.score * 0.35 : 0) }); }
        scored.sort((a, b) => b.s - a.s);
        let added = 0;
        for (let i = 0; i < scored.length && added < S.crownExtraK; i++) { const sig = planSignatureB(scored[i].c); if (!pickedSig.has(sig)) { selected.push(scored[i].c); pickedSig.add(sig); added++; } }
      }
    } else if (aliveCount === 2 && S.duelChaseExtraK > 0) {
      const opp = state.players.find((q, i) => i !== playerIndex && q.alive);
      if (opp) {
        const myHas2 = player.weapons.some(wn => WEAPON_META[wn] && WEAPON_META[wn].dmg >= 2);
        if (player.heart > opp.heart || (player.heart === opp.heart && myHas2 && player.weapons.length >= opp.weapons.length)) {
          const scored = rest.map(c => ({ c, s: -(Math.abs(c.x - opp.pos[0]) + Math.abs(c.y - opp.pos[1])) * 2.5 - (c.threat || 0) * 0.6 + (c.attack ? c.attack.score * 0.5 : 0) })).sort((a, b) => b.s - a.s);
          let added = 0;
          for (let i = 0; i < scored.length && added < S.duelChaseExtraK; i++) { const sig = planSignatureB(scored[i].c); if (!pickedSig.has(sig)) { selected.push(scored[i].c); pickedSig.add(sig); added++; } }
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
    const allAtks = enumerateAttacksAtV84(pos, posCell, crafted.res, crafted.weapons, crafted.tools, ctx, isCrownSoon);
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

function searchDuelMinMaxExpectimax(rootSim, playerIndex, candidates, budgetMs, duelPersona) {
  const t0 = Date.now();
  let oppIdx = -1; for (let i = 0; i < 4; i++) if (i !== playerIndex && rootSim.players[i].alive) { oppIdx = i; break; }
  if (oppIdx < 0) return { best: candidates[0], winPct: 100, mode: 'duel' };

  const rng = createRng((rootSim.round * 2654435761 + playerIndex * 97) >>> 0);
  const topScore = candidates[0].score, K = candidates.length;
  const priors = new Float64Array(K), order = new Array(K);
  for (let ci = 0; ci < K; ci++) {
    const c = candidates[ci], mp = c._isVariant ? S.variantPriorMaxPenalty : S.priorMaxPenalty;
    priors[ci] = Math.max(-mp, Math.min(0, S.duelPrior * (c.score - topScore))) + personaSearchAdjust(c, duelPersona); order[ci] = ci;
  }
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

    const reqExpVal = bestTotal - priors[ci];
    let sumOpp = 0, prunedCand = false;
    for (let oppRoll = 1; oppRoll <= 6; oppRoll++) {
      const remOpp = 6 - oppRoll;
      const oppCutBelow = usePrune ? (reqExpVal * 6.0 - sumOpp - remOpp * V_MAX) : -1e18;
      copyStateInto(sOppBase, s1);
      if (oppRoll === 1) addResCap(sOppBase.players[oppIdx], 'iron', 1);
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
            copyStateInto(sMeBase, sOppAfter);
            if (mr === 1) addResCap(sMeBase.players[playerIndex], 'iron', 1);
            let bestR;
            if (myTopM <= 1) {
              const myNext = chooseFastPlanSim(sMeBase, playerIndex, mr);
              copyStateInto(sMeAfter, sMeBase); applyPlanSim(sMeAfter, playerIndex, myNext, rng, true);
              bestR = evaluateStateValue(sMeAfter, playerIndex);
            } else {
              const myPlans = pickTopMPlansSim(sMeBase, playerIndex, mr, myTopM, false);
              if (!myPlans.length) bestR = evaluateStateValue(sMeBase, playerIndex);
              else {
                bestR = -1e18;
                const meCutAbove = usePrune ? (minVal * nSec - sumMe - remMe * V_MIN) : 1e18;
                for (let mpi = 0; mpi < myPlans.length; mpi++) {
                  copyStateInto(sMeAfter, sMeBase); applyPlanSim(sMeAfter, playerIndex, myPlans[mpi], rng, true);
                  const rv = evaluateStateValue(sMeAfter, playerIndex);
                  if (rv > bestR) { bestR = rv; if (bestR >= meCutAbove) break; }
                }
              }
            }
            sumMe += bestR;
            if (usePrune && (sumMe + remMe * V_MIN) >= minVal * nSec) { betaCut2 = true; break; }
          }
          valForOpp = betaCut2 ? minVal : (sumMe / nSec);
        }
        if (valForOpp < minVal) { minVal = valForOpp; if (usePrune && minVal <= oppCutBelow) { prunedCand = true; break; } }
      }
      if (prunedCand) break;
      sumOpp += minVal;
    }
    if (!prunedCand) {
      const expVal = sumOpp / 6.0, total = expVal + priors[ci];
      if (total > bestTotal) { bestTotal = total; best = cand; bestWinPct = Math.max(0, Math.min(100, expVal)); }
    }
  }
  return { best, winPct: bestWinPct, mode: 'VN8.4-MinMax(' + oppTopM + '×' + myTopM + ')' };
}

function searchMultiplayerRollout(rootSim, playerIndex, aliveCount, candidates, budgetMs, rolloutPersona) {
  const t0 = Date.now(), K = candidates.length, H = computeDynamicHorizon(rootSim, playerIndex, aliveCount);
  const baseSeed = ((Date.now() & 0xffffff) ^ (rootSim.round * 2654435761)) >>> 0;
  const sTest = SIM_POOL[8];
  for (let ci = 0; ci < K; ci++) { copyStateInto(sTest, rootSim); applyPlanSim(sTest, playerIndex, candidates[ci], createRng(baseSeed + 1), false); if (sTest.winner === playerIndex) return { best: candidates[ci], winPct: 100, mode: 'win' }; }

  const topScore = candidates[0].score, priors = new Float64Array(K);
  for (let ci = 0; ci < K; ci++) { const mp = candidates[ci]._isVariant ? S.variantPriorMaxPenalty : S.priorMaxPenalty; priors[ci] = Math.max(-mp, Math.min(0, S.heuristicPrior * (candidates[ci].score - topScore))) + personaSearchAdjust(candidates[ci], rolloutPersona); }

  const maxPer = Math.max(S.rolloutMinPerCand, S.rolloutMaxPerCand), totalBudget = Math.max(K * S.rolloutMinPerCand, S.rolloutBudget);
  const rollSeeds = new Uint32Array(maxPer);
  for (let n = 0; n < maxPer; n++) rollSeeds[n] = (baseSeed + (n + 1) * 1013904223) >>> 0;

  const sums = new Float64Array(K), sumSq = new Float64Array(K), counts = new Int32Array(K), active = new Uint8Array(K);
  active.fill(1); let activeCount = K, totalDone = 0;

  const warmup = Math.min(S.rolloutMinPerCand, maxPer);
  for (let n = 0; n < warmup; n++) {
    if (n >= 1 && budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    const seed = rollSeeds[n];
    for (let ci = 0; ci < K; ci++) { const v = runSingleRollout(rootSim, playerIndex, candidates[ci], seed, H); sums[ci] += v; sumSq[ci] += v * v; counts[ci]++; totalDone++; }
  }
  const sigmaFloorSq = S.pruneSigmaFloor * S.pruneSigmaFloor;
  const calcSE = ci => { const n = counts[ci]; if (n <= 1) return S.pruneSigmaFloor; const mu = sums[ci] / n; return Math.sqrt(Math.max(Math.max(0, (sumSq[ci] - n * mu * mu) / (n - 1)), sigmaFloorSq) / n); };

  while (totalDone < totalBudget) {
    if (budgetMs > 0 && Date.now() - t0 >= budgetMs) break;
    let leaderIdx = -1, leaderMean = -1e18;
    for (let ci = 0; ci < K; ci++) { if (!active[ci]) continue; const m = sums[ci] / counts[ci] + priors[ci]; if (m > leaderMean) { leaderMean = m; leaderIdx = ci; } }
    if (leaderIdx < 0) break;
    if (activeCount > 1 && counts[leaderIdx] >= S.pruneMinSamples) {
      const leaderLCB = leaderMean - S.pruneZ * calcSE(leaderIdx);
      for (let ci = 0; ci < K; ci++) { if (!active[ci] || ci === leaderIdx || counts[ci] < S.pruneMinSamples) continue; if (sums[ci] / counts[ci] + priors[ci] + S.pruneZ * calcSE(ci) < leaderLCB) { active[ci] = 0; activeCount--; } }
    }
    if (activeCount <= 1 && counts[leaderIdx] >= S.pruneMinSamples + 1) break;
    const logT = Math.log(totalDone + 1); let pickIdx = -1, bestUcb = -1e18;
    for (let ci = 0; ci < K; ci++) { if (!active[ci] || counts[ci] >= maxPer) continue; const ucb = sums[ci] / counts[ci] + priors[ci] + S.ucbC * Math.sqrt(logT / counts[ci]); if (ucb > bestUcb) { bestUcb = ucb; pickIdx = ci; } }
    if (pickIdx < 0) break;
    const v = runSingleRollout(rootSim, playerIndex, candidates[pickIdx], rollSeeds[counts[pickIdx]], H);
    sums[pickIdx] += v; sumSq[pickIdx] += v * v; counts[pickIdx]++; totalDone++;
  }
  let bestIdx = 0, bestVal = -1e18;
  for (let ci = 0; ci < K; ci++) { if (!active[ci] || counts[ci] === 0) continue; const v = sums[ci] / counts[ci] + priors[ci]; if (v > bestVal) { bestVal = v; bestIdx = ci; } }
  const winPct = counts[bestIdx] > 0 ? Math.max(0, Math.min(100, sums[bestIdx] / counts[bestIdx])) : 25;
  return { best: candidates[bestIdx], winPct, mode: 'VN8.4-H' + H + '×' + totalDone + '(最有力' + counts[bestIdx] + '回)' };
}

function choosePlanV84(player, roll) {
  const persona = (player && player.storyPersona) || null;
  const playerIndex = state.players.indexOf(player);
  let ctx, ranked, candidates;
  activePersona = persona;
  try {
    ctx = buildTurnContextFast(playerIndex);
    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
    ranked = fastEnumerateStops(player, roll).map(n => evaluateBasePlanV84(player, n, ctx, readyCraftVal)).sort((a, b) => b.score - a.score);
    if (!ranked.length) return null;
    candidates = selectCandidatesV84B(ranked, player, playerIndex, ctx, readyCraftVal, roll);
  } finally { activePersona = null; }
  let chosen = candidates[0], searchMeta = '';
  if (candidates.length > 1) {
    const rootSim = copyStateInto(SIM_POOL[7], state);
    const budget = S.timeBudgetMs;
    const res = ctx.aliveCount === 2
      ? searchDuelMinMaxExpectimax(rootSim, playerIndex, candidates, budget, persona)
      : searchMultiplayerRollout(rootSim, playerIndex, ctx.aliveCount, candidates, budget, persona);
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

async function trimPlayerOverflowV84(p, plan) {
  if (plan && plan.discardWeapons && plan.discardWeapons.length) for (const name of plan.discardWeapons) { if (p.weapons.length <= 3) break; const i = p.weapons.indexOf(name); if (i >= 0) { discardItem('weapon', i, true); await wait(100); } }
  if (plan && plan.discardTools && plan.discardTools.length) for (const name of plan.discardTools) { if (p.tools.length <= 2) break; const i = p.tools.indexOf(name); if (i >= 0) { discardItem('tool', i, true); await wait(100); } }
  const protW = (plan && plan.attack) ? plan.attack.weapon : null;
  while (p.weapons.length > 3) { discardItem('weapon', chooseDiscardV84(p, 'weapon', protW), true); await wait(100); }
  while (p.tools.length > 2) { discardItem('tool', chooseDiscardV84(p, 'tool', null), true); await wait(100); }
}

async function executePlanV84(plan) {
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
    if (p.weapons.length > 3 || p.tools.length > 2) await trimPlayerOverflowV84(p, plan);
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
        if (!state.winner && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowV84(p, null);
      }
    }
  }
}

async function takeTurnV84() {
  if (cpuBusy || state.winner) return;
  const p = state.players[state.current];
  if (!p || !p.isCPU) return;
  cpuBusy = true;
  try {
    if (state.phase === 'roll') await rollDice();
    await wait(15);
    const plan = choosePlanV84(p, state.moves);
    if (plan) { log(p.name + 'のv8.4探索 ' + plan.score.toFixed(2) + (plan.searchMeta || '') + '：' + key(plan.x, plan.y) + 'へ移動'); await executePlanV84(plan); }
    else { log(p.name + 'は停止可能マスを見つけられませんでした。'); if (state.phase === 'move') { state.moves = 0; state.phase = 'action'; await resolveSquare(); } }
    if (!state.winner && state.players[state.current] === p && (p.weapons.length > 3 || p.tools.length > 2)) await trimPlayerOverflowV84(p, null);
    if (!state.winner && state.players[state.current] === p && state.phase === 'action') await endTurn();
  } catch (e) {
    console.error(e); log('CPUエラー：' + e.message);
    if (state.players[state.current] === p) await endTurn();
  } finally { cpuBusy = false; queueCPU(); }
}

AI.enumerateStops = fastEnumerateStops; AI.choosePlan = choosePlanV84; AI.chooseDiscard = chooseDiscardV84;
AI.takeTurn = takeTurnV84; AI.crownChoice = crownChoiceV84; AI.findExactPath = findExactPath;
AI.predictWinProbs = predictWinProbs; AI.searchConfig = S;
window.MaterialSurvivalAIs = window.MaterialSurvivalAIs || {};
window.MaterialSurvivalAIs['v8.4'] = AI;
window.MaterialSurvivalAI = AI;
})();

/* 素材サバイバル CPU v8.1 (厳密王冠勝率・防衛スイング + 動的ホライゾンUCB探索 + ValueNet v8.1) */
(function(){
'use strict';
const W = {
  "resBase": 0.07103716636111526,
  "resScarcity": 0.1680997024488264,
  "resHighTierNeed": 1.6674088651920642,
  "resLowTierNeed": 0.027115600698042454,
  "forestGainMult": 0.8099269668149349,
  "mountainGainMult": 0.2558791869501999,
  "overflowPenalty": 1.6468149888444212,
  "highTierReachBonus": 1.734628134535351,
  "val_staff": 14.856120729772266,
  "val_sword": 8.841709681971862,
  "val_gun": 19.040076593946548,
  "val_bomb": 10.055940764197167,
  "val_bow": 7.606042014461704,
  "val_hammer": 3.3284918392016047,
  "val_club": 1.737701689927253,
  "val_rope": 1.6880416574488464,
  "val_shoe": 6.787292178126087,
  "bonusFirstRope": 2.5454419022700994,
  "bonusFirstShoe": 0.8066127584030697,
  "bonusFirstWeapon": 0.3027339540370433,
  "duplicateWeaponPenalty": 1.6643809225148718,
  "craftResCostWeight": 0.19979179394530874,
  "villageBase": 0.5637321946620654,
  "atkDmgWeight": 2.1829459230008053,
  "atkKillBonus": 20.123009267538222,
  "atkDuelLeaveOneBonus": 5.1345567621801775,
  "atkPoachRiskPenalty": 0.5860327800342451,
  "atkLootResWeight": 0.8339895636286706,
  "atkLootWeaponWeight": 0.4410191505601682,
  "atkTargetThreatWeight": 0.5063203549119312,
  "atkWeaponCostWeight": 0.338241731825044,
  "duelAggroMult": 1.8991480331652195,
  "hammerKnockCenterWeight": 0.2832153533623178,
  "hammerKnockSelfDistWeight": 0.43676282766508645,
  "enemyMoveDmgPenalty": 2.723658589601784,
  "enemyMoveLethalPenalty": 28.39684843974362,
  "enemyStaticDmgPenalty": 1.8362459701512008,
  "enemyCraftThreatDiscount": 0.8935134883456336,
  "threatTurnDecay": 0.9514352484466949,
  "enemyNearHp1Penalty": 2.6574695162978506,
  "multiplayerCautionMult": 1.310622369116197,
  "villageApproachWeight": 0.8917889893032628,
  "resApproachWeight": 0.6565377562974454,
  "nextTurnKillSetupWeight": 1.1344566931393274,
  "mobilityWeight": 0.34972158219484784,
  "preCrownSpendBonus": 0.44483911735810217,
  "crownPoolScale": 0.3218476144172367,
  "crownUrgentWeight": 0.686602444721695,
  "crownNormalWeight": 0.11637476482486399,
  "crownLeadBonus": 2.598568353934038,
  "costShoe": 5.7276976587539465,
  "costRope": 1.582556399694161,
  "distPenalty": 0.030072609030956626,
  "crownTakeWeight": 0.10102609259698138,
  "crownDenialWeight": 1.4244944734449443,
  "crownWastePenalty": 0.22470243682872262
};
const CP = {
  "crownBaseValue": 1.2,
  "crownGainScale": 0.9,
  "crownDefenseScale": 0.7,
  "crownR5Scale": 1,
  "crownR4Scale": 0.16,
  "crownR3Scale": 0.02,
  "crownR5SafetyBonus": 0.22,
  "crownSpendDefenseMult": 1.5,
  "crownEnemyAggroNoShoe": 0.88,
  "crownEnemyAggroShoe": 0.58,
  "crownChoiceTakeBoost": 1.35,
  "crownChoiceDenialMult": 1.05,
  "crownShoeRelief": 0
};
const AI = { id: 'v8.1', label: 'v8.1 王冠戦略・ValueNet (上級+)', version: '8.1.0-crown-valuenet', delay: 280, weights: W, crownParams: CP, nextBombDir: null };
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

// === v8.1 Value Network & 動的ホライゾン適応探索エンジン ===
const S = {
  "adaptiveRollout": 1,
  "rolloutTopK": 8,
  "crownExtraK": 2,
  "rolloutBudget": 72,
  "rolloutCount": 8,
  "rolloutMinPerCand": 2,
  "rolloutMaxPerCand": 28,
  "rolloutHorizon": 6,
  "crownHorizonMax": 9,
  "crownHorizonCap": 10,
  "ucbC": 13.5,
  "pruneMinSamples": 3,
  "pruneZ": 1.65,
  "pruneSigmaFloor": 7.5,
  "heuristicPrior": 0.08,
  "priorMaxPenalty": 1.25,
  "timeBudgetMs": 240,
  "duelTopK": 8,
  "duelChaseExtraK": 2,
  "duelUse2ndPly": 1,
  "duel2ndPlyRolls": 6,
  "duelPrior": 0.06
};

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

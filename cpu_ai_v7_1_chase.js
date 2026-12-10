/* 素材サバイバル CPU v7.1 (v7.0先読み探索 + 残り2人優位追跡＆劣勢カイティング) // base: (選択破棄対応 + 移動込み厳密脅威・状況依存クラフト・布石ポテンシャル + 学習済み重み) */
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
const AI = { id: 'v7.1', label: 'v7.1(普通)', version: '7.1.0-duel-chase', delay: 280, weights: W, nextBombDir: null };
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
function popcount32(v) {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
{
  let maxMob = 1;
  for (let s = 0; s < CELL_COUNT; s++) {
    if (cellType(s % C, (s / C) | 0) === 'water') continue;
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

const DIST_COST = Array.from({ length: CELL_COUNT }, () => new Uint8Array(CELL_COUNT).fill(255));
const DIST_TO_VILLAGE = new Uint8Array(CELL_COUNT).fill(255);
const DIST_TO_RES = {
  squirrel: new Uint8Array(CELL_COUNT).fill(255),
  wood: new Uint8Array(CELL_COUNT).fill(255),
  iron: new Uint8Array(CELL_COUNT).fill(255),
  powder: new Uint8Array(CELL_COUNT).fill(255),
  crystal: new Uint8Array(CELL_COUNT).fill(255)
};
for (let s = 0; s < CELL_COUNT; s++) {
  if (cellType(s % C, (s / C) | 0) === 'water') continue;
  const dist = DIST_COST[s];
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
    const rem = bag.filter((_, j) => j !== i);
    const v = bagValue(rem, kind);
    if (v > bestVal) { bestVal = v; bestIdx = i; }
  }
  return bestIdx >= 0 ? bestIdx : bag.length - 1;
}
function evalAddOrReplace(bag, newName, kind, cap, protectedName) {
  const bv = bagValue(bag, kind);
  if (bag.length < cap) {
    const nb = [...bag, newName];
    return { gain: bagValue(nb, kind) - bv, nextBag: nb, discarded: null };
  }
  let pc = 0;
  if (protectedName) for (const x of bag) if (x === protectedName) pc++;
  let bestGain = -1e18, bestIdx = -1, bestBag = null;
  for (let i = 0; i < bag.length; i++) {
    if (bag[i] === newName) continue;
    if (protectedName && bag[i] === protectedName && pc <= 1) continue;
    const cand = [...bag]; cand[i] = newName;
    const g = bagValue(cand, kind) - bv;
    if (g > bestGain) { bestGain = g; bestIdx = i; bestBag = cand; }
  }
  if (bestIdx < 0) return { gain: -1e18, nextBag: bag, discarded: null };
  return { gain: bestGain, nextBag: bestBag, discarded: bag[bestIdx] };
}
function mergedBagUpgradeGain(baseBag, lootBag, kind, cap) {
  if (!lootBag || !lootBag.length) return 0;
  const bv = bagValue(baseBag, kind), merged = [...baseBag, ...lootBag];
  while (merged.length > cap) merged.splice(pickBestDiscardIndex(merged, kind, null), 1);
  return Math.max(0, bagValue(merged, kind) - bv);
}
function expectedResourceValue(res, k) {
  if (res[k] >= 8) return 0;
  let v = W.resBase + (8 - res[k]) * W.resScarcity;
  for (const name of CRAFT_PRIORITY) {
    const r = recipes[name], needK = r.cost[k];
    if (!needK) continue;
    let missing = 0;
    for (const ck in r.cost) { const d = r.cost[ck] - res[ck]; if (d > 0) missing += d; }
    if (missing > 0) {
      const hi = (name === '魔法の杖' || name === '剣' || name === '銃砲');
      v += needK * (hi ? W.resHighTierNeed : W.resLowTierNeed);
      if (hi && missing <= 2 && res[k] < needK) v += W.highTierReachBonus / missing;
    }
  }
  if (activePersona && activePersona.res && activePersona.res[k]) v += activePersona.res[k] * personaResNeed(res[k]);
  return v;
}
function expectedSquareGain(p, x, y) {
  const t = cellType(x, y);
  if (t === 'forest') {
    let g = W.forestGainMult * (expectedResourceValue(p.res, 'wood') + expectedResourceValue(p.res, 'squirrel')) * 0.5;
    g -= (Math.max(0, p.res.wood + 2 - 8) + Math.max(0, p.res.squirrel + 2 - 8)) * 0.5 * W.overflowPenalty;
    return g;
  }
  if (t === 'mountain') {
    const k = mountainResource(x, y);
    return W.mountainGainMult * expectedResourceValue(p.res, k) - Math.max(0, p.res[k] + 2 - 8) * W.overflowPenalty;
  }
  return 0;
}
function recipeResourceCost(cost, res) {
  let s = 0;
  for (const ck in cost) s += cost[ck] * Math.max(W.resBase, expectedResourceValue(res, ck));
  return s * W.craftResCostWeight;
}
function canAfford(res, cost) {
  for (const ck in cost) if (res[ck] < cost[ck]) return false;
  return true;
}
function greedyCraftFrom(initRes, initWeapons, initTools, protectedWeapon) {
  const res = { ...initRes }, made = [], discardWeapons = [], discardTools = [];
  let weapons = [...initWeapons], tools = [...initTools], netScore = 0, spentResVal = 0;
  for (let g = 0; g < 5; g++) {
    let choice = null, bestNet = 0, bestCost = 0, bestRes = null;
    for (const name of CRAFT_PRIORITY) {
      const r = recipes[name];
      if (!canAfford(res, r.cost)) continue;
      const isW = r.kind === 'weapon';
      const er = evalAddOrReplace(isW ? weapons : tools, name, r.kind, isW ? 3 : 2, isW ? protectedWeapon : null);
      if (er.gain <= 0) continue;
      const cost = recipeResourceCost(r.cost, res), net = er.gain - cost;
      if (net > bestNet) { bestNet = net; bestCost = cost; choice = name; bestRes = er; }
    }
    if (!choice) break;
    const r = recipes[choice];
    for (const ck in r.cost) res[ck] -= r.cost[ck];
    if (r.kind === 'weapon') { weapons = bestRes.nextBag; if (bestRes.discarded) discardWeapons.push(bestRes.discarded); }
    else { tools = bestRes.nextBag; if (bestRes.discarded) discardTools.push(bestRes.discarded); }
    made.push(choice); netScore += bestNet; spentResVal += bestCost;
  }
  return { res, weapons, tools, made, discardWeapons, discardTools, netScore, spentResVal };
}
function buildWeaponRangeList(weapons) {
  const byR = new Int8Array(RANGE_TYPES.length);
  for (const wn of weapons) { const r = recipes[wn]; if (!r) continue; const rid = RANGE_TO_ID[r.range]; if (r.dmg > byR[rid]) byR[rid] = r.dmg; }
  const list = [];
  for (let rid = 0; rid < RANGE_TYPES.length; rid++) if (byR[rid] > 0) list.push({ rid, dmg: byR[rid] });
  return list.sort((a, b) => b.dmg - a.dmg);
}
function buildCraftableWeaponRangeList(enemy, heldByR) {
  const byR = new Int8Array(RANGE_TYPES.length);
  for (const name of WEAPON_RECIPES) {
    const r = recipes[name];
    if (!canAfford(enemy.res, r.cost)) continue;
    const rid = RANGE_TO_ID[r.range];
    if (r.dmg > heldByR[rid] && r.dmg > byR[rid]) byR[rid] = r.dmg;
  }
  const list = [];
  for (let rid = 0; rid < RANGE_TYPES.length; rid++) if (byR[rid] > 0) list.push({ rid, dmg: byR[rid] });
  return list.sort((a, b) => b.dmg - a.dmg);
}
function buildTurnContext(playerIndex) {
  const me = state.players[playerIndex];
  let aliveCount = 0, minEC = 99, crownTieCount = 0, enemiesLeftThisRound = 0;
  for (let i = 0; i < 4; i++) {
    const q = state.players[i];
    if (!q.alive) continue;
    aliveCount++;
    if (i !== playerIndex) {
      const dc = manhattan(q.pos, center);
      if (dc < minEC) { minEC = dc; crownTieCount = 1; } else if (dc === minEC) crownTieCount++;
      if (i > playerIndex) enemiesLeftThisRound++;
    }
  }
  const turnsUntil = [0, 0, 0, 0];
  let st = 0;
  for (let off = 1; off <= 3; off++) { const idx = (playerIndex + off) % 4; if (state.players[idx].alive) turnsUntil[idx] = ++st; }
  let crownPoolValue = 0;
  for (const k of R) {
    let es = 0;
    for (let i = 0; i < 4; i++) if (i !== playerIndex && state.players[i].alive) es += state.players[i].res[k];
    if (!es) continue;
    const take = Math.min(8 - me.res[k], es);
    const val = take * W.crownTakeWeight + es * W.crownDenialWeight * 0.5;
    if (val > crownPoolValue) crownPoolValue = val;
  }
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
    const heldByR = new Int8Array(RANGE_TYPES.length);
    for (const hr of heldRanges) heldByR[hr.rid] = hr.dmg;
    const craftRanges = buildCraftableWeaponRangeList(e, heldByR);
    const vReachBuf = SCRATCH_VREACH[i], vNonZero = new Uint8Array(6);
    if (craftRanges.length) {
      for (let r = 0; r < 6; r++) {
        const o = r * MASK_WORDS; let any = 0;
        for (let k = 0; k < 6; k++) { const v = reachBuf[o + k] & VILLAGE_MASK[k]; vReachBuf[o + k] = v; any |= v; }
        vNonZero[r] = any ? 1 : 0;
      }
    }
    const wSum = e.weapons.reduce((s, wn) => s + baseItemValue(wn), 0);
    const resTotal = R.reduce((s, k) => s + e.res[k], 0);
    const threatScore = e.heart * 2.0 + wSum * 0.5 + resTotal * 0.25 + (manhattan(e.pos, center) === minEC ? 1.5 : 0);
    enemies.push({ index: i, player: e, cell: eCell, ropes, hasShoe, reachBuf, vReachBuf, vNonZero, heldRanges, craftRanges, turnsUntil: turnsUntil[i], turnMult: Math.pow(W.threatTurnDecay, turnsUntil[i] - 1), threatScore, resTotal });
  }
  let topNeedRes = null, topNeedVal = 0;
  for (const k of R) { if (me.res[k] >= 8) continue; const ev = expectedResourceValue(me.res, k); if (ev > topNeedVal) { topNeedVal = ev; topNeedRes = k; } }
  return { aliveCount, minEnemyCenterDist: minEC, crownTieCount, enemiesLeftThisRound, crownPoolValue, enemies, topNeedRes, topNeedVal };
}
function hammerLandingPos(attPos, tPos) {
  const dx = tPos[0] - attPos[0], dy = tPos[1] - attPos[1];
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const slide = (dsx, dsy) => {
    let x = tPos[0], y = tPos[1];
    while (true) {
      const nx = x + dsx, ny = y + dsy;
      if (nx < 0 || nx >= C || ny < 0 || ny >= C || cellType(nx, ny) === 'water') break;
      x = nx; y = ny;
    }
    return [x, y];
  };
  if (sx === 0 && sy === 0) {
    let best = [tPos[0], tPos[1]], bestS = -1;
    for (let i = 0; i < cardinalDirs.length; i++) {
      const d = cardinalDirs[i], p = slide(d.dx, d.dy);
      const sc = manhattan(p, attPos) * 2 + manhattan(p, center);
      if (sc > bestS) { bestS = sc; best = p; }
    }
    return best;
  }
  return slide(sx, sy);
}
function computePoachProb(ctx, targetIdx, targetCell) {
  let maxP = 0;
  for (const other of ctx.enemies) {
    if (other.index === targetIdx || !other.heldRanges.length) continue;
    let hits = 0;
    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      for (const hr of other.heldRanges) {
        if (masksIntersect(other.reachBuf, rOff, ATTACKERS_MASK, (hr.rid * CELL_COUNT + targetCell) * MASK_WORDS)) { hits++; break; }
      }
    }
    const p = (hits / 6) * other.turnMult;
    if (p > maxP) maxP = p;
  }
  return maxP;
}
function scoreSingleTargetHit(meRes, remW, curTools, tc, r, isDuel, isCrownSoon, attPos, ctx) {
  const t = tc.player, kill = t.heart <= r.dmg, leaveOne = !kill && (t.heart - r.dmg === 1), aggro = isDuel ? W.duelAggroMult : 1.0;
  let s = r.dmg * W.atkDmgWeight;
  if (kill) {
    s += W.atkKillBonus;
    for (const k of R) { const g = Math.min(8 - meRes[k], t.res[k]); if (g > 0) s += g * Math.max(0.5, expectedResourceValue(meRes, k) * 0.4) * W.atkLootResWeight; }
    s += (mergedBagUpgradeGain(remW, t.weapons, 'weapon', 3) + mergedBagUpgradeGain(curTools, t.tools, 'tool', 2) * 0.8) * W.atkLootWeaponWeight;
  } else if (leaveOne) {
    if (isDuel) s += W.atkDuelLeaveOneBonus;
    else s -= computePoachProb(ctx, tc.index, tc.cell) * W.atkPoachRiskPenalty * (1 + tc.resTotal * 0.08);
  }
  s += tc.threatScore * W.atkTargetThreatWeight * (kill ? 1.4 : 0.45 * r.dmg);
  let knockPos = null;
  if (r.knock && !kill) {
    knockPos = hammerLandingPos(attPos, t.pos);
    const cp = manhattan(knockPos, center) - manhattan(t.pos, center), sp = manhattan(knockPos, attPos) - manhattan(t.pos, attPos);
    if (cp > 0) s += cp * W.hammerKnockCenterWeight * (isCrownSoon ? 2.2 : 1.0);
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
    const rawWVal = rawBaseItemValue(wName);
    const isFavW = !!(activePersona && activePersona.items && activePersona.items[wName] > 0);
    const wCost = rawWVal * W.atkWeaponCostWeight * (isFavW ? 0.45 : 1.0);
    const favAtkBoost = isFavW ? Math.min(2.6, 0.9 + activePersona.items[wName] * 0.16) : 0;
    const remW = weapons.filter((_, j) => j !== wi);
    if (r.range === 'bomb') {
      for (const d of cardinalDirs) {
        const cx = pos[0] + d.dx * 3, cy = pos[1] + d.dy * 3;
        if (cx < 0 || cx > 12 || cy < 0 || cy > 12) continue;
        let hits = 0, score = -wCost + favAtkBoost, ti0 = -1, killedMask = 0;
        for (const ec of ctx.enemies) {
          if (Math.abs(ec.player.pos[0] - cx) + Math.abs(ec.player.pos[1] - cy) <= 1) {
            hits++; if (ti0 < 0) ti0 = ec.index;
            const res = scoreSingleTargetHit(curRes, remW, tools, ec, r, isDuel, isCrownSoon, pos, ctx);
            score += res.score; if (res.kill) killedMask |= (1 << ec.index);
          }
        }
        if (hits > 0 && score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ti0, dir: d, score, killedMask, knockEnemyIdx: -1, knockPos: null };
      }
    } else {
      for (const ec of ctx.enemies) {
        if (!canHitAt(pos, ec.player.pos, wName)) continue;
        const res = scoreSingleTargetHit(curRes, remW, tools, ec, r, isDuel, isCrownSoon, pos, ctx);
        const score = res.score - wCost + favAtkBoost;
        if (score > 0 && (!best || score > best.score)) best = { weapon: wName, weaponIndex: wi, targetIndex: ec.index, score, killedMask: res.kill ? (1 << ec.index) : 0, knockEnemyIdx: res.knockPos ? ec.index : -1, knockPos: res.knockPos };
      }
    }
  }
  return best;
}
function evaluateThreatAt(meHeart, pos, posCell, ctx, attack) {
  const caution = ctx.aliveCount >= 3 ? W.multiplayerCautionMult : 1.0;
  const killedMask = attack ? attack.killedMask : 0, knockIdx = attack ? attack.knockEnemyIdx : -1, knockPos = attack ? attack.knockPos : null;
  let pen = 0, totalWeightedExpDmg = 0;
  for (const ec of ctx.enemies) {
    if (killedMask & (1 << ec.index)) continue;
    let ePos = ec.player.pos, isKnocked = false;
    if (ec.index === knockIdx && knockPos) { ePos = knockPos; isKnocked = true; }
    let expDmg = 0, lethalProb = 0;
    if (ec.heldRanges.length || (!isKnocked && ec.craftRanges.length)) {
      if (isKnocked) {
        const kCell = ePos[1] * C + ePos[0], rc = ec.ropes > 2 ? 2 : ec.ropes, base = (kCell * 3 + rc) * 10;
        for (let r = 1; r <= 6; r++) {
          let maxD = 0; const s1 = (base + r) * MASK_WORDS, s2 = ec.hasShoe ? (base + r + 3) * MASK_WORDS : -1;
          for (const hr of ec.heldRanges) {
            if (hr.dmg <= maxD) break;
            const aOff = (hr.rid * CELL_COUNT + posCell) * MASK_WORDS;
            if (masksIntersect(STOP_MASK, s1, ATTACKERS_MASK, aOff) || (s2 >= 0 && masksIntersect(STOP_MASK, s2, ATTACKERS_MASK, aOff))) maxD = hr.dmg;
          }
          if (maxD > 0) { expDmg += maxD / 6; if (maxD >= meHeart) lethalProb += 1 / 6; }
        }
      } else {
        for (let r = 0; r < 6; r++) {
          const rOff = r * MASK_WORDS; let maxD = 0;
          for (const hr of ec.heldRanges) {
            if (hr.dmg <= maxD) break;
            if (masksIntersect(ec.reachBuf, rOff, ATTACKERS_MASK, (hr.rid * CELL_COUNT + posCell) * MASK_WORDS)) maxD = hr.dmg;
          }
          let rollDmg = maxD, rollLethal = maxD >= meHeart ? 1.0 : 0.0;
          if (ec.craftRanges.length && ec.vNonZero[r]) {
            for (const cr of ec.craftRanges) {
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
      pen += (expDmg * W.enemyMoveDmgPenalty + lethalProb * W.enemyMoveLethalPenalty) * ec.turnMult;
      totalWeightedExpDmg += expDmg * ec.turnMult;
    }
    let maxStatic = 0;
    for (const wn of ec.player.weapons) if (canHitAt(ePos, pos, wn)) maxStatic = Math.max(maxStatic, recipes[wn].dmg);
    if (maxStatic > 0) pen += maxStatic * W.enemyStaticDmgPenalty * ec.turnMult;
    if (meHeart === 1) { const ed = manhattan(pos, ePos); if (ed <= 3) pen += Math.max(0, W.enemyNearHp1Penalty - ed * 0.8) * ec.turnMult; }
  }
  if (totalWeightedExpDmg >= meHeart * 0.75) pen += (totalWeightedExpDmg - meHeart * 0.75) * W.enemyMoveLethalPenalty * 0.5;
  return pen * caution;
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
  const tc = 5 - (state.round % 5), isRound5 = (tc === 5), isCrownSoon = (isRound5 || tc <= 1);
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
  const dCenter = manhattan(pos, center), poolFactor = 0.25 + ctx.crownPoolValue * W.crownPoolScale * 0.12;
  if (isRound5 && ctx.enemiesLeftThisRound === 0) {
    const winCrownVal = W.crownLeadBonus * 1.8 + ctx.crownPoolValue * W.crownPoolScale;
    if (dCenter < ctx.minEnemyCenterDist) score += winCrownVal;
    else if (dCenter === ctx.minEnemyCenterDist) score += winCrownVal / (ctx.crownTieCount + 1);
    else if (sqType === 'village' && crafted.spentResVal > 0) score += crafted.spentResVal * W.preCrownSpendBonus;
  } else if (isCrownSoon) {
    score += (12 - dCenter) * W.crownUrgentWeight * poolFactor;
    if (dCenter < ctx.minEnemyCenterDist) score += W.crownLeadBonus * poolFactor;
    else if (sqType === 'village' && crafted.spentResVal > 0) score += crafted.spentResVal * W.preCrownSpendBonus * 0.6;
  } else {
    score += (12 - dCenter) * W.crownNormalWeight;
  }
  if (sqType !== 'village' && readyCraftVal > 0 && DIST_TO_VILLAGE[posCell] < 255) {
    score += readyCraftVal * W.villageApproachWeight / (1 + DIST_TO_VILLAGE[posCell] * 0.45);
  }
  if (ctx.topNeedRes && sqType !== 'village' && DIST_TO_RES[ctx.topNeedRes][posCell] < 255) {
    score += ctx.topNeedVal * W.resApproachWeight / (1 + DIST_TO_RES[ctx.topNeedRes][posCell] * 0.5);
  }
  const remWeapons = attack ? crafted.weapons.filter((_, idx) => idx !== attack.weaponIndex) : crafted.weapons;
  if (remWeapons.length && W.nextTurnKillSetupWeight > 0) score += evaluateNextTurnKillSetup(posCell, remWeapons, crafted.tools, ctx, attack);
  score += MOBILITY_SCORE[posCell] * W.mobilityWeight;
  score -= shoeUses * W.costShoe + ropeUses * W.costRope + (node.estimatedDistance || 0) * W.distPenalty;
  const _personaBonus = computePersonaPlanBonus(activePersona, player, node.x, node.y, crafted, attack, shoeUses, ropeUses, dCenter, threat, isCrownSoon, ctx);
  score += _personaBonus;
  score += Math.random() * 0.02;
  return { ...node, score, _personaBonus, craft: crafted.made, discardWeapons: crafted.discardWeapons, discardTools: crafted.discardTools, attack };
}
function choosePlan(player, roll) {
  const playerIndex = state.players.indexOf(player);
  const ctx = buildTurnContext(playerIndex);
  const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
  const ranked = enumerateStops(player, roll).map(n => evaluatePlan(player, n, ctx, readyCraftVal)).sort((a, b) => b.score - a.score);
  for (const plan of ranked) {
    const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
    const path = findExactPath(player.pos, plan, roll + shoeUses * 3);
    if (path) return { ...plan, path };
  }
  return null;
}
function chooseDiscard(player, kind, protectedName) {
  const prev = activePersona;
  activePersona = (player && player.storyPersona) || null;
  try {
    const bag = kind === 'weapon' ? player.weapons : player.tools;
    return pickBestDiscardIndex(bag, kind, protectedName || null);
  } finally { activePersona = prev; }
}
async function trimPlayerOverflowCPU(p, plan) {
  if (plan && plan.discardWeapons && plan.discardWeapons.length) {
    for (const name of plan.discardWeapons) {
      if (p.weapons.length <= 3) break;
      const idx = p.weapons.indexOf(name);
      if (idx >= 0) { discardItem('weapon', idx, true); await wait(100); }
    }
  }
  if (plan && plan.discardTools && plan.discardTools.length) {
    for (const name of plan.discardTools) {
      if (p.tools.length <= 2) break;
      const idx = p.tools.indexOf(name);
      if (idx >= 0) { discardItem('tool', idx, true); await wait(100); }
    }
  }
  const protW = (plan && plan.attack) ? plan.attack.weapon : null;
  while (p.weapons.length > 3) {
    const idx = chooseDiscard(p, 'weapon', protW);
    discardItem('weapon', idx, true);
    await wait(100);
  }
  while (p.tools.length > 2) {
    const idx = chooseDiscard(p, 'tool', null);
    discardItem('tool', idx, true);
    await wait(100);
  }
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
    if (p.weapons.length > 3 || p.tools.length > 2) {
      await trimPlayerOverflowCPU(p, plan);
    }
  }
  const tc = 5 - (state.round % 5), isCrownSoon = (tc === 5 || tc <= 1);
  let attack;
  const prevP = activePersona;
  activePersona = (p && p.storyPersona) || null;
  try {
    const ctx = buildTurnContext(state.current);
    attack = bestAttackAt(p.pos, p.res, p.weapons, p.tools, ctx, isCrownSoon);
  } finally { activePersona = prevP; }
  if (attack) {
    AI.nextBombDir = attack.dir || null;
    weaponSel.value = attack.weaponIndex;
    targetSel.value = attack.targetIndex;
    window.attack();
    AI.nextBombDir = null;
    await wait(AI.delay);
    if (!state.winner && (p.weapons.length > 3 || p.tools.length > 2)) {
      await trimPlayerOverflowCPU(p, null);
    }
  }
}
async function takeTurn() {
  if (cpuBusy || state.winner) return;
  const p = state.players[state.current];
  if (!p || !p.isCPU) return;
  cpuBusy = true;
  try {
    if (state.phase === 'roll') await rollDice();
    const plan = choosePlan(p, state.moves);
    if (plan) { log(p.name + 'の評価値 ' + plan.score.toFixed(2) + '：' + key(plan.x, plan.y) + 'へ移動'); await executePlan(plan); }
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
function crownChoice(winner) {
  const prev = activePersona;
  activePersona = (winner && winner.storyPersona) || null;
  try {
    let best = null;
    for (const k of R) {
      let available = 0, leaderHeld = 0;
      for (const p of state.players) if (p !== winner && p.alive) { available += p.res[k]; if (p.res[k] > leaderHeld) leaderHeld = p.res[k]; }
      const capacity = 8 - winner.res[k], take = Math.min(capacity, available), waste = Math.max(0, available - capacity);
      const ev = expectedResourceValue(winner.res, k);
      const rareMult = (k === 'crystal' ? 1.35 : k === 'iron' || k === 'powder' ? 1.15 : 1.0);
      const pBonus = (activePersona && activePersona.res && activePersona.res[k]) ? take * activePersona.res[k] * 0.35 : 0;
      const score = take * W.crownTakeWeight * (0.6 + ev * 0.15) + available * W.crownDenialWeight * rareMult + leaderHeld * 0.25 * W.crownDenialWeight - waste * W.crownWastePenalty + pBonus;
      if (!best || score > best.score) best = { k, score };
    }
    return best.k;
  } finally { activePersona = prev; }
}

// === v7.1 先読み探索 + 残り2人戦力優位追跡エンジン ===
const S = {
  "rolloutTopK": 6,
  "rolloutCount": 8,
  "rolloutHorizon": 6,
  "heuristicPrior": 0.18,
  "timeBudgetMs": 200,
  "duelTopK": 9,
  "duelUse2ndPly": 1,
  "duel2ndPlyRolls": 4,
  "duelPrior": 0.1,
  "stateHp3": 38,
  "stateHp2": 23,
  "stateHp1": 8.5,
  "stateWeaponMult": 0.95,
  "stateToolMult": 0.65,
  "stateResMult": 0.55,
  "stateReadyCraftMult": 0.45,
  "stateCrownMult": 0.55,
  "stateMobilityMult": 1.5,
  "stateLeaderWeight": 0.95,
  "stateAvgEnemyWeight": 0.45,
  "stateAlivePenalty": 9,
  "duelAdvHpWeight": 1.15,
  "duelAdvWeaponWeight": 0.16,
  "duelAdvToolWeight": 0.12,
  "duelLethalBoost": 1.4,
  "duelChaseRankWeight": 3.5,
  "duelChaseProgressWeight": 0.75,
  "duelStateChaseWeight": 2.6,
  "duelStateEvadeWeight": 1.6
};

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

function searchDuelExpectimax(rootSim, playerIndex, oppIdx, candidates, duelAdv, budgetMs, duelPersona) {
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
    const total = expVal + S.duelPrior * (cand.score - topScore) + personaSearchAdjust(cand, duelPersona);
    if (total > bestVal) { bestVal = total; best = cand; }
  }
  const tag = duelAdv > 0 ? 'Chase-Expectimax(優位' + duelAdv.toFixed(1) + ')' : 'Expectimax';
  return { best, searchScore: bestVal, mode: tag };
}

function searchMultiplayerRollout(rootSim, playerIndex, candidates, budgetMs, rolloutPersona) {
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
    const v = avg + S.heuristicPrior * (candidates[ci].score - topScore) + personaSearchAdjust(candidates[ci], rolloutPersona);
    if (v > bestVal) { bestVal = v; bestIdx = ci; }
  }
  return { best: candidates[bestIdx], searchScore: bestVal, mode: 'Rollout×' + completed };
}

function choosePlanV71(player, roll) {
  const persona = (player && player.storyPersona) || null;
  const playerIndex = state.players.indexOf(player);
  let ranked;
  activePersona = persona;
  let ctx;
  try {
    ctx = buildTurnContext(playerIndex);
    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
    ranked = enumerateStops(player, roll).map(n => evaluatePlan(player, n, ctx, readyCraftVal)).sort((a, b) => b.score - a.score);
  } finally { activePersona = null; }
  if (!ranked.length) return null;

  let chosen = ranked[0], searchMeta = '';
  if (ranked.length > 1) {
    const rootSim = cloneSimState(state);
    const budget = window.cpuFastMode ? Math.min(80, S.timeBudgetMs) : S.timeBudgetMs;
    let res;
    if (ctx.aliveCount === 2 && ctx.enemies.length === 1) {
      const oppIdx = ctx.enemies[0].index;
      const { candidates, duelAdv } = selectDuelCandidates(ranked, player, state.players[oppIdx]);
      res = searchDuelExpectimax(rootSim, playerIndex, oppIdx, candidates, duelAdv, budget, persona);
    } else {
      res = searchMultiplayerRollout(rootSim, playerIndex, ranked.slice(0, S.rolloutTopK), budget, persona);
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

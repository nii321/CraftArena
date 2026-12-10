/* 素材サバイバル CPU v8.0 (超軽量ValueNet 4人優勝確率予測 + UCB適応ロールアウト + 残り2人Expectimax) // base: (選択破棄対応 + 移動込み厳密脅威・状況依存クラフト・布石ポテンシャル + 学習済み重み) */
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
const AI = { id: 'v8.0', label: 'v8(強い)', version: '8.0.0-valuenet-ucb', delay: 280, weights: W, nextBombDir: null };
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

// === v8.0 Value Network & 適応配分探索エンジン ===
const S = {
  "adaptiveRollout": 1,
  "rolloutTopK": 8,
  "rolloutBudget": 64,
  "rolloutCount": 8,
  "rolloutMinPerCand": 2,
  "rolloutMaxPerCand": 24,
  "rolloutHorizon": 6,
  "ucbC": 14,
  "pruneMinSamples": 3,
  "pruneZ": 1.65,
  "pruneSigmaFloor": 8,
  "heuristicPrior": 0.12,
  "timeBudgetMs": 220,
  "duelTopK": 8,
  "duelUse2ndPly": 1,
  "duel2ndPlyRolls": 4,
  "duelPrior": 0.08
};

// === v8.0 超軽量 Value Network (135 -> 64 -> 32 -> 4, Masked Softmax) ===
const VN_GLOBAL_DIM = 7, VN_PLAYER_DIM = 32, VN_IN_DIM = 135;
const VN_H1_DIM = 64, VN_H2_DIM = 32, VN_OUT_DIM = 4, VN_ALPHA = 0.05;
const VN_B64 = "TIcVvsnVAD6Zjpk9rbymPbqwpz1fB/E9ZsBZPZZKtT0e+06/zVYzv8bJ6D7vMxi8EnwEvtxJHj2ltQU+s0XpPuEAfz6wWog+sdUPvceEmT50yZQ+6nJUvazaj71+JAs8zkUVPVMK+D3ddgQ/f8lSPZlXzTwrO1C+70adPT91g72ZmNU9NBEFvpst3j0rGF88p/oEvsBK9L1OJrG+b2OsPDIZZ70/rlk+gacCvhDX1j1mo0e+b/EYv32m471ByQm/vcUMPaDw8D1OtIO+c0dDPDezLL6qC52+4ZQHPjbaQD7BkOA80U3UvXXqIj9TFq49+uyPu1kbmr0pUvK9YBlSPdLFGL6jrxY8UNXZvchSNz7uv5Y9I/QvPpXuhz2JPg++ALSpPm05MD2oy3O+ZlOCvUCiir7XHya+/fuTvY3osT6KJpU9jamnvg1CPj5yZQ6+qF9IPkAWDz0N6xA+pG5XPbOQYLw3GHs9gsUOvwt+lT02KAk+7OUOPtBIrr06pDo+OQIlvkJ0JT5+raU9lhiAvlGKAr5yXIs+mdoIP4pm+b2lhok+Z1N4vYhHoT2XrXE94d0AvlqTkr7JFoU+JEGuvmhz3b0yB4e+pXucPacT5DzWCaw9Oiw1Pvz66j3GDgI+/nqdvQo1nL1mkoc9ygJPvJGsgj5+7Fs+JYA8vswKUz2ypUG9kxSTvMkkUT0C71g99Id0OzDhej4xoRu9ibGFvuzbkD1RJf298TCfPQFhYj3S9248PXuHPVgrVj5NmbY8FEA+PWquxjxiLqC9iIM0vlGw5D5+WYG+wlypPtjBAz/vylQ/+iqfPW+sCD4aurI+Q7tGvvMDiD3SFeq+HrUpPtJ7Lj7ETBE//MD+PvIapjwJyRm+j5s+vsLJXL4ydRI+XWIaPeQbJr0FxAU/IUVlPpiaaD4m3L09Ozt2PRYrur1a11i9qo/mvGg4KT4jC5C+GflJveo3172Bujo91Z2qvvuKf76Y1IK+X1VIPhUrJr5llGI+lzixvoc3jT3+K/W9YOgwPpfxqD46DT2+r+KbvqVMKT4rhGU9g2gNv7wq9D083/k9tSogvnS8lT7jo8o+9ZnhPqZctT1cUEm+xCeJPqbTCD4+lUe+zYa+PRXZ2r4uzL49YJE5PjeeFj6suae+JaETvwt+pb5k1oC+M+gzvwG9B76bWNq+thRjPvqBHr71JQQ8jIHyvu1J0jzP3W29xCYHPpNAhb4onpg9Sj2Xvvc4sD1AD5U95ZH+vv6VEL62hhg+86lJPhUwJz2HSgk/aESSvosw6T3RiUM+nKh7PmP30b67FHG97HWBvrOcjb6V9uK+E4n+PCpE1r4WcWG+MidIPjzSHT2KOw69qWntvSY65b41hdk81MwbvzYoKb4s54q+nQDDPkGdu70HIuq9LwjSvVeH9z3XTpi9fZgYPbNIkj3JyIe9L2i1vUOSNb3ssvc8VolKvqQXm72uDjK+izwwPEa46LypF94931ejvFocyD0wwLo+eTenvc9SLr8Wc6K+DxfHPv2VoT5Ixr2+a8MPvrRC1L4kDiE+uTQZvepPxr0oXs89mDBTPVh81j4PUN4+4tdqPoc7jD22zIu+UoOuPXz9qL04MLU9UfEOv+BTuL3lHRc/PWMnv+NxAL7kXFE8VeKOvED9ZT9cjJE+BsRRv03NXz5oeIu+CfHCPgwsDj9XDB+8gDuLv9juzb+N7dS8Z92IPrPXqLv0duw9fHilPQqXazyjwlY+SIm8PjNRu76h4OU9NfMLviK4uT3CkyE9NF0CPlvjlL4wpqY+WjijPvPoFL6AA/S9ICGfPh3Q8r3mqhk9RGFjPrIBTT7LNL2+G+cDPi4gqjy5LH29S1a2PfijOb+CcAa+/DHsvuITg71Okg0+XZ/APT3sEL9/FvS98UtqvrefL73ae0c99svIvhfkHj40ioE9JvCtPDBwkb7h9XC+sKmpvZWPTT6wchg+Zu8CPvdRTb2LWrw+pWMtvovw9ry1UAE8zBILvjnjUb1uWGe9NyaTPv7Icb7JJE++55g7PohIIT8v1SY9JR7BvRA1Jz4LlK8+GIrBvpWHnT1OTY6+My0+PfQoXT5TYMk+D12NPSS9Y74qumG8sXMzt6s0xz06lSa9CbLpPTq0gbza+Hi9ZEyNPhF23T5jTcu+3+x5PjWpI77TMRC+qCE4Pe4fSj0fNVo8hIFrvtPDT70K5FI92fmAPIQ6zT1SN3c+0ZO/vpXAPT4OlIM+jn6RvuPYyL9PWou/+inVvrU+5b0wuCC/Q4Q0vkcVF7+p0o8878Yivj92Tr494T++6eEDvkjnNj02USo+a2k2PUCjzTzZu5E+HHU+Pgy3LT6YpY2/WikFv2NCiL79vzC+XxVsvd0gvL1mUlM7/5diPgxKj74K0+k9RhfXPZdYFj6xzzq9snzmu+rsGj9z8O89PJC9PV0iGD4Qceo91cH9PZrsIr5ExlW99s++PthWDT4B+Ls+I0tYvkipZz4M744+6ZcBvmhtHb7IigO+PYMRPfzKsr1GYnk+AahyPSJHLr3eECw8cfr5PgrjGj23Oz++vEwsPrq6DL4K084+gmCBvqw0fr4IZpq+GTubPX/Dj721DEW9eqVqvu64+L3v0Li94ErFPGUCJj5g1/0+vvLXPSxH3z0qcIQ+h3S4vp4KbT54QWW9SYghPpQTV76A9AW/2PoRP5n8OD+uOzo/y8L3PpmNqr67XKW+LBBGvrHHIL7/YbK99AiLvsENiD6XRS09RwRwvpwFWz8Ule49q5JSPi/Tiz7Rv5g93ylMPvEXE74B0489u6umvbK8VD5NAhE+/LcDPX4Cyz1P+nC+mBPAvdf7ur50ZY6+/A1wvUFTjr5dnLM9QFrOPYz2pb3BRFG+gC1hvjGiLb52/xS+0QigvdSdiL30HEQ74tfbvUH8OL4Hizy/RZ6OvpcTdz4bZjS+ELedPvQ/7b4GtQy+190ovH2F5j6InGq9xe8XPs56zD6GaB498jylPpyshz3FSJW9iPZgvjkdWr4p2ko+e/F9vdgARr7jRs69eJ8OvhNGhj5YsKe9efjQPBaa172tTai+xN9QvXkbPb/k3n2+5V9mvq7UFz6LVIw+sgrevguMn75UNAI/QLAev85I0rvbHF2+Wr6qvQ3hf78h5QM+lqXvvYuDrj4k8Nm+MldyPf63GL71WIY+zUlEviAUVr+EKmW9oR5avuZ1Mz4cjTY9Lz6XvZ6yNL3IXrK9gnWBPjzvqD4x0BE+G6rqPezGbb7w10c+4wHJPoctwD5po02/Fr8lvtvMgT7Rg049dVhSvR+7Lb3idHG8Eco8v1jg/z3qPwE+NQvsPGN2bz2VnVa97qYUvjLBBj7aBT++3WRwvyMz7b0kUsm9BdKRPD3DCz5NJVi+RHRfvsmi/D12f789fURUvWXO6r7Zac4+vRcbPVeK7D3vcIk+QyuCPpr+fb5GqgO+Ac65vhzTib8zWk48LVCIu+1Zdr6z2Ow9kAqDvnZJS75vXnc8GnRGv2/19T6KoYg8OWwHP9vlzL7N5Ae9XkfvvcsbWzx9u6Y6PEAIvksIjT1DSgy+PLGLPfbyoj4Rvky8OwWGPaZRvbwBUwg9A9kmveXlwb7AkWG9Mh4gPAmHEz6TbK48FqklvtTJi73XCw47qFJVvmKJrT6EUdq+eRHEPU5iGT/wFAw+AS0MP9e3Xj5DSBm8i3p5PiS+nD681D0+8GLbPf3FTr2+44c80NbQPcYPw77/RjW/pk6FvpOU8r1jwpq90b4YvS9EG76rwp+9OKhNvtfRe74ER4I9JHeGP8ckkb59dS0+cbfCvvY7C78ka6y+Pc6rPYpsOL6qdRS+hAs+v3/Ni71JGOi86l85PlR6kT6L2k6+5IOOvtRAdb72MA2+eFR+PkjmZT1NF1c+tdMtPs3OAD+gcc09s3EhvS7fGr501CM+wkOxPai55j1SrzS+/QbSvkwLJr7GLt4+RqAzP0McST/uFIq+ze0rPrpFVjzRh9G+uxH0vPUCCj7+ixC+ns2evcBjSz4xoA++10nUvUVNtL2xl8896e8Svh44rb1LYpe9zCoLvgWizT1bAr2+SEmjPnaTB72idQc+NWIePS03Dr1vcSY+7EN+vvJVAr5/DJU9q+ZdvlHBe76Debe+eksVv5gsZTyy/G8+VWV8PVyh/b1awFM+7qsOPmoKEr+nghi+gEX5vixXLT/M1oo+ZCs1Pp/L1z1zzG++/YKEvkpql74s6cK7WhTDPjsZ2T2ZG40+XR6wvjg5ErtGNU0+/8JMvl9ZuDwaCy4+qbCTPUvztb4n/VW+9QE/vQjEt73C4SG/h7KJvo6dLD4ss5I8SLo1viHIMj0kAZa9WExsvfUL0L2660s/FXVCPqJBg76YB6M+T29YPpIXPb/frJm+CZ62vtmlMr9bTPM+zBvdvgOxy7553OW9Y35hPpnlYb6oA8m9d3Ecv4D8F73xPo2+faY1vwZ5Dr+zuwe+W84jPjBRgD0yM4i+CpZzPd1atr1Gvi69CdkdPuIXVD4y42Q+++UqvlAZbb+94p89Wq0FPeh7d76vNLc+68K8vaFuW7znx4s9eXc5PA6U4z2lGJM+peYEvr75mb1sD8E+1mdTvquZDj8z02W+jtcjvIBqfT6mTb07ecoGPvK3Qb5fNZg8xTwrvbDYr77twIY9wDVDvdpaSj5vspc+QhaZviyFNT21YPs8YNeGPjzfK75Z9iY+dWCXPcG9pr0N8G2+N/l4vMXvMz649LA9lDEAv2X7Fb1EUYa+4zJ6O2bv0D6+/Ze+l6eePTslQj446AK+LMB9vfnDN76/bTc9fN5nPdb9KD7r904+K6CPPQjU8r26ake61Ynqu+SIj72TP8Q+TkVuvkHLij3uzgy+lHQuv1Zdwj3cdmM+0kImvuQ6AD7bEQA/1fj7PujHCj6Uj849yROBPuzzrz4F6xQ+ok7gPDsPHD5dm/G+tGcIPig8pDk7Zs29sozevWKTZz5a6r88Rg99vopxmz0W6ok81IGGPaCAB74Qw/A9ay7wPf38HD4jHZ09at7BvQD4FD4UFs+90qCyvMeXWL2m/AE77TmCPXrhsrw21xM/OvKNPq9P8b6iiQK+2Hz5vTxxgbpPPmQ+kgnLvtM29b4uYje/iSnQvQ6Izj2oNpS+PDDuvqdEDL4QOJy9pdNLPfdd1b08r+e+L70XPqmkJT0EBSA+4iLyPSbSjr28YcS92tuGPT1CsD1nLDQ+++NDvm0VCz7WEz2+v7/UvQkRrL6uE2C+VTqCPkUDkL3FhV+8c44pvlJzur4q71I+0Lm/PjYKAz4xTR89Qe9JPUZPdLtLXB69SveDPsg8ED03Bm697Jy/PoBH2j5U4OA+Jj8pPhI6Ib52W3c+ecA2vgrnnj6UttC+t1eMPUHmrT0yQXe+ypnMvmp3Ir5+a+s9Sj7/PjH6yz62QQK/FK1MPhuCyr29Kzi/XeSfPdWPlr4DJUI+WxaQvuGmVj777qE8XGXYvMS6AL7b9g6+iRfEOvE7v7y/r1s+97qpPB/zyDxiW5S+wlEzPicLEjxaovO8ojHJvmfzhbwC9DY9rQmyPcl0ab2HUB0+oL0GPUbuCzz/Q08/TwgZPkQkib7t0JE+t/4ZviObl75xS/+9+soAvxczMr4haC+8uMW2vNueJL1kwji+ZJ68PaLcg7xjH+a9kKPPOuUA5T44eNe+WxyYPcp+vb5fclo+0FTWvty0Yj1R+B6+fsJCu/tHxz3vdgu9LHUFPQas870XEDU9mcXGPSxn4j04lWw+eO6BPQF0LT0BuvW9LQorvmeuM70BT8W+H8CBPs8usD2ZOaU9lU6lvcadpL6aRCA+zNuiPEF2AD4IsDA/aIRoPj2CZz7rfWI+9q4CPmeb973u0VW9lr0xPb/4+TwcWWk+hXtXvhI5XD1bsJI9NX+2PRmhmD6bG4G9m8hAvuWTLj2E9fM9masZv/NWE7+JeMO+EvGdvbkTOD63g/E9os9KvQ5pY72e/Nc+fJigvrOSJD6fOQS/oC8FwG47S7+n/dG90s5+vqCX1r0FvQ4+a8yDPqJJRj7y9DY+vxukvW0g67/aXwC9rp32PR5EHD4KIOW9UNCivmfl47u60UI+I0XgPGoR4L5UxrW8YPSTPFnR0T4htXW9YMVEvomuNr6mfyU+MZYLvu7JnT2UBWi+rkWJvjiIuT7jgh+/Xym1OpNqt73y3Uw+RLpnvW6niT1uT24+sKwWvm03BL230pW+HqpKvsKKvz3E0KA9grQ7voz8aj172xq+2i9zPMpPor0LYbq95ck9vuHJAr1rMhY9Ycy1vgX7ib6lnBG/jG4IvkgxeD0qifK9aDeQvXWnqD5I5GE823xNP4FX1r5NBI+9+i+UvBlNMz4nxzS9fTJDP5eWaT7Z3Qq/YZ0vPn+TOj8JG6c8csBjvmMRZ71eKa69QTutvbbs27wYZhi+lUaVvRa1Bj6Jwl4+xxJDPkeGrD2RdIO9yvFkv2tmbL52388+3PGDvq83uL1Pgio+6ge+u+vQXb7OlBg/zdzjPoM/v76t67y91XutPsMa2b1LYgK+ClKoveSwFr8cRJa+dmA6vfHbMb566Qq9zWadPsnTUr4l+xQ+KwlbvhzeFb8x+ru+AqSgvhnexL6LWgk8fxyKOizJTj6C3EA9CnDzvYLmor00kto+eJwbPcWJQz4VDpA+tYuBvEqXpr74Ry6+WDlRPg3slD22k0e9mlWHPDzE2TwjfYG+PjtOvkGdnj2DlL09pTMIvdhniL6TRJi+dHhUvnUqI715X9U9hCKlPnT1wDwvq1U8CQmfvVthiT75M4++LXqDPppWtT2SNJG5kWumvb6Yqz0Lvwq931QNvgIPjD1kyCK9zeoWP4Oc9T4y7S6+FrSkvpfPA75fYqG+IbM0vimjXr+t7Cm92GKcvvdQhb7FS8m+RI4avr1kDj7KzL89vFk0Pu45qb4AZcC+1I8ivcV/sL2tCrm9SotouhUzFb77RmU+Zi3KPQucXj7Xa7q9jgHLvRfITz1iecM+vk27vNm/oD0MuUG/B6+fvv0PnD6vQW4+fVZlvaEW1T46udM77RX+PjOUfD0030I+DPy3Pskzpzvnlyo+dPafvrjFCDzeuCA+qSIfPuJ6iz4Y/Dk/kJBTPld1Vj5qDMQ98LHhvb/ebj508iQ+2g2TvQaLfD7g354+7e4LvnbEGL7CQwS+XKa0PIJnHby6DTk8I7zmPcjxqL0j23c7O9C9vcQP8bywV80+7CHAPdTHBr9YhHq+H1XXvrG4Eb9NDu+9Ywglv3/9fz+5EfC+QobIPeANgD3vKIu9sSBBva0xG73MhDg9LmHtPOulC78nBok/fskxPYRiKr22olq9/9/VvYHCpj4mbCC+yevgPDNf3T2iXpi+eQaiPqTTGT9N6Ko9vM+tvSEa7z7KnAG/VpbUPRNQoD6mg7c+Y2irPQxm4zxavE4+PIb5PsYlY76fI8I8DVwPvq2Rqj6sQy29XkcKvmaqer3UxpA80gIUPcv1bb7pczm9T0KwPR1smb4jRYq+xAcuPs82yr2mDZ++glWLPpmuzj4n2yG+u0t2v8Gw1L7FXdC8POoLvgUsZ769Vx4+vhFXPgda6T4YEBe/xqWTvpYi877jy9o+pq8VP8Z25D0MTsC9q36FvYKXqb58vj49yms7Po+QFL551BO/F2uuPihp2L0n9CS86xABvYFVxL0xdws9CXQOviRMFz2DPqE9PufXvkdhJL51zFo+uVwGPuDSvz0GNbY+m4NBvu/Cwr2epEy+dQSmPdgVOL+bILG+KzAnPTWtiL2DiQY/4CMsvgQ06b45h3Q+dw7cPuy/AL791XU9sEpOvl+UDD4L53C+ZWPjvZBEs75HkSw9zU9svihxXTwY8La7DVsAPhi/j77wGOW++uQfviLDjr1iYbQ+TwXLPe2vTz0GXuC6acybPdLSZDwmGKe9YPc9vrfcLb3olis+y4XPvqncbD5L4e+9dKgDvt1lnL6R3Ik9MpTxPiSw6D7yozs/tma0PQT/e75LLkS8rH7KPGGWWT5At9e9TWDgPctfUj0ASrk+I5QVvQuNsLydM5u+sDG1veNFnb7/0E++h1bEPAVZpD66icc++lxLvrVquL27Jli+Mvk5vofAuj5nkzk9GOksvuEWKT4ihAK/JJQ8PYSmUL8CUVK/UIeBP+7XWb/En+E+byQ7Plv6Pb+gYQy+FbPNvlnV5732YAu+79HsvsqiMz/i7XY9nKtZvWxguD5Ko7M9glSbPRYjpL6sCr89Ush3PjfqubzfYGy+bVEUP2cLpr4s2T++uHmRPmBac77d1Bu+i6KevSxIpL5oVtI+5V/sO3dmn74LmAI/5pmLvnFz9zx2Yjw9eJGTvYExoj6itXA+yZ9RvNtw277g7LA+S+zCPkeDKL1Fsm8+cCglPcm8L77dwT49QqRsPk90AL5BSaK9j0iiPdrUrb5z62k9x5D+PfLUar7CKZy+Ymd6vsBm27y4t2K+T1AsPuNOgT3ckDU8joyYPomq4zwHNlK96lhjvolvMj4C42w+JdYzPlN/I779/SW+uAoHvlN1Kb62HHo+AjSnvPVfgL7PRHc9xNNLvs/0Rr7RVi8+D8DuvafPQ76Z+GO+DyPIPvEWCL4GFFA+sQzXPZVI872Vr42+fhpTvlJmH74R2dq9GGllvSRNpD1M5Qk+lvbaPRpdcL7GFB0/cm+tPFlg4r54vU+9kk4Vvx5ksz63XOC/FBkAvG38j72xerk9RK5yvunbq75aJZg9I6A6PC8ShL25z6Q+HRytPb/FrDzyqnm9mHECPsy63T1s64Q+/FmDvsgU6z3YK5Q+BZGOvhyg7z5tc5y+zu2EvQH+fb5KK/+8P9GqPnVFPT4byBI+M3qRvohzHD0w+9a+mIASP2oqQj/TFgo+7jGjPdWxqz639fA8/pENvOwziL6hU0a+1ySVvV7tZb2XJqY+0J3iPYdwQr5yVwY+TSSkPSAUPDyAzeW+J1avPnP89jziCoq+b1zPvwmO1L5E5Lc9NevEPpQ4eD4kygu/BkP1Pa59lL0EWS69naIKPmx1gr5NEiI+3k09v5kubb6oHLS9PCbYvhr8iz4bZye97iW4vqpw770sJIo+/VHPvmbIRb62h0++45qlvUAte76x8Qw+1MKVvjgK+T1iXGE9uEuavfKetL5zVJ08M+TSPXXkWz5Rpqs8UeqXPDP/dL7wFyA+4xu9vSzuD78YOMk+Qh3MPg2I6Lw76tI+hlw1ueGlbz4Z2yu+jEClPe5toz1ACvW+ZtPmvVnGPj5zmNw+v8Nxvag0vr1eEbI9gHppvm66zL1A2Vm+Qp9JPo0uLr4z+2q+gNLevkqqKD6siQ09rnEFPhF/Ezwv+Fu+mgQkPr6zDzv0Hta9k3H6PRtitD0UKP++8ROnvrC4Lj5NuSm+QM4CPfE8177t49s9+dAKP9X/GT/L85g/cr/IPgdTgD41VLw9Ud04Pg4Jd74735y8/TtCvksIu75u53e+UKG6vh0frz1exhC+4l1kvICPCL7r8du9dljlvdm2dr7dv4Q9snyxPt+XUr5H3Hc9ioYQvlMCtD4ipmk+aPuMvmLBrT50aje+Il8iO45ckL3JLdW+gcTGPpGDgb+k7E89gIckvvq79j2K3ds+GprIPRFgTL3wOOq8NZP5vSFvgT4LLKq9h+TsPfVFSr682dK9euCxPlwlhD7b5O+8MbUjPbYpFL/dk4G+AR67viBTib4wsGA+qwQkP/SFzTw5YBC/EQ6HvnJv4b2ISKG9JfpyPjGwdzw97SK+Y6/tvpeFML4B4eO9YqeDvUE0EL8+jJs9Iha0PbPjOr1FNc6+3eoavz7f2jvF/I09gUg2PU2ZMj5I1W++sGBuviDlgr01YM2+iE5bvQLMCz8nkh0/EhYYP7pm1b2A1+s8+f9Wvi0c573kVve80IXMvtBblb2PyFm9IoaJvnXIuz6BN6K9YRp6vog/hD5ymIa+vKgmvkA5qr4K7F29Hk2Uvp2lmL4QJEC+UmK9PAyoZz0VdXS7qaR1PWYwoT1egWe9PNUDvpdnjj5lPJG9dkZZvobkpz0xj2O+WbBePiX5jL2h+Kq9sxtRPIx+Pr6BS449yOkuvt71h76YB1Q9ROnfvOAyBb8ZnT+8iC9XvqAkIT4U/1A+xeTNPqHZUD81zo6+4fWkPvm/2z2rm58+uOWKvWcaZj5fnxc9Bqo3vnalET80sPg+xSsPvjkWCj4+l/q920B3vYvxY77aNQC+85iKvFjEoz4vzOO9pVQtviQVRr5hCBe/kI2WPRMoqb732OI+eceyvvNmiD2Da34+i2cGPqFs7bwr7r8+nRi+Pdj2N7/o6vI4cwRdvhOq372Lklw9G82JPi0AZz0P7Um+Hh3+PsQUfb5DWle9LY/zPZkftb4wuCi+Rxyzuy76lL3EjfK9bDl+PTwlOL2pU+i8fOznveono73daZW+8Ha8PiBAX77hNAm+RWjHvcAkOb7zXpO+Gx2BPlR7Lz5WG7a+uS/XvpraTb4kFMe8ow6PPbYHDz4XMoI+TG83PvjxNj5/O2o+qvWvPRd3ED4iOzI+XgmcvmIljD6XUKW+PgbrvLHBYL7q3yi+HdBSPEyOyj3eQSU/YJVkPn89j713mhm+gqqLPuHZ5rwye6a7VDOIvYkdLr4Ghr6+2QQqPsJJ270XAL88BWDFPdx4Sj3VNBE+FySNvukni77gklm+7XgpPpN87r3BAcI7g7grvnb2Y77pbdS90DV6vYV4+b1juGi9hJcpvoXjgb4BQjs+SpxbPYoHKb6jd5W95V8bv1/jqrzgzBA9NI0yvmx9kTvNxOK9AU2evg6kOT6iCta+21MEvn/zhj6v6Wk+xNz0vVkqHz66MHC9deKNPqvUoj59hBw+AnyyPJDNIz6U2nu+HTLYPmWNGD7MW+A9X5ebvKYkWj730gY/A81xvfTurzyHhow+Fi3pPcZYCj3gDdk814IGvkfJHz6hqp89D3lsvvygnztpBIG+d76SPYjovb54BYy+eCGQPtpWAL7yCZC+4RFFPp1sXz0WN4o+cQdhPmI1Gj+uc9y9fY44PucKKT4wWto9EsXHvQbEy7wm2g4+7fd1vpDGvT6I8+Q9DIsVPcjHDTxGCzQ9/oJ/PTByjb027yK+gGDPPQTVrj6Lusq9gwj0PawUo768QQQ+9/xqPxL42D4xQZm93o9TPg+/VT6kkka+eqOHPvcAkb59nE+/W9uEvgBwD76CI+09XsWzvnw+HT65AdO9nJfnPdKRIT3qQ/c93yeFvolSXD0foRc+BuRcPov6qzxtFiW+nILRvXZtEz6Sf5a8zHMpPnwB5j2RiV4+8VMBPzk5Rj7Tfkw/0D4VPxd1d74/TAK+eXe9vDaCYr00IJk89rrqvljqyL5VacO9N0ZtvoS0i77sSYC+h1B2vVoYMz15w/C9uiLfvqUbOz++jxW/koIcviSUpL0R/Ds83Hr5PeqwWT65GwM9a0QFPjbOdr6J6KO+GoM6PorQ2j56u00/BuaXvRlHnD3UQZk9ept4vl0bcb05Vwy9LdWGvRu8uj0Z32a8wP+TPsNTAz5l+sm7tm8ZPo4H2D6qEmG9yvCovnO5sj2HxUG/baxBvNAtqTuQeQi+ZvSTvrxfZb4ZaqI8RRcaPjKkUjtbjbi+L3CLuT5Qpz1lvZy9q/GtPKLLWr0/ZKq9yZ28PXAgqb3HIge/LqeePZl3gz3Kyro83DbCvQTzET7HQ549XraMvUgI0L6FQ34/JNoIvxjgdr8jcR8+dRHUveaWIL5IxSa+kE08v7wnED6LWgo/5QO0vc+bNr0pYku/owkhPum8vr5jXCW/p1WvvvoQyr0EC/E9gguMvmqCkD1OadC97wSmvkI9cL5zkOg+duOjviomyz7bDbI9n6opvxhWnD6eKbc+082UPlQuc75fWxg/7WsfvihTL7zGqYo+Fj0MPwldfD5vLpG98UwJvpzbo7tqeAq9x15LPiYKJj7/5NE+pDFiPo+H8L20gm88yLVoPuFWx71eBzW+z4cNPts9GDzaD6M+i2SiO8E/Ar6XbnG+DILSvU3MjD11kMS8+Z6iPVnPDD7UlJu9YSRlPdw8IT89uY29BeQMPy0Ixj2kEAI9aXmCvm91KzwcNas9+N0GPsCijbtgubU9iLG3PQFSSb6O1Cu+9UFIPcd18T3FgIi9ry2DPQdwkL1te6Q9HffaPQ6fIT4cNaQ8IsTMPSXka75UXr6+M7H2PRFMiL4Xrq+9SaNOvoTF3b25kOA7hzxLPeDF5L1xPsI+bDm0PmI56r55e8c95yVRPijhx741pou+ntb7vfJE1z5SHh+/XOCZviL5XL7LhYE+XefjPY4rzj1hBbO9+honPsPXjjzRbf2+uu0IvtDWZz3GggW9U1tCPtYpcTuP8Ma+9E2WPX7TJz4OQpK+YsGSPUd7p72gOnA+sFmsPIKZkD5fsu0+EtWXvQpzBD5V6nY+Vam3PKo1d7541ra+kzrOPh3Bd79xt3E8QXk6PlIJsT0lv/Q9CVQBvqmLG77HZ1A9habuPXZ/3z03lb+9EBIVPcd46L3t23+9FRv+PeErrz3b7sA9mTwFPl6AhD6n/nS9RucPvrMauz0cIu49AzSgvg3DN79khs8+BSHgPZTm7TwSlYi9z++Xvmayez3eZ8w+ps6TvlGsGj17nRk+wr8UPp3sPr6o7Ja+fEx/vsOHv71hUDC+PVm1PiNmyT7b2yO9xvfPvfgmLDs19CI9+Cj0PPxQBr6MCwa+IYXgPTmXkr7fQdi+MACVvnGjaD32PVM/wQrTPhVtBb7nXxG+3tmCPstozL56p4A+xIA1vwkUsr4RkAO+UtgOPU3HNz0inoO9GJ97vcCDQz5KkJE908VsPoX2qr5xmSm+esjFPaPemb0iXIC8UbBnPIwGPz4maPQ8crsePoqBP7vNS7W+nNnSu4UWST7tlwU+8iq7vo2FAj416Rq+ayikPU0FDb6Kp0w9Gjd2Po1N97sEHL89FTZUvZJoqz2VknS9v+RlPUpPNT7MiZG+OhJXPisTnT6ordI+XRKVPHIB8j34o0Y82BjbvuRuyr2DYl2+rmRpPeyZxT5X5xE/2iVFPqxf473Tddi8PXaovQEAnT5hdDA+dwAivhiVxzz+g3k/ZC5/vlgRvD6b61e+GH8Svg7UBL4YaZW9SbCpPesfDbz1zhK+SnKOvoOuIb2OYIS9OzvjPlj2fD/alTa+bcD7PSYrFj685KQ+4Y2NvkSRdj3AWlu8/7eNPkPcwT4r1Vw+KCu7vZRUy72kkqE9wpiPPQOB5TzqPvW8jZJGPRv59D5q5kw9RXL0PgWI2L5xR5+9/WlfPxUqzT7u5TK93SaWPZkkkz6xWQ4+1HkRPnAiHT98t2g85d4+Ph2wPT7KzR6+lWorPXwNWz7ZYrc8RFQaPKrWNjziNvi82dAPv8+AhD7qoDc+PO7JOu2RAT7bfeU5uCabvhErBT49kf88DttqvwwftT7Bstm9JVbhPmlzljs+ChE+43UTv9i8nz28ZzG+wNi6vvnZCL7+yFM+TUtWP21ZVz4DV54+eK2LPhYXPz4Q5Rc+JCnIvHdyhD1UTIa+2eTqvpD/srzdmT669QhtPmC6lD3NW2c9zKoFPTId/rx7uoQ93xUkPPGsEr7wiwY+wW+DvRykGD4H3Ym+6a9uvmbw1z3kIT09sRUzPsVuRD7RgoE80zx0vXJpCD27P9I+UMyJPnqFFbzgA5S8F8eAPZK06T1peYW+o9qLvsjhSL402AG/zMExvJwyM77pzHg9zgoKPoV+CT5nnRk+bIAXPt6uP77biu48P65JPjFUK74e5Iq9Er0EvZ9DcT7ZGAu+u3Z8PS7cFL6Tj60+SX5Yvlounzwlh+E+VkSbuxijbL7RPy69Vn0NvaLuqj2ucx+9yN03PomIvL0EzQ+9UxnNPXUkSD+mrr+91aANvtWn8L0wnia70soFPsOFXz6Id1w9+7bkPntwBz8NyyI+mQ0HPpSYMD6lLVe+M9zovWP1zL3HQzY9EayMvVbVHT3WDxA+AjkJPdVRsz0rQyC+GnUiP+c7Bj95ukC+GfLxvTbjsj1xzoY9Pmq4Pd43ZL4C9fy+8qOZvxYHv75OSI89hSSwvn3jBT5Ywmq9bzsfvYdqtr0t+KO+sQJXviyzwr2tLGG96p+TPdt9nj1/11Q+oH2hPdBGPD4rAIa+7LpOPD29B77KJ5+9xhHpPk+e9T3yHje/hqCkvuchcT51AjM9A+64vn6J2D5faEw+9rgQPxir5T6xjgE/0gxZPoqlFj/6lpM+kt/5up1Cgz7y00C+ooZsPnWwhD5fqwg/K3iUPay4lT5rSJ88j1+DPf3Dkz7MhAg9sKQLvaFhcj6Gw0S9PSRqvkb9DL98fvu+fbtHPvNABDr9AIy980FhvcnTmz32W7y9WKuevR0ZrT1QHTQ/UZgbPkVdVb7GUXK+yjn6PhTqJb+VJQA/FoCcvnfkcb/hmKO/beGevZPr7L5adRK9Gm2lvvZTVD766bU9wJGFPF6n/L4EFWu/m4DTvU7zSbxp1Sc+EFKNPavAd773KcI8rXOtPgl9mjxe2wO/xjiMvuNK+z6XvZA+V7BcPpHyvT59QwY+sFNJvmQaoL6VNCw+uHTevXvhmj11/yO999kevjjI4D2CD9O8FuMgPgCXpT6wuK2+GlK7u/ab0b3CLSU+ETiAvlS/Or+FaaO7VOU5PbFawbxzRzE+2mQavs9KTD7Ja+E7WbpKPamjKD7P4Ec+Wu0tPh52574hzXK+QQsmv5sFkz0i60Q9zDRfPVtUoD3NfAc88yavvYTaNr4Hsq4+y7NaP11+c71uk4g+NTsMvYW4dj6W0CS+jaBNPsYMDj5K3dE+sPRkPsaIHb5sXtS74wt0voKeAT6UyoG+7WBGPsPR375mPre+52WYPofleb6lPzS/krrRvi9YZD2DL/C8mYhbPmikhj0CAHO+WYYPv4Bktr7nrA++ixSUvjTzXL503py+kXm8vvYYxb1g0V29GWnuvXA86D0YqWO9+9plv8WbhL5zbaC+jxqiPUrrwb61o6W9B9a8vciu27030nw7a/UovpvfA77Jm4e+fPWMvg32D7+sc6y8OHjUPra3Fz6fl5Y8gsMYvpocLL4JZ/g8FCBEPERVbz7rJ0y/Cu6gPgilmz18RZi9KL4dPB1azj2041S7PfGfPr+lFz6lR4O+RFeZPdcloL5aihu+BWNLPUnnbz636wQ+ZbFYPeEHKT9vS1w/gsRpPluyVD5VUq89xnnrPQies73RcxU+R6qIvRkw2b0uVoI+JZAivu7X2r2keJm9W45kPvm79L7CloW+yLUgPv4BLL6i8YG+ungxvi0NYL2BGvM+u9Gyv4pRhL+bZfK+nAs5v0s1+r6RBDW+GMQjv1GrTT3AlyO+wXtOvqasDb8pOge/yFJ9vjvNjT0qHZI9kjGSvvtSiT48Mre8BcMlvlddQb8k30O+9RYav+D3/b2Rcsy52jCfPokdvTvJtJK+tiEJvv6zSD762fK+xBWoPpdzcj7s8Eg+v+HLPvV0V7z0VA+9kJeoPUA/Fj/m7RU+y0iUvRZpVL5epwY+z76pPaJnKz7L0z6+GhS8vBHaWb7ixxm+EhA7PrpSrDoMH2A9zi9APV6yHj5E/ds+dfLbPZdZWr0D11A+mvHAvP93jr63lFy+HRTmPbvFFT+BoE49aQ/Uvj+1Hr429uc+bPTXPamYRj7fqcO9uGg6PsG6vL1pyHC9CIj5vpo+Mj4KTRy8F3QmvtwJMD1LCde9+nzcvHvQnTxVSr28ATVyvfbblT1IqO89WcSYvbIMNL4nFmG+lSIGvk+xwLzuS048HngXvmbSib1OMQe+yHlHvm4Qkr4ihQ++Lioevu8jfTympIM9vw4FPpDtRD6Vc2K+vcZNvVOjLT9p+pu9v1KQPhDYiD1oQDQ+QmTOvnKjujxArdq9CUhqvADMV75Bt5i+WZ95vodkLL4ALBG+lll5vesjir1XwY260ZxkvvW1ab0zxAk/LR6Fvp9uYz7CjKW98nYPOkQbJT/z/cA+lQYuv694Ur31tXQ+co2yvWnyaL4K+V6+ZpaXPVSYhb/je6M+q6GdPQ+EKjyFXLI9FQqJPkyuDL3JIAo+5ZpOv9E0pb7ubnM+TUclPiqljT6SUWi97dAcvWFXlb1AzhW+IfdEvVPNyT7ppIY+xZYePwVEsL0a/qa9MCkrv5oJcr4ON5w+zIkfvLSV8D3a2mm+liNrvr3rmT6+v7I+QdlPv0WDvT1bQlU+S8dmPQt6LL5vOKI+CYZ6vlNyRD1QTwU+aZTQPp6m1j16Ebe80YYOPqmqGzyaZPa9lMUAPszXBT7J3xa99o2qvSTNnb4nsNe+9gK+PbvNAD4aQ8M9Xrc4Pi/E8b0v6Yk+6r5FvvKyCr6PiGC69L4cPhoOFz5ychq/LacRPpcToT2cxZW+GOpBPfCcUT0Wglq+YVZxvou78r7K9uE+A8BdvT5f9bwRpb09I5YJvswEfz3zau696swdPvRKOj3s0Qq+tROQPg+mLL5safW8e0dKvVIbuD72OEe++oWbvVyRgzxP/4S+nBpZu/y0VTzEGxo+P4a8PqHDGr69P929ND2dvfU+XT4AbRa+jsiAPejtgb03EOK/9KUGPhCrHLzmy1e+egWmveboJDuh4JK7j/03PU7rWD4HdeC+cx2ZvG+a6T3VF3q9m9AZvkVRpb0t1J+8nfGsPUjskjzQNws/tzykvc+qzLw4c849U3vmPWG17L5BRF2+DbywPeDzeb6vV4o+gNkXvsuW2j0VEpo+u1pJP6b6MT9nRI4+TQstP4wu7D350SU+3pTyvUOVijyhQAS+bI+svhoLjr6cF+C+dyTuvcKQfL1CpAq+2xhSvgvz2L3bQgS+Nq3JvbXtL79vZxM+Im9hvwoOsb6zKpC+tbCRPtWZlT5dt16+8cHzvWV5jz7KRK2+PIPrvUDGEb/bxe89IDhWvh68FL5K86G+YZU+PUxUtr5p300+rzuQOZwFPD5MHDK+oG2ovmbjhD3W+yE9Nu1fvjkoMD6nizc+KAmSvmQivDwIob29td+0vkTkuD27uYO+YIrqPkJzQD4L1d295qUtvI4r7r1O+QI+z8yyPTpvDL+CqIm91fWZvjbthT4cM2W9fw2cPaclnTy/Xgw+cS1ePkovmz3CqHQ7mNjHPYsA1DzI0Q89T8DEPfK8R723HFA9tBYgPuAxgr3l9uG9uZWEvNoaOj4v34O+nHqGPvg62D3muYe7ifHEvZBVqb0AepK8ztkjveiSNzxlX4s+cPxXvZOVW71knNE9uhhbveNd9r1/pLS+wWgovmY/Fj9QndY95lHhvtLFy70YSkM+sLbDPbx6Wj7QeUA+VADWPUdXQz5pgYu96sTBvm2SWj14VsG+IukMPsg20L3jzuQ9jwFFvTWcjb5Z5l+99L3pPeVDW76Tajq+WFoTvp5ZBL5pyqq9Y2CevtYoBT4uCRO/KZMHPYI+Qr0w6Iw+HCTQvSbDpT5Y3mc+gm1yPgLeiD4Ig068+JFRvVdQSr7MQc++315sPYTBGr7TkJG9ib61vTHvjz77ai+8P6MlPp51az19ynm+bxJrPr3sO75Zeow9Sf85PUuPVb6gbjW+V9rZvDjvhz5FAbS9EGQ8P5zqBb7bKJW+OJclPSIgO79aqvy9JkXQvsVCJL+HOok/HS3QvgB1lLvkAIo+EFCpvnRAd77Xrmq+kK4JPi2ctr6aQJW+TtZ7P/F7Wz5soiu9lFAqveU0HD0vSfu9VDOGNy/5gz1Xl26+PpWsPni7AD9hzIY+U9CqPl6Y5bs+KYi+CY/5vtSOhD4rYjM+It0Uvs/GJD+oBY2+F5YvPjukBD+Jh/A+7wenvUYBnL5DxJs8G8JbPWUvZ7xMPxO7xMWGPor2pj7RcJa9QKCuvbN6K73FOX28Ibygu/iyhb1wZwy+fBAOPiFvdT71QX8+fenmvg6BfL4Td+u9WXaLPVBdorwo/FO9V9uEPvLKlr3B2Jm7z8hlPkfIGTzYC429ZhwtPpZpFr5tBo4+6WW+vq/koD77IA++Mqt5vne8Bz+EgZA+umXnPA9mGD4xSBQ+CKt2vVLfVz1Awgy9IShTPvfOdj5nSMo+qQgIPtoInD1u1wU91swePPTeWj0rva29NAOmPSMq+72yDNo+x3rYvZzVBD7SI6U+2rrnu3lJ3r0rl7e++Yavvctzlb4LlJO+ZhiPvlRoqD1bnCw+6WSzvj6Xtz542b69nCsYPZCTH74ueao+SJAsvLk4iL2RHls9q61PvFqUZb2bb7W9aMMrvrsVxb0cSye+a0cLvY2TOLyjZ1Q+DjMEvX09Gz56kSY9pCIHPrxPJz3z9sE8FHaHv5r+m77qLL4+WraLPOXnb73LKbA+NYi8vmax4z45a3c/e95bP1oGzz2KcUM+izLJPbuSITxLxcA+y2vcvB7wZT3A+tQ9CocJP64l7T0eDh0++e5wvp1PC76eWze9CnwuvggiIj4UyA6+K0aEPqlOYT4EXim+4KqbvnO1AT6fUCw/DWLzPiOHCb6p6VO8wE4OPrDUVT5rqos95hFovgar8b7hoq6+y0ZtPEK/hb52ZMU9RJ0UPpE6AD5iwY88oMbmPdIRwr4BiEW/xIO8Oz9mgr3fOfe82La8vfLnKD77aii+cjKTPpxlMr4FIxA7lH/3PY0/CD8jyYY+21jUvpmD2j1/2MK9NpWYvL95Dj7NGjm+uaBOvsfSdjymLuO9I7WDPRqHFL7CybC+8LHxvdvQAT0tTYM8qhahvtt4lj48e9e++XfTPFWkMr4P7TA+VwdqPZvIgD0Epca9Q1zTPQrUYb4KNGK9lvYRPvr2ID32PQc+9kM7vpelaL2YJc+8WmkNviaov7xOyeU9BY6SvYE6g76V9RU+WAhcvt3hyT0HNLY+bixpvgRSSL4mMAU9cYcIv6JKUj7Rydc96feTvjAW1r0INE6+fmw7vv3QGD71+pY9f2shPjlDmL3wi3y90EOvvoVxKb9gkYW9pcaPPacrDj5M8Fu+E/M7viGiob3XHYm9aVj6PcuAir4mRoE+T6DsvJzArDqTNSm+8mIbv6ixxL7wvbo+uHccvpvbzz6Xk9Q+q2AsvM8KNT9z2Vo/LV6PPHRwAz428ys/QwX9PCvnWz4dZgC+pLRaPrmupb5LbKY+ty8Dvy1gCr9Mraa9rbLDvc/tfb34BL49qHMsPji6pb3r1fI89cdJvm7El7wtOuy9tyOvvUJkHT0P4bm+GRmWvqQeib0DTQA9vqwgPobYUb6/vqq8JRw0v1TGOT2CkSK+dHhSPmGirjzinew+KcVVPgwRqb0rUeY9m4QzPuNibr/obYq8rRWAPRSJ6jyz0K+9V0CEvcYH2z1OJDi+LCkVPofWm71gkqk+/Nf8Ps82Fb95lkQ+U5OhvgYLlLzc+1w8SlGUPurvML3IxzO9SNkMvrDsRb7mVPO+KVLYvqbcpj73zQA9xWeUvRH+SL+pwbU+NRGavRLGvb48ta8+Ze7xvZiWY71rOqy9J8uYvm5KiT2biom8uy3FPROsjj5xryi/28WuvJML7j3AYAE+1zRtvkOYJj4+7DE8KdLJusRBuz7n3Ni+h4sZv7Qmmr3qnh++rGB1PB5QNb+7Lx+/TVCJPhkAbz5wwsI9SacUvxTJ8T5lOru+e+Yfv4GkMb/UOwW+ZRwSvsDphzxtonK9Sb1ROz+hjr1YFiW+ezK/voSsBb9IFD29DrP5PVbR2b5Lg6e92GKUvQs2lr4bGZm97rWoPYeb3L7Qs2G+urgMPe4kVL6/i5o86JnfvrU6Dr8CMKQ+fwFlPkB7gD01ON2+X9qXvpAb6L7NWsA+MuP8Pdmq+D3OJws+JzWDvqWlRL57x6W66b9KPi6fBT4SiGS+9oiNPmE70j31cxM+8I8Evryc7rzuQzi+MiRBPgbQPT32kPY9X9A2PhHB2L7POZ4+jcI+vXSYqD6SwAC/hUG3vogHmD5WGew942Wbvg0FPL4Fdgw/i5IeP52O6Tykw7i9H9wrPpTRBT9vFY08/K8iPsof9Tz8MKM9N90nvfTRmz5tQ0W+coYBPum05LyzMc09Yni8vMWhzr0SUBQ+3amXPVlJqr3xMMI+jUkyvbKp+L3DvOU+XJTYu/wbZ75DgZK9UhpnPvhJYr2CCLU7QQUCvhe8cz1JWUS/3TSGvaMP5j5NJSG9BqjavIauoL63NWE+zWoRvnh6nD7BJko/za3MPXLxyT2B1HC9/obsPmm2qj2OYrc9sNK3vXaP4zy/ZCQ+Fp52PXkVIT5h6rG93h+TvSWtm755m788vUzhvE8LKj3ZD+Y+U+KaPBLEQL6Yb3y+jtmJvf+vsT4rqJI+IHLhvjXDXz5M+Z49828OPvdclr609Cu+VywOPiR+D7+1T5C7vuQBvl+n0j14iAC/Eba2PPmlIr4IYDE+GL4VPWCx0b74Zkk8YpnzPXx+ID4qcuy9wGwOPrD/gjsJtfy8AeSevd/Q3TzSBV8+UAiGPmb6jD5rOy0+HQ6oPmm5wLzR6vy9nHEdv0Y6Mj0xGTe+eSIEP7aWnL5IZh6/dv2Qv8EMWr6M9Za97TcCPjwJhjwS2Jo+x6HVPfBSnj52A0y/no6gvo6hB73YZsm8ap2vPD+F4b3u4YG734xyvfOnED7UMAS8fkEdPacxxDxoz0Y+aiOcPpV7hL2Yo1q/anNAv4913j6636c9hU15vuWYOz5+DxI+KVkQP9avkD7k8449vGbiPdAdhD63sKs9z1tGvt17OL2uSH+9z4Cive9e4T1m7vo+T60TPpOY1T1S+129e5jbvS1BQDvb4mg+b1iFvlxyBj6PVG4+YL5yvcPClr1bBY6+rHuTPZ5SPT5cV2w8PG03vjHZRT3hUo49VHIXvtkI0TyrblI/w20ZPwWoc78jBJA+22vFvrnVvL1mstY+oLkavxovN78DOdm/h7QYvrTLCj44/xK/Lhc7voQVir595Z2+/xvtPYC/kT7fQtK+Ip2YPd/NmjzzDBe83/RpveLG2D1YUkm+inmjPvUW4b15qNG+AbWNvjoHlz7Y6go+R6KMPRwEgD6MMTu+ANW5vujADr5yMHC+dfqrvgZ0obyCsaW8kqoCP5mOH78zlB2+E/Z5Paxgzz53/2+8AXiCPb1EKL0OJEQ8nUhYPfw0kT07qQA+IhYWvscQN74nBiU+mYkiPrZ3bL28uCm+ZKtyvdsPRD2MTou+y451vTTS3T3jKgK9NOQivoe2mz1BOLk9Tf/5Pd/cMD5AWoC+qqkDvs1GOD6rXsk+OUlSvq083L30Qns9NIfyPZ2rCL44ZLQ8hlUVvoLZnL32b/k+Ba0nP3VZtj4EPc49IrlRPUTLkj4tyYq9mFhFPn5SPrvcSzs+FUvxPgTMVbyv7Io6zzESvr5cpTw/Zr69ItM7vgyHFL1YYww8wWepPmdjBr9unQk+PXFYuyZuxD74qMo+yJwZPsiCaz6uEOA9MOW2vQ3rqLsYpDI9xPZAvtTB772KC4c/V5Y1PuMYsT0RKTW+76soPkyx6b2AxgI+RXIMvoCGTD0hm2Y+AUpXvRCUID5ztn6++KbdO1hf+D1fvr6+VaCRvmO3Qb57XAW+/+2svS/Qmj3h7Ks+aCD0Pqo8Vb0AKIU9jBWdvSJUer4dMCq+G5E4vkAudD563Ku/njGOvrW9oD1WdZ2+2gtfvdAbrrzgokS9jHkUPQIdvbxYChC/cV7uvgujx72Vfec9h7jGPTWsQztrBkS+tt0HPbUc5L2VBcc+7/54Pjk357024sU8l5BNPqyx+7681Pm9GIijPqnjc75VAfU7+hZfvqPRbz0zyhu+TI3fPsUtZT7q/ma9cUG0PT+7BD2NcYY+hWSEPjDD972cEQe+uulZPa9tFD+jr389v+HSPW+5Uz7Y+TE9G78Ivkm7kz1qkr4+IK+SPu8t2L7/oWu+gisBv65k3r4ewkQ9OSuxPYDn8jxTtmK+s7XmPUK9772M7N49Tk/Ivqs1nb53ieE96pCavpSxBD488wC+v6p1vtXw975SyPS98xknPuwOAD7jTGO+fk0Sv/Mz+7w3N1++hY7dvOxxuD1xwig96246vBFTDr15djk+PbVHPrLwCj2wVvI+6Lu9PHhQdb1k9OQ+zR05Ps7b6r1dC/I9xNTdvmvD1j0FpT4+77M8vTKRbj2JJMa+1WXxvY+E3j132sS9C6gbP3U/1L5zyZI9XdosvyGgqb1fUAQ+0P4QvBqUPb56nx+9HjD1PSMYG75jnQ2+AX4TPv/DeT2Rw+49WMysPY7VaL4NDwy+936iPmbyibxsXFu8sA1xPCGszryGv+I97jjfPC8SYD7h4zC+16ruPcDPKr5PGoU9PaqWvoUHCT9wiv28BGCrvuHrBj4gBQA/k7MvPgOXBL6LwIw8uqTBPb9EjT13z6M9ex9JPuphrj6+U8U+Vp2VPU3l+TvfNxC9bXjPPZ+v4T29hII9EnJFveb7A71hbuw+88X/vM1+c7w3vt09LVSDuwq3Az8nMYU+7mS4vUQkWT6ve6++gl0XvruPoj7iwgC+KWuov6NuO79+mig8YwGgvtxMq779+hG+KpdUvdTCZj1C8RI+XDPdvuDGG7+QfxG+RmByvimOlDvbQjk+fSMHu8BAer7e98u9zZ9KvuOXWL7kuYk+vkm8PgveZj8Yp6+6Uvcsv3tTB78NpTM+htkuPg59mb1zyac+KTbCvcuQKD/QEcw+3228PrtGkDzX3oA8FIy5Pm+BZD1jOR+91UyCPT4HQj4NNfo9hvIPP4zdWj5ctlQ+xF6yPeP6NT6HFIk8RuIsvZbAOb1ITJ0+UHprPLSHLz3xRs6+mOrqvug2wbyISnS9Qk7FvWWMFL1kcCE+lxI4PnH79rsRqYK+UyT6PsACzD3yIYi+tjwMPqhtvLwqDA++lJeCPhv/8D2f3AM+mpgNvjhMxL2dKj8+0ucrvlxjkz64Dfa9JzIhPg6u271YQIo9Zz5cPshTSj3Uz4M+3jL8vOf1mj4YhpA9zpjbvgQIyj5EL+q9/n5hvfdRFz39PRK7BhAtPp43W7zoZaA84fX7PQfngTwfM0W+eGI+Pf9laT0y/kg+aS/yvcfDPj2bRF0+pSVDvQUWLj3z/Ac9YlYJviBz2b3bqDk9CuiPPu9XpL1EWcU8GtHCvAlvZj0nI96985ZBPhHyAD6dHJW8fTPaPZbgkb0PRvg+BH5JPZ6GD72x+rS+3R1OPYi1wDyPISY+BjmoPdgBHb765SM+4fCsPjl5kr0tbZW+mhQ5PO7sBr55R529MIa6PcHSJb7fI0w+UfU8vtD/HTxmns8+WqFePtHrHT572ZA8X/7lPALh+b2ojDs+anoPPHevCT1cvZA8NqUzPuSFTz7Xz6A9NTMmvlGgLz6jEjo+PVPfPSF80b6LbT0+ZCKUvsYrVT94tTG/mGijv+pMAj/Q1CO/t9sPP2YUAr5rxZm/9l7cvd/paz7AE+s8e9VEPQ4tOb/MO9o+Ec4Bv+FoKr8I9fy+WpQzvjw5/Dx5gwI9lWFiPn5rsz3VXqG9lE8rv/1vzz5KOJs+Yxj7Pua4jD0VFcY9+H6LvdOfDb3FXWY+rNECvrSBe76wE1q81XbGPhrAQ745QNk+XtxvPgNigj2xI/c9BzScPjsuNL6M6sA9gYWWPvm1uz0vJOW9ItgZPfivXz6mQ7Y8wemYPf5eDr7MLFg9W6ZRPiggZDxz3Xg9lFTIPX5CAr+kFa2+m56oPuV8Lj3paa88GTzHvdAKIb2JxYO9IPbZvaKEzTwiKIe+qcMBvZbsrT6MFyy96F4gPgIKlr0xg9e+4KKMPFc0jr/bL12/l63gvn+qNb+sUO2+W8czPGsqEr4j96o9Zt1XvzvFQb7T8CE9q1pbv2LwzL5C9Bo+KYQNPcKYzT2Xk08+wYLhPDpLm72tqfS+MuVpPsW6Nb7HChU/1x9tPakIWL26aSo+O8xAvp1FGD7vWoO+8mjQPJsW4D3jDOo9ms1aPc4A5D2l4PO9wM2VPUzzqbxB8Sc8e6oqPsFSxr0jbKA+vDxAPrWyxj6EPpW9X2OfOx1JYj43wNw9wV8/PvXAkD3/bnM+0WX/PQlm075nHFu8A3ygvvZhOr6bVnY+yN1Zv/9qjD5Bp60+Nvu+vQAl4b3Y3TM/APQ4vjmRvL6ODhk+4XMfPw1kyDwQhQO+wweVvrHTdj5iOME+mACgPScuPD6Akqw+c2mpO1Gf8j2pNpo+vz8+vT+chDynO5C9L0LIPIjYdb2rEiO+zssBPipeSj7sHSe/z8SmvuGgJr03Diy/AhPQPkTvg72CUoo95Y3WPWqnHj8efTy+F3KIPuFQKj7SmpU+QYErvjaNOj0BPak9fb15PiSa9T3HeuY8mjxkvR9cmL5a8p4+EhSCPWTH1Dvwx5W+4MGPPXM77Lysgwi+y+77vdAa/j3BjaG+uftjvkjydb4f7YO8EtpZPWFHAL7QQqs9WtkvPgT0PD5nGYw9uZGMPTWiwr26DKm9QrmjPfKCs70b7IG+6/eCPPfqnz3O5Rs/Zq+zPobPjb3R6TG+hnIAvv2Vnz6wTM69Rd6CvgDlZL517Jq+lf2HPvsqYr7QrXs9IZ1wveXNtz1GBUI9rH4Jv/Incb5U83Y95c9svjVWpb54xJc+wzIgPtmshL7V1Y49wgWXPQr4qD1btTc+8w4Ovs+9hz0ovvq++9LPPt0oQb7guee+bU4zPreqJj5nN8K+QCmcvtDCpr7rRcO+oc+GPkfMID5IgYo+eZN7PjhgkD5qVTQ+oMJJPoyzgL1AAJA+DaV5PJcbDT0wJbY9/IMDvZgQzLzNlYe+7iujPiOyGj51AB29VfGsvuNMSr4jUC2+VkssPu4huLxvwTs/x+OWuyWjeb4+JF6+B4/FPO2XT71fW929n1w7vug4bD1dVX2+rjWLvf39Fj5WNYW+Zrszvo/dtL1ROCI+2mMVvhFT5Ty6aNe+gGjJPQqPwr1EblS+XAlnvM0Fiz7dBym+86arPq2Hjrw95UQ+17t6vtfbNT4v6mG+wKIYP6KDRL6Oq8q9MurCvmTJqL6wXli+qRgoPdNZFr8MQd6+h+v+vGf3C77PGPw8LxgFv5tbaT4iv+u+u6WrvWP9ar7NQUk9mFAWPvaqXTpnNUW9U3VNPn3eW77tDkW+WbZoPiH36z2tXRU/wsxmPdrdEj7Cque8TbTXOgEeHj3S62C9mVBRu1MePzxGOEq/r+kjv5ts8j4BeBC++Ou5Pbdhlz7krrC9Vlb2PrljOz+A+ww/NOYxvBpe9z74NmM+YpOSPaTRjD129m+9fAkvPrepUD6ObCM/oC7/PXMi/j3P8Em+PLkAPigm271aiIA+DcN0vp6sMz2FmRm929edvjOVoL5KeSi/DXvYPbapvz59t3Q+qyzNvOXZO7rROp+9X/w9veUDYD5FqAy/x98Pv/a8Xr8nbbS97T7aPGnqcb7cjhw+rmBgPP7upj1cP66+kjKxvtFMgr5s31o7wMymPe2w+j3IIXq9mYNrvscaJL0OiPE8Tgl1vg01FTxoghY+gikTPhQpI73lfM89ZoizPtv+kz0VVmO+OWq4Pa5Kjb3PwaM9JF9cvqHAwb0NEMA9Leufu+r7v7uFaxK883+yPBO8kb6+LeI8h22xPXIru70FqPI9ebRSvgb1Hb0JSgW+ZeYBPnYpQL05Rmc+61OSPVVv2L3Tdjm+s88HPFmRhz43A8O8LJghPrIgAr7sXDs/SPEQPy7Ivr7Z00c+mOabPtA7+b4rY8c9B1gVv54OCb+juQ+/3NvkPShmPL4Vrck9bSF1PmD1rD7GCcg9+2MDPotfR750i3i+WHxzPLz6Jr6I6Ou9MC0LPWebr75TuOY9uQKQPpYi8rwlW56+ZYGmPv9+hT7UGOI+5PtDvlTPNT2gvhC++4IEPqPkhz2FjNI9sA88Pu3Sg749UTq9CE+ivpZHVb3wNoq8cxGwvoA8Or12xgS+0snAvRdGMr2gCf4+9mSOvt+kETunqqo9LFiwPcRqlzx71no8JfCxvlnlkz4lT/A+8LG6PVb0Dr49xA88h5nNvn/sP7720ya+ghGAvaGYHbzSAm8+GvZzvqcm8D3ULU0+rJGZvfgjnL4eAP28oTUjPjuDgb7b+Js9+1+nvl4GzT2NyUE995v1PmxAhT6Dg8A9LhcDPU/hw73lMGs+yN8TPjQnHr04mhS9djESPw75/z6sPTs+CFiHPnkUGTxylsy+ZYUIvvqZND3ysDK9lIxHvgoO1741+6Y+CxmHvhHelz7x3EY8x4CWPjGP57zRJis9AkSUO6ymJD6ExwU9xtmaviyu+j5Um5S9KaU7v7oNqb1Ku2s967LdvuRIBrzv/Qc+wwO2PQjfCb1UShC+aP7KPQ5EZT2ygaO+HPKRvmQfez6cppy+G/pkvlZYNL7Az2W+ZPcAv+Rh9j7R5g49T27nPg+ikr1ilAO8Ko+GvhNKbTxrDQO8e6KnvduZ/T1HK6M8HiEEPVAR2L447g4+oVnQPdtsPb52u8k7JbCvPqx+Ab7na9m8TgnVPS1B8bz1lcY8t0zSPRsohD3gg3a9RhOPvX68L7zA/Co+WPzAPdxmX73xyp485jXtPIOAqr6Ejdg8/QLuvbPpL72DTdE8mocqOluffTyRysq9votyPS5iq7zNnuI9dh9JPsc+fj08VyM+TiT7PRvPSr7q7q89Se4BPiKEBD57zT0/qXA3Pkk3BD5WccM917mIPtK8QD68LAa+6H1Nvu0q3T4Moks+JQorvVXtBL5JNiK+84H2vdMLSr5mPU0+bUmtvcg9Hj2lz/E+AdPxPRf2Kz7RcE2+avbHvObewz6Hlw0+NXfrve0/jryFJde+ZLF9vtJaFD/jK4w+RTTsv0lWwr/GcXI9GDPZvTe1FL6VuAu/9+GgvGlbAz5ErNy9tP1/vgJ7Ib9yloA8CJXpvNx3Sz7ClQM9vHIavgDmRL7/Ndc+W8wvPg1EEr9CB9K+evLoPrxiBD4usJQ9ZmHhvtf+4j3H9JO+oaV+vfYJeD64Fcu+0h9IPmAzn76PfFW+1ahAPtdiBb11qsE9ZKR4Pu7wdT3Mv9+9nF2OvaIqyz3U9o49wS0TPlwEYb4q3Jm9U6luvHuMM76amoy9rWF/vc275r52nt28TnbcPrljmT0H846+TUDIvudM8r0i1N09qPuJPrmBWb7LdXK+yu8EPlUNPr3LrXa+NoqIvrOdur78ZZ6+DxonvshC8r74X+e9IxyMvdwoqj01kUq+JKaoPZqJ5b6nhgC+CJiMPIZrL75btoS+m58gvouNDr0qdYo8dO9Svnhf772d1F4+2Bp3Pu2rMr6lmF89ToBfPmKhHT74caO9NdjnPdPt3T77Y5G+1AABu9lRZL7vexG8RE2nPq70BL9cRfI9lwa3vYZP2T35ap899fdPvjLcGj4JFqi/nUR6vnG0gT3fEr29FNZwvn/bv71++HA+Cr2jvTrXuz3RMPU+N4TRvWSdmT5kmvg8ye2/vub6Nz4MkZU+g66aPSrr3z1ixWa9y1DoPcw6d76+DjW+M7M5vrHGAT7nXlg9KJXVvl2s6r7unFo+hEHLvsBg/z25XH6953UZP6drjr6Y0kw9LgbhPcBXRr5QP1g+J4/NvgtsST5Ls788IwZEvTerIb7rEYO+OYMtvnNixb7nWOQ+tFP2vrvuUL5DerG8SF6UPCjbST1aD4y+NcsvPhbze76Cn249sdOEPkFPXT7DPjC/G0EXvhfrNb76SvC9F+/wPfnXBL8l89K+Ux3Kvr5SaL4fyp49/KY7PrLZhL54AEk9dX9ZvVfGYjyPmPs9KItpvsDIor1dWS+9xo/yPdcsB74CHum9RoLLO5lODj20wFc9dnmnPnkxHD6EHVw+wGMgPl7hqj3SiIe+Odn/u+/NRr40aJ48WqWSPo/C2LznGbY88zjAPbKEoTzPYOA+O3ybPVaC/zzqQFM+od01PZ+iLb4RBXC+Ut6tvG89vzzgZEk+RAV3PYQYzjyvFrG9NC4JPjQsQ77DYQi+0ewfvim0iTt53x++22wSPk92HL0mnI6+iBAjvlhqyz0P/RO+nRSEPcoUHD5GwWa9oFuCvsGzQL3TWew+JQ+oPvq+3r7LEPW9gC/CPl6IIL+y3R2+VUaFvrhBEb/XfDK/aleSviHcR70Cd6U8B7KoPtTRijwPiSe+QlDGPRh69b2Y2wu/yP9UvQBRWj61HwM+8pJvPhcYMz0Snhy+g7/BPS29Pj4o9jw7Ck9LPZJ3Az707tA9mQdRPdiVs76Ib4G+gpJyPR8Hfj7suDS8YBSwvsZ2qb3B2dI9DEUaPlpXAj+GeXw+xzWMPoIBfD728xM+ZxX0PbaDMb75z0i9T62UPSUsHr6HjAq+eGuwveupl70y4gW+V04aPemHq70haHC+TisMvoGXoz5OF2o9AxvSvjuBD76FUJc9+GgBP8jufD6c1ZC+Ogf3vTJsHD52q76930ijPiGnfr5126i+Kcv2vlKgK74mgXM8UwTHvaeCZz5OrYK+KPEVPn2YpD61pI+9/HTkPWl1L77JXHU9DONcPmVBUL258V4+5E8FvvwWaj5e0Mu8yIWRvs5Y8r2gLkS9/cgwPF5lAz1CEV6/w+JQvsDwfz1pMaQ9juSavq94ID89Q8M92VCzPgEKODwWDE8+KwXUPiYVCD4qZ1M+8WorPrvM2Tqr0FI9HdEovqeelz58Yr4+PKRtPXN8Tr1pgSi+MVTVPexsib1DkA8+iuBQvuNNjT7Nr4s+qi8WPsj3Nr7j9Ti+DyRYPSD+iL6ujVi9fPrFPhmRqL2PJos983VEvi0mL74pUG6/YR6rvZ06c76Md6e9LdSgPH+BMb27R5k9TfBUvitsuzwbEC2/PumwvcSIjj4LMpS+zqa0vWmTk770yVU+uNCYPkgihz6O9bI+Bm4dvQs1/D08dVi+32gXvdY3UD647hw+XpkjvRRn0jqWhKk94dG6vmAyFb09Pnu+G0jWPamLjL2grNy+3RBevYco1r7Y1cC+gDKxvqViLT9gP1u+nPouvhNkWz91GSQ+iKPyPZ4Rmb7fANY+BdW4PtBWAD4zRaM9+EMrvj4i6j6Xq6Q+gyQku1kjjr7ExIw9CNr3vTwm275IJIy+VP8lvnCvEL3tDpw84n8JPqlWJT4ywqI9yIvQvedWxb414pK9iZVtvfRv67xURGY9bLZjvq6liD4RNaM+kgcRP7YCCb2TYdg9deXLvjJk975SzPW+cFAWvG0O/zy1h80+O7EsviZECj5jpl6+4/QavsJf+b1uwaW9lbWzvBI2uD3Bjk697rR+vlXa7b1Hh0M+3WC3PaboPj6u442+fsmbvkH4Tj4Fj5G9aUiSPCi1wD4OQ4M+QVwPvHboF78u6lq+HrY7vel5Vj0BXi09oDO/PSA7RD/nNFi9HrFaPphoD79+QaW+gOo4Pim3Jz6+6+Q9k0+WvVNcjDyP3FG+IfbNPtAzHj5+N5K+Ntsdv2W+DT3OsxY9JgK1PRQTlb7CA0W9VIrWvYMXEb1r4Lk91XsyPn+OHr0fv6u+hTjUPeWxUD6dGT8+sYmyPoaVFb5NcPk8TgafPksNuj6GBg2/e8YivZ4BLD6lVWo+SHmevdRCwbtJQf49ApJ8PTFeprvnRuu+k6VPPehw3L1rP509EYGIPqDSnDo2xfs8pSCWvqP1Sr4g8sE+sCbTPipEEL6pkoi+03EJve7h9z7zIxq+Wv7pvme9Kr7obNc+SdQcvx0ug74aiLo+Bgb1PTFyML/O7jK+de+pvn9SuT43E8S+AaiEPXK8GztDdpe+BF6yPva27r6ki8c96iIkvq9EO77FXTg9LCYZvlE5AL4q2zk9+1vOvXmHI7+qXIA+HHvGPb4SIT/jYuG8vPnIvrSTH7+4U4k+d+2HvFxVSz5zJUq+HGtpPoKSfb77F9I9Q9GKvrgnUL3fywc+rKFEPFC3dD0yshK+AXiNPZ6EQz6e98i9vRkAvnFSlT2UbhC88LcmPiTlZD45pxo+NGT4PBpb8TvKvRQ+t7zsPmBNXL4zm+a92GExvs8aJT0J8j8/r/tCPhIwtr53KJI9s5FMvlL4ND5yfv28rhuqPQmZfz7v3AK+lFQ8vkq7uz6RjU0+axB7Po7KHb4AXYs8iYtHPlLBzr4lleK9TBIuPqWOaL6HyRo9r6m2vqbLWD55T6O+FvCUPTvgRT4Kb5Q83yYFvH5NrT4b122+8q5PPRqe2r1wzAo9hgnsvrv7NLzgmEC9qJmVvSP5jjw8JCA/egdkPk+CtL0YGZg+kDS5PnBaSz6Q0Lm+hnNVvr1twT5q952/gXQ0PTXxAr52tAI+o5w8Pbxbhj6nTMk9U/Nhvl78kb7HexG/T2mqPXrwrb2bQ2m8A3/vvTQtSr5az+k9wMEaPnRbFz3vHUE/FkKOPrccTD6wByO+rUiuPVyTJT8LjLa+VwoZPaET6j28Mrs+I7PcvskQ5b6Varq97rkpP9CsVL/od0M9HSWdPXagRj5ER2i+2dSNuXhacT7Bp2G92BA+v0WIgL6a6GG99blJvJgNgT06ZC2+rjotPei1iL0THxM+ND9HPssEHL6oOdq+7tUDv5ufHL+0Dta9BSh3PxM5jD4nryq/b6c0Po8Pjj6xepq8u1DHvqvlW74Wzss+1UeHv3C4yD20h4C9nYCIPrexyL57o+q9g744vSSotj4EtvS+ZFhEv1Fmwzr/3kE+8hzDPTON2L0RNOe9tVFHvcsMqT0u41i9oq/TvWveuT2j5xg/YdAevot6gT3IOwi9guPVPXWo/r2UR7e9pEanPvlNer7MzWA9saEjPmkAJ798RAO/HLf2vLddoL3YqmI++aZqvp+TTjyW+xI+WAd1vtc76b4kDyW+bnw6PrUqvr4Yzbs7CWLmPay3nL4JNCU+t0SYPWuKCL7OoRu/P5C+vhHeJz4Lp10+SQuevt5cML1eoUE+fIrEvgc2Sz2rujC+55mePZvpIbqO9Ga+Fq+zvl2ZRT5hW52+tX3DPE7Htb1TPPE9OVTevDaUIz9EKqw9uQdVPk9gxz6OZhS+V7MHPtvfyL2i7YO82+MYPrPA076AypW9QaY1PuDIDb6rfMO9MMJPvuoELjzyQYk9gTh+PRjkSL5K9OG+a5AyvTeXk75uoAK/M/ypvVjuHT/zNAI/SxbTvv2o2D0UQ+0+5BF4vr2YsL37pDC/O0WXvyth374B2WO+ZEnEvcSJWL7y8wk+WSUePmHdHT6glhI+loY/v0uDGr86MTk89sHOvbKjqj0ZpYY+MT7wvY6/Yr6nmjq99IKcvrhLLr7z0KU+nz8yve1X4j2gdQA+SOCnPs9UjT6HhU++zC4QPg2my7yaHDI+BW0UvkYqmD517gO9kJQsvz0dZb6/Mou+d/xPPatNbj4+MI0++IBiPLmFB74TaYe+VM1tvjRcMb0uVqw+O4cVPf2kJL6z3rc9UhY0PtlLib2Mx669sgX2vRADgD3ZwIW+iX1rPni/Hj7BLy6/PVsYvv9Z2j2877y9F6TlPiwYrjsa0IW+xzE5PsL4S71OLF8+HcJxPpV2fT7L390966nfPjvJY70GvoI91X1JvrtOAT/KQak+MIjgPRz/5j2j4Aa8msK2vEDNxz4cGxI+oGkWvQBtij5WnOg+1EQsPiWL4r0ZHQe/gyzTvqGAfbxYm9O8AXgEPoPpwTsAk469QIzwvaEJFL6XhjI/CmSBPtB7ub713pk8PQPqPgCcqr7nvQs9brZtPV+og77RAfm+ygjCPcjBMr5C5eg8YM7UvbCb0D7nEl0+qiP/PbAXXr8/9pC/Pr3KPVg3pj2tECM9i6srPo3u6L2LXiC+GCd8Pdz2Bz1TtxE+AtamPk9ZET6a2qo+FLywvTVlzL6Sm7a+uTN9Pnv4yD1KQN89lB6HPh8wYb4T4fU+PPplPoiK9779KJK9/k5EPu9hGr2iqKy9ynVKPppNIDw/7MK9NUZdvnBgrr6ZdcK7WL9ovgwX4zwhEZE9shjDPd+mBr7FUXO9wdBEPfWJHD6qCQa/PgPYPV9+qr2dETy9bDQQv0pCHr4pu78+d8UmPVPguz3EfTM9yjyavRxBIz+ovPc+YX99vt2hjrqGs7g9w9VjPmm5lz6HgQC9X2WIOu0pYzwAAO++BqpHPeMu/D2PJj6+UJWFvEILzL1tYoS9u/wePkbR2rmNgKI9Zjz9vFMakb4vCKk97xuFvp0wB716262+kTIYvQnLJD7W8cE9vaQ8vqQDtL3MA9c9fNFiv3K4CD+znDY/IOMYPhGjkj53fPI9Hmj6vpELHD6BCOO9WIkVPsuDYb6yJl89BDSSPdSbS70rqo294F0qvW+BlD4o0qm9M+5uPYg2KD7Y3WK+IEM8vpXhB75UEsk80K5jvsxtG7xjKVW9z9ojvggbqz1oV7g8t6BYvgAEoD74ByE+zudQPtgw3r6ects9W/K+vRnpJb++p9c9q5ipvjmYxDxKZRM/+K0JvRPWWz6kACo+Cu5xPX1UDT3xzKe9e4MFvv74p77gsv++Qj0zvf6SFr0slv25k/fVPfisFj6CBFO93jFJPhBK5DwbmB8+S5ZAvrGTLrsq3IM8gvTUu8zsEz8IJx8/aS1zv3Mvkz38vfC+nbkEPmqgiD4svuE7DObWvjEP7b9+GkS+NhVUPi8D+r6DiZq+cucbvtp7ob2z2389v5PZPiBeIb91LMC8mJwqPg+qGj6n49S9IzHePXvRsL5Ze8e7owWEPRzRuDzN6WC+DHm0vmt+kr2mMd89wmmdvkv3ij05DpM96eGJPXxJWD5BrhY9c/Aqvr3u0b3BPEM/3W9FvqUZpr4+i/w+DWIjPojGZT6IkkY9tWW3vVo+kr2mZ7w+Y0O4Pt9W/j1u36g9ld6tvi+b4j0JpgA+zs4sPUMUqr0g5pG9otaiPddMnL1fmAE9TgGWvb3gGj4EFRO+vcMfPmyYCT10nGw+PjDMPnOa8b4w6KU9C5/wPvbekD6w8y68GWNxPMlKPj64Lg0+K4aePhPrMD2uvlW+gowcvrNQKj4xfAE/PziePZXLir1Ihq+93osWPhlvzD5QonI+QXR/vtGWKb0QyKY+6Ti6PeaZkT4fsMI8tFQDPu3G+L2jsgK+xtCAvvY08rt6j9E9A0PnvROdvj35Xds+kEhvPjy3Wr50FDi+Ktp7vblFZ77m2Li9PA/uPYZ2/T1fkx+/51mZPClTi71oeVY8NSKWPSj9D76pvT++ur1TO5/lCL5YJX++pMWAvUgLCj641Ya9oCJOPiMAwL5L9FQ+EnWGvAZ8CD59jFi8JqFaO6OG7D7CWx49LGMBPkSFZr7f6L++hoNcPrKTNL6HdTc+ZrR9Pd0tVb6f+g48z91JP0rKuT3a0x4+t6+MPs0fyD2bnzQ/bCrsu/4Jur19zKG9kHItvt+vc72RqX69NzMAPMNhIr5PwZO+VJmovi6FvruPJ3y+N5c4vtLAPr4vSko+GImBv/ibmr7Yb0u9qaH0PhYuLD7/Qya+HZaiPl/tvj6uIi+/FOiEPp21vb3PQQq/fDR4vwUCUL7FtYO95Z1wvUagD7+A6gw+sfhHvWR5MT6PK7K+10gYv02MIr5qSVc9UtnfvPZ9xL74SgQ9CqtAPr1W6b3R0sk8L3lqPqwqoL6YToQ+JBoNvfMV57wjxuA9b7oVP+JHRb/aIx+99zGTPZ6JVz69+Qo/iIj9vAob674K2L2+Hb4PPVzyqD4nodI88f9jvKtCer4s4pI9x3ULvYawuTxC+688H+1ZPgpDAr4dSjE9UPPJPdGHkb6HhrW9x1N1PBsbLb7/Yas+7d4JvnBBOL4pEMi+sPqfvb5eE757RGI9ZTOPPuxX7b0w8wY+BUxdvP3MIz2++OU8IWZaPuHtIb2v8SU+yIGaPv8R476/CkM+TLg4vTDTWT6Uwfq90yB2vZzKQT7Y5BK9pyYcvhaler43l8C9V5SLPbs0H7/ZzBk9mh0fPs0777vwGKa9i5z+O5M3er6Ko6M8PAE+vqU9lL0CJSc9YsNjPqRMYb3WDdY+dxMcvUzY/j3sBnM+svUQvnzPXj0DyW++o2/ZPYYNorwE2qQ+K9g+v1Pgqr4gmw++FQbnvejxmr0JtWE+zDr5us7mK7xoZL09bND8PWh50L6nkte8Mb3XvR0Rtz3PHtc8HVjFvfLMOj5JA/E9zXwuPX7zGj4vaj0+/7dKPRWaDzxl5Bm+vJvcvsZ7iT4E1Rs+BSrLPXL2Lj0fs6g+BTE9vnJChb5Q+Gc/k6pWP5INOT6H9r69CBvgPTZpAD/MIXQ8KN37PaZXpT1V/Mu9/jDmPrS6nT3r3G4+eopGPs2+qj78eEm+KsC3Pq77D74zpig+xAQcPYSher4Zc5U9c0hQv1TF3z1JNbw/emelPsiuQb7PFEa9Ivq3PneQKL7JQy6+NzEIv4Mogb66P4W+UfMJvzDbsL7uY8y+ETgkvsEF9L4dkDM9xogtPlrVkr57nAa/sDGovh79oL6OOw49RIDbPdqLrDhs3O09NNoKPuS0G76HWa2+7ZgXvly2Ij+cWbo+gfw7vAe2/r0nFc28UFOsPWhInj27dpg9ntkJvWEpeT0lQxY+UtqsPXkc5L2DWKK74bcOvDfCH73bKME9lMuXPr9NFL8ijhS/c4MzO5b5Hr16cgM+HZdhPhBiGj36n0a+Iv00PUveir6UgcS+kVNzPIOW4rsAL1+95Dynvr0h5bv1Fm49IzXfvT0TLD4ZNqY7M5qwPYglajzqh749Wso1PbsvWr99hcu9s/wMP6f89jyPVmy9k+KEPlnr5LzB55I+AfogP5nUjz9MgxA+CoDSPuOmgD7eki2+T1WPu46HUb6EsFU+253evKC8ZD9RSAA+oBK/Pe0LBr6w8De+C2C0PSX+EL6/A2K9VeWKPYA74zssMRG+z7iSvkL0OL/8yAm9CCMJPZu6Rj4Bx2K9V5BjPm1YQzzpTyk9cyAbPqVwbL5vM4G+9KDKPTOE7TxAOaS963ccPec6J73eUb09UDIjPZdfAL5fttM9xTnbvUpXHr07rLo9OVGJvnTiEb7AFwm+txjfPe3/hj5AU5C9QSE9Puo9njx1QkS9lXIWPoznuz5ZFYM/+g4LPw/Wk762dpA+quR3PoDtszyGwy29u7Efv7x1GL7qsss9SRnrPaer9b5QNBK91HsKvgW4fT404i4+u0BqPmuZkD6wbB2/5ZS1vRQAjL1zcjc+inVkvuyV9D3quaa9gB48vAMhKrzeoK2+E2ItPiDI9j6ARDI/VjPkvuizPT59cBU+1YjNvcaHRr20PQk+t/FnvdWHCz1b7gm/2dFHvtDYXz4vRAc+Im6KvinfID6ptjC+QB2HPTBB9DxX+9c+DIvKPDcRqLvsbpi9NsYEPv/inb2sUjM88qXtPZ85kj7DLaI+O/mXvIGHNr0S3F++5HG4PZB5BL6/8SG+O2kbvitewjtQAsc++204Pi9QJj4uUh++3i/7vR+airy/EvG9FqsQvIxpUTwjHoU9EvCIPbVUYT7RdIw7SUHivXEArz6ZJ4o+m6qNPWW51j7PjsK+vCx/Pr2KIL5ThpC+XdY3u0YUPD6EL5C8PsL/vTmCmT5vbnm9eqJtPmF8qbwN+wC9BZP7PYt/iT0RmuE8lRLBvddgEb7Y/F4+/U3wPje57D4b6Ra+RwW8vik96T7lpYS/PLAHvoGnir4Hq2e+RPYCvTloBbwpKQO/mx1kPmw7tj0/4IE9h2QePs+C4b7VDVY+qud1v7vG070K7Rm+O4iJvZyWKD4tuZO+wS/cvOESGzwGYKm+7HNhv8O/Lz4tVne+uLZGP906fj2Pmki+I9YNPCmL9j2tQEo+qlP2vqs5AD7GbEa+s/45vDwjsz46SHI++40YPSHbFD0uqx6+fvD6vRMxqb3refK9o5DJvGmCAj7X1gs+m0cLPTSd1r3Oscq9f9ABPniYnL2KE8G8MRCyO3tz3j1p168+mHcTvr7gir1pfSG+FV2JPdWD4zz/Xu89IK/YvSyMm72yJr49AG6MvrPAuDxWv0O/BcxpvnUnoT5Gd4g+2m9ovAnTsD1GpaK+hVwKPjib7T7y7LA++C5/PLn4pT5nJgE/vuXhPcSDeL1lLLa+KE1SvStDSr5CyBk/8ZvtPcglAT6IFbg9CbOkvrJecz7uuxO+Pn9sPcxo7D2PkxS/uWvivnjlRr85TRy/2z07Pk05Cz95UTY+be+gvozwqz7RNZQ+fiw6vyaFXr7j6JC9KDcYvmbecr//xUa9WpGIvmS7x73WpnG9vm2+PSDDhjyfuTG9MCUov+AQZr+8U+O8t42qvUNIDL6JjMg9sYrUva2ZoL04I849EM5cvRMr3r362/68XR5APnCM0z10ABS8XbSHPohEmD4E9Bm+gEMSPj2bAz5NNPE9gCkKvpylTz5P/yU+nyqbv4n6gj2yEyu++oC5vp7C1D1ng1k92A5aPoWKBT01MBS+Qky/vlTLF771Awk9B82mPN0Pvz1hGIA94T7jPQc4Fj5XsaU86zOCvD/Goj3SCc+9RriKPfLuqD3QIN4+U80KPkttxL3Ti/+9L3oXvRDx9D7ZTRE9ueefvvqidr6K0j6+RW1CvFxV3b0BFbi+w3WfvRC3IL7/9j49Z1sXPuPTrb5yJps9vHcUvlk+Kr7mhXi9zQytvS+6QLvXLAW9QslhPTwcub3kRi4+kGQYPWVLpj0rZ8k8E/KZPRYXjLx6qdE9y1aIvjrrVr2sspW7ZHuXvdOnVLy+tBc/To3PPblelL6qsGU+0JDYvlIs7b2rIAK+ES51vZfEvr9mQyy/XniRvn6npD2aakC/DS+RPTGnt71cJoC9fGQMvjiKUj+Ds8q+XJY5vi8WFz4x7vu9mu2KPUeqrD4DZ6S9hBqpPmJIY74xHki+hCQ9vgBSS74AvJ4+7c//O75nID+ydWY+xwYcvsBxHT3Phy++sFzMvX2vFb137RC/8leXvXUml74Mcwe9E37NvQ/Dz70gDU0+/7FjvG+2I7vDqgW+mZ64vfBPJz5YDRo93JDVvD2bhrvlffM9b0OPPXGyMj5yWmC+u9FtPimTXL5Z1lA+GuFxvcK5Er4Zu4m9bu8nvX/5Dz5D91g+nRGgvfjVrD6SQ8W+4YqGPk5fOT1CYCg/3n4WP+qs6D2ZhvQ+2uZDPkVrEz7A74c8AlmQPLMmDL7ZX8U+GWmdPgX6nb1cJQc+mrc/vTepzLwmuZQ+P2gFPcD8bT36bz69+pIevnZ2Sj0T4oW/ITSrvoUKer1B/qI+dr6pPvzgkz1npYE+v0bDvewUFr/YFGu+tChPPo3mfD3aNB++8oNfvlJxcb5yA1q+3XsYvvlqlL1XlaC9sC2dvnNwgj4hpUQ+POuQPRdz8zsZtmQ9ERhyPWGkoD2nIhs9D3OHvLvNo7t0/B6+2o42vuCw7j0GTDg+Earxu7GMNT4ueSu98WTUPLx3ZrysxQU9MynZPSYfa734dQA/wBCEvFfLOL549pu9sTxnPhBp076TWAM+DapoPh5DGr9Xyp2/EjawvgOHhb5lVM8+/ymAvszVpD54J5m9r88CPZKzIT5BMC+/ZE8OvQDsIr7zX6q7aGccPQWX67x+sSG+g7VNPuAE6r1rwlu9KscSveVb3z2CwK49rkTYvVVEQr9qopq9o8ufPpl5ij7F6WU+/2gDPbE0CD5vBq09/UIcPyrrhj4FOZs95EMwPiQvOT7czv27yKo+PmfFpT3dWNs95BzTPld9kD5x1Gc+IwUpPl3zN7rTqYM+HmbNPWJ8bD4g1Mi+E7eWPZ1EyT2LlCW+ODx2voJLcb5+2Cc+0aEjP6oY9D4sxam+kXeTvh69HD68irS+zXCIPpEDo75H4I6+17Idv6EopD1a0o2+HN6Ju6ulvjuZqrK8vzJXvqRVBL5cEsO+tRn4vrjKpT3RhNE5+8btvfMEKz6XTLu+7QnBviFu9z0fB/I9H0HyvQzbJD5Yw6A++PbDPned5zwBZ6q+Hw4dvpj+tz1Ncbs9WTAoPqsqkj5kJjY+d4vFPjYnAj+xJfM+jMObPhVXvj6n0Qm+QzvXPfFTm767qmG+UtC+PWtC5j1YP6+92iS1vozg0b1VdyS+4QwMPa96Ez0KNAk9LE9lvv9hsj1mm5g+jC8aulQ5sL6AUWe+vZ42PQR/uT3AROY9WYMrvtrMHD6/qwM+lTU/Pb3ePz4s1co+zTVbPm1Bxr5QumK9L/7oPdrBJ7+/ayo+h+0ovZTwAb+UARG/2jaEvWpnGL7dfny96QKcPjRWDL4QLQ693nAcvW5oyj6Gpta+NMuRvQs8IL5k7iU+OnKQPdUoFz2Uveo9r6+XvYDaVj3sPrA+ZJ6tPPFcsD0NgAe+WQldPrxOVT98MZc+DGlevlBYQ77d3wa+AwqiPqzLoD36Gba/gSq4v4IDbr+ZoPq+AGyVvnAbEL9D55E9gr0avR4hPb1hlt++z8LCPnASK7+4GIq+qiIRvti8jT4lgO69/XJGPq2vwT0ftmI+ocxYvr3R874NVYq+1GtPPYoI3z5P/S4+osUMvp0DGLyAIgk+7gsdvm8ZMb5L9cw9DO+kPa46nrwITvg+M6AfP0McaT7maWO9LSJAvRoeN74Ck7E9haS1vQqwqD2Ecrs+2tbYPl0xPD6GJiO+oCuavaxxgD4cmjq8tYKGPRH5ib39d+o95l7JPuKMLz68/7++dzq+viZadz2reSM+yA9DvnnnIz7B8FA9aVatPZkI4jxQ6/K+sSAUP7tv4z5l3BU9CVQRPvCBzb1+BMQ9T+aXvnnUFz6FjIm9XF6uPrK2ALu48/k+bF5GPrUTLT50UQe+V2bRPYqBiLoNA4e+5oNXvkIpqT2Z+Kw9GOHXPdFbmT5JlPC+/aQlvlR1Ez5YRFK9KFj9vVjgM72hVl0+zZAevuBldz1ELIk+UNFZvup4Hz4HY608lSfxPJP2nj2SjqQ9E98Pv0tDhz261j4+iCW8PTWaIj3X4y4+KB1GPUTMC77hbB09f9x4Pll/rz3z0Vc+A3DGPYFNKT7DfiQ94ZQJvhFdhT0vxKk9Q2+aPmu3KD5SULo+9eSiPtpHlr7OBsi+7H4JvgU0mD5Ti8s+somBvss6jrkUSd6+8uXPPYsAfT67Bb++kmHevmDohj6QHcS+bua7PrK9EL+gwT09iclhvuUUZryEcAE8CM4Ivynicj5iAig+phOcPegPCL6Iu0Y9s247vtBzJL2kCSU95DCMvssMjr7K+6I+zxKrPuJgNj+SUxS+bHDPvhgbz76SEGc+C9cZvsyKrr6P9pQ+9NIivtH0BD9vUfo+yCc6Ppo+cj3ih189zsmUva/bKT7ZuOU9HIsmPfjvG718fdM+H11OPp9bKbzrL0e+KjjJPGKBM72665c9wHVPvO3BVbzHXMY+kpixvZd+ebxGxO6+nwrqvrdCGLwHt58+A5WPOtkWOL2hIsc+EvvJvp1W1j4+Qr29mngcvei5Dz86qSW+juRdvc3/jz7dGVK+ZXurPlFZBj7pzh69sHBhvp3ptr00iQM+5VkbPsRQkj00Jpc9yV2zPTtkzz3rRpO+gZoRvSDHcT69SCS/QmNTPbQt3L2qhaC+Sx24vf4CLb3kXQK+CLZfvKLIFb7zK0i49sD5PRFzxb2fpy8/CgYAP+ZEfr5bFAy+m81qPuZGqL67K8y9bAHnvo3i1b49zUe/9+CivqrYi71ks3u95dOFPqC6kT6K7Cg+rosbvj8c777+Jem+gNMOvaDuFzsTqCe9k2OIPb06ML635s29+b5iPiHBg74MB8C+tp6iPj6EG7xT5Zo9qO5cPfcT/71S61c+FzZTPmXPkT7yWME9h0yUPksgSb5NHeg9JnquPVUu975abwY+SjgwPnRlYjzO+Za+5zaGPWH9mr1EJi0+VUxKPsuUMj5TXCc98zIMvg3ZnL0XRfI9DPUFvS+Fbj696U2+emKDvi6DLr51oMw9p6HMPiPM4T7TIxG+NSZyP2Fv5z5ZZB2+H6N+Pc2hj71rS0G+zoEfPsb1uT1et9i+2f8cv5iGgL36alM+DrdwvfB6Dj+wjtm9RKUhPvyA571zcEO+k5qhvnspQr6sCxs+0RtCvZ5OPD7zSTm9XamJvY3q2TwmqYM97jsAPg4iIzwPksC8UhB+vSecmr2kS2C/TJeYvk8uzD4Pu6s9ok91voINrj5D51q+hJnFPgqfQT+uqT4+BbB5Pu6lQj4ceXY+z3LBu8z3m720sbw96rizPjOWsryCUgM/618UPkskYD4KaSI+SeENPhAehz6o36c+YLIrPu03oT71EpU+YOwWvip/h7/2B+++Y+IpPaibOT77BwU9qz90PJ6Tgb2SPzw+dRelPZvVBb6Xa5q+hOuGPjbt6T1HZAM+a2g8vx21AL1+h4s+HDsuP+9S1b8LDiA+SfDeveOnCL6pP/a9clUDPnjTF78SeVu8CWyKPSd/zT1bnhu+8eXovffuvz1JNKi86zfkPQrLTj4WLIs9o8JRPsWKR75xKs8+fn6HPc78Bz1eGxg+JXY1vHmXir7U6uU+aKUavkAtnD0IgDU+tG2NP2D3ob1/4be+xqzPvupePz9kBzA+iwaZvqWkc73+Vsm+6ldmPWpHLj3AiXU+AmfkPcznSb3I+Vk+lvmMPlwJmjzwqF29EnoMvvc5qT3yVaQ7X1BYvPB/Ej0pS9Q+1gq4vQJGs72hLCY+WIEbPt0/1D2/E9W9uzGVPTznu76BJXc8bQxRPfIWfL3wk2+/2hthv490Ab/LGVG+eAg5v5AB/z6UwBq/Igy9PWbNTT4vzLI9FvT0vT7rib55Gqq+sgHovErnsj7Tdho+6vBgPsXXZL2PiRe+jStsPq+lNj2pSaq+7gP6PsNmjL3Zfvs+/qe4PmU0lr47SGG+VtNTvvJ3+j04Eui9xmQLv2hwMb9qrQe+StTCvqJp5b6lFYw98BMRvhSNmb2IbJq8Xh5Tu3xUID9VWbo9L4GHvtGWXrxNGns+FNDovdyyOT5HrOE73XqiPpXXbL46X646D6mivVAJ5L6eDKk+DAIkvUun1r1NRGu8XetNPZvlIL3PJt09xeObvXnl7Twt9Uc9R3YIPuorFLy34Hs+1eDKPt2STb5akx2/DkfcvrVE7b20zTq/NffhveuJqr7xICe+jY2qPhOU1766LK66vd/Lvv86db5AKr0+++vyvp0Fm7xqZLK9A/SjPa/nhL4cKHq9Q+EHPspr5T3xGse+FJNpPn4Bgb7IMyM/zSYYPoD/X77n2xO+vGohPvDK+TtkhIu9vWJ/PoTfmT2AHjk+ikIDPyG4WD/hWYw9YHbKu50Vi75gUfg+ibYGPlABlz4TAWG+II+KPk9QjD4d55M+A8OCPe2a8j1EURa+z5v6PHIxCj66Hh6+JWJvPtdxy74draY9tqRSvv8wmr4bv1I9KY/cvU4dKL5klUo+vsrGvQ0frT7Uh0s9LoWGvkNBob70kgQ+eovHPYqEnbxN3/q9UWUoPQ5LjL1zMOO82+jUvUPfbz4DP008fvgUPvxNLD6lMAY+6IDHPfNTpb1boUc+acduvQBcVj7NawI+6zPWPp4lWr5lOm69iBPCvknb3j1tqwg/MeS6PvGhYb7qgzm+Ur0NP/ZNYL4qumW+X1LvvXNsJr+guaO9IEfGvRoXnb6Scsy9qzx/Pklg7L5BCq8+zCFsvrCSOr2TRai+N1zqvdiCjb5wyok9yk4gve050rwrlZA9EGPYPMyGbL5mRwI+WQW9PmadJD6NYx0/NMPjvVDC8j0FIoc92d+MvP2Nlj2+2bA8BWIcvcGPNr7lllG9c/AEv3BQUD5frbs+/vcBPk7u5r7nW0S+gsqfPZgLcL7Wgma+R65NPbHvvj06yRU+VXkQPsj7FT5AVig+nIAGvkWxFD7H+Ru/HIOOvoQJOL1yGLC9leQzvkjZoD5ji0i+pqQ/viQz8D0NfHk/XxRRvuVIxT74Rea8mekovUIFLz/bW4Y9gzknv+yPgL5NCPs9D4C2vgFOCb/4vc29uJQ0P+dmEL5Y/8q8euZBPfBriz4YhBi+kpvcvbtTHr2y23K+Ml9vvlZtmD6IqIc+/gY1Pp4gd73IF/+9zhdtvn/Z/72PANY9ehu0vbJTyj7nEcU9ETEcP4JQWj0G9VG+theVvq6ujr3Fyrw9DBJ4PoW9FT+R0h8+kYCvvke63b3u8d8+LY6Jv9dRfT68umO+kggNPpRdM74NuS092UKNO99D6TwlfWM+rgNgPkQ8Nb3GZpq8IMDIvZYuTz1e5sk9/3PVvUNncr6UeTy+lEqCvnp3gb57rii/0DeavI0GSDygUsy+r9DXPrIDrbvVEdA9Dipevgrhdz5n49O8/PIFPp4ah74FOii+m+6XviQuRb0ruxQ+HrYOv5ZFYTwzu42+cpgzvJC5076FdZO+RVEIvaCLg73udTi+fAtZPqYQ/j28nZc+DA4fPkse47yHOl6/TeMyPBZ2gT4ZZSI+YBzFvobYGz7TYYu9AxEOvafz9z3bCFy9TEv1PWu/Ur4IfgY/7gjNPG3psL4Bt1C+e7sQPJ1wQL5d0R2+O7FUPV+Dub6+GF4+Ut9vPWML2L4sNg4+IPNpvrHqf7zhbz09nrISvi5DuL5zDWS/Qsatu7+nxb2Jo988Gzg/vgCe0DxeU2u+UyrBPgS+D72WPOy97ELZPQvyH769oy4+trk0uoLt5L3lc7S8dTolPutiJb4OqyO9yVm/vRg88r1udaw+XCFTPZpgK7/gnJi9sG9TPmgkVr6orDU9VA8YvkOcfz2s2Qa+kDJMPlR/qz1Z60a+kxvMvMh4Cj503aO8Yj0cPhkTIz779GW+fmiWPB3PDT99ZMG908qKPc/LtT0/O0M+VL2kvVkAl71qGH8+Sa03vvkHDD6hTMg+pLUmPJl8Hr0NBuY+iVbNPoXXbD6w0JI+SCvoPkHBGL5uKnQ+FLebukwU+j3fMFM+RgiwPied872LoIs+j0gxvPxXBr7AVm0969qZPud0b7767ES9231RvnTWjb5XAyO9W+Cuvm3+gL4g21M+6xiGPkPyKL5ig6O9c4eOvukmmD3jf6a83gW0vuMGyb1UxQQ/3zmtveASMj6REs280ZE4vt2FET0QA4U+agC5Psp4c77HXu++EhkgPoDe77xaZ5o93N4QPeQUXr2d1BC92WoyveuJgr6ibzQ+wuTvPvfVa72AW5w+lB8pvXHtkjxn6Cm+Xm4pvneF8rxqbae9IFnVPXGnpD0+uC0/k5cLPvXqzL6mU60+7uSzPYpRuL4zY4o+kJyIvQM7nb9X/Uu/A4m8vfHXtb2QkYO+FTlNvUy2Jj5PUyo+dOw2PVZf7r0LckC/Q5bCuvDyl75Se5Q9fecuPqXC771Ik8m9PHsmPjfeDD6NzqK+ZWxCPUrNrD4TYwA/zBhhvvGls72z7oE9j2s5PsEugD7tIvU96LwEvcW9HL7vXZM+Htd+Pn+0Hj++INU9I6F6PWMuNL2csos99aAEPfY4iry5Y8m9/X5EPdp8lT7UXQM+OFA0PQ+6sL2QiGo90wQmPoQyebqpfY69r5wmPBeSBz8yNxQ8xPS5vF9iRL2Q6p49rutFvitB5L4CzdM+ldr4PcoJpb2F06I+xygfPuoEwj2JGDQ+dMpwPgh1+T0Mr7o9d0tsPoFEPj71OgC9f2EbvnLFQ739hZ4+VYnUPoWl8zzDyk0+R3jYPAjxhr3s7Lg9Mtz/PSMQNr4S+Cw+tr6LPoo/L74BVcu+rdE9v39XyrtCEsU+Zog2Pkfj6D3v76M9uYaGvd9qV77u4869UGQpvygVeD7zdUM/V3vgPVm6lT0DKBK+fM7SvvzKGT5WnV++k5EKPV7zIb5fBAo+EW0lvk+TQD7C8hO+kHafPs33V72AbXe9yqNCvo0MZL3AOZK+HIS0PSNbeD6I3qu8sTrbvCzh1D1QIOe9RlpGPMxq/j0MM+S7mcmgPSoI5DuCsGo+c4NuPo6ut70MLNw9Z1PZPhb38T5Li4O+4fsSPg1BIT4ohPQ+zgdBPr0DiD6npw4+GLNTvo3HVj68n2m+RFskvhyz+D5TeIi87paXvVxLWzzAKls9RoFsPiR93j0m/E09bcEcvR9Aqjtkw6C8IY7kPW7SWD2dG46+JqH4vfoyDr7i3I4+8pTSvbZMhL2C7dU8PLxjvwm9jz3hZT+9wd05PtIZEL+Wkxg9u9pCvIdAqDsW1Eo9GGoDvoO1bTxyVBC+HLwIvczZAj61bA6+sKJ/PIbrer05nSU+NVe8Pb8KAb2mr5w9/UI3vh7RDj+Rb6o94WyJPoiDer2eXOc9MLmLP4XhgD7xSMO++U13vQD1cr5bVTs+jIdQPt/p2j6LmjW/raaFv0Dzlb6gaMs9X/e2vk+th75dSa09xybjPZwpOL5zZIs+OnZfv+65t71TUsA9bY6oPdiAab5ztWw9fdnRvruvZz4PaAw8vWk6vjQ/t74CDuM7z5V1PiQ+lrzqp24+MiCCPtfjgz2pJ3W9PViaPZIhRb7du+A8QsuiPtJO8jtBxYO+oyS2PH4sAD5VDou9AZxKvgrLeb7X9CC+7B28vWe5az79sB0/qpsVvT2Sbj3R8Na8vKszPSizxTzU3YM9H8Mgvl7H9zz7D6S9QMyYvWOEQj0Y2WW+xQNnu4gMGr6YzmW9NYaNviw8bD0zIIq983TBvHvKAj79JKu+3ollPUfL2D2UAhW9jM6ePTrgsz4bUWy+cLODPqx60DzVFek+nLyNPrMELr7tzQ4+gKWAvdjPjD5lggQ+M+bwvVZDvT5KOFs+0XFdPuLjtT3H/bC9WNvKPXjtTr5EpwU+llLAO7yyxz25YhS/4HMqPry0j75Awiu+pRqgPIvASj7FaBY+AQX+vXyGqT1sqii+VNYOPs08hj7WQoK+P/3gv631o78SRj2+9NBCPWIpA78gWEW9QetMvtCdob0a5bO93rSSvkocXb7ISUm8folovq8ECz+HjM89BbKAPe4SgD6xrnU+DD3gPAMN2r03/Z++DzVyPnr8cT4mKI29BR2BPRWEXj7+9Oy7UaYTvwZiFz6wB0S+IxIevg4Pdr9DLJ2+6i+gvWUNrr4czoO+f8TMvkJbkL0rdT++bYKUvg8bDL7gT1Q+G6LSPkQgkr3j9L+94bsFvibhuTwzv5W+keI2PlXrsr3RenE9WnBOP9pKVTyPXKk+mlMfvs61mD2bA9q9z9UzPhUyL77euCo++5oTvxG9v715xfO+bPDJvilwGL5d9Gs+jgN3vlhQs773CzU+Sod2vgyuAb+WTjM+EhSFvWUvXj1mjla+/DhpPcnREj7ajT+9o7lIvhrqJz5qu1u+NDurvaM3hL6Wr42+YGiMPTuZEj78ae69i8NZvfC+Aj4wHjK+pbfOPd46nT2UvMu93seXPDj2Kz35g+U9fptRPhJkMb0SVla+Ez14Phr2xD16aEk7v9FqPqUV7z5lbfQ+KL8zPtNkqL20/nI+Q4I/Pe8iCz6jiWg9cJrrvW8zQT4Np4k+JdQXvQCrtj2igQm+zVnfPdx6CT6bCgc9BNYTvpETnbw8XY8+A55Hvuj0pr7Jr829fz6Kves85T6BwBU94Edwvijttr6bi+S+3HYjvxBU/z1c+ay+fMuGPh9AC740/3a+nIDfPAiNLr5ioZg+Z285PYoXAr4eK0y8BcUJP1+8oD6Zolg8BxYTPpUGBD2ysSs9bBcyPU7Rvz65VOu8HJysvRoqCT7Q5Xo6GOqoPuS/8brYFaE9cOuIPplwlz4c8Xe+dBQpvvX7JL/JTeQ+IEUOP3o5HL9ivqu/nW6jPXtU7b6xh4I+KhQsv0HF/b7hZ/89FULIPZm6Qj5iFyM+9O46vz/HEz1yqMM9apMDPkelj7z36U6+THj8vgEFqT357mw+I+fNPDXhib62ixa9R1glv9TZlr2bhUo/YDwdvss3N79FxC4+Sk4qvs07VzzjNQQ/C1MTvzyJnj05SeQ9Lm1tPiWjuj6nvtS+v9SNPMYom74cZWu+jk2iPmkUxr60th6+wwwFvjD+1L31yce9uAxkvv5nxr5snhu+lJymvoqlKb2VPPk8CVqRPpfyKj9aHLQ92Hqku0GMIT1apxa9ZhYKPcV3mr0ziJs7RSpsvXc73TyDvCw8GXGyu0PSnL2pM8C8RgOHPe/6y7z2ZBm9lUNxO8PpEj3rq4+819nRvH5+V7wYWHk9zBKGPWnO2728uIS9f3yNvUmHnr3Kd629HTePvQAhwDh6nI89rhetPANcsz3hTxs9XuziPeZtOr3OXsO8v52VvbTOSzyj1X29jj/yO/xksb0/dc28I89FPSN+p7xtJWG9eJaLuyDETL2bbto8/sGdu2z5FbxGjeo8a31OPSPnSbsRITk9grXQu8NhEj0oLKI9uTgxPDth4b2eRAK9iHcuPSuf/jubUBk9vOdxPEe14b0Zo1E+rgduPURqWDzwXiw+wlQevuISuz0np/Y9KH5IviR3Pr6u7ae+tzZTvr3vhT5d/RI+2UgcvV+5Pr6s5UC+o6JDPmcASL4cXIi74sy3vlM6dT1K7kI95EmAvVU7Z73I4lw+mnoxPkeX075f7WW8F9rXvs6t1T102xC+idIHPmxbnL5MGAM+/CqZPtIiFj9SJSs9zu6evbV/QD4fmaK9YGF7PSxNC79c1EK+1GUovslvhL4pXgE+wRfWPX/r8j3/V+U9cAq1PcZ9ab4oXFs9K0QMvgJYMD554J++//87PvH4qr0QCcQ+N4YtPVl5Hj7JpBg+MCB6vePi7z5e9By+Fb2CvlUkWL5hxAo91mQPPvyiNL1fQrI+HePivYGH1D0Zc42+5OJ5Pvp08z4hFSW/AES9vj0joT1JTeS+huoHPkURCz4v3XI+SzynPk/2oz6skAK+BnTsvSJyir1ruIm+SQCyvUlPYj4Kfqs9grApvvPMjT4j4QY+iop0vdtytr4h3zo+JYnOvhGhOD4FRAS9i60CPyn3o71f3Yw+DZ5XPtidkjuP0f69Iho1vpn2ZT623bI9xrP9via0RD5tKww9MccBvqWNp7xV5U88d1EsPEwz0L0q44U9x8XjvSLaYj7+Vnw+lYRRPUMvrj5bIdY9iFFAOwx/LD5YmyW+7O9jvTU4xz1szwI/fBftveFeJ72RcOU+bqCDvkyPN714oZU9q6yAOqLDsb6iYO4+T4WavS2kqD62juM91BmCvrHpWT0JRYY9vZuhvMWyk71ZvUM+I25uPtzTNj18poW+W8Zxvor3Dr5LDBs9NcR8PaeyUD1j+Wk+0hltPm+u/73Ku9S9T8EoPcjHfD0wQfg96p6SPb3zAT4Qp8O+BCzrvSmqiL6PzFY+8qefPvLRij6LtY+7MSzsPsmdhj4Vj5k8yDWfvlSmFr4s6749ilJovkLv7r0BBDk/6LFvPc+88L1YVmK/rCjmvYc/5D7JfRO++KgMPfHYsb6yyBM+uGaCvpMskL4GbkK9LnYFPZeci70mRFC9OL+NPn45Lr6X6Hm+FJd6vcf1WL4Uua48tecnPqoIv74qngK+AtDXvLQ20D5OHrG8jVjKPnvzLT0osNO+ZctLPuB0Pr7E3aG9EXYovtlFHr4J0IE9emHwPEWwN74pFIe9xd03vTrDOD1A6d29u7djvhn+ob7lwYU+29VZPp+Nrr4UqCk+bS8WPQ0Nrr5RqdC+5EGnPYivoz5WWwM+ll7KvWIUtz0UVyu+ud6TPi7FjD6Qxuc7ft5wPcz9Yj5aBpe+O+nPvJFa5zvIHp29OUhyuAM4Rz51dD4+In7Lvr0Ifj5HAn2+mymjvvLzHj780IO+/yQDvv4WJL4Ut80+JrqqvqwViL3xmf08DqUmvSuhvb6x+/e+2z8kPjivOr6i3Hw+0Z3WviKh+T5Uq+c9dJZKvyhCMz22zcO9M+GwvmlApj7DVIa9z2Ayv03Tkj4VbMm96KgMv2WOZT0KlqK9QpyBvn7LNT6/ehG88VeJvi2UNT5kW1Q+iHlqvu47aL4Wt3E8AGtrvmg0ar0AP/c9URQGPo9whb79/lU+eQFivpY/aL6ueVc+q0E2PUt9nb6CCdy73AU1vgQ3U7z5cEY+6l+CPUwp671zul++t0dFveaq770azE07fpkyv+R1zb3T4mI+/A24PNG4or4XLKe+mB+qPW1ckj73A8c91QN4Pmo10z6l10y+yLaevaQBA7747NC+e5kmPrSjcT5Bphq//67CPuajLD7lA6Q723NBPuOD/76rmwG/Y7SLuu//8T18cVy+gIQQvja4lr0ivqE+50A6Pkimvr0rL7a9Y82NvtWMdj7IE6Y9LmCZvnmM5L4UlKi9QIJNvvC9gr7gH9o8tvlZvplpWD258/Y+0Sgwvgn2YT39Wg6+juQ6Pn+fgr1Bbs2+emUKv9avUDxjpxK+DD7GvX5UwT59LCm9zgugPeELx71z7NK+CVuOvvcOVj7pePs9W4vjvmwb4b2S6sy9neoXvtoeCD83UJg92oACP2m+hT2OWCG+56OYPaLUHT7TMX898NMLP4LP4zgjnl++ZByEPpfSOb5A1IS+yVISPvCutD5+l6c+s7p6vl1lDr6iV4++T5sCvqFyMr95N9y+ib5svQf/FT+8aAQ+xsBrvUFyc77qzjq+110Yvv2iEb6GAEK+GakDvuISWT6KgTA+yDyhvqhmw71OHbS+vqhYvpRwDj6ieiS+gUMPvm0T3b3zN0++eZEzPjig/z7RHlo8ZfIAv7v9D76wW5W9D7/HvpY8zjyt5Zs77LSqPru4Kz0l0gO+DQhevq/oSL51yCK+3NExPH+mHr+4KiE9Na1ivu7dvL7Fjrm9nq6oPbDezT2QIv++7i3nveI1v77x4w09PtQWvit7xj3wWEY+tO6ovGzLTr8LDTE9s0IEPxbjBr9mfl4+ipcRvk9Hez7IirG+4ZIDvzr/dTyMG5C+1RwcvimiFD41E6C+/B5EvqfLGz4bWq6+CvwDvwsxNL41Ejw8lnO0vhtAUD3Gki2+JdUIv3wEDr0S14U9ZlS0vqpsBD5cPDi+7/dVv1bu7j1c5M49SVp4vubj675NXFs+X3aLvrLm7LuaHsU9jTmjPss4Y759jgu9qcDxvhB89jsuCo++eJf1Pfoexb05zce+IPSpvdjEUj4gtkE+Xv4Zv2D/Iz3AEsc76nlHvPyhOL4Gl4C8z0DKva5BsD5HaIo+Hrp+vW43Jj5mlCy+wQGMvS0uxbujXGY+liSVPsvxLL/uubc80ymOPKVpoj5tgrw9JZyQPnqr7jx96Iy+1G24vumKlL4ur/G9LHAiPsMdyj2jP+s8KJI5vQB3Gr3rdzc+bn01Po5FLL4zPWS+YHY3Pom/wDxFlJs9kli1vvfNBT5RSfs+9KiBvfDzxD4ib7C9M/IEPKs+k77cIK2+rLm7PSCuiT7AvH2+ttrrPvn0bL7/I9M9eZKCvu4cxD4D4Gc+dD1vvicDPTyUHgY+PGgQvrW33jzFWse+9zFXvsI+i776UzK+zqPkvtRKVD3m7Tg/k6HaPc5G4rw+eba8SI24vIj9EbyA7Hg+VsvIPp8E8L34EdU9KwGzvvkfKr+IM7i+EgvsPL5Knj4ue5a+46mGvQhvcD7I7fO9scpvPsH1Jb4EF0a+oloSvk0RTD50X0U+prvmPQe8CL7J/j0+catmPNwy/b2rM8S+/uTuPP6f370QLko9P2qOvWutDr+1dnc8k7OFPfmKqr5gYo6+wIXuPFEM576JJA6/dPyiPp5OKr5SI+66lhpQvlSPKD6xthc/0xuzvLqACT+9g8C+QpS0Pm6krL0czPK+qNOtvsCWHT2yuoq+h3S4vpGSW73f9RY+yLcvPo64HL4PQ6o93G5DvpW6Wz4nuQG9NzOMPlCVD75wb74+YhMEv49vaT6gfpM+aCfUPCYNyj2uQr092OMyP04MnL3WR/g8HBrmveonEj6ei5u+/X+2PnNZUL6GTpM9KNioPZtH7DnT/sq94zeMPhsSFL7SnuS9ddEPvQJw5r7dI72+6jH/vcLJJ72AcRa+tRWJvv4IGL4c75g+NvPvvhr/ML5Eh869s8Z/PatfQT7ccM08KGJ7PuhNYb6N9nm+Bfn3Pc/Flb4Nspi+c+goPrdM1b5DyI6+em5+vR4Daj4bzB++wziOvv2KubyUlLG+TWJXPSAzmr0bzDO+OhfCvtwLcDvMRse75NMhvtXWKr6J8Vg86jrovmlWRTyx4MG+BkmBve2DTT5nfga+x5QVv5GkrT7jJBu9MwHXvK7oLj/hSqE9onRpvrD/s76JzyY/pH/rvb3xIj6bHks9KUzKPBKYV7+6QOY+yxcQPyHSvD5iWUm+2G/HvvvPLz43AwE+Qk9Qv/Apgb5qbAE+QAIHvixALz5PfIy+mizFPlhOx7usjGi+49grvl0ZrT7LhM4+giJPvt8tnD0Yiym8gYbOPg6Z1r7BqSw+4rYwPfEyh77kUR6+coLdvcl60b4YNji+m5GCPgGhOz6QOYk8i4M/u5xo/7zVJzy9xhXxu3uH9r2NfRE+EfNTvvFpgD4oFI6+QHukvkTUD76QoxG+tSWmPu4uyD6Ubly+caTbvQhz2T3UYKa9WdzGPFP4hb0Ds8Q99t21vr1Vuz4+9ji+4zEtPugTJz3glJK+jPXAvr6hPD2bYps99QaGvnTR3L49v/y99n9oPvJ64D7P5GC+FraLvrIGqr7bW5++MbMpPu4LoD7/eSG+iSUoPby3Cb0mN4A9wYi+PYDURj61j+S95z6CPTyDNr4hCoM84cHsvb8viT4ogLQ87wasvQUMij3VyLc9lqAFv1jJeT4YupA9I4kivKc3jD7reai9sqHOO9aHh75agIk+G8A2v/sCPb7QNom9Q9cPvgkZgb7W350+t43lvKxaET4Cq22+NMGcvghL0b2MyL89l1ymPY8Csj5V+ZQ+E12bvdkLfL4/jJU+JhaXvu4b1L4ht2g91i2IvdVyQb66Yvc9cAVJvvjtQD7YK/++k6OUPoB/Dj4eci6+uDkDve19ED+t8de9pT55vYwCDj4KijC/sG/DPZ0xlj4nB3M9ZpsCv48P8z6n/2I+NJ2wPfTlxTwD8oo+aGZHvlfm9T5dTNa9d4YjPY2sP75XfNw9pMshPWVhCz6hTwM+mhdBPST9YL4Pg1e+2onHPrWT475UPcM+s5nYvR9AsT4Cyhq9oWUbvhjWEj8jJJA9X/w6PNjNVL7DJTu+xsiUvew2Xj5vBzU+GqH2vki7Kr8h19++Zk6CvuMS+rxIvqO+ZCBePp9D7z1H3N++C4RzPptGqz23GMq+KI6CPnPNCL+7krI93nlxvqoCwL7TJIo+/ViUvrouYT38k1y8yMe3vlZz8r3F0wI+nl46vU6RVb5nZYI9DlMnvtDnGL/oVxI/6XV4vMmJGr7rcda+whhxvvY8Cj5hkY++NmWAvqPzcL6JWo8+SB3sPKPDCr72Dh09ejr/PdeiH7vYrwI+cG6rPhcTmT3ZvYG+3czyPUJw6TqKMCi+434BP6ZYdj6ZnCk9/2e6vvj/lj5Clh++habPPaUOm7404XY+CoVdPr8qX772l7W+W3QFvmAVDT5FuYI+RyvdvWwm973+Oqi9UtUZP3zAI72FNMe+CvQMPejAGL6Kvay9mfBmPjsHyr0IdyA9OEb0PvxXnL6NV3I+jwaYPV38s77ApiC+oevhvmLjDD6ckJy+lKBtvgvWbb4mJ6O+oyRSPnt6ur1z5VW9klzYPBCIi77pC5Y94uUTPfcJLL62kt++k1t6PM7KWD7RY+E9AFA8vldKor5glk0+EmK9PJvp/L5Lzca9hz1fvjlPzj1BUDy92ESHPrIsoT0rLy+/zQMOPnshsj1Hqy0+EljJvmrRAL4E4cK9S8m7vnHVkb66hKC+CSmtvuScm77n1BS9BbZhPoeVZT6MLZm8iB3GPQAt5L00LgC9jGHYPaurYD6uSIC9dc59PeSEQj4IEho+qFjSvnuo5L2n+wU+tteGPps6Qr5jtJY+TqqjvTX32j3CBBU/fZuDvcwVvL78n6U+mfbZPfkYND05Zpa+OzxHvvEwrL1g1Ma9F8WTPWRhlb4G8ts91hzOPViKLT8dvFu+WO20PQ0RKD5oJ/q9CfHvvR4Z1L0sZPo9TYQhvBTdID2p5vg9x+S7Pj4ZjL2J3ga+cl2SvuPUCb2a1gG+4+UZPk8d+jyi0Zi+xQT8PQOySb7BVRe9qrNAvnGmyT7/ux29AOmWPRbNGj7MLgU+ib7hPnkRjD4mBJS8UC8dPWnnXb4ebY29UJMdPl7GVTxlfMG+KL2UPh3kMT0FB26+iuVRPRg5+T3rUem9fWQZPp229L7MLRA89svCvicpXj5+1aA96BofPghx3zuB/2U+v92Svk53z7uYs049WQItvTuyyj0A0iw9xpgkv3bjhL73eBQ/If8xPow8E7610dk9mG/APr5KC7sjeQ69YMMEvr66Lr7JDAk+i5jiPU6zPr4f2jc8JoAMPtYAob26Z7c+yg/fvSaIqT7haLc+sGtXvlniYL6hQtu+W3M8PkpDTj5HH+K9mWOVvZ7QOj50LOY9s3CVPBgi4L7y/qU8HCKsPomCOT4fLsE8FRrZvujvy73uAC0+3zrpvn+nWb7SsDu+GHn9vSzm0L2s/NQ9R2KfPLxW/btFWRc+n14/PsFLpj29Jxi+gI2nvYwcJD4e7Se/ZXPHPLXTHL4cpqC+V41ivuLuaL2c7+G8PJEBP9ZUkr4TSBq+kIYUPk6ssb5FCtS+6XF0vo2lcj65zBO+XtsEPf7Ktb1EHfo9fq7Tvq+KVT6RQai+fdcJPohuTb1lCRa+xxUoPri5vrwEZLq+Ewvdvd9Y2L2hQrO9UiHsPZ8ymj2djak++e7nPfqAwT5deRO+5VsuPo27RL42xjW+TzIOvmv+kD3wRZQ+kJPCO0GzEr43pV6+ZPg+vnb2ZD3tX36+NB9ivtIeND7uz6U+OurVvvvxAj4ztMk+6ukrPsUYJT7GG5I+m/jHvu9Ytb6FcNo9uk4PPbwaAz5e6oy8mKWju77HQz6fEmE9gBGjPfRXFL/d37K9T0MUvgITM7zSRXI+26dzvp6S772WV4Q8Nx51PpHVcz6og+87g0MlPVxLoD6S0w28l9yTvtoy4L6plqM9dpzAvmWrGT7+exc+C7/Quov30j1wBoi91f0NPvxB5T34+Ig+3975vgQlMb+kx0e+pUrnPS7nPL5Zeq48zyJQPhALlT65hd49w/p4PvaJkr7SlH29EN8kvs96wzveZE0+1qJFPploFT1MS4G+wRj3vEzCcj4NWUY+72uJPgcxgj5PdFW+CKpRvZdlDD/U9Q+9afl/vXNLlj0zjw2/Fs2FPqInST5hSZ89YmmuPqNHpb3nC569jO0QPWVt2zxHCcy9umCkPcrrOL6N+i6+mN9ZPZ/dDT5y0Im+6WdHvpkbob7AM0E+EthaPop9fL6VbQG+p/kOPv8AGz2sQ6u7H86ivFKiVr5gjQw9g851vQm9CT3Yw/I+uV25O03IpL4KxSs+3cmyvms5Zj6O518+VaJ6PlqEET6Cm609n9ymPsggiT1lbqq+s3vYPITjVr22Q1U8ESELvhyaXD3e6mu9G07cvTgeJT7m9dq9zRX6Pt+b371jOwu/B2MsvpcrFzy1ywO+KcrhPJaamT31sqU+RXqgPmTloj791qO9tCqyvICOyL5iT4i+P9mpPb9llT5jiZg+pJdsPo1s7TzmWeW9p1STPsZZMz1riG4+gtYdvjODWb5MLXM+LrrDPikrsjwg1eO9AoYVPQUj8rs57og+AT05viCDLz66NY49CGOwvA1P1T3IVqC8wbSbvmI+zL2XHuc88dBLPQxXxL1N/vE98eL8vcQTsD09MjS+opXmPnbSPr7HdlK+o2Yfvub3XT4E/hG+kjioPtm15z1SfQ2+VNKyvrpqND6eylY+VM2YPnjJ2D030m28YyRgvsoFwb7Jl1W+EhoIv97T2r34+jA+XmvSvtGXmb3alY89lS6pvVFQtr73W/Y93EA+PErgRD2PCJM9kN6Qvh91a77KtPS+89wSvwgBm7yjDYO9OQCmveNPzj2XmNS9tBYVPvnBCr6yaEQ+n3A8vUluWL4Su14+XmKwvowZGr4PCDu+/vidvozjDb6Dphw+YQF4voWuyb1cvtQ9mx+6PgLdhD6mSWS+9GU+vCO0g77yDFe9anezvmkSCD6009o+dfRAPg4HSD4GU9m9fg6ZvuwIzb7E47y8UH4vvx5OcT2AlAs7klRgvq7ihbwDwYo+B/Zdvtoei7z4G2Y+kA0gvkjiHj4LT6e9/hZMPkykXj51YoI+39KdvgR3RD42hbk+Meq9vnMi/r1pU/c9P4X0vRuwLr8IMtM9TXIEviGPbb5k+o8+8Z8LPr9osT6rKJ+9QFk3vecHJr4WNRW+vuWcPtO8oT3ZneK8MzcIvmsnoD1TGOO7FYC6vntNoT17gta+lDK7vW+sfz6UZH49SgBrvsKESL7LjzY+gHCVvZtzqz5eGX28fE/YveCBrry+eVk+DZNdPdhoJz5unFK9GK3YPub5jL1/gHM+fMYKvoGva77Lgao9WZ3svc9SM76hSQk+6OSoPsHACz761vQ9AyMKPjr+8j2LnCe9tPtnvu0D+jy6Oqg+H0EQvPBiVb0rxAy+cS6cPtoiFb5v1JI+AxIYP/g9vr0lxPM9TgCDPNZjL7/e/5++TcooP5NQMj7Wv749vnSAPiWTH75Vw5U9bMvKPUvN+77p/zO9mvsLvsAPpT7HE8A9sGnOvhq/u71PWY++zBN6vv5sHr5ypK+9nCeRPA7dOT1VZYW+gQeXPb+7ILwFHzO+5FHPPaeegD2ByqU+ekQIPlF8+b4ll8K9hGdPPnEb0r13DeS9i9cDvwfsKr31LFA+fQsSPlYTBT3Ckx67OWHVPXnYF74edGq+ja2DvYqc+j1lN1y9ks3Dvk7jSL48uIq9tyvfvhd3272n/Uc90cEZPpQBLD4lkri9akGBveVyQj6mReg+YtCaPR5IED7XfNS+jDNwPWMLD7+00bm+oJ9mPpSVRT6qKTC+VGoFPuLy5b4YJVG+6LKQvi1JA79qlwy+SJKlvveXjT55vem94fDrvTgWpb6ARE2+ZLvKveklKb2VkM+94boOPg3IRj7mAeo+YOEwvkLc2b1hJB4/zVKaPs5LaL7OwfQ73U6PPu09PT6DfUW+zisFPmJWL70Q3lG+T+OjvOcGgz6mj3u9BEkTvqLgTDxnocY9i1hXvnlF7b6r9xE+RU+1vuM43b2dnso9F4JrvUbs7T7m3ye+/73yvdLoBT3ktZS+uo2svtA5hD6EMWu+HIjXvU+QDr+K7l29qRSVvlGxwD6bJr2+F6QDvvjY0L7VM2e9qVWovl0wC783vgc/k3fcPWjAYj72xjo+P+uyPPK8xj3uGR2+/CJfvjDCy777gaI+5OIkvYxKHr473w08IAydPvbnZL7K6Kq+FQtRvvtTqD7p9lm9beBaPTFi+71Hm9c8ClMbvzQujz5cUkc+J6m4vnD7Rj6mPSq+ePhUPgzpqb6ryFs+pY2iPqijkDv2Hzy8ITAJPqy5+r2npVU+jLYHvxqdSb6luqo+GUOQvme7rb7q4SA9cvrbvi+Ss77764y9iTrLvoFB875cm4i9u7bqvjr+vb15RKg+8PBYPbE6dz7wXJ8+GpAlPh5YCb+B0JA+Xnd6PstnJL7b62g+0MxcPYbwcT6Yfkq/F+sbPg5otj5EGto9Oy+lPa9VKD2aNRU+Q9qLvsbeaj5JW8s+LR0OPvEXoT5jAZM+zCLzPdS4xj7Zk4I9E6mTvvY2hL0TrmS9DWrcPb92rj35V7++a3GIPZNPar6SlLa+Rr73Pe5coz6pzQK+UI/8PrecWD7pBhi97VDkvn4K/z5PMLo9tODsvu2rBT10tx0+H+RTvjmzwzy6LX28LJwIPhRRFL/e+0k+a7YjvqZ6D764DaE+JHjavPuNOr5qljE7E+efvl1zDr8uwJA+ATYIPkFxoz7VR7y9fb2xPlnCA7/i70I+uZQIPuUoGz3OSeO8RO95PTFdqD5ijXk9OCv2vqQUuL4fcTc+TUyCvgX06j2AIbe9ChQLvvb7CL+KjiG+jpg9vtGAnj6du6++oNwOvlJ1YL4xYwa/mN0FvlLhlT4vGuE9gtNJvgpNg754jZM8kl60vlBukrz3s2W+zF9svAbJz70Qzt28P+5evbyueb0NHh++QHsSviLudD7VWAe9UAAjvpsuI74bCBO//uLqvWFRqj4VTiE+Ea2IvWNKnr5E9+y9faH+vjxjlb6KOZy+XhtVvnAlyLxJGlK6M72aPaZmGz6Wk5497wcwPjiVfLqTqPE96FUnvLisxT5wwC2+KQIJP519PL5T4rS9mbtZPWeXBj4CVtu++tGUuinO6T1h4AO/fPUcPqw+3b1EciK9yAdevjdtpr2Uiqg9jqeEPketaL6vmhO+SfijvrCjJb7T3dQ+bMQSvWfxZz4Vbwi/M0NNvq68Kb4hCgC/zIoGPrsgC77IBZc+PepzPnczIT5AQzq8vme5PSPQEL5Mv78+d42UvtT/rzuukwu/jFxTPsFalL6/kdc8M/WwvooxhT36+9A9lUBLvc4zFj4hi548h2mcPaxNJz6g0L69h/j2vQkp8r4vw/C9XdBEPZt8N77mTN09yC3Ivt/5bLuTWXa+ZdEKP54/kDyhoJw9V74Jvpcr+D3th4m9nKmTvmEOOL3p5Ms++plWvr0D5DzQe9M+hjnkvadEkz6XAY09E7vPPbMYpj4g26O+t/6BPdIfFr2jEZi99FfKPq59pr4pYwC/CeG4PplXOT7h1Ao+BKZbvuW//r3QniY+PamlPKpilj5qpEa9WKwoPj2b7z12xkg997c5vGZUvz2fR6u9u4IWPqn8FT4s9Fi+aY2dvRBKsD6tqI490pZ3PVP1yb0gesA+NR48PnuPsz4hee+9GjGgvpeiNr7AGUM+GhikviJmXb4lA8c+TFqYPnBfaT69P4G+f3DEPrvqaL0lieY9QTGpvaePuT31zmW+7XScvWhtuD5JijW+D3AMvOvy/T7EUqy+qfJFPpaNDz4bJoi+93hCvvzfVD7Urk69bfW9vaIoGb5fKru+0H3MPpnKAD6r73Q7OCASPesIjj5iunk+nRC5PtlGVr6zuwG+mTK0uzKSZLtHLMW+VRWdPrPvEr7TLx++bNiOPq2tmD2AXg4+hf5AvvarAL3vKA87sQytPtdSUr7mAu08v/aQviUCtD5j5oE8aJuBPtm9db7r8Rs/lpL9Pe/m6L1c8tm+9MeQvJYruD5r84c+rFkjvTNe4T0Uh50+gWLYPnXw3T368IS+6BDgPopBzr1k9ay+O+2fPjLD+rtDrCU9xuBoPBvK27yvKE69MXCYvO0KGD0Ko9q9h+KjvdDYjrvFmQE7ysSwvfTuLb5Rrxy+mMllvbCEjb0jq6m9HTmMvZHY1D2cXaA9C4+LvQuRizyok+k8YN+SvHKlo71xbec8AGW4vBei77sd3QQ74NarvTUuNL5+l329PRliPf0kszzvOUM9FqCmPS5ENT6/2pU9+OC4vk9Rnz7Ehco+lsjFvpP0sz00SdU9SyznvlleqL0aCSO8BhElPgZakb6kEZ09CcEEP6w+7L5pL6c9Erl5vU01ibq5vNS9P36ovj/poz4rx40+6uqBPG5bgrzs1IY+w7gyvtUWfL25Q22+bL4LPfscOT0thdQ9+SD1vgfaPD1jrYM+9IqhPqbnjT0J6wc/iS/HvVyDJD2JVZq+HbRUPVdJvT3niWk+dGGbPraeh76SqLI+zD0iPJ0wij4FFO09lTDxPSjYJr3qq6U9qKGWvbiGrb5YZIE+ckXrvnab1j37/zK7lr9XPvH/Hz5oUbu+ceE5viH1mz44d20+kTEMPiBIlr0gHre+lSByPShyMT0ljPC9ZdkRPqvFq74zrqE+mOIfvtOW3zygbr4+2AvAPSSA4T16HLW87GBbPnnLGTwitgi+MBoyPtrBrD35oII+6VZqvlKSMz0zrtC+AECHvgv5lTwTf4K+pMhvvp200j1n2KW+55WhPQ99Uz6lf8i+Y5r0PLzDfj6QJci8QJQQPOozjTu3dha/w1oBvttkQz4jvxg+kqiFPuUtYj7OJ6e9Bj2vPkSYnT18rNi7kt7HPtS+sb7vhc29t99NvnB89j3HRhC/0u6OvXwRRL4uzoc+OQuOvvrNxj1DTmq+aIRBPn+DeT3z63o8HnuNu8Jkyr0=";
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
const vnPairDmgSum = new Float32Array(16), vnPairKillRolls = new Uint8Array(16);
const vnOutDmgSum = new Float32Array(4), vnOutKillRolls = new Uint8Array(4);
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

  let totalResAll = 0, minCenterDist = 99;
  for (let s = 0; s < aliveCount; s++) {
    const p = sim.players[outSlots[s]];
    const cell = p.pos[1] * C + p.pos[0];
    vnCells[s] = cell; vnHearts[s] = p.heart;
    const dc = manhattan(p.pos, center);
    vnDistCenter[s] = dc;
    if (dc < minCenterDist) minCenterDist = dc;
    totalResAll += p.res.squirrel + p.res.wood + p.res.iron + p.res.powder + p.res.crystal;
    let shoeCnt = 0, ropeCnt = 0;
    for (let i = 0; i < p.tools.length; i++) { if (p.tools[i] === '靴') shoeCnt++; else if (p.tools[i] === 'ロープ') ropeCnt++; }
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

  const crownRem = (5 - (sim.round % 5)) % 5;
  outFeats[0] = aliveCount === 2 ? 1.0 : 0.0;
  outFeats[1] = aliveCount === 3 ? 1.0 : 0.0;
  outFeats[2] = aliveCount === 4 ? 1.0 : 0.0;
  outFeats[3] = Math.min(sim.round, 60) / 60.0;
  outFeats[4] = crownRem === 0 ? 1.0 : 0.0;
  outFeats[5] = crownRem / 4.0;
  outFeats[6] = Math.min(totalResAll, 40) / 40.0;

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

function searchDuelExpectimax(rootSim, playerIndex, candidates, budgetMs, duelPersona) {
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
    const total = expVal + S.duelPrior * (cand.score - topScore) + personaSearchAdjust(cand, duelPersona);
    if (total > bestVal) { bestVal = total; best = cand; bestWinPct = Math.max(0, Math.min(100, expVal)); }
  }
  return { best, winPct: bestWinPct, mode: 'VN-Expectimax' };
}

function searchMultiplayerRollout(rootSim, playerIndex, candidates, budgetMs, rolloutPersona) {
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
  for (let ci = 0; ci < K; ci++) priors[ci] = S.heuristicPrior * (candidates[ci].score - topScore) + personaSearchAdjust(candidates[ci], rolloutPersona);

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
  const persona = (player && player.storyPersona) || null;
  const playerIndex = state.players.indexOf(player);
  let ctx, ranked;
  activePersona = persona;
  try {
    ctx = buildTurnContext(playerIndex);
    const readyCraftVal = greedyCraftFrom(player.res, player.weapons, player.tools, null).netScore;
    ranked = enumerateStops(player, roll).map(n => evaluatePlan(player, n, ctx, readyCraftVal)).sort((a, b) => b.score - a.score);
  } finally { activePersona = null; }
  if (!ranked.length) return null;

  const topK = ctx.aliveCount === 2 ? S.duelTopK : S.rolloutTopK;
  const candidates = ranked.slice(0, topK);
  let chosen = candidates[0], searchMeta = '';

  if (candidates.length > 1) {
    const rootSim = cloneSimState(state);
    // 高速観戦モードでも演出ウェイトのみ短縮し、探索品質（UCB集中・Expectimax）は維持する
    const budget = S.timeBudgetMs;
    const res = ctx.aliveCount === 2
      ? searchDuelExpectimax(rootSim, playerIndex, candidates, budget, persona)
      : searchMultiplayerRollout(rootSim, playerIndex, candidates, budget, persona);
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

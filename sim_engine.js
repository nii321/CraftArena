/* 素材サバイバル ヘッドレス高速シミュレータ (Node.js) */
'use strict';

const C = 13;
const CELL_COUNT = C * C;
const LETTERS = 'ABCDEFGHIJKLM'.split('');
const R = ['squirrel', 'wood', 'iron', 'powder', 'crystal'];
const CENTER = [6, 6];

const SPECIAL = {
  'A1':'water','E1':'forest','G1':'start0','J1':'forest','L1':'mountain','M1':'forest',
  'B2':'water','M2':'mountain','C3':'water','G3':'village','D4':'water','E4':'mountain',
  'J4':'mountain','M4':'forest','A5':'forest','D5':'mountain','E5':'water','F6':'water',
  'H6':'mountain','A7':'start3','C7':'village','G7':'crown','K7':'village','M7':'start1',
  'F8':'mountain','H8':'water','I9':'water','J9':'mountain','M9':'forest','A10':'forest',
  'D10':'mountain','I10':'mountain','J10':'water','G11':'village','K11':'water',
  'A12':'mountain','L12':'water','A13':'forest','B13':'mountain','D13':'forest',
  'G13':'start2','I13':'forest','M13':'water'
};

const MOUNTAIN_KINDS = {
  'L1':'powder','M2':'powder','A12':'powder','B13':'powder',
  'H6':'crystal','F8':'crystal'
};

const STARTS = [[6, 0], [12, 6], [6, 12], [0, 6]];

const RECIPES = {
  '棍棒':   { kind:'weapon', cost:{ wood:1 }, dmg:1, range:'line1' },
  '弓矢':   { kind:'weapon', cost:{ wood:1, squirrel:1 }, dmg:1, range:'line3' },
  'ハンマー': { kind:'weapon', cost:{ iron:2 }, dmg:1, range:'line1', knock:true },
  '剣':     { kind:'weapon', cost:{ iron:1, wood:1, squirrel:1 }, dmg:2, range:'same' },
  '爆弾':   { kind:'weapon', cost:{ powder:2, wood:1 }, dmg:1, range:'bomb' },
  '魔法の杖': { kind:'weapon', cost:{ crystal:2, iron:1 }, dmg:2, range:'line4' },
  '銃砲':   { kind:'weapon', cost:{ crystal:1, powder:1, iron:1 }, dmg:2, range:'diag' },
  'ロープ': { kind:'tool',   cost:{ squirrel:1 } },
  '靴':     { kind:'tool',   cost:{ squirrel:2 } }
};

const CARDINAL_DIRS = [
  { n:'上', dx:0, dy:-1 },
  { n:'右', dx:1, dy:0 },
  { n:'下', dx:0, dy:1 },
  { n:'左', dx:-1, dy:0 }
];

function key(x, y) { return LETTERS[x] + (y + 1); }

function typeAt(x, y) {
  const t = SPECIAL[key(x, y)] || 'normal';
  return t.startsWith('start') ? 'normal' : t;
}

function mountainResource(x, y) {
  return MOUNTAIN_KINDS[key(x, y)] || 'iron';
}

function isEdgeStop(x, y) {
  return (x === 0 && y === 12) || (x === 12 && y === 0);
}

function same(a, b) { return a[0] === b[0] && a[1] === b[1]; }
function manhattan(a, b) { return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]); }

// 盤面キャッシュ（高速化）
const CELL_TYPES = Array.from({ length: C }, (_, y) =>
  Array.from({ length: C }, (_, x) => typeAt(x, y))
);
const IS_VILLAGE = new Uint8Array(CELL_COUNT);
const IS_EDGE_STOP = new Uint8Array(CELL_COUNT);
const VILLAGES = [];
const EDGE_STOPS = [];
const ADJ_NORMAL = Array.from({ length: CELL_COUNT }, () => []);
const ADJ_ROPE = Array.from({ length: CELL_COUNT }, () => []);

function cellType(x, y) { return CELL_TYPES[y][x]; }

for (let y = 0; y < C; y++) {
  for (let x = 0; x < C; x++) {
    const idx = y * C + x;
    const t = CELL_TYPES[y][x];
    if (t === 'village') {
      IS_VILLAGE[idx] = 1;
      VILLAGES.push(idx);
    }
    if (isEdgeStop(x, y)) {
      IS_EDGE_STOP[idx] = 1;
      EDGE_STOPS.push(idx);
    }
    if (t === 'water') continue;
    for (let di = 0; di < CARDINAL_DIRS.length; di++) {
      const d = CARDINAL_DIRS[di];
      const nx = x + d.dx;
      const ny = y + d.dy;
      if (nx < 0 || nx >= C || ny < 0 || ny >= C) continue;
      const nt = CELL_TYPES[ny][nx];
      if (nt === 'water') {
        // ロープ: 隣接する川マスを直線で飛び越えて対岸のマスへ移動
        const tx = x + d.dx * 2;
        const ty = y + d.dy * 2;
        if (tx >= 0 && tx < C && ty >= 0 && ty < C && CELL_TYPES[ty][tx] !== 'water') {
          const cost = CELL_TYPES[ty][tx] === 'mountain' ? 2 : 1;
          ADJ_ROPE[idx].push({ to: ty * C + tx, x: tx, y: ty, cost, over: [nx, ny], dir: d });
        }
      } else {
        const cost = nt === 'mountain' ? 2 : 1;
        ADJ_NORMAL[idx].push({ to: ny * C + nx, x: nx, y: ny, cost });
      }
    }
  }
}

function getRopeTargets(pos) {
  return ADJ_ROPE[pos[1] * C + pos[0]];
}

function neighbors([x, y]) {
  const res = [];
  if (x + 1 < C) res.push([x + 1, y]);
  if (x - 1 >= 0) res.push([x - 1, y]);
  if (y + 1 < C) res.push([x, y + 1]);
  if (y - 1 >= 0) res.push([x, y - 1]);
  return res;
}

// 残り移動力ベースの厳密な状態DP（M → 0 の降順DAG探索）
// すべての移動コストが正（1または2）のため、mの降順に展開すれば
// 各 (m, cell) の最小ロープ数・最小手数が確定してから遷移できる。
const MAX_DP_MOVE = 15;
const DP_SLOTS = (MAX_DP_MOVE + 1) * CELL_COUNT;
const dpVisited = new Int32Array(DP_SLOTS);
const dpBestR = new Uint8Array(DP_SLOTS);
const dpBestSteps = new Uint8Array(DP_SLOTS);
const dpParentM = new Int8Array(DP_SLOTS);
const dpParentCell = new Int16Array(DP_SLOTS);
const dpParentRope = new Uint8Array(DP_SLOTS);
const dpBuckets = Array.from({ length: MAX_DP_MOVE + 1 }, () => new Uint8Array(CELL_COUNT));
const dpBucketLen = new Int16Array(MAX_DP_MOVE + 1);
let dpStamp = 0;

// 候補重複排除用（同一マスへのパレート最適解のみ保持）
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
  if (++dpStamp >= 0x7ffffff0) {
    dpVisited.fill(0);
    dpStamp = 1;
  }
  const stamp = dpStamp;
  for (let m = 0; m <= movement; m++) dpBucketLen[m] = 0;

  const s0 = movement * CELL_COUNT + startIdx;
  dpVisited[s0] = stamp;
  dpBestR[s0] = 0;
  dpBestSteps[s0] = 0;
  dpParentM[s0] = -1;
  dpParentCell[s0] = -1;
  dpParentRope[s0] = 0;
  dpBuckets[movement][dpBucketLen[movement]++] = startIdx;

  for (let m = movement; m >= 1; m--) {
    const list = dpBuckets[m];
    const len = dpBucketLen[m];
    const base = m * CELL_COUNT;
    for (let i = 0; i < len; i++) {
      const cell = list[i];
      if (m === 1 && IS_EDGE_STOP[cell]) continue; // A13/M1で残り移動力1は強制停止
      const sid = base + cell;
      const curR = dpBestR[sid];
      const nextSteps = dpBestSteps[sid] + 1;

      const adj = ADJ_NORMAL[cell];
      for (let j = 0; j < adj.length; j++) {
        const edge = adj[j];
        const nm = m - edge.cost;
        if (nm < 0) continue;
        const nsid = nm * CELL_COUNT + edge.to;
        if (dpVisited[nsid] !== stamp) {
          dpVisited[nsid] = stamp;
          dpBestR[nsid] = curR;
          dpBestSteps[nsid] = nextSteps;
          dpParentM[nsid] = m;
          dpParentCell[nsid] = cell;
          dpParentRope[nsid] = 0;
          dpBuckets[nm][dpBucketLen[nm]++] = edge.to;
        } else if (curR < dpBestR[nsid] || (curR === dpBestR[nsid] && nextSteps < dpBestSteps[nsid])) {
          dpBestR[nsid] = curR;
          dpBestSteps[nsid] = nextSteps;
          dpParentM[nsid] = m;
          dpParentCell[nsid] = cell;
          dpParentRope[nsid] = 0;
        }
      }

      if (curR < maxRopes) {
        const radj = ADJ_ROPE[cell];
        const nr = curR + 1;
        for (let j = 0; j < radj.length; j++) {
          const edge = radj[j];
          const nm = m - edge.cost;
          if (nm < 0) continue;
          const nsid = nm * CELL_COUNT + edge.to;
          if (dpVisited[nsid] !== stamp) {
            dpVisited[nsid] = stamp;
            dpBestR[nsid] = nr;
            dpBestSteps[nsid] = nextSteps;
            dpParentM[nsid] = m;
            dpParentCell[nsid] = cell;
            dpParentRope[nsid] = 1;
            dpBuckets[nm][dpBucketLen[nm]++] = edge.to;
          } else if (nr < dpBestR[nsid] || (nr === dpBestR[nsid] && nextSteps < dpBestSteps[nsid])) {
            dpBestR[nsid] = nr;
            dpBestSteps[nsid] = nextSteps;
            dpParentM[nsid] = m;
            dpParentCell[nsid] = cell;
            dpParentRope[nsid] = 1;
          }
        }
      }
    }
  }
  return stamp;
}

function recordStopCandidate(cell, m, r, steps, curStopStamp, touchedRef) {
  if (stopBestStamp[cell] !== curStopStamp) {
    stopBestStamp[cell] = curStopStamp;
    stopBestR[cell] = r;
    stopBestM[cell] = m;
    stopBestSteps[cell] = steps;
    stopTouched[touchedRef.count++] = cell;
  } else if (r < stopBestR[cell] || (r === stopBestR[cell] && steps < stopBestSteps[cell])) {
    stopBestR[cell] = r;
    stopBestM[cell] = m;
    stopBestSteps[cell] = steps;
  }
}

function enumerateStops(player, roll) {
  const startIdx = player.pos[1] * C + player.pos[0];
  let shoeCount = 0;
  let ropeCount = 0;
  for (let i = 0; i < player.tools.length; i++) {
    if (player.tools[i] === '靴') shoeCount++;
    else if (player.tools[i] === 'ロープ') ropeCount++;
  }

  if (++paretoCurStamp >= 0x7ffffff0) {
    paretoStamp.fill(0);
    paretoCurStamp = 1;
  }
  const pStamp = paretoCurStamp;
  const results = [];

  const maxShoeUses = shoeCount > 0 ? 1 : 0; // 靴は1ターンに1回のみ使用可能
  for (let shoeUses = 0; shoeUses <= maxShoeUses; shoeUses++) {
    const movement = roll + shoeUses * 3;
    const stamp = runMoveDP(startIdx, movement, ropeCount);

    if (++stopStamp >= 0x7ffffff0) {
      stopBestStamp.fill(0);
      stopStamp = 1;
    }
    const sStamp = stopStamp;
    const touched = { count: 0 };

    // 1. 残り移動力 0 で停止可能なマス
    const b0 = dpBuckets[0];
    const b0Len = dpBucketLen[0];
    for (let i = 0; i < b0Len; i++) {
      const cell = b0[i];
      recordStopCandidate(cell, 0, dpBestR[cell], dpBestSteps[cell], sStamp, touched);
    }

    // 2. 村（1歩以上移動していれば残り移動力 > 0 でも途中停止可能）
    for (let vi = 0; vi < VILLAGES.length; vi++) {
      const vCell = VILLAGES[vi];
      for (let m = movement - 1; m >= 1; m--) {
        const sid = m * CELL_COUNT + vCell;
        if (dpVisited[sid] === stamp) {
          recordStopCandidate(vCell, m, dpBestR[sid], dpBestSteps[sid], sStamp, touched);
        }
      }
    }

    // 3. 盤端停止マス（A13・M1で残り移動力 1）
    if (movement >= 1) {
      for (let ei = 0; ei < EDGE_STOPS.length; ei++) {
        const eCell = EDGE_STOPS[ei];
        const sid = CELL_COUNT + eCell; // m === 1
        if (dpVisited[sid] === stamp) {
          recordStopCandidate(eCell, 1, dpBestR[sid], dpBestSteps[sid], sStamp, touched);
        }
      }
    }

    // パレート最適解のみ出力（より少ない靴使用回数で同数以下のロープで到達済みならスキップ）
    for (let i = 0; i < touched.count; i++) {
      const cell = stopTouched[i];
      const r = stopBestR[cell];
      if (paretoStamp[cell] === pStamp && paretoMinR[cell] <= r) continue;
      paretoStamp[cell] = pStamp;
      paretoMinR[cell] = r;
      results.push({
        x: cell % C,
        y: (cell / C) | 0,
        m: stopBestM[cell],
        shoe: shoeUses > 0,
        shoeUses,
        rope: r > 0,
        ropeUses: r,
        estimatedDistance: stopBestSteps[cell]
      });
    }
  }

  return results;
}

function findExactPath(start, candidate, movement) {
  const startIdx = start[1] * C + start[0];
  const targetCell = candidate.y * C + candidate.x;
  const maxRopes = candidate.ropeUses !== undefined ? candidate.ropeUses : (candidate.rope ? 1 : 0);
  const stamp = runMoveDP(startIdx, movement, maxRopes);

  let bestM = -1;
  let bestR = 255;
  let bestSteps = 255;

  const tryStopM = (m) => {
    const sid = m * CELL_COUNT + targetCell;
    if (dpVisited[sid] !== stamp) return;
    const r = dpBestR[sid];
    const st = dpBestSteps[sid];
    if (r < bestR || (r === bestR && st < bestSteps)) {
      bestM = m;
      bestR = r;
      bestSteps = st;
    }
  };

  tryStopM(0);
  if (IS_VILLAGE[targetCell]) {
    for (let m = movement - 1; m >= 1; m--) tryStopM(m);
  }
  if (IS_EDGE_STOP[targetCell] && movement >= 1) {
    tryStopM(1);
  }
  if (bestM < 0) return null;

  const path = [];
  let curM = bestM;
  let curCell = targetCell;
  while (!(curM === movement && curCell === startIdx)) {
    const sid = curM * CELL_COUNT + curCell;
    path.push({
      x: curCell % C,
      y: (curCell / C) | 0,
      rope: dpParentRope[sid] === 1
    });
    const pm = dpParentM[sid];
    const pc = dpParentCell[sid];
    curM = pm;
    curCell = pc;
  }
  path.reverse();
  return path;
}

function canHitAt(pos, targetPos, w) {
  const r = RECIPES[w];
  if (!r) return false;
  const dx = targetPos[0] - pos[0];
  const dy = targetPos[1] - pos[1];
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (r.range.startsWith('line')) {
    const lim = +r.range.replace('line', '');
    return (dx === 0 || dy === 0) && ax + ay <= lim;
  }
  if (r.range === 'same') return ax === 0 && ay === 0;
  if (r.range === 'diag') return ax === ay;
  if (r.range === 'bomb') {
    for (let i = 0; i < CARDINAL_DIRS.length; i++) {
      const d = CARDINAL_DIRS[i];
      const cx = pos[0] + d.dx * 3;
      const cy = pos[1] + d.dy * 3;
      if (cx >= 0 && cx <= 12 && cy >= 0 && cy <= 12 && Math.abs(targetPos[0] - cx) + Math.abs(targetPos[1] - cy) <= 1) {
        return true;
      }
    }
  }
  return false;
}

function addRes(p, k, n) {
  p.res[k] = Math.min(8, p.res[k] + n);
}

function trimResources(p) {
  for (let i = 0; i < R.length; i++) {
    const k = R[i];
    if (p.res[k] > 8) p.res[k] = 8;
  }
}

function createInitialState() {
  return {
    players: [0, 1, 2, 3].map(i => ({
      index: i,
      pos: [STARTS[i][0], STARTS[i][1]],
      heart: 3,
      res: { squirrel: 0, wood: 0, iron: 0, powder: 0, crystal: 0 },
      weapons: ['棍棒'],
      tools: ['靴'],
      alive: true
    })),
    current: 0,
    round: 1,
    winner: null
  };
}

function trimInventoryWithPolicy(state, player, policy, protectedWeaponName = null) {
  while (player.weapons.length > 3) {
    let idx = -1;
    if (policy && typeof policy.chooseDiscard === 'function') {
      idx = policy.chooseDiscard(state, player.index, 'weapon', protectedWeaponName);
    }
    if (idx < 0 || idx >= player.weapons.length) idx = player.weapons.length - 1;
    player.weapons.splice(idx, 1);
  }
  while (player.tools.length > 2) {
    let idx = -1;
    if (policy && typeof policy.chooseDiscard === 'function') {
      idx = policy.chooseDiscard(state, player.index, 'tool', null);
    }
    if (idx < 0 || idx >= player.tools.length) idx = player.tools.length - 1;
    player.tools.splice(idx, 1);
  }
}

function applyDamage(state, targetIdx, dmg, attacker, stats, policies) {
  const q = state.players[targetIdx];
  if (!q.alive) return;
  q.heart -= dmg;
  if (q.heart <= 0) {
    q.heart = 0;
    q.alive = false;
    stats.survivalRounds[targetIdx] = state.round;
    stats.eliminations[attacker.index]++;
    for (let i = 0; i < R.length; i++) {
      const k = R[i];
      attacker.res[k] += q.res[k];
      q.res[k] = 0;
    }
    attacker.weapons.push(...q.weapons);
    attacker.tools.push(...q.tools);
    q.weapons = [];
    q.tools = [];
    trimInventoryWithPolicy(state, attacker, policies ? policies[attacker.index] : null, null);
    trimResources(attacker);
  }
}

function hammerKnockDest(startPos, sx, sy) {
  let x = startPos[0];
  let y = startPos[1];
  if (sx === 0 && sy === 0) return [x, y];
  while (true) {
    const nx = x + sx;
    const ny = y + sy;
    if (nx < 0 || nx >= C || ny < 0 || ny >= C) break;
    if (CELL_TYPES[ny][nx] === 'water') break;
    x = nx;
    y = ny;
  }
  return [x, y];
}

function smartHammerDir(state, target) {
  let best = CARDINAL_DIRS[0], bestScore = -1e9;
  for (let i = 0; i < CARDINAL_DIRS.length; i++) {
    const d = CARDINAL_DIRS[i];
    const [x, y] = hammerKnockDest(target.pos, d.dx, d.dy);
    let nearest = 99;
    for (let j = 0; j < 4; j++) {
      const p = state.players[j];
      if (p.alive && p !== target) {
        const md = Math.abs(p.pos[0] - x) + Math.abs(p.pos[1] - y);
        if (md < nearest) nearest = md;
      }
    }
    const score = nearest * 2 + Math.abs(x - 6) + Math.abs(y - 6);
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

function runCrownEvent(state, policies, rng) {
  const alive = state.players.filter(p => p.alive);
  if (alive.length <= 1) return;
  let minD = 99;
  for (let i = 0; i < alive.length; i++) {
    const d = manhattan(alive[i].pos, CENTER);
    if (d < minD) minD = d;
  }
  let candidates = alive.filter(p => manhattan(p.pos, CENTER) === minD);
  while (candidates.length > 1) {
    let maxRoll = 0;
    const rolls = candidates.map(p => {
      const d = 1 + Math.floor(rng() * 6);
      if (d > maxRoll) maxRoll = d;
      return { p, d };
    });
    candidates = rolls.filter(x => x.d === maxRoll).map(x => x.p);
  }
  const winner = candidates[0];
  const k = policies[winner.index].crownChoice(state, winner.index);
  let got = 0;
  for (let i = 0; i < 4; i++) {
    const p = state.players[i];
    if (p !== winner && p.alive) {
      got += p.res[k];
      p.res[k] = 0;
    }
  }
  winner.res[k] = Math.min(8, winner.res[k] + got);
}

function cloneState(src) {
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
    winner: src.winner
  };
}

/**
 * 4人対戦を1試合ヘッドレス実行する
 * @param {Array} policies 長さ4のポリシー配列 ({ choosePlan, crownChoice })
 * @param {Object} options { maxRounds, rng, verifyPath, initialState, stopAtAliveCount }
 */
function runGame(policies, options = {}) {
  const maxRounds = options.maxRounds || 120;
  const rng = options.rng || Math.random;
  const verifyPath = options.verifyPath !== undefined ? options.verifyPath : false;
  const stopAtAliveCount = options.stopAtAliveCount || 0;

  const state = options.initialState ? cloneState(options.initialState) : createInitialState();
  const stats = {
    eliminations: [0, 0, 0, 0],
    survivalRounds: [0, 0, 0, 0]
  };

  const roll6 = () => 1 + Math.floor(rng() * 6);

  while (state.winner === null && state.round <= maxRounds) {
    const cur = state.current;
    const p = state.players[cur];
    if (p.alive) {
      // 1. サイコロ & 救済
      const roll = roll6();
      if (roll === 1) {
        const extra = roll6();
        const kind = extra <= 2 ? 'squirrel' : extra <= 4 ? 'wood' : 'iron';
        addRes(p, kind, 1);
      }

      // 2. 行動決定
      const plan = policies[cur].choosePlan(state, cur, roll, verifyPath, rng);

      // 3. 移動・道具消費
      if (plan) {
        const shoeUses = plan.shoeUses !== undefined ? plan.shoeUses : (plan.shoe ? 1 : 0);
        for (let su = 0; su < shoeUses; su++) {
          const idx = p.tools.indexOf('靴');
          if (idx >= 0) p.tools.splice(idx, 1);
        }
        const ropeUses = plan.ropeUses !== undefined ? plan.ropeUses : (plan.rope ? 1 : 0);
        for (let ru = 0; ru < ropeUses; ru++) {
          const idx = p.tools.indexOf('ロープ');
          if (idx >= 0) p.tools.splice(idx, 1);
        }
        p.pos = [plan.x, plan.y];
      }

      // 4. 停止マス効果
      const sq = cellType(p.pos[0], p.pos[1]);
      if (sq === 'forest') {
        const d = roll6();
        const kind = (d & 1) ? 'squirrel' : 'wood';
        addRes(p, kind, Math.ceil(d / 2));
      } else if (sq === 'mountain') {
        const d = roll6();
        if (d > 1) {
          const num = d <= 3 ? 1 : d <= 5 ? 2 : 3;
          addRes(p, mountainResource(p.pos[0], p.pos[1]), num);
        }
      } else if (sq === 'village' && plan && plan.craft && plan.craft.length) {
        for (let ci = 0; ci < plan.craft.length; ci++) {
          const name = plan.craft[ci];
          const r = RECIPES[name];
          if (!r) continue;
          const bag = r.kind === 'weapon' ? p.weapons : p.tools;
          let ok = true;
          for (const k in r.cost) {
            if (p.res[k] < r.cost[k]) { ok = false; break; }
          }
          if (!ok) continue;
          for (const k in r.cost) p.res[k] -= r.cost[k];
          bag.push(name);
        }
        // 指定破棄リストがあれば優先適用し、残りの超過分はポリシーで選択破棄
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
        trimInventoryWithPolicy(state, p, policies[cur], plan.attack ? plan.attack.weapon : null);
      }

      // 5. 攻撃
      if (plan && plan.attack) {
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
                const q = state.players[j];
                if (q.alive && Math.abs(q.pos[0] - bx) + Math.abs(q.pos[1] - by) <= 1) {
                  applyDamage(state, j, r.dmg, p, stats, policies);
                }
              }
            }
          } else {
            const ti = atk.targetIndex;
            const t = state.players[ti];
            if (t && t.alive && canHitAt(p.pos, t.pos, atk.weapon)) {
              const dx = t.pos[0] - p.pos[0];
              const dy = t.pos[1] - p.pos[1];
              applyDamage(state, ti, r.dmg, p, stats, policies);
              if (r.knock && t.alive) {
                let sx = dx > 0 ? 1 : dx < 0 ? -1 : 0;
                let sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
                if (sx === 0 && sy === 0) {
                  const dir = atk.dir || smartHammerDir(state, t);
                  sx = dir.dx;
                  sy = dir.dy;
                }
                const dest = hammerKnockDest(t.pos, sx, sy);
                t.pos[0] = dest[0];
                t.pos[1] = dest[1];
              }
            }
          }
        }
      }

      // 6. 勝敗確認
      let aliveCount = 0, lastAlive = -1;
      for (let i = 0; i < 4; i++) {
        if (state.players[i].alive) { aliveCount++; lastAlive = i; }
      }
      if (aliveCount === 1) {
        state.winner = lastAlive;
        stats.survivalRounds[lastAlive] = state.round;
        break;
      }
    }

    // 7. 次ターン & 王冠イベント
    let next = cur;
    do { next = (next + 1) % 4; } while (!state.players[next].alive && next !== cur);
    if (next <= cur) {
      if (state.round % 5 === 0) {
        runCrownEvent(state, policies, rng);
      }
      state.round++;
    }
    state.current = next;

    if (stopAtAliveCount > 0) {
      let ac = 0;
      for (let i = 0; i < 4; i++) if (state.players[i].alive) ac++;
      if (ac === stopAtAliveCount) break;
    }
  }

  // タイムアウト時は残存プレイヤーの生存ラウンドを記録
  for (let i = 0; i < 4; i++) {
    if (state.players[i].alive && stats.survivalRounds[i] === 0) {
      stats.survivalRounds[i] = state.round;
    }
  }

  return {
    winnerIndex: state.winner,
    rounds: state.round,
    timedOut: state.winner === null,
    eliminations: stats.eliminations,
    survivalRounds: stats.survivalRounds,
    hearts: state.players.map(p => p.heart),
    finalState: stopAtAliveCount > 0 ? cloneState(state) : undefined
  };
}

// === 事前計算テーブル（v6高速脅威・布石評価用） ===
const MASK_WORDS = 6; // 6 * 32 = 192 >= 169
const RANGE_TYPES = ['same', 'line1', 'line3', 'line4', 'diag', 'bomb'];
const RANGE_TO_ID = { same: 0, line1: 1, line3: 2, line4: 3, diag: 4, bomb: 5 };
const RANGE_SAMPLE_WEAPON = ['剣', '棍棒', '弓矢', '魔法の杖', '銃砲', '爆弾'];

const VILLAGE_MASK = new Uint32Array(MASK_WORDS);
for (let i = 0; i < VILLAGES.length; i++) {
  const v = VILLAGES[i];
  VILLAGE_MASK[v >>> 5] |= (1 << (v & 31));
}

// STOP_MASK[((startIdx * 3 + ropeCount) * 10 + movement) * 6 + word]
const STOP_MASK = new Uint32Array(CELL_COUNT * 3 * 10 * MASK_WORDS);
const MOBILITY_SCORE = new Float32Array(CELL_COUNT);

function popcount32(v) {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

{
  let maxMob = 1;
  for (let startIdx = 0; startIdx < CELL_COUNT; startIdx++) {
    const sx = startIdx % C, sy = (startIdx / C) | 0;
    if (CELL_TYPES[sy][sx] === 'water') continue;
    for (let ropeCount = 0; ropeCount <= 2; ropeCount++) {
      for (let movement = 1; movement <= 9; movement++) {
        const stamp = runMoveDP(startIdx, movement, ropeCount);
        const off = ((startIdx * 3 + ropeCount) * 10 + movement) * MASK_WORDS;
        const b0 = dpBuckets[0], b0Len = dpBucketLen[0];
        for (let i = 0; i < b0Len; i++) {
          const cell = b0[i];
          STOP_MASK[off + (cell >>> 5)] |= (1 << (cell & 31));
        }
        for (let vi = 0; vi < VILLAGES.length; vi++) {
          const vCell = VILLAGES[vi];
          for (let m = movement - 1; m >= 1; m--) {
            if (dpVisited[m * CELL_COUNT + vCell] === stamp) {
              STOP_MASK[off + (vCell >>> 5)] |= (1 << (vCell & 31));
              break;
            }
          }
        }
        for (let ei = 0; ei < EDGE_STOPS.length; ei++) {
          const eCell = EDGE_STOPS[ei];
          if (dpVisited[CELL_COUNT + eCell] === stamp) {
            STOP_MASK[off + (eCell >>> 5)] |= (1 << (eCell & 31));
          }
        }
      }
    }
    let mobSum = 0;
    for (let roll = 1; roll <= 6; roll++) {
      const off = ((startIdx * 3 + 0) * 10 + roll) * MASK_WORDS;
      for (let w = 0; w < MASK_WORDS; w++) mobSum += popcount32(STOP_MASK[off + w]);
    }
    MOBILITY_SCORE[startIdx] = mobSum / 6;
    if (MOBILITY_SCORE[startIdx] > maxMob) maxMob = MOBILITY_SCORE[startIdx];
  }
  for (let i = 0; i < CELL_COUNT; i++) MOBILITY_SCORE[i] /= maxMob;
}

// ATTACKERS_MASK[(rangeId * CELL_COUNT + targetCell) * 6 + word]
// targetCell を攻撃可能な発射元セルのビットマスク
const ATTACKERS_MASK = new Uint32Array(RANGE_TYPES.length * CELL_COUNT * MASK_WORDS);
for (let ri = 0; ri < RANGE_TYPES.length; ri++) {
  const sampleW = RANGE_SAMPLE_WEAPON[ri];
  for (let tCell = 0; tCell < CELL_COUNT; tCell++) {
    const tx = tCell % C, ty = (tCell / C) | 0;
    if (CELL_TYPES[ty][tx] === 'water') continue;
    const off = (ri * CELL_COUNT + tCell) * MASK_WORDS;
    for (let fCell = 0; fCell < CELL_COUNT; fCell++) {
      const fx = fCell % C, fy = (fCell / C) | 0;
      if (CELL_TYPES[fy][fx] === 'water') continue;
      if (canHitAt([fx, fy], [tx, ty], sampleW)) {
        ATTACKERS_MASK[off + (fCell >>> 5)] |= (1 << (fCell & 31));
      }
    }
  }
}

// 最短移動コスト距離（山進入=2, 平地=1, 川不可）
const DIST_COST = Array.from({ length: CELL_COUNT }, () => new Uint8Array(CELL_COUNT).fill(255));
for (let s = 0; s < CELL_COUNT; s++) {
  if (CELL_TYPES[(s / C) | 0][s % C] === 'water') continue;
  const dist = DIST_COST[s];
  dist[s] = 0;
  // バケットキュー (最大コスト < 60)
  const buckets = Array.from({ length: 64 }, () => []);
  buckets[0].push(s);
  for (let d = 0; d < 64; d++) {
    const list = buckets[d];
    for (let i = 0; i < list.length; i++) {
      const u = list[i];
      if (dist[u] < d) continue;
      const adj = ADJ_NORMAL[u];
      for (let j = 0; j < adj.length; j++) {
        const nd = d + adj[j].cost;
        const v = adj[j].to;
        if (nd < dist[v] && nd < 64) {
          dist[v] = nd;
          buckets[nd].push(v);
        }
      }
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

for (let c = 0; c < CELL_COUNT; c++) {
  if (CELL_TYPES[(c / C) | 0][c % C] === 'water') continue;
  const dc = DIST_COST[c];
  for (let t = 0; t < CELL_COUNT; t++) {
    const d = dc[t];
    if (d === 255) continue;
    const tx = t % C, ty = (t / C) | 0;
    const ct = CELL_TYPES[ty][tx];
    if (ct === 'village' && d < DIST_TO_VILLAGE[c]) DIST_TO_VILLAGE[c] = d;
    if (ct === 'forest') {
      if (d < DIST_TO_RES.squirrel[c]) DIST_TO_RES.squirrel[c] = d;
      if (d < DIST_TO_RES.wood[c]) DIST_TO_RES.wood[c] = d;
    } else if (ct === 'mountain') {
      const mk = mountainResource(tx, ty);
      if (d < DIST_TO_RES[mk][c]) DIST_TO_RES[mk][c] = d;
    }
  }
}

// シード付き決定論的疑似乱数 (Mulberry32)
function createRng(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = {
  C, CELL_COUNT, LETTERS, R, CENTER, SPECIAL, MOUNTAIN_KINDS, STARTS, RECIPES, CARDINAL_DIRS,
  MASK_WORDS, RANGE_TO_ID, VILLAGE_MASK, STOP_MASK, ATTACKERS_MASK,
  DIST_COST, DIST_TO_VILLAGE, DIST_TO_RES, MOBILITY_SCORE,
  key, cellType, typeAt, mountainResource, isEdgeStop, manhattan, getRopeTargets, ADJ_ROPE,
  enumerateStops, findExactPath, canHitAt, hammerKnockDest, runGame, createRng
};

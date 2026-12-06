/* 素材サバイバル CPU v9.0 Value Network + Action PolicyNet
 *
 * Step 3 刷新ポイント:
 *  1) 特徴量強化 (v8.1の159次元 → Multi 246次元 / Duel 123次元):
 *     - ペアワイズ距離（マンハッタン距離 + 山/川考慮の実移動コスト DIST_COST）
 *     - ペアワイズ直接脅威（所持武器による致死確率・期待ダメージ）
 *     - 敵の「村クラフト経由の即撃ち脅威」（4村×6出目ビット判定で<1μs計算）
 *     - 上位レシピ近接度（魔法の杖・銃砲・剣の不足素材数）＆次ターン村到達確率
 *     - 王冠イベントの具体的スイング（誰が勝つとどの素材を取り、誰の主力素材が消えるか）
 *  2) 2人戦(Duel) / 3〜4人戦(Multi) モデル完全分離 + Residual MLP 構造:
 *     - Duel Net : 123 -> 96 -> 96(Res) -> 48 -> 1 (Sigmoid, ゼロ和完全対称, 25,921 params)
 *     - Multi Net: 246 -> 128 -> 128(Res) -> 64 -> 4 (Masked Softmax, 56,644 params)
 *  3) 軽量 Action PolicyNet (28 -> 32 -> 1, 961 params):
 *     - 探索の選択手を蒸留し、MaxN Chance-MCTS の PUCT Prior ＆ 候補絞り込みに使用
 *  4) ブラウザ向け Int16 テンソル単位量子化パッキング（精度劣化<1e-4でサイズ半減）
 */
'use strict';

const fs = require('fs');
const Sim = require('./sim_engine.js');
const BaseV81 = require('./cpu_policy_v8_1_base.js');

const {
  C, CELL_COUNT, R, CENTER,
  MASK_WORDS, STOP_MASK, ATTACKERS_MASK,
  DIST_COST, DIST_TO_VILLAGE, DIST_TO_RES, MOBILITY_SCORE,
  cellType
} = Sim;

const {
  CENTER_DIST,
  DIST_COST_TO_CENTER,
  MIN_CENTER_DIST_STOP,
  AVG_NEXT_CENTER_DIST_NO_SHOE,
  AVG_NEXT_CENTER_DIST_SHOE
} = BaseV81;

// === ネットワーク次元定義 ===
const MULTI_GLOBAL_DIM = 14;
const PLAYER_DIM = 46;
const MULTI_PAIR_UNORD_DIM = 12; // 6 pairs * (manhattan, realCost)
const MULTI_PAIR_DIR_DIM = 36;   // 12 directed pairs * (heldKill, heldDmg, craftExtraDmg)
const MULTI_IN_DIM = MULTI_GLOBAL_DIM + 4 * PLAYER_DIM + MULTI_PAIR_UNORD_DIM + MULTI_PAIR_DIR_DIM; // 246
const MULTI_H1 = 128;
const MULTI_H2 = 128; // Residual block (same dim as H1)
const MULTI_H3 = 64;
const MULTI_OUT = 4;

const DUEL_GLOBAL_DIM = 11;
const DUEL_PAIR_DIFF_DIM = 20;
const DUEL_IN_DIM = DUEL_GLOBAL_DIM + 2 * PLAYER_DIM + DUEL_PAIR_DIFF_DIM; // 123
const DUEL_H1 = 96;
const DUEL_H2 = 96; // Residual block (same dim as H1)
const DUEL_H3 = 48;
const DUEL_OUT = 1;

const POLICY_IN_DIM = 28;
const POLICY_H1 = 32;

const LEAKY_ALPHA = 0.05;

// 村セル一覧（4マス: G3, C7, K7, G11）
const VILLAGE_CELLS = [];
for (let c = 0; c < CELL_COUNT; c++) {
  if (cellType(c % C, (c / C) | 0) === 'village') VILLAGE_CELLS.push(c);
}
const NUM_VILLAGES = VILLAGE_CELLS.length;

// フラット実移動コスト距離テーブル（Node/ブラウザ同一アクセス）
const DIST_COST_FLAT = new Uint8Array(CELL_COUNT * CELL_COUNT);
for (let s = 0; s < CELL_COUNT; s++) {
  const row = DIST_COST[s];
  const off = s * CELL_COUNT;
  for (let t = 0; t < CELL_COUNT; t++) DIST_COST_FLAT[off + t] = row[t];
}

// 資源戦略重み (squirrel, wood, iron, powder, crystal)
const RES_SW = new Float32Array([0.90, 0.92, 1.35, 1.25, 1.85]);

// === 推論用スクラッチバッファ（ゼロGC） ===
const vnReachBuf = [0, 1, 2, 3].map(() => new Uint32Array(6 * MASK_WORDS));
const vnCells = new Int16Array(4);
const vnPosX = new Int8Array(4);
const vnPosY = new Int8Array(4);
const vnHearts = new Int8Array(4);
const vnWMask = new Uint8Array(4);
const vnCraftMask2 = new Uint8Array(4);
const vnCraftMask1 = new Uint8Array(4);
const vnDistCenter = new Int8Array(4);
const vnRopes = new Uint8Array(4);
const vnHasShoe = new Uint8Array(4);
const vnAlreadyMoved = new Uint8Array(4);
const vnNextCenterDist = new Float32Array(4);
const vnVillageRolls = new Uint8Array(4);
const vnResArr = new Int8Array(20); // 4 * 5
const vnSumResAll = new Int16Array(5);
const vnCrownBestGain = new Float32Array(4);
const vnCrownBestK = new Int8Array(4);
const vnCrownExpLoss = new Float32Array(4);
const vnCrownLossIfLose = new Float32Array(4);
const vnCrownNetSwing = new Float32Array(4);

const vnPairDmgSum = new Float32Array(16);
const vnPairKillRolls = new Uint8Array(16);
const vnPairCraftExtraDmg = new Float32Array(16);
const vnPairCombKillRolls = new Uint8Array(16);
const vnOutDmgSum = new Float32Array(4);
const vnOutKillRolls = new Uint8Array(4);
const vnOutCraftKillRolls = new Uint8Array(4);

const vnDistEq = new Float32Array(4 * 13);
const vnDistGt = new Float32Array(4 * 13);
const vnCrownProb = new Float32Array(4);

// 推論テンソルバッファ
const vnInferMultiFeats = new Float32Array(MULTI_IN_DIM);
const vnInferDuelFeats = new Float32Array(DUEL_IN_DIM);
const vnInferSlots = new Int8Array(4);
const vnMultiH1 = new Float32Array(MULTI_H1);
const vnMultiH2 = new Float32Array(MULTI_H2);
const vnMultiH3 = new Float32Array(MULTI_H3);
const vnMultiLogits = new Float32Array(MULTI_OUT);
const vnDuelH1 = new Float32Array(DUEL_H1);
const vnDuelH2 = new Float32Array(DUEL_H2);
const vnDuelH3 = new Float32Array(DUEL_H3);
const vnTmpSlotProbs = new Float32Array(4);
const vnPolH1 = new Float32Array(POLICY_H1);

function masksIntersect(a, oa, b, ob) {
  return (
    (a[oa] & b[ob]) |
    (a[oa + 1] & b[ob + 1]) |
    (a[oa + 2] & b[ob + 2]) |
    (a[oa + 3] & b[ob + 3]) |
    (a[oa + 4] & b[ob + 4]) |
    (a[oa + 5] & b[ob + 5])
  ) !== 0;
}

function canHitCellBit(fromCell, targetCell, rid) {
  return (ATTACKERS_MASK[(rid * CELL_COUNT + targetCell) * MASK_WORDS + (fromCell >>> 5)] & (1 << (fromCell & 31))) !== 0;
}

function fillReachMasks(out, cell, rc, hasShoe) {
  const r2 = rc > 2 ? 2 : rc;
  const base = (cell * 3 + r2) * 10;
  for (let r = 1; r <= 6; r++) {
    const o = (r - 1) * MASK_WORDS;
    const s1 = (base + r) * MASK_WORDS;
    if (!hasShoe) {
      out[o] = STOP_MASK[s1];
      out[o + 1] = STOP_MASK[s1 + 1];
      out[o + 2] = STOP_MASK[s1 + 2];
      out[o + 3] = STOP_MASK[s1 + 3];
      out[o + 4] = STOP_MASK[s1 + 4];
      out[o + 5] = STOP_MASK[s1 + 5];
    } else {
      const s2 = (base + r + 3) * MASK_WORDS;
      out[o] = STOP_MASK[s1] | STOP_MASK[s2];
      out[o + 1] = STOP_MASK[s1 + 1] | STOP_MASK[s2 + 1];
      out[o + 2] = STOP_MASK[s1 + 2] | STOP_MASK[s2 + 2];
      out[o + 3] = STOP_MASK[s1 + 3] | STOP_MASK[s2 + 3];
      out[o + 4] = STOP_MASK[s1 + 4] | STOP_MASK[s2 + 4];
      out[o + 5] = STOP_MASK[s1 + 5] | STOP_MASK[s2 + 5];
    }
  }
}

// 共通の盤面解析（Multi / Duel 両方で共有）
const vnSharedPlayerFeats = new Float32Array(4 * PLAYER_DIM);
const vnSharedDmgPot = new Float32Array(4);
const vnSharedWLen = new Uint8Array(4);
const vnSharedShoe = new Uint8Array(4);
const vnSharedRope = new Uint8Array(4);
const vnSharedSumRes = new Uint8Array(4);

function computeSharedStateAnalysis(state, outSlots) {
  const cur = state.current & 3;
  let aliveCount = 0;
  for (let k = 0; k < 4; k++) {
    const idx = (cur + k) & 3;
    if (state.players[idx].alive) outSlots[aliveCount++] = idx;
  }
  let deadPos = aliveCount;
  for (let k = 0; k < 4; k++) {
    const idx = (cur + k) & 3;
    if (!state.players[idx].alive) outSlots[deadPos++] = idx;
  }
  if (aliveCount <= 1) return { aliveCount };

  let totalResAll = 0;
  let minCenterDist = 99;
  let doneCount = 0;
  let remInThisRound = 0;
  vnSumResAll.fill(0);

  for (let s = 0; s < aliveCount; s++) {
    const pIdx = outSlots[s];
    const p = state.players[pIdx];
    const px = p.pos[0], py = p.pos[1];
    const cell = py * C + px;
    vnPosX[s] = px; vnPosY[s] = py;
    vnCells[s] = cell;
    vnHearts[s] = p.heart;

    const dc = CENTER_DIST[cell];
    vnDistCenter[s] = dc;
    if (dc < minCenterDist) minCenterDist = dc;

    const moved = pIdx < cur ? 1 : 0;
    vnAlreadyMoved[s] = moved;
    if (moved) doneCount++; else remInThisRound++;

    const rSq = p.res.squirrel, rWd = p.res.wood, rIr = p.res.iron, rPw = p.res.powder, rCr = p.res.crystal;
    const ro = s * 5;
    vnResArr[ro] = rSq; vnResArr[ro + 1] = rWd; vnResArr[ro + 2] = rIr; vnResArr[ro + 3] = rPw; vnResArr[ro + 4] = rCr;
    vnSumResAll[0] += rSq; vnSumResAll[1] += rWd; vnSumResAll[2] += rIr; vnSumResAll[3] += rPw; vnSumResAll[4] += rCr;
    const sRes = rSq + rWd + rIr + rPw + rCr;
    vnSharedSumRes[s] = sRes;
    totalResAll += sRes;

    let shoeCnt = 0, ropeCnt = 0;
    for (let i = 0; i < p.tools.length; i++) {
      const t = p.tools[i];
      if (t === '靴') shoeCnt++;
      else if (t === 'ロープ') ropeCnt++;
    }
    const rc = ropeCnt > 2 ? 2 : ropeCnt;
    vnRopes[s] = rc;
    vnHasShoe[s] = shoeCnt > 0 ? 1 : 0;
    vnSharedShoe[s] = shoeCnt;
    vnSharedRope[s] = ropeCnt;
    vnNextCenterDist[s] = shoeCnt > 0
      ? (AVG_NEXT_CENTER_DIST_NO_SHOE[cell * 3 + rc] * 0.5 + AVG_NEXT_CENTER_DIST_SHOE[cell * 3 + rc] * 0.5)
      : AVG_NEXT_CENTER_DIST_NO_SHOE[cell * 3 + rc];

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

    // 村で即クラフト可能な武器レンジマスク（dmg2 / dmg1）
    let cm2 = 0, cm1 = 0;
    if (rIr >= 1 && rWd >= 1 && rSq >= 1) cm2 |= 1;  // 剣 (rid 0)
    if (rCr >= 2 && rIr >= 1) cm2 |= 8;              // 魔法の杖 (rid 3)
    if (rCr >= 1 && rPw >= 1 && rIr >= 1) cm2 |= 16; // 銃砲 (rid 4)
    if (rWd >= 1 || rIr >= 2) cm1 |= 2;              // 棍棒 / ハンマー (rid 1)
    if (rWd >= 1 && rSq >= 1) cm1 |= 4;              // 弓矢 (rid 2)
    if (rPw >= 2 && rWd >= 1) cm1 |= 32;             // 爆弾 (rid 5)
    vnCraftMask2[s] = cm2;
    vnCraftMask1[s] = cm1;
  }

  let crownLeaderCount = 0;
  for (let s = 0; s < aliveCount; s++) {
    if (vnDistCenter[s] === minCenterDist) crownLeaderCount++;
  }

  const crownRem = (5 - (state.round % 5)) % 5;
  const pliesToCrown = crownRem * aliveCount + remInThisRound;
  let maxCrownPool = vnSumResAll[0];
  for (let k = 1; k < 5; k++) if (vnSumResAll[k] > maxCrownPool) maxCrownPool = vnSumResAll[k];

  // 厳密な王冠獲得確率分布 vnCrownProb[0..aliveCount-1]
  if (crownRem === 0) {
    vnDistEq.fill(0);
    for (let s = 0; s < aliveCount; s++) {
      const off = s * 13;
      if (vnAlreadyMoved[s]) {
        const d = vnDistCenter[s] <= 12 ? vnDistCenter[s] : 12;
        vnDistEq[off + d] = 1.0;
      } else {
        const base = (vnCells[s] * 3 + vnRopes[s]) * 10;
        const sh = vnHasShoe[s];
        for (let r = 1; r <= 6; r++) {
          let dNo = MIN_CENTER_DIST_STOP[base + r];
          if (dNo > 12) dNo = vnDistCenter[s] <= 12 ? vnDistCenter[s] : 12;
          if (!sh) {
            vnDistEq[off + dNo] += 1.0 / 6.0;
          } else {
            let dSh = MIN_CENTER_DIST_STOP[base + r + 3];
            if (dSh > dNo) dSh = dNo;
            vnDistEq[off + dNo] += 0.5 / 6.0;
            vnDistEq[off + dSh] += 0.5 / 6.0;
          }
        }
      }
      let gt = 0;
      for (let d = 12; d >= 0; d--) {
        vnDistGt[off + d] = gt;
        gt += vnDistEq[off + d];
      }
    }
    for (let s = 0; s < aliveCount; s++) {
      let winP = 0;
      const sOff = s * 13;
      for (let d = 0; d <= 12; d++) {
        const pMe = vnDistEq[sOff + d];
        if (pMe <= 1e-7) continue;
        let dp0 = 1.0, dp1 = 0, dp2 = 0, dp3 = 0;
        for (let e = 0; e < aliveCount; e++) {
          if (e === s) continue;
          const eOff = e * 13;
          const pBeat = vnDistGt[eOff + d];
          const pTie = vnDistEq[eOff + d];
          const nd0 = dp0 * pBeat;
          const nd1 = dp1 * pBeat + dp0 * pTie;
          const nd2 = dp2 * pBeat + dp1 * pTie;
          const nd3 = dp3 * pBeat + dp2 * pTie;
          dp0 = nd0; dp1 = nd1; dp2 = nd2; dp3 = nd3;
        }
        winP += pMe * (dp0 + dp1 * 0.5 + dp2 * (1.0 / 3.0) + dp3 * 0.25);
      }
      vnCrownProb[s] = winP;
    }
  } else {
    let maxNeg = -1e9;
    for (let s = 0; s < aliveCount; s++) {
      const adjD = vnNextCenterDist[s] - (vnAlreadyMoved[s] ? 0.0 : 0.75);
      const v = -adjD * (crownRem === 1 ? 0.72 : 0.35);
      vnCrownProb[s] = v;
      if (v > maxNeg) maxNeg = v;
    }
    let eSum = 0;
    for (let s = 0; s < aliveCount; s++) {
      const e = Math.exp(vnCrownProb[s] - maxNeg);
      vnCrownProb[s] = e;
      eSum += e;
    }
    const inv = eSum > 0 ? 1.0 / eSum : 1.0 / aliveCount;
    for (let s = 0; s < aliveCount; s++) vnCrownProb[s] *= inv;
  }

  // 王冠スイング（誰が勝つと何を取り、誰がどれだけ失うか）
  for (let s = 0; s < aliveCount; s++) {
    const ro = s * 5;
    let bestGain = 0, bestK = 0;
    for (let k = 0; k < 5; k++) {
      const myAmt = vnResArr[ro + k];
      const otherSum = vnSumResAll[k] - myAmt;
      if (otherSum <= 0) continue;
      const take = (8 - myAmt) < otherSum ? (8 - myAmt) : otherSum;
      const val = (take * 1.1 + otherSum * 0.55) * RES_SW[k];
      if (val > bestGain) { bestGain = val; bestK = k; }
    }
    vnCrownBestGain[s] = bestGain;
    vnCrownBestK[s] = bestK;
  }
  for (let s = 0; s < aliveCount; s++) {
    const ro = s * 5;
    let expLoss = 0;
    for (let e = 0; e < aliveCount; e++) {
      if (e === s || vnCrownBestGain[e] <= 0) continue;
      const k = vnCrownBestK[e];
      expLoss += vnCrownProb[e] * vnResArr[ro + k] * RES_SW[k];
    }
    const loseProb = 1.0 - vnCrownProb[s];
    vnCrownExpLoss[s] = expLoss;
    vnCrownLossIfLose[s] = loseProb > 1e-4 ? (expLoss / loseProb) : 0;
    vnCrownNetSwing[s] = vnCrownProb[s] * vnCrownBestGain[s] - expLoss;
  }

  // 次ターン攻撃・致死確率 ＋ 村到達確率 ＋ 村クラフト即撃ち脅威の厳密ビットマスク計算
  vnPairDmgSum.fill(0);
  vnPairKillRolls.fill(0);
  vnPairCraftExtraDmg.fill(0);
  vnPairCombKillRolls.fill(0);
  vnOutDmgSum.fill(0);
  vnOutKillRolls.fill(0);
  vnOutCraftKillRolls.fill(0);
  vnVillageRolls.fill(0);

  for (let a = 0; a < aliveCount; a++) {
    const wm = vnWMask[a];
    const cm2 = vnCraftMask2[a];
    const cm1 = vnCraftMask1[a];
    const hasCraftW = (cm2 | cm1) !== 0;
    const reachA = vnReachBuf[a];

    for (let r = 0; r < 6; r++) {
      const rOff = r * MASK_WORDS;
      let bestDmgRoll = 0, canKillRoll = 0, canCombKillRoll = 0;

      // この出目で到達可能な村を4ビットでチェック
      let reachVBits = 0;
      for (let vi = 0; vi < NUM_VILLAGES; vi++) {
        const vc = VILLAGE_CELLS[vi];
        if ((reachA[rOff + (vc >>> 5)] & (1 << (vc & 31))) !== 0) {
          reachVBits |= (1 << vi);
        }
      }
      if (reachVBits !== 0) vnVillageRolls[a]++;

      if (wm === 0 && (!hasCraftW || reachVBits === 0)) continue;

      for (let t = 0; t < aliveCount; t++) {
        if (t === a) continue;
        const tCell = vnCells[t];
        let dmgVsT = 0;
        if (wm !== 0) {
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
        }

        let combDmgVsT = dmgVsT;
        if (hasCraftW && reachVBits !== 0 && dmgVsT < 2) {
          for (let vi = 0; vi < NUM_VILLAGES; vi++) {
            if ((reachVBits & (1 << vi)) === 0) continue;
            const vc = VILLAGE_CELLS[vi];
            if (cm2 !== 0 && combDmgVsT < 2) {
              if (((cm2 & 1) && canHitCellBit(vc, tCell, 0)) ||
                  ((cm2 & 8) && canHitCellBit(vc, tCell, 3)) ||
                  ((cm2 & 16) && canHitCellBit(vc, tCell, 4))) {
                combDmgVsT = 2;
                break;
              }
            }
            if (cm1 !== 0 && combDmgVsT === 0) {
              if (((cm1 & 2) && canHitCellBit(vc, tCell, 1)) ||
                  ((cm1 & 4) && canHitCellBit(vc, tCell, 2)) ||
                  ((cm1 & 32) && canHitCellBit(vc, tCell, 5))) {
                combDmgVsT = 1;
              }
            }
          }
        }

        const pi = a * 4 + t;
        if (dmgVsT > 0) {
          vnPairDmgSum[pi] += dmgVsT;
          if (dmgVsT >= vnHearts[t]) {
            vnPairKillRolls[pi]++;
            canKillRoll = 1;
          }
          if (dmgVsT > bestDmgRoll) bestDmgRoll = dmgVsT;
        }
        if (combDmgVsT > dmgVsT) {
          vnPairCraftExtraDmg[pi] += (combDmgVsT - dmgVsT);
        }
        if (combDmgVsT > 0 && combDmgVsT >= vnHearts[t]) {
          vnPairCombKillRolls[pi]++;
          canCombKillRoll = 1;
        }
      }
      vnOutDmgSum[a] += bestDmgRoll;
      vnOutKillRolls[a] += canKillRoll;
      vnOutCraftKillRolls[a] += canCombKillRoll;
    }
  }

  // 各生存スロットの 46 次元プレイヤー特徴量を作成
  vnSharedPlayerFeats.fill(0);
  for (let s = 0; s < aliveCount; s++) {
    const p = state.players[outSlots[s]];
    const cell = vnCells[s];
    const base = s * PLAYER_DIM;

    let cClub = 0, cBow = 0, cHammer = 0, cSword = 0, cBomb = 0, cStaff = 0, cGun = 0;
    for (let i = 0; i < p.weapons.length; i++) {
      switch (p.weapons[i]) {
        case '棍棒': cClub++; break;
        case '弓矢': cBow++; break;
        case 'ハンマー': cHammer++; break;
        case '剣': cSword++; break;
        case '爆弾': cBomb++; break;
        case '魔法の杖': cStaff++; break;
        case '銃砲': cGun++; break;
      }
    }
    const dmg2Cnt = cSword + cStaff + cGun;
    const dmg1Cnt = cClub + cBow + cHammer + cBomb;
    vnSharedDmgPot[s] = dmg2Cnt * 2 + dmg1Cnt;
    vnSharedWLen[s] = p.weapons.length;

    const ro = s * 5;
    const rSq = vnResArr[ro], rWd = vnResArr[ro + 1], rIr = vnResArr[ro + 2], rPw = vnResArr[ro + 3], rCr = vnResArr[ro + 4];
    const sumRes = vnSharedSumRes[s];
    const canCraft2 =
      (rCr >= 2 && rIr >= 1) ||
      (rCr >= 1 && rPw >= 1 && rIr >= 1) ||
      (rIr >= 1 && rWd >= 1 && rSq >= 1);

    // 上位レシピ近接度 (0..1, 1=即クラフト可能)
    const missStaff = (rCr < 2 ? 2 - rCr : 0) + (rIr < 1 ? 1 : 0);
    const missGun = (rCr < 1 ? 1 : 0) + (rPw < 1 ? 1 : 0) + (rIr < 1 ? 1 : 0);
    const missSword = (rIr < 1 ? 1 : 0) + (rWd < 1 ? 1 : 0) + (rSq < 1 ? 1 : 0);

    let minEnemyDist = 24, survProb = 1.0, combSurvProb = 1.0, inDmgSum = 0.0;
    for (let e = 0; e < aliveCount; e++) {
      if (e === s) continue;
      const md = Math.abs(vnPosX[s] - vnPosX[e]) + Math.abs(vnPosY[s] - vnPosY[e]);
      if (md < minEnemyDist) minEnemyDist = md;
      const pi = e * 4 + s;
      survProb *= (1.0 - vnPairKillRolls[pi] / 6.0);
      combSurvProb *= (1.0 - vnPairCombKillRolls[pi] / 6.0);
      inDmgSum += vnPairDmgSum[pi] / 6.0;
    }

    const dv = DIST_TO_VILLAGE[cell];
    const dcry = DIST_TO_RES.crystal[cell];
    const rcCost = DIST_COST_TO_CENTER[cell] < 14 ? DIST_COST_TO_CENTER[cell] : 14;
    const lossExp = Math.max(rCr * 1.85, rIr * 1.35, rPw * 1.25, rWd * 0.92, rSq * 0.90);

    vnSharedPlayerFeats[base + 0] = 1.0;
    vnSharedPlayerFeats[base + 1] = p.heart === 1 ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 2] = p.heart === 2 ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 3] = p.heart >= 3 ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 4] = cClub / 3.0;
    vnSharedPlayerFeats[base + 5] = cBow / 3.0;
    vnSharedPlayerFeats[base + 6] = cHammer / 3.0;
    vnSharedPlayerFeats[base + 7] = cSword / 3.0;
    vnSharedPlayerFeats[base + 8] = cBomb / 3.0;
    vnSharedPlayerFeats[base + 9] = cStaff / 3.0;
    vnSharedPlayerFeats[base + 10] = cGun / 3.0;
    vnSharedPlayerFeats[base + 11] = p.weapons.length / 3.0;
    vnSharedPlayerFeats[base + 12] = dmg2Cnt > 0 ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 13] = vnSharedShoe[s] / 2.0;
    vnSharedPlayerFeats[base + 14] = vnSharedRope[s] / 2.0;
    vnSharedPlayerFeats[base + 15] = rSq / 8.0;
    vnSharedPlayerFeats[base + 16] = rWd / 8.0;
    vnSharedPlayerFeats[base + 17] = rIr / 8.0;
    vnSharedPlayerFeats[base + 18] = rPw / 8.0;
    vnSharedPlayerFeats[base + 19] = rCr / 8.0;
    vnSharedPlayerFeats[base + 20] = canCraft2 ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 21] = Math.min(sumRes, 16) / 16.0;
    vnSharedPlayerFeats[base + 22] = vnDistCenter[s] / 12.0;
    vnSharedPlayerFeats[base + 23] = vnDistCenter[s] === minCenterDist ? (1.0 / crownLeaderCount) : 0.0;
    vnSharedPlayerFeats[base + 24] = (dv < 15 ? dv : 15) / 15.0;
    vnSharedPlayerFeats[base + 25] = MOBILITY_SCORE[cell];
    vnSharedPlayerFeats[base + 26] = (dcry < 15 ? dcry : 15) / 15.0;
    vnSharedPlayerFeats[base + 27] = (minEnemyDist < 16 ? minEnemyDist : 16) / 16.0;
    vnSharedPlayerFeats[base + 28] = vnOutKillRolls[s] / 6.0;
    vnSharedPlayerFeats[base + 29] = (vnOutDmgSum[s] / 6.0) / 2.0;
    vnSharedPlayerFeats[base + 30] = 1.0 - survProb;
    vnSharedPlayerFeats[base + 31] = (inDmgSum < 4.0 ? inDmgSum : 4.0) / 4.0;
    vnSharedPlayerFeats[base + 32] = vnAlreadyMoved[s] ? 1.0 : 0.0;
    vnSharedPlayerFeats[base + 33] = rcCost / 14.0;
    vnSharedPlayerFeats[base + 34] = Math.min(vnNextCenterDist[s], 12.0) / 12.0;
    vnSharedPlayerFeats[base + 35] = vnCrownProb[s];
    vnSharedPlayerFeats[base + 36] = Math.min(lossExp, 12.0) / 12.0;
    // v9 追加特徴量 (+9)
    vnSharedPlayerFeats[base + 37] = 1.0 - missStaff / 3.0;
    vnSharedPlayerFeats[base + 38] = 1.0 - missGun / 3.0;
    vnSharedPlayerFeats[base + 39] = 1.0 - missSword / 3.0;
    vnSharedPlayerFeats[base + 40] = vnVillageRolls[s] / 6.0;
    vnSharedPlayerFeats[base + 41] = vnOutCraftKillRolls[s] / 6.0;
    vnSharedPlayerFeats[base + 42] = 1.0 - combSurvProb;
    vnSharedPlayerFeats[base + 43] = Math.min(vnCrownBestGain[s], 16.0) / 16.0;
    vnSharedPlayerFeats[base + 44] = Math.min(vnCrownLossIfLose[s], 12.0) / 12.0;
    vnSharedPlayerFeats[base + 45] = Math.max(-1.0, Math.min(1.33, vnCrownNetSwing[s] / 12.0));
  }

  return { aliveCount, totalResAll, crownRem, pliesToCrown, maxCrownPool, doneCount };
}

/**
 * 盤面状態から適切なモデル用の特徴量を抽出する
 * - aliveCount === 2 → outFeats に DUEL_IN_DIM (123) 要素を格納
 * - aliveCount >= 3 → outFeats に MULTI_IN_DIM (246) 要素を格納
 */
function extractFeatures(state, outFeats, outSlots) {
  const info = computeSharedStateAnalysis(state, outSlots);
  const aliveCount = info.aliveCount;
  if (aliveCount <= 1) return aliveCount;

  const { totalResAll, crownRem, pliesToCrown, maxCrownPool, doneCount } = info;

  if (aliveCount === 2) {
    outFeats.fill(0, 0, DUEL_IN_DIM);
    // Duel Global (11)
    outFeats[0] = Math.min(state.round, 60) / 60.0;
    outFeats[1] = crownRem === 0 ? 1.0 : 0.0;
    outFeats[2] = crownRem / 4.0;
    outFeats[3] = Math.min(totalResAll, 40) / 40.0;
    outFeats[4] = crownRem === 1 ? 1.0 : 0.0;
    outFeats[5] = Math.min(pliesToCrown, 16) / 16.0;
    outFeats[6] = Math.min(maxCrownPool, 16) / 16.0;
    outFeats[7] = doneCount * 0.5;
    outFeats[8] = Math.min(vnSumResAll[4], 12) / 12.0;
    outFeats[9] = Math.min(vnSumResAll[2], 16) / 16.0;
    outFeats[10] = Math.min(vnSumResAll[3], 12) / 12.0;

    // Player 0 (46) + Player 1 (46)
    outFeats.set(vnSharedPlayerFeats.subarray(0, 2 * PLAYER_DIM), DUEL_GLOBAL_DIM);

    // Pairwise + Diff (20)
    const b = DUEL_GLOBAL_DIM + 2 * PLAYER_DIM;
    const md = Math.abs(vnPosX[0] - vnPosX[1]) + Math.abs(vnPosY[0] - vnPosY[1]);
    const rc = DIST_COST_FLAT[vnCells[0] * CELL_COUNT + vnCells[1]];
    outFeats[b + 0] = (md < 24 ? md : 24) / 24.0;
    outFeats[b + 1] = (rc < 24 ? rc : 24) / 24.0;
    outFeats[b + 2] = vnPairKillRolls[1] / 6.0;        // 0 -> 1
    outFeats[b + 3] = vnPairDmgSum[1] / 12.0;
    outFeats[b + 4] = vnPairCombKillRolls[1] / 6.0;
    outFeats[b + 5] = vnPairCraftExtraDmg[1] / 12.0;
    outFeats[b + 6] = vnPairKillRolls[4] / 6.0;        // 1 -> 0
    outFeats[b + 7] = vnPairDmgSum[4] / 12.0;
    outFeats[b + 8] = vnPairCombKillRolls[4] / 6.0;
    outFeats[b + 9] = vnPairCraftExtraDmg[4] / 12.0;
    // Explicit diffs (P0 - P1)
    outFeats[b + 10] = (vnHearts[0] - vnHearts[1]) * 0.5;
    outFeats[b + 11] = (vnSharedWLen[0] - vnSharedWLen[1]) / 3.0;
    outFeats[b + 12] = (vnSharedDmgPot[0] - vnSharedDmgPot[1]) / 6.0;
    outFeats[b + 13] = (vnSharedShoe[0] - vnSharedShoe[1]) * 0.5;
    outFeats[b + 14] = (vnSharedRope[0] - vnSharedRope[1]) * 0.5;
    outFeats[b + 15] = (vnSharedSumRes[0] - vnSharedSumRes[1]) / 16.0;
    outFeats[b + 16] = vnCrownProb[0] - vnCrownProb[1];
    outFeats[b + 17] = (vnDistCenter[0] - vnDistCenter[1]) / 12.0;
    outFeats[b + 18] = (vnNextCenterDist[0] - vnNextCenterDist[1]) / 12.0;
    outFeats[b + 19] = Math.max(-1.5, Math.min(1.5, (vnCrownNetSwing[0] - vnCrownNetSwing[1]) / 12.0));
    return 2;
  }

  // Multi (3 or 4 players): 246 dims
  outFeats.fill(0, 0, MULTI_IN_DIM);
  outFeats[0] = 0.0;
  outFeats[1] = aliveCount === 3 ? 1.0 : 0.0;
  outFeats[2] = aliveCount === 4 ? 1.0 : 0.0;
  outFeats[3] = Math.min(state.round, 60) / 60.0;
  outFeats[4] = crownRem === 0 ? 1.0 : 0.0;
  outFeats[5] = crownRem / 4.0;
  outFeats[6] = Math.min(totalResAll, 40) / 40.0;
  outFeats[7] = crownRem === 1 ? 1.0 : 0.0;
  outFeats[8] = Math.min(pliesToCrown, 16) / 16.0;
  outFeats[9] = Math.min(maxCrownPool, 16) / 16.0;
  outFeats[10] = doneCount / aliveCount;
  outFeats[11] = Math.min(vnSumResAll[4], 12) / 12.0;
  outFeats[12] = Math.min(vnSumResAll[2], 16) / 16.0;
  outFeats[13] = Math.min(vnSumResAll[3], 12) / 12.0;

  outFeats.set(vnSharedPlayerFeats.subarray(0, aliveCount * PLAYER_DIM), MULTI_GLOBAL_DIM);

  // Unordered pairs (6 * 2 = 12): (0,1),(0,2),(0,3),(1,2),(1,3),(2,3)
  let pOff = MULTI_GLOBAL_DIM + 4 * PLAYER_DIM;
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      if (i < aliveCount && j < aliveCount) {
        const md = Math.abs(vnPosX[i] - vnPosX[j]) + Math.abs(vnPosY[i] - vnPosY[j]);
        const rc = DIST_COST_FLAT[vnCells[i] * CELL_COUNT + vnCells[j]];
        outFeats[pOff] = (md < 24 ? md : 24) / 24.0;
        outFeats[pOff + 1] = (rc < 24 ? rc : 24) / 24.0;
      }
      pOff += 2;
    }
  }
  // Directed pairs (12 * 3 = 36): (a -> t) for a !== t
  for (let a = 0; a < 4; a++) {
    for (let t = 0; t < 4; t++) {
      if (a === t) continue;
      if (a < aliveCount && t < aliveCount) {
        const pi = a * 4 + t;
        outFeats[pOff] = vnPairKillRolls[pi] / 6.0;
        outFeats[pOff + 1] = vnPairDmgSum[pi] / 12.0;
        outFeats[pOff + 2] = vnPairCraftExtraDmg[pi] / 12.0;
      }
      pOff += 3;
    }
  }
  return aliveCount;
}

// === ネットワーク初期化 ===
function makeRandn(seed) {
  const rng = Sim.createRng(seed);
  return () => {
    let u = 0, v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  };
}

function initWeights(rows, cols, randn, scaleMult = 1.0) {
  const arr = new Float32Array(rows * cols);
  const scale = Math.sqrt(2.0 / cols) * scaleMult;
  for (let i = 0; i < arr.length; i++) arr[i] = randn() * scale;
  return arr;
}

function createRandomMultiNet(seed = 20261191) {
  const randn = makeRandn(seed);
  return {
    kind: 'multi',
    inDim: MULTI_IN_DIM, h1Dim: MULTI_H1, h2Dim: MULTI_H2, h3Dim: MULTI_H3, outDim: MULTI_OUT, alpha: LEAKY_ALPHA,
    W1: initWeights(MULTI_H1, MULTI_IN_DIM, randn), b1: new Float32Array(MULTI_H1),
    W2: initWeights(MULTI_H2, MULTI_H1, randn, 0.7), b2: new Float32Array(MULTI_H2),
    W3: initWeights(MULTI_H3, MULTI_H2, randn), b3: new Float32Array(MULTI_H3),
    W4: initWeights(MULTI_OUT, MULTI_H3, randn, 0.5), b4: new Float32Array(MULTI_OUT)
  };
}

function createRandomDuelNet(seed = 20261192) {
  const randn = makeRandn(seed);
  return {
    kind: 'duel',
    inDim: DUEL_IN_DIM, h1Dim: DUEL_H1, h2Dim: DUEL_H2, h3Dim: DUEL_H3, outDim: DUEL_OUT, alpha: LEAKY_ALPHA,
    W1: initWeights(DUEL_H1, DUEL_IN_DIM, randn), b1: new Float32Array(DUEL_H1),
    W2: initWeights(DUEL_H2, DUEL_H1, randn, 0.7), b2: new Float32Array(DUEL_H2),
    W3: initWeights(DUEL_H3, DUEL_H2, randn), b3: new Float32Array(DUEL_H3),
    W4: initWeights(DUEL_OUT, DUEL_H3, randn, 0.5), b4: new Float32Array(DUEL_OUT)
  };
}

function createRandomPolicyNet(seed = 20261193) {
  const randn = makeRandn(seed);
  return {
    kind: 'policy',
    inDim: POLICY_IN_DIM, h1Dim: POLICY_H1, alpha: LEAKY_ALPHA,
    W1: initWeights(POLICY_H1, POLICY_IN_DIM, randn), b1: new Float32Array(POLICY_H1),
    W2: initWeights(1, POLICY_H1, randn, 0.5), b2: new Float32Array(1)
  };
}

function createRandomBundle(seed = 20261190) {
  return {
    duel: createRandomDuelNet(seed + 1),
    multi: createRandomMultiNet(seed + 2),
    policy: createRandomPolicyNet(seed + 3)
  };
}

// === 推論関数 ===
function forwardDuelProb(duelNet, feats) {
  const { W1, b1, W2, b2, W3, b3, W4, b4 } = duelNet;
  const h1 = vnDuelH1, h2 = vnDuelH2, h3 = vnDuelH3;
  for (let i = 0; i < DUEL_H1; i++) {
    const off = i * DUEL_IN_DIM;
    let s = b1[i];
    for (let j = 0; j < DUEL_IN_DIM; j++) {
      const x = feats[j];
      if (x !== 0) s += W1[off + j] * x;
    }
    h1[i] = s > 0 ? s : s * LEAKY_ALPHA;
  }
  // Residual block: h2 = LeakyReLU(W2 * h1 + b2) + h1
  for (let i = 0; i < DUEL_H2; i++) {
    const off = i * DUEL_H1;
    let s = b2[i];
    for (let j = 0; j < DUEL_H1; j++) s += W2[off + j] * h1[j];
    h2[i] = (s > 0 ? s : s * LEAKY_ALPHA) + h1[i];
  }
  for (let i = 0; i < DUEL_H3; i++) {
    const off = i * DUEL_H2;
    let s = b3[i];
    for (let j = 0; j < DUEL_H2; j++) s += W3[off + j] * h2[j];
    h3[i] = s > 0 ? s : s * LEAKY_ALPHA;
  }
  let z = b4[0];
  for (let j = 0; j < DUEL_H3; j++) z += W4[j] * h3[j];
  return 1.0 / (1.0 + Math.exp(-Math.max(-20, Math.min(20, z))));
}

function forwardMultiSlotProbs(multiNet, feats, aliveCount, outSlotProbs) {
  const { W1, b1, W2, b2, W3, b3, W4, b4 } = multiNet;
  const h1 = vnMultiH1, h2 = vnMultiH2, h3 = vnMultiH3, logits = vnMultiLogits;
  for (let i = 0; i < MULTI_H1; i++) {
    const off = i * MULTI_IN_DIM;
    let s = b1[i];
    for (let j = 0; j < MULTI_IN_DIM; j++) {
      const x = feats[j];
      if (x !== 0) s += W1[off + j] * x;
    }
    h1[i] = s > 0 ? s : s * LEAKY_ALPHA;
  }
  // Residual block: h2 = LeakyReLU(W2 * h1 + b2) + h1
  for (let i = 0; i < MULTI_H2; i++) {
    const off = i * MULTI_H1;
    let s = b2[i];
    for (let j = 0; j < MULTI_H1; j++) s += W2[off + j] * h1[j];
    h2[i] = (s > 0 ? s : s * LEAKY_ALPHA) + h1[i];
  }
  for (let i = 0; i < MULTI_H3; i++) {
    const off = i * MULTI_H2;
    let s = b3[i];
    for (let j = 0; j < MULTI_H2; j++) s += W3[off + j] * h2[j];
    h3[i] = s > 0 ? s : s * LEAKY_ALPHA;
  }
  let maxZ = -1e30;
  for (let i = 0; i < aliveCount; i++) {
    const off = i * MULTI_H3;
    let s = b4[i];
    for (let j = 0; j < MULTI_H3; j++) s += W4[off + j] * h3[j];
    logits[i] = s;
    if (s > maxZ) maxZ = s;
  }
  let expSum = 0;
  for (let i = 0; i < aliveCount; i++) {
    const e = Math.exp(logits[i] - maxZ);
    outSlotProbs[i] = e;
    expSum += e;
  }
  const invSum = expSum > 0 ? 1.0 / expSum : (1.0 / aliveCount);
  for (let i = 0; i < aliveCount; i++) outSlotProbs[i] *= invSum;
  for (let i = aliveCount; i < 4; i++) outSlotProbs[i] = 0.0;
}

function predictWinProbs(bundle, state, outProbs = null) {
  const probs = outProbs || new Float32Array(4);
  probs[0] = 0; probs[1] = 0; probs[2] = 0; probs[3] = 0;
  if (state.winner !== null && state.winner !== undefined) {
    probs[state.winner] = 1.0;
    return probs;
  }
  // 生存数チェックを先に行って適切なバッファへ抽出
  let acQuick = 0, lastIdx = -1;
  for (let i = 0; i < 4; i++) if (state.players[i].alive) { acQuick++; lastIdx = i; }
  if (acQuick === 0) return probs;
  if (acQuick === 1) { probs[lastIdx] = 1.0; return probs; }

  if (acQuick === 2) {
    extractFeatures(state, vnInferDuelFeats, vnInferSlots);
    const p0 = forwardDuelProb(bundle.duel, vnInferDuelFeats);
    probs[vnInferSlots[0]] = p0;
    probs[vnInferSlots[1]] = 1.0 - p0;
    return probs;
  }
  extractFeatures(state, vnInferMultiFeats, vnInferSlots);
  forwardMultiSlotProbs(bundle.multi, vnInferMultiFeats, acQuick, vnTmpSlotProbs);
  for (let s = 0; s < acQuick; s++) probs[vnInferSlots[s]] = vnTmpSlotProbs[s];
  return probs;
}

function forwardPolicyLogit(policyNet, feats, featOff = 0) {
  const { W1, b1, W2, b2 } = policyNet;
  const h1 = vnPolH1;
  for (let i = 0; i < POLICY_H1; i++) {
    const off = i * POLICY_IN_DIM;
    let s = b1[i];
    for (let j = 0; j < POLICY_IN_DIM; j++) {
      const x = feats[featOff + j];
      if (x !== 0) s += W1[off + j] * x;
    }
    h1[i] = s > 0 ? s : s * LEAKY_ALPHA;
  }
  let z = b2[0];
  for (let j = 0; j < POLICY_H1; j++) z += W2[j] * h1[j];
  return z;
}

// セル種別高速テーブル（PolicyNet 行動特徴用）
const VN9_CELL_TYPE_ID = new Uint8Array(CELL_COUNT);
for (let c = 0; c < CELL_COUNT; c++) {
  const t = cellType(c % C, (c / C) | 0);
  if (t === 'water') VN9_CELL_TYPE_ID[c] = 1;
  else if (t === 'forest') VN9_CELL_TYPE_ID[c] = 2;
  else if (t === 'mountain') VN9_CELL_TYPE_ID[c] = 3;
  else if (t === 'village') VN9_CELL_TYPE_ID[c] = 4;
  else if (t === 'crown') VN9_CELL_TYPE_ID[c] = 5;
}

/**
 * 候補プラン配列 plans[0..M-1] の各候補に対する 28 次元行動特徴量を outFlat に書き込む
 */
function extractActionFeatures(plans, state, playerIndex, outFlat) {
  const M = plans.length;
  if (M === 0) return;
  let topScore = -1e18, secScore = -1e18, topIdx = 0, minThreat = 1e18;
  for (let i = 0; i < M; i++) {
    const sc = plans[i].score;
    if (sc > topScore) { secScore = topScore; topScore = sc; topIdx = i; }
    else if (sc > secScore) { secScore = sc; }
    const th = plans[i].threat || 0;
    if (th < minThreat) minThreat = th;
  }
  if (secScore < -1e17) secScore = topScore;

  const me = state.players[playerIndex];
  let aliveCount = 0;
  const ex = [], ey = [];
  for (let i = 0; i < 4; i++) {
    const q = state.players[i];
    if (!q.alive) continue;
    aliveCount++;
    if (i !== playerIndex) { ex.push(q.pos[0]); ey.push(q.pos[1]); }
  }
  const nE = ex.length;
  const crownRem = (5 - (state.round % 5)) % 5;
  const isCrownSoon = crownRem <= 1 ? 1.0 : 0.0;
  const isDuel = aliveCount === 2 ? 1.0 : 0.0;
  const meHp1 = me.heart === 1 ? 1.0 : 0.0;
  const meWLen = me.weapons.length / 3.0;
  const meResSum = Math.min(16, me.res.squirrel + me.res.wood + me.res.iron + me.res.powder + me.res.crystal) / 16.0;

  for (let i = 0; i < M; i++) {
    const pl = plans[i];
    const o = i * POLICY_IN_DIM;
    const cell = pl.cell !== undefined ? pl.cell : (pl.y * C + pl.x);
    const tid = VN9_CELL_TYPE_ID[cell];
    const th = pl.threat || 0;
    const atk = pl.attack;
    let atkDmg = 0, atkLeavesOne = 0;
    if (atk) {
      const wn = atk.weapon;
      atkDmg = (wn === '剣' || wn === '魔法の杖' || wn === '銃砲') ? 2 : 1;
      if (!atk.killedMask && atk.targetIndex >= 0 && state.players[atk.targetIndex]) {
        if (state.players[atk.targetIndex].heart - atkDmg === 1) atkLeavesOne = 1.0;
      }
    }
    let minED = 16;
    for (let e = 0; e < nE; e++) {
      const d = Math.abs(pl.x - ex[e]) + Math.abs(pl.y - ey[e]);
      if (d < minED) minED = d;
    }
    const marginRef = (i === topIdx) ? secScore : topScore;
    outFlat[o + 0] = Math.max(-2.0, (pl.score - topScore) / 20.0);
    outFlat[o + 1] = i === topIdx ? 1.0 : 0.0;
    outFlat[o + 2] = Math.max(-1.0, Math.min(1.0, (pl.score - marginRef) / 10.0));
    outFlat[o + 3] = Math.min(th, 30.0) / 15.0;
    outFlat[o + 4] = Math.min(th - minThreat, 30.0) / 15.0;
    outFlat[o + 5] = atk ? 1.0 : 0.0;
    outFlat[o + 6] = (atk && atk.killedMask) ? 1.0 : 0.0;
    outFlat[o + 7] = atkDmg * 0.5;
    outFlat[o + 8] = atk ? Math.max(-1.0, Math.min(3.0, atk.score / 20.0)) : 0.0;
    outFlat[o + 9] = (atk && atk.knockEnemyIdx >= 0) ? 1.0 : 0.0;
    outFlat[o + 10] = atkLeavesOne;
    outFlat[o + 11] = tid === 4 ? 1.0 : 0.0;
    outFlat[o + 12] = (pl._crafted && pl._crafted.netScore) ? Math.min(2.0, pl._crafted.netScore / 15.0) : 0.0;
    outFlat[o + 13] = (pl.craft ? pl.craft.length : 0) / 3.0;
    outFlat[o + 14] = tid === 2 ? 1.0 : 0.0;
    outFlat[o + 15] = tid === 3 ? 1.0 : 0.0;
    outFlat[o + 16] = pl.crownWinProb || 0.0;
    outFlat[o + 17] = Math.min(2.5, (pl.crownScore || 0) / 15.0);
    outFlat[o + 18] = pl.shoeUses !== undefined ? pl.shoeUses : (pl.shoe ? 1.0 : 0.0);
    outFlat[o + 19] = (pl.ropeUses !== undefined ? pl.ropeUses : (pl.rope ? 1.0 : 0.0)) * 0.5;
    outFlat[o + 20] = CENTER_DIST[cell] / 12.0;
    outFlat[o + 21] = minED / 16.0;
    outFlat[o + 22] = isDuel;
    outFlat[o + 23] = isCrownSoon;
    outFlat[o + 24] = meHp1;
    outFlat[o + 25] = meWLen;
    outFlat[o + 26] = pl._isVariant ? 1.0 : 0.0;
    outFlat[o + 27] = meResSum;
  }
}

const vnTmpActFeats = new Float32Array(64 * POLICY_IN_DIM);
function scorePlansWithPolicyNet(policyNet, plans, state, playerIndex, outLogits) {
  const M = plans.length;
  if (M === 0 || !policyNet) return;
  const buf = M <= 64 ? vnTmpActFeats : new Float32Array(M * POLICY_IN_DIM);
  extractActionFeatures(plans, state, playerIndex, buf);
  for (let i = 0; i < M; i++) {
    outLogits[i] = forwardPolicyLogit(policyNet, buf, i * POLICY_IN_DIM);
  }
}

// === Int16 テンソル単位量子化パッキング（精度劣化 < 1e-4、サイズ約半分） ===
function packTensorsInt16(weightArrs, biasArrs) {
  let bytes = 0;
  for (let i = 0; i < weightArrs.length; i++) bytes += 4 + weightArrs[i].length * 2;
  for (let i = 0; i < biasArrs.length; i++) bytes += biasArrs[i].length * 4;
  const buf = Buffer.allocUnsafe(bytes);
  let off = 0;
  for (let i = 0; i < weightArrs.length; i++) {
    const w = weightArrs[i];
    let maxAbs = 0;
    for (let j = 0; j < w.length; j++) { const a = Math.abs(w[j]); if (a > maxAbs) maxAbs = a; }
    const scale = maxAbs > 1e-12 ? maxAbs / 32767.0 : 1.0;
    const inv = 1.0 / scale;
    buf.writeFloatLE(scale, off); off += 4;
    for (let j = 0; j < w.length; j++) {
      let q = Math.round(w[j] * inv);
      if (q > 32767) q = 32767; else if (q < -32767) q = -32767;
      buf.writeInt16LE(q, off); off += 2;
    }
  }
  for (let i = 0; i < biasArrs.length; i++) {
    const b = biasArrs[i];
    for (let j = 0; j < b.length; j++) { buf.writeFloatLE(b[j], off); off += 4; }
  }
  return buf.toString('base64');
}

function unpackTensorsInt16(b64, weightLens, biasLens) {
  const buf = Buffer.from(b64, 'base64');
  let off = 0;
  const weights = [];
  for (let i = 0; i < weightLens.length; i++) {
    const len = weightLens[i];
    const scale = buf.readFloatLE(off); off += 4;
    const arr = new Float32Array(len);
    for (let j = 0; j < len; j++) { arr[j] = buf.readInt16LE(off) * scale; off += 2; }
    weights.push(arr);
  }
  const biases = [];
  for (let i = 0; i < biasLens.length; i++) {
    const len = biasLens[i];
    const arr = new Float32Array(len);
    for (let j = 0; j < len; j++) { arr[j] = buf.readFloatLE(off); off += 4; }
    biases.push(arr);
  }
  return { weights, biases };
}

function packBundleInt16(bundle) {
  const duelB64 = packTensorsInt16(
    [bundle.duel.W1, bundle.duel.W2, bundle.duel.W3, bundle.duel.W4],
    [bundle.duel.b1, bundle.duel.b2, bundle.duel.b3, bundle.duel.b4]
  );
  const multiB64 = packTensorsInt16(
    [bundle.multi.W1, bundle.multi.W2, bundle.multi.W3, bundle.multi.W4],
    [bundle.multi.b1, bundle.multi.b2, bundle.multi.b3, bundle.multi.b4]
  );
  const policyB64 = bundle.policy
    ? packTensorsInt16([bundle.policy.W1, bundle.policy.W2], [bundle.policy.b1, bundle.policy.b2])
    : null;
  return { duelB64, multiB64, policyB64 };
}

function unpackBundleInt16(packed) {
  const d = unpackTensorsInt16(
    packed.duelB64,
    [DUEL_H1 * DUEL_IN_DIM, DUEL_H2 * DUEL_H1, DUEL_H3 * DUEL_H2, DUEL_OUT * DUEL_H3],
    [DUEL_H1, DUEL_H2, DUEL_H3, DUEL_OUT]
  );
  const m = unpackTensorsInt16(
    packed.multiB64,
    [MULTI_H1 * MULTI_IN_DIM, MULTI_H2 * MULTI_H1, MULTI_H3 * MULTI_H2, MULTI_OUT * MULTI_H3],
    [MULTI_H1, MULTI_H2, MULTI_H3, MULTI_OUT]
  );
  let policy = null;
  if (packed.policyB64) {
    const p = unpackTensorsInt16(packed.policyB64, [POLICY_H1 * POLICY_IN_DIM, POLICY_H1], [POLICY_H1, 1]);
    policy = {
      kind: 'policy', inDim: POLICY_IN_DIM, h1Dim: POLICY_H1, alpha: LEAKY_ALPHA,
      W1: p.weights[0], W2: p.weights[1], b1: p.biases[0], b2: p.biases[1]
    };
  }
  return {
    duel: {
      kind: 'duel', inDim: DUEL_IN_DIM, h1Dim: DUEL_H1, h2Dim: DUEL_H2, h3Dim: DUEL_H3, outDim: DUEL_OUT, alpha: LEAKY_ALPHA,
      W1: d.weights[0], W2: d.weights[1], W3: d.weights[2], W4: d.weights[3],
      b1: d.biases[0], b2: d.biases[1], b3: d.biases[2], b4: d.biases[3]
    },
    multi: {
      kind: 'multi', inDim: MULTI_IN_DIM, h1Dim: MULTI_H1, h2Dim: MULTI_H2, h3Dim: MULTI_H3, outDim: MULTI_OUT, alpha: LEAKY_ALPHA,
      W1: m.weights[0], W2: m.weights[1], W3: m.weights[2], W4: m.weights[3],
      b1: m.biases[0], b2: m.biases[1], b3: m.biases[2], b4: m.biases[3]
    },
    policy
  };
}

function saveBundleJson(filePath, bundle, meta = {}) {
  const packed = packBundleInt16(bundle);
  const payload = {
    version: 'v9.0',
    quantization: 'int16_per_tensor',
    arch: {
      duel: { inDim: DUEL_IN_DIM, h1: DUEL_H1, h2: DUEL_H2, h3: DUEL_H3, out: DUEL_OUT, residual: true },
      multi: { inDim: MULTI_IN_DIM, h1: MULTI_H1, h2: MULTI_H2, h3: MULTI_H3, out: MULTI_OUT, residual: true },
      policy: bundle.policy ? { inDim: POLICY_IN_DIM, h1: POLICY_H1, out: 1 } : null,
      alpha: LEAKY_ALPHA
    },
    meta,
    ...packed
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
}

function loadBundleJson(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const bundle = unpackBundleInt16(raw);
  bundle.meta = raw.meta || {};
  return bundle;
}

// === ブラウザ版 ValueNet v9 + PolicyNet v9 スタンドアロンJSコード生成 ===
function getBrowserValueNetCode(bundle) {
  const packed = packBundleInt16(bundle);
  return `
// === v9.0 分離 Residual MLP ValueNet (Duel 123->96->96R->48->1 / Multi 246->128->128R->64->4) + PolicyNet ===
const VN9_MULTI_GLOBAL = ${MULTI_GLOBAL_DIM}, VN9_PLAYER_DIM = ${PLAYER_DIM};
const VN9_MULTI_IN = ${MULTI_IN_DIM}, VN9_MULTI_H1 = ${MULTI_H1}, VN9_MULTI_H2 = ${MULTI_H2}, VN9_MULTI_H3 = ${MULTI_H3}, VN9_MULTI_OUT = ${MULTI_OUT};
const VN9_DUEL_GLOBAL = ${DUEL_GLOBAL_DIM}, VN9_DUEL_IN = ${DUEL_IN_DIM}, VN9_DUEL_H1 = ${DUEL_H1}, VN9_DUEL_H2 = ${DUEL_H2}, VN9_DUEL_H3 = ${DUEL_H3};
const VN9_POL_IN = ${POLICY_IN_DIM}, VN9_POL_H1 = ${POLICY_H1}, VN9_ALPHA = ${LEAKY_ALPHA};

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

const VN9_DUEL_B64 = "${packed.duelB64}";
const VN9_MULTI_B64 = "${packed.multiB64}";
const VN9_POL_B64 = ${packed.policyB64 ? `"${packed.policyB64}"` : 'null'};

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
`;
}

module.exports = {
  MULTI_GLOBAL_DIM, PLAYER_DIM, MULTI_PAIR_UNORD_DIM, MULTI_PAIR_DIR_DIM,
  MULTI_IN_DIM, MULTI_H1, MULTI_H2, MULTI_H3, MULTI_OUT,
  DUEL_GLOBAL_DIM, DUEL_PAIR_DIFF_DIM,
  DUEL_IN_DIM, DUEL_H1, DUEL_H2, DUEL_H3, DUEL_OUT,
  POLICY_IN_DIM, POLICY_H1, LEAKY_ALPHA,
  VILLAGE_CELLS, DIST_COST_FLAT,
  extractFeatures,
  extractActionFeatures,
  scorePlansWithPolicyNet,
  createRandomMultiNet,
  createRandomDuelNet,
  createRandomPolicyNet,
  createRandomBundle,
  forwardDuelProb,
  forwardMultiSlotProbs,
  forwardPolicyLogit,
  predictWinProbs,
  packBundleInt16,
  unpackBundleInt16,
  saveBundleJson,
  loadBundleJson,
  getBrowserValueNetCode
};

/* 素材サバイバル CPU v8.2:
 *  - v8.1 探索エンジン + 厳密王冠評価エンジン上で、
 *    69パラメータ同時進化学習済み重み (v8_2_weights.json) と
 *    Expert Iteration 第2世代 ValueNet (v8_2_valuenet.json) を搭載。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PolicyV81 = require('./cpu_policy_v8_1.js');
const VN = require('./value_net_v8_1.js');

const DEFAULT_SEARCH_CONFIG = {
  ...PolicyV81.DEFAULT_SEARCH_CONFIG
};

function loadV82Weights(filePath = path.join(__dirname, 'v8_2_weights.json')) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return { weights: raw.weights, crownParams: raw.crownParams, meta: raw.meta || {} };
}

function createPolicy(customWeights = null, valueNet = null, customSearchConfig = {}, customCrownParams = null, noiseScale = 0.0) {
  let w = customWeights;
  let cp = customCrownParams;
  if (!w || !cp) {
    const loaded = loadV82Weights();
    if (!w) w = loaded.weights;
    if (!cp) cp = loaded.crownParams;
  }
  let net = valueNet;
  if (!net) {
    net = VN.loadNetJson(path.join(__dirname, 'v8_2_valuenet.json'));
  }
  const cfg = { ...DEFAULT_SEARCH_CONFIG, ...customSearchConfig };
  return PolicyV81.createPolicy(w, net, cfg, cp, noiseScale);
}

/**
 * ブラウザ版スタンドアロンJS (cpu_ai_v8_2_evolved.js) を生成
 * window.MaterialSurvivalAIs['v8.2'] として登録（v8.1/v8.0 等には一切干渉しない）
 */
function exportBrowserAI(weights, crownParams, valueNet, searchConfig = DEFAULT_SEARCH_CONFIG) {
  let src = PolicyV81.exportBrowserAI(weights, valueNet, searchConfig, crownParams);
  src = src
    .replace(
      "/* 素材サバイバル CPU v8.1 (厳密王冠勝率・防衛スイング + 動的ホライゾンUCB探索 + ValueNet v8.1) */",
      "/* 素材サバイバル CPU v8.2 (69パラメータ進化重み + 厳密王冠勝率 + 動的ホライゾンUCB探索 + ValueNet v8.2) */"
    )
    .replace(
      "id: 'v8.1', label: 'v8.1 王冠戦略・ValueNet (最強)', version: '8.1.0-crown-valuenet'",
      "id: 'v8.2', label: 'v8.2 進化重み・ValueNet (最強)', version: '8.2.0-evolved-crown'"
    )
    .replace(
      "mode: 'VN8.1-Expectimax'",
      "mode: 'VN8.2-Expectimax'"
    )
    .replace(
      "mode: 'VN8.1-H' + H",
      "mode: 'VN8.2-H' + H"
    )
    .replace(
      "p.name + 'のv8.1探索 '",
      "p.name + 'のv8.2探索 '"
    )
    .replace(
      "window.MaterialSurvivalAIs['v8.1'] = AI;",
      "window.MaterialSurvivalAIs['v8.2'] = AI;"
    );
  return src;
}

module.exports = {
  DEFAULT_SEARCH_CONFIG,
  loadV82Weights,
  createPolicy,
  exportBrowserAI
};

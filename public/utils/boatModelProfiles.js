/* 船体网格精度独立于水面、Canvas分辨率和姿态刷新频率。只按需加载选中的GLB。 */
'use strict';
const BOAT_MODELS = Object.freeze({
  low: Object.freeze({ url: 'assets/boat_final_v8_low.glb', label: '低画质船体' }),
  high: Object.freeze({ url: 'assets/boat_final_v8_high.glb', label: '高画质船体' })
});
const DEFAULT_MODEL_QUALITY = 'low';
module.exports = { BOAT_MODELS, DEFAULT_MODEL_QUALITY };

/* 航线几何统一使用 WGS84，真北为 0°、顺时针增加。地图偏移不得参与控制。 */
'use strict';
const R = 6371008.8, RAD = Math.PI / 180;
const wrap = angle => (angle % 360 + 360) % 360;
/* 罗盘角差取最短方向，跨越 359°/0° 时仍得到小角差；正值表示顺时针修正。 */
const angleError = (target, actual) => (target - actual + 540) % 360 - 180;
function distance(a, b) {
  /* 输入{latitude,longitude}为十进制度，内部换rad，用Haversine球面公式返回米。
     浮点舍入可能使h略超[0,1]，先夹紧，避免合法的极近/极远点产生NaN。 */
  const lat = (b.latitude - a.latitude) * RAD, lon = (b.longitude - a.longitude) * RAD;
  const h = Math.sin(lat / 2) ** 2 + Math.cos(a.latitude * RAD) * Math.cos(b.latitude * RAD) * Math.sin(lon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(Math.max(0, Math.min(1, h))));
}
function bearing(a, b) {
  /* 返回从a看向b的初始真北方位角：[0,360)，东向约90°、南向约180°。
     这是两点之间的几何方向；不是船头传感器航向，也不从速度推测船头。 */
  const d = (b.longitude - a.longitude) * RAD, x = a.latitude * RAD, y = b.latitude * RAD;
  return wrap(Math.atan2(Math.sin(d) * Math.cos(y), Math.cos(x) * Math.sin(y) - Math.sin(x) * Math.cos(y) * Math.cos(d)) / RAD);
}
function destination(a, heading, meters) {
  /* 已知起点、真北方位角和距离，沿球面大圆求目标点；经度归一化到[-180,180)。
     用于构造前视瞄准点，不创建/保存任务航点，不能把瞄准点当到点终止条件。 */
  const d = meters / R, h = heading * RAD, lat = a.latitude * RAD;
  const y = Math.asin(Math.sin(lat) * Math.cos(d) + Math.cos(lat) * Math.sin(d) * Math.cos(h));
  const x = a.longitude * RAD + Math.atan2(Math.sin(h) * Math.sin(d) * Math.cos(lat), Math.cos(d) - Math.sin(lat) * Math.sin(y));
  return {latitude: y / RAD, longitude: (x / RAD + 540) % 360 - 180};
}
// 沿当前航段向前看，修正横向偏差；超越终点仍返回终点，不能跳过未到达的航点。
/* alongM 是从航段起点起算的沿线距离，crossM 是横向偏差（航段右侧为正），单位均为米。
   瞄准点落在当前航段上；到点判定和切换下一航点由调用方单独处理。 */
function guide(position, start, end, lookAheadM) {
  const lengthM = distance(start, end), d = distance(start, position) / R;
  const delta = angleError(bearing(start, position), bearing(start, end)) * RAD;
  const alongM = Math.atan2(Math.sin(d) * Math.cos(delta), Math.cos(d)) * R;
  const crossM = Math.asin(Math.max(-1, Math.min(1, Math.sin(d) * Math.sin(delta)))) * R;
  const aim = destination(start, bearing(start, end), Math.min(lengthM, Math.max(0, alongM) + lookAheadM));
  /* 把当前船位投影到航段得到alongM，再向前lookAheadM并限制在终点内。
     heading指向瞄准点，distanceM仍是距真正终点的距离：前视点不能提前触发到达。
     前视距离增大通常更平缓，减小通常更贴线；外层还负责速度与横向偏差保护。 */
  return {heading: bearing(position, aim), distanceM: distance(position, end), crossM, alongM, lengthM};
}
module.exports = {distance, bearing, destination, guide, wrap, angleError};

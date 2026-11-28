/* 云端参数信封只允许完整 v5 参数帧，不接受浏览器提供的原始 MQTT 数据。 */
'use strict';
const P=require('../public/utils/uart4Protocol');
const algorithms=require('../public/utils/controlAlgorithm');
const optimal=require('../public/utils/optimalParameters');
const {HEADING_PARAMETER_RANGES}=require('../public/utils/headingParameters');
const RANGES=Object.freeze({feedforwardX2PerMps:[0,200],kpX2PerMps:[0,1000],kiX2PerMpsS:[0,1000],kdX2PerMps2:[0,1000],
  integralLimitX2:[0,200],correctionLimitX2:[0,200],outputLimitX2:[1,200],outputSlewStepX2:[1,200],turnAtFullSpeedPercent:[0,100],
  motor1Reversed:[0,1],motor2Reversed:[0,1],maxTargetMmS:[100,20000],targetSlewStepMmS:[1,400],...HEADING_PARAMETER_RANGES});
const KINDS=new Set(['read','write','flash','algorithm',...Object.keys(optimal.kinds)]);
function validateValues(values){
  if(!values||typeof values!=='object'||Array.isArray(values)||Object.keys(values).length!==20||Object.keys(values).some(key=>!Object.hasOwn(RANGES,key)))throw Error('参数必须包含完整的20项字段');
  for(const [key,[min,max]]of Object.entries(RANGES))if(typeof values[key]!=='number'||!Number.isInteger(values[key])||values[key]<min||values[key]>max)throw Error('参数 '+key+' 超出允许范围');
  return values;
}
function validateOperation(kind,values){
  if(!KINDS.has(kind))throw Error('参数操作类型不正确');
  if(kind==='read'||kind==='optimalRead'){if(values!==undefined)throw Error('读取参数不能附带写入值');}
  else if(kind==='optimalWrite'||kind==='optimalFlash')optimal.validate(values);
  else if(kind==='algorithm'){
    if(!values||typeof values!=='object'||Array.isArray(values)||Object.keys(values).length!==1||
      !Object.hasOwn(values,'algorithm')||![0,1].includes(values.algorithm))throw Error('控制算法字段不正确');
  }else validateValues(values);
}
function capability(payload){
  if(!Buffer.isBuffer(payload)||payload.length>256)return null;
  try{const value=JSON.parse(payload.toString('utf8'));if(!value||value.version!==1||typeof value.token!=='string'||!(/^[0-9a-f]{16}$/).test(value.token)||!Number.isInteger(value.uptimeMs)||value.uptimeMs<0||value.uptimeMs>0xffffffff||Object.keys(value).some(key=>!['version','token','uptimeMs','algorithm','lqr','optimalParameters'].includes(key)))return null;
    if(('algorithm'in value||'lqr'in value)&&(![0,1].includes(value.algorithm)||typeof value.lqr!=='boolean'||value.algorithm===1&&!value.lqr))return null;
    if('optimalParameters'in value&&(value.optimalParameters!==1||!('algorithm'in value)))return null;
    return {token:value.token,uptimeMs:value.uptimeMs,...('algorithm'in value?{algorithm:value.algorithm,lqr:value.lqr}:{}),...('optimalParameters'in value?{optimalParameters:1}:{})};}catch(_){return null;}
}
// PID、算法切换与LQR参数复用56字节信封但有不同消息类型，按kind明确选择编码器。
// LQR响应不能由普通0x90参数响应替代，外层服务器序号仍用于关联这一次请求。
function commandFrame(kind,sequence,values){validateOperation(kind,values);return Buffer.from(kind.startsWith('optimal')?optimal.command(kind,sequence,values):kind==='algorithm'?algorithms.command(sequence,values.algorithm):kind==='read'?P.encodeParameterReadRequest(sequence):kind==='flash'?P.encodeParameterSaveRequest(sequence,values):P.encodeParameterWriteRequest(sequence,values));}
/* BPC1外壳固定16字节：0..3 magic，4..11八字节token，12..15设备能力tick（小端）。
   后接完整56字节参数帧，总计72字节；内层请求序号位于整体22..25。
   外壳隔离当前设备会话，内层类型/CRC/序号负责布局完整性及本次操作匹配。 */
function envelope(token,uptimeMs,frame){const result=Buffer.alloc(72);result.write('BPC1',0,'ascii');Buffer.from(token,'hex').copy(result,4);result.writeUInt32LE(uptimeMs,12);frame.copy(result,16);return result;}
// 仅为本次事务保留诊断，不接纳坏帧，也不保存令牌或原始报文到日志。
function responseProblem(payload,pending){
  if(!pending.kind.startsWith('optimal')||!Buffer.isBuffer(payload)||payload.length!==72||payload.toString('ascii',0,4)!=='BPC1'||
    payload.subarray(4,12).toString('hex')!==pending.token||payload.readUInt32LE(12)!==pending.uptimeMs||payload.readUInt32LE(22)!==pending.sequence)return '';
  return optimal.inspectResponse(payload.subarray(16)).error;
}
function timeoutMessage(pending){
  if(!pending.kind.startsWith('optimal'))return '参数响应超时，结果未知，请读取确认后再试';
  const operation={optimalRead:'读取LQR参数',optimalWrite:'写入LQR参数',optimalFlash:'保存LQR参数到Flash'}[pending.kind];
  return operation+'响应超时：服务器未收到匹配本次请求的有效LQR响应（0x92）'+
    '；请核对船端固件、服务器和网页版本是否配套，结果未知，请读取确认后再试';
}
function response(payload){
  /* 此函数验证并分类报文，不在此判断“是否是当前等待的响应”。
     调用方还必须比较token/uptimeMs/sequence/kind；status非0也可是一份合法拒绝响应。
     返回frame复制内容，防止上游复用接收Buffer后改变已确认的事务结果。 */
  if(!Buffer.isBuffer(payload)||payload.length!==72||payload.toString('ascii',0,4)!=='BPC1')return null;
  const frame=payload.subarray(16),decoded=optimal.response(frame)||algorithms.response(frame)||P.decodeParameterFrame(frame);if(!decoded)return null;
  // 错误响应也必须带合法当前参数；状态交给调用方显示，不伪装成写入成功。
  if(decoded.parameters)try{(decoded.messageType===0x92?optimal.validate:validateValues)(decoded.parameters);}catch(_){return null;}
  return {token:payload.subarray(4,12).toString('hex'),uptimeMs:payload.readUInt32LE(12),sequence:decoded.requestSequence,frame:Buffer.from(frame),status:decoded.status,
    kind:decoded.messageType===0x92?'optimal':decoded.messageType===0x91?'algorithm':'parameters',...(decoded.messageType===0x91?{algorithm:decoded.algorithm}:{})};
}
module.exports={RANGES,validateValues,validateOperation,capability,commandFrame,envelope,response,responseProblem,timeoutMessage};

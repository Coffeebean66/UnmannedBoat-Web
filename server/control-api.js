/* 只接受同源管理员/驾驶员请求，所有租约归属绑定账户会话和浏览器实例。 */
'use strict';
const {ControlService,DEVICE}=require('./control-service');
const P=require('./control-protocol');
const {canOperate}=require('./account-permissions');
const fault=(status,message)=>Object.assign(Error(message),{status});
// 流式累计时也检查大小，不能只信Content-Length；请求中断/超时都只结束本次读取。
function readJson(req,limit=1024){
  if(!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type']||'')))return Promise.reject(fault(415,'驾驶请求必须使用JSON'));
  if(Number(req.headers['content-length'])>limit)return Promise.reject(fault(413,'驾驶请求过大'));
  return new Promise((resolve,reject)=>{
    let size=0,done=false;const chunks=[];
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);req.removeListener('data',data);req.removeListener('end',end);req.removeListener('aborted',abort);req.removeListener('error',abort);error?reject(error):resolve(value);};
    const data=chunk=>{size+=chunk.length;if(size>limit)return finish(fault(413,'驾驶请求过大'));chunks.push(chunk);};
    const end=()=>{try{finish(null,JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch(_){finish(fault(400,'驾驶请求格式不正确'));}};
    const abort=()=>finish(fault(400,'驾驶请求已中断'));
    const timer=setTimeout(()=>finish(fault(408,'驾驶请求超时，未执行')),1000);timer.unref?.();
    req.on('data',data);req.once('end',end);req.once('aborted',abort);req.once('error',abort);
  });
}
function createControlApi({bridge,accounts,service,serviceOptions={}}={}){
  const manager=service||new ControlService({bridge,...serviceOptions});let closed=false;
  const unsubscribe=accounts?.onInvalidate?.(key=>manager.releaseOwner(key))||(()=>{});
  const json=(res,status,value)=>{if(res.destroyed||res.writableEnded)return;res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  // 上位机目标GET允许已登录访客只读，其他控制请求仍要求管理员/驾驶员。
  // body读取或硬件ACK等待都可能跨越注销/降权，执行前及返回前须再次确认同一会话。
  function authorize(req,res,owner,readOnly=false){
    if(!accounts?.enabled||closed)throw fault(503,'网页操控需要启用平台账户');
    if(!owner||!accounts.isActive(owner)||req.aborted||res.destroyed)throw fault(401,'请登录有效的管理员或驾驶员账户');
    if(!readOnly&&!canOperate(owner.value))throw fault(403,'仅管理员或驾驶员可以接管无人船');
  }
  return {
    manager,
    async handle(req,res,url){
      if(!['/api/cloud/control','/api/cloud/host-control'].includes(url.pathname))return false;
      const host=url.pathname==='/api/cloud/host-control';
      let owner;
      try{
        owner=accounts?.sessionFor?.(req);authorize(req,res,owner,host&&req.method==='GET');
        const read=req.method==='GET',browserRead=read&&!req.headers.origin&&(!req.headers['sec-fetch-site']||req.headers['sec-fetch-site']==='same-origin');
        if(!browserRead&&!accounts.sameOrigin(req))throw fault(403,'请从本站发起网页操控');
        // 上位机开关是独立的按船事务，不复用网页运动输入或暴露控制租约给调用者。
        if(host){
          if(read){
            if([...url.searchParams.keys()].some(key=>key!=='deviceId')||url.searchParams.getAll('deviceId').length!==1||!DEVICE.test(url.searchParams.get('deviceId')||''))throw fault(400,'无人船标识不正确');
            json(res,200,manager.hostSnapshot(url.searchParams.get('deviceId')));return true;
          }
          if(req.method!=='POST'||url.search)throw fault(405,'上位机控制仅支持GET或POST');
          const input=await readJson(req);authorize(req,res,owner);
          if(!input||Object.keys(input).length!==2||!Object.hasOwn(input,'deviceId')||!Object.hasOwn(input,'enabled'))throw fault(400,'上位机开关字段不正确');
          const result=await manager.setHostControl(input.deviceId,input.enabled);authorize(req,res,owner);json(res,200,result);return true;
        }
        if(read){
          if([...url.searchParams.keys()].some(key=>!['deviceId','clientId'].includes(key))||url.searchParams.getAll('deviceId').length!==1||url.searchParams.getAll('clientId').length!==1)throw fault(400,'驾驶状态请求字段不正确');
          const id=url.searchParams.get('deviceId'),clientId=url.searchParams.get('clientId');
          if(!DEVICE.test(id||'')||!P.validToken(clientId))throw fault(400,'无人船或驾驶会话标识不正确');
          json(res,200,manager.snapshot(id,owner.key,clientId));return true;
        }
        if(req.method!=='POST')throw fault(405,'网页操控只支持GET或POST');
        if(url.search)throw fault(400,'驾驶指令不接受查询参数');
        const input=await readJson(req);authorize(req,res,owner);
        const fields=['deviceId','clientId','action','leaseId','sequence','mode','throttle','turn','targetHeading','testMode'];
        if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!fields.includes(key)))throw fault(400,'驾驶请求字段不正确');
        const {deviceId,clientId,action,leaseId,sequence,mode,throttle,turn,targetHeading,testMode=false}=input;
        const controls={mode,throttle,turn,targetHeading,testMode};
        if(action==='acquire'){
          if(leaseId!==undefined||sequence!==undefined)throw fault(400,'新接管不能复用旧租约或序号');
          const onClose=()=>{if(!res.writableEnded)manager.cancelAcquire(deviceId,owner.key,clientId);};res.once('close',onClose);
          try{
            const result=await manager.acquire(deviceId,owner.key,clientId,controls);authorize(req,res,owner);json(res,200,result);
          }finally{res.removeListener('close',onClose);}
        }else if(['input','stop','release'].includes(action)){
          json(res,202,manager.command(deviceId,owner.key,clientId,leaseId,sequence,action,controls));
        }else throw fault(400,'驾驶操作不正确');
      }catch(error){req.resume();json(res,error.status||503,{error:error.status?error.message:'驾驶服务不可用，已取消操控',...(error.code==='STALE_CONTROL_SEQUENCE'?{code:error.code}:{})});}
      return true;
    },
    close(){if(closed)return;closed=true;unsubscribe();manager.close();}
  };
}
module.exports={createControlApi,readJson};

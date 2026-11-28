/* 服务器航线执行器：每轮校验定位/船速/航向和租约后重新计算目标，不依赖网页心跳。 */
'use strict';
const crypto=require('node:crypto');
const path=require('node:path');
const {MissionTracks}=require('./mission-tracks');
const nav=require('../public/utils/missionNavigation');
const paths=require('../public/utils/missionPath');
const optimal=require('./optimal-guidance');
const optimalParameters=require('../public/utils/optimalParameters');
const {decodeParameterFrame}=require('../public/utils/uart4Protocol');
const {fault}=require('./mission-store');
const ACTIVE=new Set(['preparing','acquiring','running','stopping']);
const pendingFeedback=message=>Object.assign(fault(503,message),{code:'MISSION_FEEDBACK_PENDING'});
function feedback(bridge,id,now){
  /* 任务只读实时导航缓存，不能从telemetry-history恢复旧位置来继续发推力。
     检查传输年龄+源反馈年龄，并独立验证定位、速度、船头航向。
     原始RTK速率有效可进入准备阶段，三点中值预热/电调状态在船端及运行阶段继续检查。
     返回sourceTick用于识别真正的新RTK样本，100ms服务器定时器不能自行增加到点次数。 */
  if(!bridge?.brokerConnected||!bridge.get?.(id)?.online)throw fault(503,'船端已离线，任务停止');
  const sample=bridge.navigationSnapshot?.(id),elapsed=sample?now-sample.receivedAt:Infinity;
  const v=sample?.velocity?.velocity,b=sample?.boat?.boat;
  if(elapsed<0||elapsed>=1000||!v?.received||!v.fresh||!Number.isFinite(v.ageMs)||v.ageMs+elapsed>=1000||!v.hasNavigation||!v.fixValid)throw pendingFeedback('实时定位失效或超过 1 秒');
  if(!Number.isFinite(v.latitude)||!Number.isFinite(v.longitude)||Math.abs(v.latitude)>85||Math.abs(v.longitude)>180)throw pendingFeedback('船位坐标无效');
  // RTK 原始速度有效即可准备任务；闭环启动的三点滤波预热不再阻止接管。
  if(v.velocityValid===false||!Number.isFinite(v.xMps)||!Number.isFinite(v.yMps))throw pendingFeedback('RTK 船速反馈无效');
  const heading=b?.headingValid?b.actualHeading:v.headingValid?v.headingDegrees:null;
  if(!Number.isFinite(heading)||heading<0||heading>=360)throw pendingFeedback('船端航向反馈无效');
  if(!Number.isInteger(v.receivedMs))throw pendingFeedback('定位样本时间戳无效');
  return {latitude:v.latitude,longitude:v.longitude,heading,speedMps:Math.hypot(v.xMps,v.yMps),sourceTick:v.receivedMs,
    motorsValid:!!(b?.received&&b.motorsValid),speedValid:!!b?.feedbackValid,headingValid:!!b?.headingValid,mode:b?.controlMode,enabled:b?.controlEnabled};
}
class MissionService{
  constructor({bridge,control,store,tracks,trackOptions={},now=Date.now,pollMs=100,progressTimeoutMs=120000,feedbackRecoveryMs=5000}={}){
    this.bridge=bridge;this.control=control;this.store=store;this.now=now;this.progressTimeoutMs=progressTimeoutMs;this.feedbackRecoveryMs=feedbackRecoveryMs;this.jobs=new Map();this.closed=false;
    this.tracks=tracks||new MissionTracks({file:store.file?path.join(path.dirname(store.file),'mission-tracks.json'):'',now,...trackOptions});
    this.timer=setInterval(()=>this.refresh(),pollMs);this.timer.unref?.();
  }
  active(id){return ACTIVE.has(this.jobs.get(id)?.status);}
  usesRoute(id,routeId){const job=this.jobs.get(id);return this.active(id)&&!!routeId&&!job.queue&&job.route.id===routeId;}
  snapshot(job,includeRoute=true){
    if(typeof job==='string')job=this.jobs.get(job);
    if(!job)return null;
    return {deviceId:job.id,runId:job.runId,routeId:job.route.id,routeName:job.route.name,...(includeRoute?{route:structuredClone(job.route)}:{}),action:job.action,
      status:job.status,message:job.message,active:ACTIVE.has(job.status),targetIndex:job.index,pointCount:job.route.points.length,
      loopEnabled:job.loopEnabled,loopCount:job.loopCount,completedLoops:job.completedLoops,
      currentLoop:job.action==='start'?Math.min(job.completedLoops+1,job.loopCount):null,phase:job.phase,resumable:job.status==='paused'&&job.stopConfirmed===true,
      distanceM:job.distanceM??null,crossTrackM:job.crossTrackM??null,targetHeading:job.heading??null,commandSpeedMps:job.commandSpeedMps??0,waitingForFeedback:!!job.feedbackWait,
      ...(job.queue?{queue:{id:job.queue.definition.id,name:job.queue.definition.name,revision:job.queue.definition.revision,
        routeIds:job.queue.routes.map(r=>r.id),routeNames:job.queue.routes.map(r=>r.name),routeIndex:job.queue.index,routeCount:job.queue.routes.length,
        loopEnabled:job.queue.definition.loopEnabled,loopCount:job.queue.definition.loopEnabled?job.queue.definition.loopCount:1,
        completedLoops:job.queue.completedLoops,currentLoop:job.action==='start'?Math.min(job.queue.completedLoops+1,job.queue.definition.loopEnabled?job.queue.definition.loopCount:1):null}}:{}),
      transitionFrom:['transit','queueReturning'].includes(job.phase)?job.transitionFrom:null,
      trackId:job.trackId||null,recordTrack:!!job.trackId,
      algorithm:job.algorithm,position:job.position||null,startedAt:job.startedAt,finishedAt:job.finishedAt||null,stopConfirmed:job.stopConfirmed===true};
  }
  list(){return [...this.jobs.values()].map(job=>this.snapshot(job,false));}
  start(id,routeId,action,revision,recordTrack=false){
    if(!['goto','start'].includes(action))throw fault(400,'任务操作不正确');
    if(typeof recordTrack!=='boolean'||recordTrack&&action!=='start')throw fault(400,'只有开始任务可以启用分段轨迹记录');
    const route=this.store.get(id,routeId);
    if(revision!==undefined&&revision!==route.revision)throw fault(409,'航线已被修改，请重新载入核对后再执行');
    return this.begin(id,route,action,null,null,recordTrack);
  }
  startQueue(id,queueId,action,revision,routeRevisions,recordTrack=false){
    if(!['goto','start'].includes(action))throw fault(400,'队列操作不正确');
    if(typeof recordTrack!=='boolean'||recordTrack&&action!=='start')throw fault(400,'只有开始队列可以启用分段轨迹记录');
    const definition=this.store.getQueue(id,queueId);
    if(revision!==definition.revision)throw fault(409,'任务队列已修改，请重新载入核对');
    const routes=this.store.resolveQueue(id,definition);
    if(!Array.isArray(routeRevisions)||routeRevisions.length!==routes.length||routeRevisions.some((revision,i)=>revision!==routes[i].revision))throw fault(409,'队列中的航线已变化，请刷新并核对后再执行');
    return this.begin(id,routes[0],action,null,{definition,routes,index:0,completedLoops:0},recordTrack);
  }
  navigate(id,action,speedMps=1,arrivalRadiusM=3,revision){
    if(!['home','hold'].includes(action))throw fault(400,'导航操作不正确');
    if(!Number.isFinite(speedMps)||speedMps<0.1||speedMps>20||!Number.isFinite(arrivalRadiusM)||arrivalRadiusM<1||arrivalRadiusM>50)throw fault(400,'导航航速须为 0.1—20 m/s，到点半径须为 1—50 米');
    const position=feedback(this.bridge,id,this.now()),home=action==='home'?this.store.getHome(id):null;
    if(action==='home'&&(!home||home.revision!==revision))throw fault(409,'请先在地图上设置并保存返航点，刷新后再返航');
    const point=home||{latitude:position.latitude,longitude:position.longitude};
    if(nav.distance(position,point)>20000)throw fault(409,'返航点距船位超过 20 千米，请重新核对返航点');
    return this.begin(id,{id:crypto.randomBytes(8).toString('hex'),revision:home?.revision||1,name:action==='home'?'返回已保存返航点':'定点保持',speedMps,arrivalRadiusM,loopEnabled:false,loopCount:1,points:[{latitude:point.latitude,longitude:point.longitude}]},action);
  }
  resume(id,runId){
    const old=this.jobs.get(id);
    if(!old||old.runId!==runId||old.status!=='paused'||!old.stopConfirmed)throw fault(409,'当前任务不可继续，请刷新并确认已暂停停船');
    return this.begin(id,structuredClone(old.route),old.action,old);
  }
  // 运行实例持有航线/队列快照，编辑或删除航线库不会偷偷改变正在执行的几何。
  // runId区分每次启动，异步准备结束后还要检查current，防止停止后迟到的结果重新接管。
  begin(id,route,action,resuming=null,queue=null,recordTrack=false){
    /* 运行阶段：preparing读实参 -> acquiring等零输入接管 -> running逐轮引导 ->
       stopping等停止确认 -> completed/stopped/paused/failed。
       phase进一步区分接近起点、沿线、返回起点和任务组转场，不能只看targetIndex。
       任务组持有各航线定义副本；普通route引用也来自存储层返回的值副本。
       运行实例只保留在进程内，服务重启可保留航线库，但不会恢复成正在航行。 */
    if(this.closed||this.store.error)throw fault(503,this.store.error||'任务服务正在关闭');
    if(this.active(id))throw fault(409,'这艘船已有任务，请先停止当前任务');
    const position=feedback(this.bridge,id,this.now());
    if(!resuming&&nav.distance(position,route.points[0])>20000)throw fault(409,'任务起点距船位超过 20 千米，请核对航线');
    if(!this.control.snapshot(id).ready)throw fault(409,'船端尚未就绪或正被手动驾驶、调参、OTA 占用');
    const runId=crypto.randomBytes(8).toString('hex'),job={id,route,action,runId,owner:'mission:'+runId,clientId:crypto.randomBytes(8).toString('hex'),
      status:'preparing',message:'正在读取船端最大速度参数',startedAt:this.now(),index:0,sequence:0,arrivalCount:0,controller:new AbortController(),
      algorithm:this.bridge.get(id).controlAlgorithm?.id??0,origin:{latitude:position.latitude,longitude:position.longitude},
      loopEnabled:action==='start'&&route.loopEnabled,loopCount:action==='start'&&route.loopEnabled?route.loopCount:1,completedLoops:resuming?.completedLoops||0,phase:resuming?.phase||(action==='goto'?'goto':action==='home'?'home':action==='hold'?'hold':nav.distance(position,route.points[0])>route.arrivalRadiusM?'approach':'route'),resuming:!!resuming,holdHeading:position.heading};
    if(queue||resuming?.queue)job.queue=structuredClone(queue||resuming.queue);
    if(resuming?.transitionFrom){job.transitionFrom={...resuming.transitionFrom};job.transitSpeed=resuming.transitSpeed;}
    job.geometry=paths.compile(route);
    if(resuming){job.index=resuming.index;job.resumedFrom=resuming.runId;}
    job.onlineTuning=job.algorithm===1&&this.bridge.get(id).controlAlgorithm?.onlineTuning===true;
    if(job.algorithm===1&&!job.onlineTuning&&!job.queue)job.optimal=optimal.create(route.speedMps);
    if(resuming?.trackId)job.trackId=resuming.trackId;
    const previous=this.jobs.get(id);
    if(!resuming&&previous?.status==='paused')this.tracks.state(previous,'stopped');
    if(recordTrack||job.trackId)this.tracks.start(job);
    this.jobs.set(id,job);
    // 限制仅在内存保留最近 128 艘船的结束状态，活动任务不会被驱逐。
    if(this.jobs.size>128)for(const [key,value]of this.jobs)if(!this.active(key)){this.jobs.delete(key);break;}
    this.prepare(job).catch(error=>this.stopJob(job,'failed',error.status?error.message:'任务启动失败，请检查船端参数与控制通道'));
    return this.snapshot(job);
  }
  current(job){return !this.closed&&this.jobs.get(job.id)===job&&ACTIVE.has(job.status)&&job.status!=='stopping';}
  // 先读取设备实际最大船速和算法参数，再申请零输入控制租约；不是用默认满杆值猜航速。
  // 服务器负责航线引导，STM32仍执行自身船速/航向闭环与执行器保护。
  async prepare(job){
    /* 先读实参再申请控制锁：参数读取与驾驶互斥，反过来会阻止自己读取最大速度。
       maximum单位mm/s，航速单位m/s；LQR读取还带通用最大速度和15项外环配置。
       参数就绪后再次检查船端算法，防止等待期间算法切换导致任务使用错误模型。
       每个await后检查current，用户停止/重新启动后旧异步结果不得复活原任务。 */
    // 只在点击执行时读取一次参数，在申请控制锁之前完成，不猜测满杆速度。
    const packet=await this.bridge.requestParameters(job.id,job.onlineTuning?'optimalRead':'read',undefined,{signal:job.controller.signal});
    if(!this.current(job))return;
    const frame=job.onlineTuning?optimalParameters.response(packet):decodeParameterFrame(packet),maximum=job.onlineTuning?frame?.maxTargetMmS:frame?.parameters?.maxTargetMmS;
    if(frame?.status!==0||!Number.isInteger(maximum)||maximum<100||maximum>20000)throw fault(503,'读取船端最大速度失败，未接管');
    if((job.queue?.routes||[job.route]).some(route=>route.speedMps*1000>maximum))throw fault(409,'任务航速超过船端最大目标速度，请降低任务航速或先调参');
    if(job.onlineTuning){job.optimalConfig=optimalParameters.guidanceConfig(frame.parameters);job.optimal=optimal.create(job.route.speedMps,job.optimalConfig);}
    if(job.algorithm===1&&job.queue){job.queueOptimal=job.queue.routes.map(route=>optimal.create(route.speedMps,job.optimalConfig));job.optimal=job.queueOptimal[job.queue.index];}
    const position=feedback(this.bridge,job.id,this.now());
    const algorithm=this.bridge.get(job.id).controlAlgorithm?.id;
    if(algorithm!==undefined&&algorithm!==job.algorithm)throw fault(409,'船端算法已变化，请重新开始任务');
    job.maximum=maximum;job.input={mode:2,throttle:0,turn:0,targetHeading:Math.round(position.heading*100)%36000,testMode:false};
    job.status='acquiring';job.message='等待单片机确认任务接管';
    const pending=this.control.acquire(job.id,job.owner,job.clientId,job.input,{source:'mission'});
    job.controlJob=this.control.jobs.get(job.id);
    const lease=await pending;
    if(!this.current(job))return;
    if(lease.mode!==2||lease.testMode)throw fault(409,'船端未确认正常航向闭环模式，任务停止');
    job.leaseId=lease.leaseId;job.status='running';job.message='自主导航已接管';job.armedAt=this.now();
    this.tracks.state(job,'running');
    job.lastProgressAt=this.now();job.bestDistance=Infinity;this.step(job);
  }
  finish(job,status,message,confirmed=false){job.status=status;job.message=message;job.finishedAt=this.now();job.stopConfirmed=confirmed;job.commandSpeedMps=0;job.feedbackWait=null;this.tracks.state(job,status);}
  stop(id){
    const job=this.jobs.get(id);if(!job)throw fault(404,'当前无人船没有任务');
    if(job.status==='paused')this.finish(job,'stopped','已结束暂停的任务',true);
    else if(job.status==='stopping'&&job.result==='paused'){
      // 急停覆盖待确认的暂停意图，继续等待原停止 ACK，不创建可继续的暂停状态。
      job.result='stopped';job.message='驾驶员已停止任务；等待船端停止确认';
    }else this.stopJob(job,'stopped','驾驶员已停止任务');
    return this.snapshot(job);
  }
  pause(id){const job=this.jobs.get(id);if(!job||!['preparing','acquiring','running'].includes(job.status))throw fault(409,'当前没有可以暂停的任务');this.stopJob(job,'paused','任务已暂停，需手动继续');return this.snapshot(job);}
  // “已经请求停止”和“船端确认停止”分开保存。只有后者才能完成暂停并允许恢复任务。
  stopJob(job,result,message){
    if(this.jobs.get(job.id)!==job||!ACTIVE.has(job.status)||job.status==='stopping')return;
    job.controller.abort();job.result=result;job.message=message;job.commandSpeedMps=0;job.feedbackWait=null;
    this.tracks.break(job);
    const controlJob=job.controlJob;
    if(controlJob&&this.control.jobs.get(job.id)===controlJob){job.status='stopping';job.message=message+'；等待船端停止确认';this.control.stopJob(controlJob,'stop');}
    else if(controlJob){this.finish(job,controlJob.stopConfirmed?result:'failed',message+(controlJob.stopConfirmed?'；船端已确认停止':'；控制租约已丢失，请确认船已停止'),controlJob.stopConfirmed===true);}
    else this.finish(job,result,message+'（未进入运动控制）',true);
  }
  queueRoute(job,index,phase,now){
    // 一个队列共用同一个控制租约；转场也需两份新定位确认，不能跨点或重新接管。
    const from=job.position||job.route.points[job.index],previousSpeed=job.route.speedMps;
    job.queue.index=index;job.route=job.queue.routes[index];job.geometry=paths.compile(job.route);job.index=0;job.phase=phase;
    job.transitionFrom={...from};job.transitSpeed=Math.min(previousSpeed,job.route.speedMps);
    job.loopEnabled=job.route.loopEnabled;job.loopCount=job.loopEnabled?job.route.loopCount:1;job.completedLoops=0;
    if(job.queueOptimal)job.optimal=job.queueOptimal[index];
    job.arrivalCount=0;job.bestDistance=Infinity;job.lastProgressAt=now;
  }
  routeCompleted(job,now){
    const q=job.queue;
    if(!q){this.stopJob(job,'completed',job.loopEnabled?'已完成 '+job.loopCount+' 圈并返回开始点':'全部航点已完成');return;}
    if(q.index<q.routes.length-1){this.queueRoute(job,q.index+1,'transit',now);return;}
    if(q.definition.loopEnabled){this.queueRoute(job,0,'queueReturning',now);return;}
    q.completedLoops=1;this.stopJob(job,'completed','任务队列已全部完成');
  }
  arrived(job,now){
    /* “到一个点”与“完成一圈/一组”分别处理：
       goto/home到目标即结束；普通单程到最后点结束；航线循环先终点直返起点才计圈。
       任务组转下一航线起点仍沿用原租约；整组循环返回首条起点后才累计组轮次。
       每次切目标重置arrivalCount，避免同一份近邻定位连跳多个航点。 */
    if(job.action==='goto'){this.stopJob(job,'completed','已到达任务开始点');return;}
    if(job.action==='home'){this.stopJob(job,'completed','已到达返航点');return;}
    if(job.phase==='transit'||job.phase==='queueReturning'){
      if(job.phase==='queueReturning'){
        job.queue.completedLoops++;
        if(job.queue.completedLoops>=job.queue.definition.loopCount){this.stopJob(job,'completed','任务队列已完成 '+job.queue.definition.loopCount+' 轮并返回首条航线起点');return;}
      }
      job.phase='route';job.index=1;job.transitionFrom=null;
      job.arrivalCount=0;job.bestDistance=Infinity;job.lastProgressAt=now;return;
    }
    if(job.phase==='approach')job.phase='route';
    if(job.phase==='returning'){
      // 只有返回起点并取得两份新定位后才完成一圈；最后一圈同样回到起点。
      job.completedLoops++;
      if(job.completedLoops>=job.loopCount){this.routeCompleted(job,now);return;}
      job.phase='route';job.index=1;
    }else if(job.index===job.route.points.length-1){
      if(!job.loopEnabled){job.completedLoops=1;this.routeCompleted(job,now);return;}
      job.phase='returning';job.index=0;
    }else job.index++;
    job.arrivalCount=0;job.bestDistance=Infinity;job.lastProgressAt=now;
  }
  zeroInput(job,mode=0,heading=job.input.targetHeading){
    this.control.command(job.id,job.owner,job.clientId,job.leaseId,++job.sequence,'input',{...job.input,mode,throttle:0,turn:0,targetHeading:heading});
    job.commandSpeedMps=0;
  }
  waitForFeedback(job,message,now){
    /* 短暂反馈缺失保留租约但改为零PWM模式，包含差速在内的推进全部撤销。
       不能仅发送“目标船速0+角度模式”，否则航向环可能仍原地转动。
       since记录本次连续异常的起点，反复轮询不能刷新它；默认5秒未恢复就结束任务。 */
    // 切到零 PWM，防止零船速的角度闭环仍原地转向；租约保持，禁止重放旧推力。
    if(!job.feedbackWait){job.feedbackWait={since:now};job.arrivalCount=0;this.tracks.break(job);}
    if(now-job.feedbackWait.since>=this.feedbackRecoveryMs)throw fault(503,message+'，连续 '+this.feedbackRecoveryMs/1000+' 秒未恢复，任务停止');
    job.feedbackWait.rearming=false;job.message=message+' · 零 PWM 等待恢复（最长 '+this.feedbackRecoveryMs/1000+' 秒）';
    this.zeroInput(job);
  }
  step(job){
    /* 单轮控制只做：确认租约/算法 -> 验证新反馈 -> 到点与阶段推进 -> 几何引导 ->
       根据角差/距离限速 -> 生成新的目标速度比例及真北航向 -> 发当前输入。
       服务器控制航线外环；STM32仍控制船速/航向内环，服务器不直接计算左右PWM。
       新定位决定到点计数，定时器决定输入发送节拍，两者频率不能混为一谈。 */
    const now=this.now(),cj=job.controlJob,cap=this.control.cap(job.id);
    const algorithm=this.bridge.get(job.id).controlAlgorithm?.id;
    if(algorithm!==undefined&&algorithm!==job.algorithm)throw fault(409,'船端算法已变化，任务停止');
    if(this.control.jobs.get(job.id)!==cj||cj.status!=='active'||!cap||cap.testMode||!job.feedbackWait&&cap.mode!==2)throw fault(409,cj?.lastError?.message||'任务控制租约已失效');
    if(job.feedbackWait&&now-job.feedbackWait.since>=this.feedbackRecoveryMs)throw fault(503,'反馈连续 '+this.feedbackRecoveryMs/1000+' 秒未恢复，任务停止');
    let p;
    try{p=feedback(this.bridge,job.id,now);}catch(error){if(error.code!=='MISSION_FEEDBACK_PENDING')throw error;this.waitForFeedback(job,error.message,now);return;}
    const isNew=job.lastSourceTick!==p.sourceTick;
    if(isNew){
      if(job.lastSourceTick!==undefined&&((p.sourceTick-job.lastSourceTick)>>>0)>0x7fffffff)throw fault(409,'定位样本时间回退，任务停止');
      job.lastSourceTick=p.sourceTick;job.lastSourceAt=now;
    }else if(now-job.lastSourceAt>=1000){this.waitForFeedback(job,'定位样本超过 1 秒未更新',now);return;}
    if(!p.motorsValid||!p.headingValid){this.waitForFeedback(job,!p.motorsValid?'电调反馈暂时失效':'船端航向反馈暂时失效',now);return;}
    if(job.feedbackWait){
      /* 恢复分两步：先以当前船头方向、零推进切回航向模式，再等船端模式/反馈确认。
         不一看到RTK回包就恢复旧油门；确认后从当前航段重新引导，并分开实测轨迹断点。 */
      if(!job.feedbackWait.rearming){job.feedbackWait.rearming=true;this.zeroInput(job,2,Math.round(p.heading*100)%36000);job.message='反馈已恢复，正在零输入恢复航向闭环';return;}
      if(cap.mode!==2||p.mode!==2||p.enabled===false||!p.speedValid){this.zeroInput(job,2,Math.round(p.heading*100)%36000);return;}
      // 重新接近当前航点；异常期间不计无进展，不跨缺失定位连接实测轨迹。
      job.lastProgressAt=now;job.bestDistance=Infinity;job.feedbackWait=null;
    }else if(now-job.armedAt>1500&&(p.mode!==2||p.enabled===false||!p.speedValid)){
      this.waitForFeedback(job,!p.speedValid?'船速滤波反馈正在恢复':'船端闭环正在恢复',now);return;
    }
    const end=job.route.points[job.index],d=nav.distance(p,end);let radius=job.route.arrivalRadiusM;
    if(job.action==='hold'&&d>Math.max(30,radius*5))throw fault(409,'船位偏离守位点过远，定点保持已停止');
    job.position={latitude:p.latitude,longitude:p.longitude};job.distanceM=d;
    // 连续两份不同 RTK 样本确认到点；同一个定位不能连续跨过多个相邻航点。
    const currentSegment=job.action==='start'&&job.phase==='route'&&job.index>0?job.geometry.segments[job.index-1]:null;
    const curvePosition=currentSegment?.curved?paths.guide(p,currentSegment,0):null;
    if(isNew){job.arrivalCount=d<=radius&&(!curvePosition||curvePosition.remainingM<=radius)?job.arrivalCount+1:0;}
    this.tracks.sample(job,p,{boundary:job.arrivalCount>=2});
    if(job.arrivalCount>=2&&job.action!=='hold'){
      this.arrived(job,now);if(job.status!=='running')return;
      this.tracks.sample(job,p,{boundary:true});
      radius=job.route.arrivalRadiusM;
    }
    const target=job.route.points[job.index];
    // 返回航段沿“终点 → 起点”引导，也接受原有横向偏差/进度保护。
    const transiting=['transit','queueReturning'].includes(job.phase),speed=transiting?job.transitSpeed:job.route.speedMps;
    const from=transiting?job.transitionFrom:job.phase==='returning'?job.route.points[job.route.points.length-1]:job.index>0?job.route.points[job.index-1]:null;
    const segment=job.action==='start'&&job.phase==='route'&&job.index>0?job.geometry.segments[job.index-1]:null;
    let g;
    if(segment?.curved){
      const geometry=paths.guide(p,segment,Math.max(5,radius*2,job.route.speedMps*4));
      g=job.optimal?job.optimal.guideCurve(p,geometry,radius):geometry;
    }else g=job.optimal?job.optimal.guide(p,from||job.origin,target,radius):from?nav.guide(p,from,target,Math.max(5,radius*2,job.route.speedMps*4)):{heading:nav.bearing(p,target),distanceM:nav.distance(p,target),crossM:0};
    job.distanceM=g.distanceM;job.crossTrackM=g.crossM;job.heading=job.action==='hold'&&g.distanceM<=radius?job.holdHeading:g.distanceM<0.2?p.heading:g.heading;
    if(Math.abs(g.crossM)>Math.max(30,radius*5))throw fault(409,'船位偏离航线过远，任务停止');
    if(g.distanceM<job.bestDistance-0.5){job.bestDistance=g.distanceM;job.lastProgressAt=now;}
    // 在保持范围内等待不属于“无进展”；漂出范围后重新开始接近目标的计时。
    if(job.action==='hold'&&g.distanceM<=radius){job.lastProgressAt=now;job.bestDistance=Infinity;}
    if(now-job.lastProgressAt>=this.progressTimeoutMs)throw fault(504,'连续 '+Math.round(this.progressTimeoutMs/1000)+' 秒未接近目标航点，任务停止');
    const error=Math.abs(nav.angleError(job.heading,p.heading));
    const slow=Math.min(speed,Math.max(0.2,Math.sqrt(Math.max(0,g.distanceM-radius)*0.6)));
    // 大角度先原地转向；到点等待第二个定位样本时只保持零推力。
    job.commandSpeedMps=g.distanceM<=radius||error>70?0:slow*Math.max(0,Math.cos(error*Math.PI/180));
    const input={...job.input,throttle:Math.min(1000,Math.round(job.commandSpeedMps*1000000/job.maximum)),targetHeading:Math.round(job.heading*100)%36000};
    /* commandSpeedMps/maximum(mm/s)先乘1000统一单位，再乘1000编码满量程比例。
       例如1m/s、最大2500mm/s得到throttle=400（40%目标速率），不是40%电机PWM。
       heading是罗盘度，乘100变为cdeg；最终PWM由船端选定的PID/LQR与执行限制决定。 */
    this.control.command(job.id,job.owner,job.clientId,job.leaseId,++job.sequence,'input',input);
    job.message=job.action==='hold'?(g.distanceM<=radius?'定点保持 · 范围内守位':'定点保持 · 正在回到目标位置'):job.action==='home'?'正在返回已保存返航点':(job.action==='goto'||job.phase==='approach'?'前往开始点':job.loopEnabled?'第 '+(job.completedLoops+1)+' / '+job.loopCount+' 圈 · '+(job.phase==='returning'?'终点返回起点':'沿线航行'):'航线执行')+' · 航点 '+(job.index+1)+' / '+job.route.points.length;
    if(job.queue){
      const q=job.queue,phase=job.action==='goto'?'前往队列起点':job.phase==='transit'?'前往下一航线起点':job.phase==='queueReturning'?'整组返回首条航线起点':job.message;
      job.message=q.definition.name+' · 第 '+Math.min(q.completedLoops+1,q.definition.loopEnabled?q.definition.loopCount:1)+' / '+(q.definition.loopEnabled?q.definition.loopCount:1)+' 轮 · 航线 '+(q.index+1)+' / '+q.routes.length+' · '+phase;
    }
  }
  // 定时器属于服务器进程，网页关闭不会停止任务；服务重启仅恢复航线库，不自动重启航行。
  // 航点推进、短暂反馈恢复及循环计数均由同一运行实例维护，页面只读取其快照。
  refresh(){
    if(this.closed)return;
    for(const job of this.jobs.values()){
      if(job.status==='stopping'){
        if(this.control.jobs.get(job.id)===job.controlJob)continue;
        const confirmed=job.controlJob.stopConfirmed===true;
        this.finish(job,confirmed?job.result:'failed',confirmed?job.message.replace('；等待船端停止确认','')+'；船端已确认停止':job.message.replace('；等待船端停止确认','')+'；未收到停止确认，请检查船端（失联看门狗将撤销控制）',confirmed);continue;
      }
      if(job.status==='running'){try{this.step(job);}catch(error){this.stopJob(job,'failed',error.status?error.message:'任务计算异常，已请求停船');}}
      // 接管阶段只发送零输入；传感器的短暂失效由接管后的恢复窗口处理。
      else if(job.status==='acquiring'&&(!this.bridge.brokerConnected||!this.bridge.get(job.id)?.online))this.stopJob(job,'failed','船端已离线，任务停止');
    }
  }
  close(){
    if(this.closed)return this.closePromise;
    for(const job of this.jobs.values()){
      this.stopJob(job,'stopped','服务器正在停止，任务不会自动恢复');
      if(ACTIVE.has(job.status))this.tracks.state(job,'interrupted');
    }
    this.closed=true;clearInterval(this.timer);this.closePromise=this.tracks.close();return this.closePromise;
  }
}
module.exports={MissionService,feedback,ACTIVE};

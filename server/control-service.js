/* 每船独占驾驶租约：手动输入来自浏览器，任务输入由服务器基于实时定位重新计算。
 * 两者均须持续提交新序号；本服务绝不自动续发上一次非零推力。 */
'use strict';
const crypto=require('node:crypto');
const P=require('./control-protocol');
const DEVICE=/^[A-Za-z0-9_-]{1,64}$/;
const REASONS=['正常','驾驶指令超时，已停船','已退出网页操控','紧急停止','网络中断，已停船','固件升级锁定','上位机目标无效，已停船','上位机串口指令超时，已停船'];
const fault=(status,message)=>Object.assign(Error(message),{status});
class ControlService {
  constructor({bridge,now=Date.now,ackTimeoutMs=1800,missionAckTimeoutMs=5000,missionAcquireRetryMs=200,inputTimeoutMs=600,capabilityFreshMs=750,stopTimeoutMs=1200,pollMs=50}={}){
    this.bridge=bridge;this.now=now;this.ackTimeoutMs=ackTimeoutMs;this.inputTimeoutMs=inputTimeoutMs;
    this.capabilityFreshMs=capabilityFreshMs;this.stopTimeoutMs=stopTimeoutMs;this.missionAckTimeoutMs=missionAckTimeoutMs;this.missionAcquireRetryMs=missionAcquireRetryMs;this.caps=new Map();this.jobs=new Map();this.closed=false;
    this.hostOperations=new Map();this.hostLocks=new Set();
    this.onCapability=event=>this.accept(event);this.onState=event=>{
      if(!bridge.brokerConnected)this.caps.clear();else if(event?.device?.online===false)this.caps.delete(event.device.id);
      this.refresh();
    };
    bridge?.on?.('control-capability',this.onCapability);bridge?.on?.('control-state',this.onCapability);bridge?.on?.('state',this.onState);
    this.timer=setInterval(()=>this.refresh(),pollMs);this.timer.unref?.();
  }
  cap(id){const value=this.caps.get(id),age=value?this.now()-value.receivedAt:-1;return age>=0&&age<=this.capabilityFreshMs?value:null;}
  live(id){const value=this.bridge?.get?.(id),age=value?this.now()-value.lastReceivedAt:-1;return !!(value?.online&&age>=0&&age<=1000);}
  own(job,owner,clientId){return !!job&&job.owner===owner&&job.clientId===clientId;}
  // 给当前浏览器生成视图：其他会话可知道船已被占用，但拿不到其leaseId。
  // ready同时受船端实时能力、遥测和维护互斥约束，不能只看MQTT已连接。
  snapshot(id,owner='',clientId=''){
    const cap=this.cap(id),job=this.jobs.get(id),owned=this.own(job,owner,clientId),supported=!!cap;
    const active=!!(cap&&this.live(id)&&cap.state===1),available=!this.closed&&this.bridge?.enabled&&this.bridge?.brokerConnected&&this.bridge?.controlSubscribed&&this.live(id);
    const ready=!!(available&&cap&&cap.state!==1&&cap.state!==3&&!job&&!this.hostOperations.has(id)&&!this.bridge.firmwareLocks?.has(id)&&!this.bridge.pendingParameters?.has(id));
    const state=cap?.state??null,status=job?.status||(active?'active':state===2?'hold':available&&cap?'idle':'unavailable');
    let message=this.closed||!this.bridge?.enabled||!this.bridge?.brokerConnected?'云端 MQTT 通道未就绪':!this.live(id)?'船端实时遥测未就绪或已超时':!this.bridge.controlSubscribed?'驾驶主题订阅未就绪，请检查 MQTT 驾驶主题权限及管理组件':!cap?'尚未收到有效的船端驾驶状态，请检查固件及 MQTT 驾驶主题权限':job?.status==='acquiring'?'等待单片机确认接管':job?.status==='stopping'?'正在停船并释放操控':active?(owned?'网页已接管，遥控器无效':'该船已由其他驾驶会话接管'):REASONS[cap?.reason??0];
    if(job?.source==='mission')message=job.status==='stopping'?'任务正在停船并释放控制':'服务器航线任务正在控制此船，请先停止任务';
    if(cap?.state===3)message=cap.hostControl?.valid?'上位机已接管，SBUS及网页驾驶不可用':REASONS[cap.reason]||'上位机已接管，等待有效目标';
    return {deviceId:id,supported,ready,active,owned,state,status,source:cap?.state===3?'host':job?.source||null,reason:cap?.reason??null,message,mode:cap?.mode??0,
      hostSupported:!!cap?.hostControl,hostControl:this.hostSnapshot(id).hostControl,
      testSupported:!!cap&&Object.hasOwn(cap,'testMode'),testMode:cap?.testMode===true,
      sequence:cap?.sequence??0,clientSequence:owned?job.lastBrowserSequence:0,...(owned?{leaseId:job.leaseId}:{}),timeoutMs:500};
  }
  // 收到STM32状态才推进接管/停船事务；publish成功只表示数据进入网络发送路径。
  // token对应设备连接代次，leaseId对应控制会话，sequence区分这次会话内的新旧输入。
  accept({deviceId,payload}){
    if(this.closed||!DEVICE.test(deviceId||''))return;
    const value=P.status(payload);if(!value)return;
    const previous=this.caps.get(deviceId),job=this.jobs.get(deviceId);let sourceAge=0;
    if(job&&value.token===job.token&&value.leaseId===job.leaseId&&value.state===1&&job.startTick!==undefined){
      // 即使 ACK 在网络中滞留，旧的 active 也不能被当作刚完成的硬件接管。
      const deviceElapsed=(value.uptimeMs-job.startTick)|0,estimatedAge=this.now()-job.startedAt-deviceElapsed;
      if(estimatedAge>500)return;
      sourceAge=Math.max(0,estimatedAge);
    }
    // 一个连接代次内状态只前进；较旧的 MQTT 状态不得回退已接受的 ACK。
    if(previous&&previous.token===value.token){
      const delta=(value.uptimeMs-previous.uptimeMs)>>>0;
      const expectedLease=job?.leaseId||this.hostOperations.get(deviceId)?.leaseId;
      if(delta>0x7fffffff||delta===0&&(value.leaseId===previous.leaseId?value.sequence<=previous.sequence:value.leaseId!==expectedLease))return;
    }
    this.caps.set(deviceId,{...value,receivedAt:this.now()-sourceAge});
    // 从船端真实状态恢复互斥，即使服务器重启，也不能向已被上位机接管的船启动任务/OTA。
    if(value.state===3){this.hostLocks.add(deviceId);this.bridge.controlLocks?.add(deviceId);}
    else if(this.hostLocks.delete(deviceId)&&!job&&!this.hostOperations.has(deviceId))this.bridge.releaseControl?.(deviceId);
    const hostOperation=this.hostOperations.get(deviceId);
    if(hostOperation){
      if(value.token!==hostOperation.token)this.finishHost(hostOperation,fault(409,'船端连接已变化，上位机开关结果未知，请刷新确认'));
      else if(value.leaseId===hostOperation.leaseId&&value.sequence>=hostOperation.sequence&&
        (hostOperation.enabled?value.state===3:value.state!==3))this.finishHost(hostOperation);
    }
    if(!job)return;
    if(value.token!==job.token){this.drop(job,fault(409,'船端连接已变化，网页操控已取消'));return;}
    if(value.leaseId===job.leaseId&&value.state===1&&!!value.testMode!==!!job.input.testMode){
      this.stopJob(job,'stop',fault(409,'船端确认的测试场景不匹配，已取消操控'));return;
    }
    if(value.leaseId===job.leaseId&&value.state===1&&value.sequence>=1&&job.status==='acquiring'){
      job.status='active';job.lastInputAt=this.now();job.resolve?.(this.snapshot(deviceId,job.owner,job.clientId));job.resolve=job.reject=null;return;
    }
    if(value.state!==1&&value.leaseId===job.leaseId){job.stopConfirmed=job.status==='stopping';this.drop(job,job.stopConfirmed?undefined:fault(409,REASONS[value.reason]||'船端已停止网页操控'));return;}
    if(value.state===0&&job.status==='stopping'){job.stopConfirmed=true;this.drop(job);return;}
    if(value.state===1&&value.leaseId!==job.leaseId)this.drop(job,fault(409,'船端操控会话不匹配，已取消本机操控'));
  }
  assertClient(id,owner,clientId){if(typeof id!=='string'||!DEVICE.test(id)||!owner||!P.validToken(clientId))throw fault(400,'无人船或驾驶会话标识不正确');}
  assertReady(id){
    if(this.closed||!this.bridge?.enabled||!this.bridge?.brokerConnected||!this.bridge?.controlSubscribed||!this.live(id)||!this.cap(id))throw fault(503,'驾驶通道未就绪，请检查固件、实时遥测和 MQTT 主题权限');
  }
  // owner绑定登录会话，clientId再区分同一账户的多个浏览器/标签页。
  // 零输入申请成功后仍处于acquiring，只有匹配硬件ACK才允许后续运动输入。
  acquire(id,owner,clientId,input,{source='browser'}={}){
    /**
     * id确定船，owner绑定登录会话，clientId区分标签页，leaseId由服务器为本次接管生成。
     * 先占该船共享控制锁，再发零输入acquire；Promise保持等待，accept收到匹配状态才完成。
     * jobs按deviceId隔离，不能同船两份租约，但不同船可以各自独立驾驶/执行任务。
     * source只区分浏览器与服务器任务的调度策略，不替代账户鉴权或船端停稳校验。
     */
    this.assertClient(id,owner,clientId);P.controls(input);
    if(input.throttle!==0||input.turn!==0)throw fault(400,'接管时运动输入必须归零');
    this.assertReady(id);const cap=this.cap(id);
    if(input.testMode&&!Object.hasOwn(cap,'testMode'))throw fault(409,'当前船端未声明测试场景能力，请先更新单片机固件');
    if(this.jobs.has(id)||this.hostOperations.has(id)||cap.state===1||cap.state===3)throw fault(409,cap.state===3?'请先关闭上位机控制，再启用网页驾驶或航线任务':'这艘船已有驾驶会话，请先停止并释放操控');
    this.bridge.claimControl(id);
    const job={id,owner,clientId,source,leaseId:crypto.randomBytes(8).toString('hex'),token:cap.token,sequence:0,lastBrowserSequence:0,lastInputAt:this.now(),startedAt:this.now(),status:'acquiring',input:{...input},resolve:null,reject:null};
    this.jobs.set(id,job);
    const promise=new Promise((resolve,reject)=>{job.resolve=resolve;job.reject=reject;});
    this.send(job,'acquire',input).catch(()=>this.stopJob(job,'stop',fault(503,'接管指令发送失败，已取消操控')));
    return promise;
  }
  // 只读目标页不返回token/lease；读取状态不刷新设备或目标的年龄。
  // 加上状态包在服务器停留的时间，避免把旧的valid=true再次包装成新鲜目标。
  hostSnapshot(id){
    const cap=this.cap(id),host=cap?.hostControl,live=this.live(id);
    const available=!this.closed&&this.bridge?.enabled&&this.bridge?.brokerConnected&&this.bridge?.controlSubscribed&&live&&!!cap;
    const busy=this.hostOperations.has(id);
    const ready=!!(available&&host&&!busy&&!this.jobs.has(id)&&cap.state!==1&&!this.bridge.firmwareLocks?.has(id)&&!this.bridge.pendingParameters?.has(id));
    const age=host?Math.min(65535,host.ageMs+Math.max(0,this.now()-cap.receivedAt)):null;
    return {deviceId:id,supported:!!host,ready,busy,online:!!available,reason:cap?.reason??null,
      message:!available?'等待船端实时状态':!host?'当前固件不支持上位机控制，请先更新单片机固件':busy?'等待单片机确认控制源切换':cap.state===3?(host.valid?'上位机正在控制，遥控器与网页驾驶已屏蔽':REASONS[cap.reason]||'上位机已启用，等待有效目标'):'上位机控制未启用',
      hostControl:host?{...host,ageMs:age,valid:live&&host.valid&&age<host.timeoutMs}:null};
  }
  // hostOperations仅保存“切换正在等ACK”的短事务，不为本地上位机建立网页心跳。
  // 开启使用新标识；关闭沿用船端当前标识并递增序号，防止旧关闭包撤销新接管。
  setHostControl(id,enabled){
    if(!DEVICE.test(id||'')||typeof enabled!=='boolean')throw fault(400,'无人船或上位机开关格式不正确');
    this.assertReady(id);const cap=this.cap(id);
    if(!cap.hostControl)throw fault(409,'当前固件不支持上位机控制，请先更新单片机固件');
    if(this.hostOperations.has(id)||this.jobs.has(id)||cap.state===1)throw fault(409,'请先停止网页驾驶或航线任务，再切换上位机控制');
    if(this.bridge.firmwareLocks?.has(id)||this.bridge.pendingParameters?.has(id))throw fault(409,'请等待调参或固件升级完成');
    if((cap.state===3)===enabled)return Promise.resolve(this.hostSnapshot(id));
    if(!enabled&&cap.sequence===0xffffffff)throw fault(409,'控制序号已耗尽，请重启船端后切换');
    if(!this.bridge.controlLocks?.has(id))this.bridge.claimControl(id);
    const operation={id,enabled,token:cap.token,leaseId:enabled?crypto.randomBytes(8).toString('hex'):cap.leaseId,
      sequence:enabled?1:cap.sequence+1,startedAt:this.now()};
    const promise=new Promise((resolve,reject)=>{operation.resolve=resolve;operation.reject=reject;});
    this.hostOperations.set(id,operation);
    const uptimeMs=(cap.uptimeMs+Math.max(0,Math.floor(this.now()-cap.receivedAt)))>>>0;
    this.bridge.publishControl(id,P.command({token:cap.token,uptimeMs,leaseId:operation.leaseId,sequence:operation.sequence,
      action:enabled?'host_enable':'host_disable',mode:2,throttle:0,turn:0,targetHeading:0,testMode:false}))
      .catch(()=>this.finishHost(operation,fault(503,'控制源指令发送失败，结果未知，请刷新船端状态确认')));
    return promise;
  }
  finishHost(operation,error){
    if(this.hostOperations.get(operation.id)!==operation)return;
    this.hostOperations.delete(operation.id);
    if(!this.hostLocks.has(operation.id)&&!this.jobs.has(operation.id))this.bridge.releaseControl?.(operation.id);
    error?operation.reject(error):operation.resolve(this.hostSnapshot(operation.id));
  }
  command(id,owner,clientId,leaseId,sequence,action,input){
    /* 两层序号：传入sequence是浏览器/任务调用序号，job.sequence是发往STM32的包序号。
       后者还包含接管重试与停止包，不能要求两层数值相等，只要求各自严格前进。
       本方法接受input后即返回服务器快照，不逐条等待该input的硬件ACK；
       船端控制状态新鲜度由accept/cap持续核对，接管和停船确认则单独追踪。
       状态GET从不写lastInputAt，只有当前所有者的新运动输入才能维持租约。 */
    this.assertClient(id,owner,clientId);P.controls(input);
    const job=this.jobs.get(id);
    if(!this.own(job,owner,clientId)||leaseId!==job.leaseId)throw fault(409,'操控租约已失效或属于其他浏览器');
    if(!P.isU32(sequence))throw fault(400,'驾驶输入序号不正确');
    if(sequence<=job.lastBrowserSequence)throw Object.assign(fault(409,'驾驶输入序号已过期，拒绝重放旧指令'),{code:'STALE_CONTROL_SEQUENCE'});
    if(!['input','stop','release'].includes(action))throw fault(400,'驾驶操作不正确');
    if(action!=='input'&&(input.throttle||input.turn))throw fault(400,'停止或释放时运动输入必须归零');
    job.lastBrowserSequence=sequence;
    if(action==='input'){
      if(job.status!=='active')throw fault(409,'驾驶接管尚未确认或已停止');
      if(!!input.testMode!==!!job.input.testMode)throw fault(409,'切换测试场景前请先停止并释放操控');
      this.assertReady(id);
      const cap=this.cap(id);if(cap.token!==job.token||cap.state!==1||cap.leaseId!==job.leaseId){this.stopJob(job,'stop');throw fault(409,'船端已停止网页操控，请重新启用');}
      if(input.mode!==job.input.mode&&(input.throttle||input.turn))throw fault(400,'切换控制模式时请先松开运动按键');
      job.lastInputAt=this.now();job.input={...input};
      this.send(job,'input',input).catch(()=>this.stopJob(job,'stop'));
    }else this.stopJob(job,action);
    return {accepted:true,...this.snapshot(id,owner,clientId)};
  }
  // 将最近设备tick按服务器经过的时间外推，而不是把Unix时间戳发给STM32。
  // 运动输入由调用方提供当前值；接管重试只能发送新鲜零输入，不能重放旧油门。
  send(job,action,input){
    /* uptimeMs属于设备HAL tick域：最近设备tick+服务器经过时间，再模2^32编码。
       不可直接写Date.now，Unix毫秒与STM32上电毫秒无共同零点，会被船端窗口拒绝。
       发送结果只说明MQTT库接受/发出；实际是否执行取决于后续匹配的船端状态。 */
    if(this.jobs.get(job.id)!==job)return Promise.reject(fault(409,'驾驶租约已释放'));
    const cap=this.cap(job.id);
    if(!cap||cap.token!==job.token)return Promise.reject(fault(503,'船端驾驶状态已过期'));
    // 把最新设备时钟向前推到发包时刻；500 ms 窗口在单片机再次检查。
    const uptimeMs=(cap.uptimeMs+Math.max(0,Math.floor(this.now()-cap.receivedAt)))>>>0;
    // 任务接管重试只发新鲜零输入；年龄计算始终以第一次申请为锚点。
    if(action==='acquire'){if(job.startTick===undefined)job.startTick=uptimeMs;job.lastAcquireAt=this.now();}
    const sequence=++job.sequence;
    if(sequence>0xffffffff)return Promise.reject(fault(409,'驾驶序号已耗尽，请重新接管'));
    return this.bridge.publishControl(job.id,P.command({token:job.token,uptimeMs,leaseId:job.leaseId,sequence,action,...input}));
  }
  stopJob(job,action='stop',error){
    /* stopping保留租约与共享锁直到确认或截止时间，不能一发零输入就允许别人抢船。
       重复调用不再生成新停止事务，避免多个失败回调互相覆盖停止原因/序号。 */
    if(this.jobs.get(job.id)!==job||job.status==='stopping')return;
    job.lastError=error;
    job.status='stopping';job.stopAt=this.now();
    if(job.reject){job.reject(error||fault(409,'接管已取消，请重新启用'));job.resolve=job.reject=null;}
    this.send(job,action,{...job.input,throttle:0,turn:0}).catch(()=>{});
  }
  drop(job,error){
    if(this.jobs.get(job.id)!==job)return;
    if(error)job.lastError=error;
    this.jobs.delete(job.id);this.bridge.releaseControl?.(job.id);
    if(job.reject)job.reject(error||fault(409,'网页操控已停止'));job.resolve=job.reject=null;
  }
  releaseOwner(owner){for(const job of this.jobs.values())if(job.owner===owner)this.stopJob(job,'stop',fault(401,'登录会话已失效，已停船'));}
  cancelAcquire(id,owner,clientId){const job=this.jobs.get(id);if(this.own(job,owner,clientId))this.stopJob(job,'stop',fault(409,'浏览器连接已关闭，已取消接管'));}
  // 设备500ms看门狗、服务器输入超时和接管ACK等待是三个不同门限。
  // ACK等待可以比输入期限长；已经active的网页租约则不能因轮询状态而自动续命。
  refresh(){
    /* 此定时器只监管，不持续重放非零推力：
       - acquiring等待真实ACK，任务可重发当前新鲜零输入以等停稳许可；
       - active等待调用方按时提交新输入，过期转stopping；
       - stopping等待设备确认，超时回收服务端租约但不伪造stopConfirmed。
       HOST开关操作超时只报告结果未知，本地串口控制不会由网页定时器自动关闭。 */
    if(this.closed)return;
    const now=this.now();
    for(const operation of this.hostOperations.values())if(now-operation.startedAt>=this.ackTimeoutMs)
      this.finishHost(operation,fault(504,'单片机未确认切换：请确认双电调反馈有效且停稳满1秒；结果未知，请刷新状态确认'));
    for(const job of [...this.jobs.values()]){
      if(job.status==='stopping'){if(now-job.stopAt>=this.stopTimeoutMs)this.drop(job);continue;}
      if(!this.bridge.brokerConnected||!this.live(job.id)||!this.cap(job.id))this.stopJob(job,'stop',fault(503,'驾驶数据已断开，已取消操控'));
      else if(job.status==='acquiring'&&now-job.startedAt>=(job.source==='mission'?this.missionAckTimeoutMs:this.ackTimeoutMs))this.stopJob(job,'stop',fault(504,job.input.testMode?'单片机未确认测试接管，请检查测试场景固件和驾驶指令通道':job.input.mode===0?'单片机未确认 PWM 接管，请更新支持无传感器反馈接管的固件，并检查驾驶指令通道':'单片机未确认闭环接管，请确认双电调反馈有效且停稳满1秒'));
      else if(job.status==='acquiring'&&job.source==='mission'&&now-job.lastAcquireAt>=this.missionAcquireRetryMs){
        this.send(job,'acquire',job.input).catch(()=>this.stopJob(job,'stop',fault(503,'任务零输入接管重试发送失败')));
      }
      else if(job.status==='active'&&now-job.lastInputAt>=this.inputTimeoutMs)this.stopJob(job,'release',fault(504,'驾驶指令超时，已取消操控'));
    }
  }
  close(){
    if(this.closed)return;
    for(const operation of this.hostOperations.values())this.finishHost(operation,fault(503,'服务正在停止，开关结果未知，请刷新确认'));
    for(const job of [...this.jobs.values()]){this.stopJob(job,'stop',fault(503,'服务正在停止，已取消操控'));this.drop(job);}
    this.closed=true;clearInterval(this.timer);
    this.bridge?.removeListener?.('control-capability',this.onCapability);this.bridge?.removeListener?.('control-state',this.onCapability);this.bridge?.removeListener?.('state',this.onState);this.caps.clear();
  }
}
module.exports={ControlService,DEVICE,REASONS};

/* 航线查询供已登录账户使用，保存/启动/停止允许同源管理员和驾驶员。 */
/* HTTP层只把经过角色、同源和版本校验的请求交给航线库/执行服务。
 * 保存路线、启动任务、清除实测轨迹分别是不同操作，不能用“地图已显示”代替执行确认。 */
'use strict';
const {MissionStore,fault,ID}=require('./mission-store');
const {MissionService}=require('./mission-service');
const {readJson}=require('./control-api');
const {DEVICE}=require('./control-service');
const {canOperate}=require('./account-permissions');
function createMissionApi({bridge,control,accounts,env=process.env,store,service,storeOptions={},serviceOptions={}}={}){
  const library=store||new MissionStore({env,...storeOptions}),manager=service||new MissionService({bridge,control,store:library,...serviceOptions});let closed=false;
  const json=(res,status,value)=>{if(res.destroyed||res.writableEnded)return;res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  function authorize(req,res,session,write){
    if(closed||!accounts?.enabled)throw fault(503,'航线任务需要启用平台账户登录');
    if(!session||!accounts.isActive(session)||req.aborted||res.destroyed)throw fault(401,'请先登录监测平台');
    if(write&&!canOperate(session.value))throw fault(403,'仅管理员或驾驶员可以编辑或执行航线任务');
    const browserRead=!write&&!req.headers.origin&&(!req.headers['sec-fetch-site']||req.headers['sec-fetch-site']==='same-origin');
    if(!browserRead&&!accounts.sameOrigin(req))throw fault(403,'请从本站操作航线任务');
  }
  return {manager,store:library,close(){if(closed)return manager.closePromise;closed=true;return manager.close();},async handle(req,res,url){
    if(!['/api/missions','/api/missions/route','/api/missions/queue','/api/missions/run','/api/missions/home','/api/missions/tracks','/api/missions/tracks/clear'].includes(url.pathname))return false;
    try{
      const session=accounts?.sessionFor?.(req),read=req.method==='GET';authorize(req,res,session,!read);
      if(url.pathname==='/api/missions/tracks/clear'){
        if(req.method!=='POST'||url.search)throw fault(405,'清除任务轨迹只支持不带查询参数的POST请求');
        const input=await readJson(req,1024);authorize(req,res,session,true);
        if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['deviceId','id'].includes(k))||typeof input.deviceId!=='string'||!DEVICE.test(input.deviceId)||typeof input.id!=='string'||!ID.test(input.id))throw fault(400,'清除任务轨迹请求不正确');
        const track=await manager.tracks.clear(input.deviceId,input.id,()=>authorize(req,res,session,true));
        json(res,200,{cleared:true,track,tracks:manager.tracks.list(input.deviceId),recording:manager.tracks.status()});return true;
      }
      if(url.pathname==='/api/missions/tracks'){
        if(!read)throw fault(405,'任务轨迹只支持读取');
        if(!canOperate(session.value))throw fault(403,'仅管理员或驾驶员可以读取任务轨迹');
        const id=url.searchParams.get('deviceId'),trackId=url.searchParams.get('id');
        if(!DEVICE.test(id||'')||!ID.test(trackId||'')||[...url.searchParams.keys()].some(k=>!['deviceId','id'].includes(k))||url.searchParams.getAll('deviceId').length!==1||url.searchParams.getAll('id').length!==1)throw fault(400,'任务轨迹查询不正确');
        json(res,200,{track:manager.tracks.get(id,trackId),recording:manager.tracks.status()});return true;
      }
      if(read&&url.pathname==='/api/missions'){
        const id=url.searchParams.get('deviceId')||'';
        if(id&&!DEVICE.test(id)||[...url.searchParams.keys()].some(k=>k!=='deviceId')||url.searchParams.getAll('deviceId').length>1)throw fault(400,'无人船标识不正确');
        let position=null;try{position=require('./mission-service').feedback(bridge,id,manager.now());}catch(_){/* 无定位仍可规划。 */}
        // 当前船附带实际运行快照；返航 / 守位为临时单点任务，不存在于航线库。
        const runs=manager.list().map(run=>run.deviceId===id?manager.snapshot(id):run);
        const tracks=id&&canOperate(session.value)?manager.tracks.list(id):[];
        json(res,200,{routes:id?library.list(id):[],queues:id?library.listQueues(id):[],home:id?library.getHome(id):null,runs,storageError:library.error,position,tracks,trackStorage:manager.tracks.status()});return true;
      }
      if(!['POST','DELETE'].includes(req.method)||url.search)throw fault(405,'任务接口方法不正确');
      const input=await readJson(req,url.pathname==='/api/missions/queue'?2*1024*1024:100000);authorize(req,res,session,true);
      const fields=url.pathname==='/api/missions/route'?['deviceId','route','id','revision']:url.pathname==='/api/missions/queue'?['deviceId','queue','id','revision']:url.pathname==='/api/missions/home'?['deviceId','point','revision']:['deviceId','routeId','queueId','routeRevisions','action','runId','revision','speedMps','arrivalRadiusM','homeRevision','recordTrack'];
      if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!fields.includes(k))||!DEVICE.test(input.deviceId||''))throw fault(400,'任务请求字段不正确');
      const id=input.deviceId;
      if(url.pathname==='/api/missions/home'&&req.method==='POST'){
        if(manager.active(id))throw fault(409,'请先停止当前自主导航，再修改返航点');
        json(res,200,{home:library.saveHome(id,input.point,input.revision,()=>authorize(req,res,session,true))});
      }else if(url.pathname==='/api/missions/route'){
        if(manager.usesRoute(id,input.id))throw fault(409,'请先停止正在使用此航线的任务或队列');
        if(req.method==='DELETE'){
          if(input.route!==undefined)throw fault(400,'删除请求不能包含航线内容');
          library.delete(id,input.id,input.revision,()=>authorize(req,res,session,true));json(res,200,{deleted:true});
        }else json(res,200,{route:library.save(id,input.route,input.id,input.revision,()=>authorize(req,res,session,true))});
      }else if(url.pathname==='/api/missions/queue'){
        if(manager.active(id)&&manager.jobs.get(id)?.queue?.definition.id===input.id)throw fault(409,'请先停止正在执行的任务队列');
        if(req.method==='DELETE'){
          if(input.queue!==undefined)throw fault(400,'删除请求不能包含队列内容');
          library.deleteQueue(id,input.id,input.revision,()=>authorize(req,res,session,true));json(res,200,{deleted:true});
        }else json(res,200,{queue:library.saveQueue(id,input.queue,input.id,input.revision,()=>authorize(req,res,session,true))});
      }else if(url.pathname==='/api/missions/run'&&req.method==='POST'){
        if(['stop','pause','resume'].includes(input.action)){
          if(!ID.test(input.runId||'')||manager.jobs.get(id)?.runId!==input.runId)throw fault(409,'任务已变化，请刷新后停止当前任务');
          if(Object.keys(input).some(k=>!['deviceId','action','runId'].includes(k)))throw fault(400,'任务状态操作不能包含航线或速度');
          json(res,202,{run:input.action==='stop'?manager.stop(id):input.action==='pause'?manager.pause(id):manager.resume(id,input.runId)});
        }else if(['queueStart','queueGoto'].includes(input.action)){
          if(Object.keys(input).some(k=>!['deviceId','action','queueId','revision','routeRevisions','recordTrack'].includes(k))||!ID.test(input.queueId||'')||!Number.isSafeInteger(input.revision)||input.revision<1)throw fault(400,'请先保存并选择当前无人船的任务队列');
          json(res,202,{run:manager.startQueue(id,input.queueId,input.action==='queueStart'?'start':'goto',input.revision,input.routeRevisions,input.recordTrack)});
        }else if(['home','hold'].includes(input.action)){
          if(Object.keys(input).some(k=>!['deviceId','action','speedMps','arrivalRadiusM','homeRevision'].includes(k))||input.action==='hold'&&input.homeRevision!==undefined||input.action==='home'&&(!Number.isSafeInteger(input.homeRevision)||input.homeRevision<1))throw fault(400,'返航或定点保持请求字段不正确');
          json(res,202,{run:manager.navigate(id,input.action,input.speedMps,input.arrivalRadiusM,input.homeRevision)});
        }else{
          if(Object.keys(input).some(k=>!['deviceId','action','routeId','revision','recordTrack'].includes(k))||!ID.test(input.routeId||'')||!Number.isSafeInteger(input.revision)||input.revision<1)throw fault(400,'请先保存并选择当前无人船的航线');
          json(res,202,{run:manager.start(id,input.routeId,input.action,input.revision,input.recordTrack)});
        }
      }else throw fault(405,'任务接口方法不正确');
    }catch(error){req.resume();json(res,error.status||503,{error:error.status?error.message:'任务服务或航线文件不可用，请检查服务器存储权限'});}
    return true;
  }};
}
module.exports={createMissionApi};

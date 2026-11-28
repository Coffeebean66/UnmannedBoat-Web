/* 任务库保存航线、队列和各船返航点，不保存可恢复的运动命令；重启需手动重新开始。 */
'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {resolveMapConfigFile}=require('./map-config');
const {distance}=require('../public/utils/missionNavigation');
const nav=require('../public/utils/missionNavigation'),paths=require('../public/utils/missionPath');
const {DEVICE}=require('./control-service');
const fault=(status,message)=>Object.assign(Error(message),{status});
const ID=/^[a-f0-9]{16}$/;
const plain=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
function normalizePoint(p){
  if(!plain(p)||Object.keys(p).length!==2||!Number.isFinite(p.latitude)||!Number.isFinite(p.longitude)||Math.abs(p.latitude)>85||Math.abs(p.longitude)>180)throw fault(400,'位置须为有效 WGS84 经纬度（纬度 ±85° 内）');
  return {latitude:p.latitude,longitude:p.longitude};
}
function normalizeQueue(input){
  if(!plain(input)||!Object.hasOwn(input,'name')||!Object.hasOwn(input,'routeIds')||Object.keys(input).some(k=>!['name','routeIds','routes','loopEnabled','loopCount'].includes(k)))throw fault(400,'任务队列字段不正确');
  if(typeof input.name!=='string'||!input.name.trim()||input.name.trim().length>80||/[\x00-\x1f]/.test(input.name))throw fault(400,'队列名称须为 1—80 个字符');
  if(!Array.isArray(input.routeIds)||input.routeIds.length<1||input.routeIds.length>32||input.routeIds.some(id=>typeof id!=='string'||!ID.test(id)))throw fault(400,'任务队列须包含 1—32 条已保存航线');
  const loopEnabled=Object.hasOwn(input,'loopEnabled')?input.loopEnabled:false,loopCount=Object.hasOwn(input,'loopCount')?input.loopCount:1;
  if(typeof loopEnabled!=='boolean'||!Number.isSafeInteger(loopCount)||loopCount<1||loopCount>999)throw fault(400,'队列循环次数须为 1—999 的整数');
  let routes;
  if(Object.hasOwn(input,'routes')){
    if(!Array.isArray(input.routes)||input.routes.length!==input.routeIds.length)throw fault(400,'任务组航线副本须与执行顺序一一对应');
    routes=input.routes.map(normalizeRoute);
  }
  return {name:input.name.trim(),routeIds:[...input.routeIds],loopEnabled,loopCount,...(routes?{routes}:{})};
}
function routeDefinition(route){const {name,speedMps,arrivalRadiusM,loopEnabled,loopCount,points,segments}=route;return structuredClone({name,speedMps,arrivalRadiusM,loopEnabled,loopCount,points,...(segments?{segments}:{})});}
function normalizeRoute(input){
  const required=['name','speedMps','arrivalRadiusM','points'],keys=[...required,'loopEnabled','loopCount','segments'];
  if(!plain(input)||required.some(k=>!Object.hasOwn(input,k))||Object.keys(input).some(k=>!keys.includes(k)))throw fault(400,'航线字段不正确');
  if(typeof input.name!=='string'||!input.name.trim()||input.name.trim().length>80||/[\x00-\x1f]/.test(input.name))throw fault(400,'任务名称须为 1—80 个字符');
  if(!Number.isFinite(input.speedMps)||input.speedMps<0.1||input.speedMps>20)throw fault(400,'任务航速须为 0.1—20 m/s，且执行时不能超过船端最大速度');
  if(!Number.isFinite(input.arrivalRadiusM)||input.arrivalRadiusM<1||input.arrivalRadiusM>50)throw fault(400,'到点半径须为 1—50 米');
  // 旧航线和旧版客户端省略循环字段时，继续按单次航线执行。
  const loopEnabled=Object.hasOwn(input,'loopEnabled')?input.loopEnabled:false,loopCount=Object.hasOwn(input,'loopCount')?input.loopCount:1;
  if(typeof loopEnabled!=='boolean')throw fault(400,'循环开关须为布尔值');
  if(!Number.isSafeInteger(loopCount)||loopCount<1||loopCount>999)throw fault(400,'循环次数须为 1—999 的整数');
  if(!Array.isArray(input.points)||input.points.length<2||input.points.length>256)throw fault(400,'航线须有开始点、结束点，总数为 2—256 点');
  const points=input.points.map(p=>{
    if(!plain(p)||Object.keys(p).length!==2||!Number.isFinite(p.latitude)||!Number.isFinite(p.longitude)||Math.abs(p.latitude)>85||Math.abs(p.longitude)>180)throw fault(400,'航点须为有效 WGS84 经纬度（纬度 ±85° 内）');
    return {latitude:p.latitude,longitude:p.longitude};
  });
  let segments;
  if(Object.hasOwn(input,'segments')){
    if(!Array.isArray(input.segments)||input.segments.length!==points.length-1)throw fault(400,'航段数量须等于航点数减一');
    segments=input.segments.map((segment,index)=>{
      const keys=segment?.type==='curve'?['type','control','record']:['type','record'];
      if(!plain(segment)||!['line','curve'].includes(segment.type)||Object.keys(segment).some(key=>!keys.includes(key)))throw fault(400,'航段须为直线或含弯曲控制点的曲线');
      if(Object.hasOwn(segment,'record')&&typeof segment.record!=='boolean')throw fault(400,'航段记录开关须为布尔值');
      // 省略记录开关表示实线，兼容既有航线；只有“不记录”需要显式保存。
      const recording=segment.record===false?{record:false}:{};
      if(segment.type==='line')return {type:'line',...recording};
      const control=normalizePoint(segment.control),start=points[index],end=points[index+1],projection=nav.guide(control,start,end,0);
      if(distance(start,control)>20000||distance(end,control)>20000||projection.alongM<-.01||projection.alongM>projection.lengthM+.01)throw fault(400,'弯曲控制点须位于航段两端之间，且距两端均不超过 20 千米；大弯请增加航点');
      return {type:'curve',control,...recording};
    });
    if(!segments.some(s=>s.type==='curve'||s.record===false))segments=undefined;
  }
  for(let i=1;i<points.length;i++){const d=distance(points[i-1],points[i]);if(d<0.5||d>20000)throw fault(400,'相邻航点距离须为 0.5 米—20 千米');}
  let geometry;
  try{geometry=paths.compile({points,segments});}catch(error){throw fault(400,error.message);}
  if(geometry.segments.some(segment=>segment.lengthM>20000))throw fault(400,'每个曲线航段的实际长度不能超过 20 千米，请增加航点拆分');
  let lengthM=geometry.lengthM;
  if(loopEnabled){
    const closingM=distance(points[points.length-1],points[0]);
    if(closingM>20000)throw fault(400,'终点返回起点的直线距离不能超过 20 千米');
    lengthM+=closingM;
  }
  if(lengthM>100000)throw fault(400,'单圈航线总长（含启用循环后的返回航段）不能超过 100 千米');
  return {name:input.name.trim(),speedMps:input.speedMps,arrivalRadiusM:input.arrivalRadiusM,loopEnabled,loopCount,points,...(segments?{segments}:{})};
}
class MissionStore{
  constructor({env=process.env,file,now=Date.now}={}){
    this.now=now;this.routes=new Map();this.homes=new Map();this.queues=new Map();this.error='';this.file='';
    try{
      const target=file||env.BOAT_MISSION_FILE;
      this.file=target?resolveMapConfigFile(env,target):path.join(path.dirname(resolveMapConfigFile({...env,BOAT_MAP_CONFIG_FILE:undefined})),'missions.json');
      const stat=fs.lstatSync(this.file);
      if(!stat.isFile()||stat.isSymbolicLink()||stat.size>8*1024*1024)throw Error('Invalid mission file');
      const data=JSON.parse(fs.readFileSync(this.file,'utf8'));
      if(!plain(data)||![1,2,3,4,5,6].includes(data.version)||Object.keys(data).length!==(data.version>=5?4:data.version>=3?3:2)||!Array.isArray(data.routes)||data.routes.length>128)throw Error('Invalid mission library');
      for(const r of data.routes){
        if(!plain(r)||Object.keys(r).length!==(data.version===1?8:data.version>=4&&Object.hasOwn(r,'segments')?11:10)||!ID.test(r.id)||!DEVICE.test(r.deviceId)||!Number.isSafeInteger(r.revision)||r.revision<1||!Number.isFinite(r.updatedAt)||this.routes.has(r.id))throw Error('Invalid mission metadata');
        const {id,deviceId,revision,updatedAt,...definition}=r;
        if(data.version>=2&&(!Object.hasOwn(definition,'loopEnabled')||!Object.hasOwn(definition,'loopCount')))throw Error('Missing mission loop settings');
        this.routes.set(id,{id,deviceId,revision,updatedAt,...normalizeRoute(definition)});
      }
      if(data.version>=3){
        if(!Array.isArray(data.homes)||data.homes.length>128)throw Error('Invalid home library');
        for(const home of data.homes){
          if(!plain(home)||Object.keys(home).length!==5||!DEVICE.test(home.deviceId)||!Number.isSafeInteger(home.revision)||home.revision<1||!Number.isFinite(home.updatedAt)||this.homes.has(home.deviceId))throw Error('Invalid home metadata');
          const {deviceId,revision,updatedAt,...point}=home;
          this.homes.set(deviceId,{deviceId,revision,updatedAt,...normalizePoint(point)});
        }
      }
      if(data.version>=5){
        if(!Array.isArray(data.queues)||data.queues.length>128)throw Error('Invalid mission queues');
        for(const queue of data.queues){
          if(!plain(queue)||Object.keys(queue).length!==(data.version>=6?9:8)||!ID.test(queue.id)||!DEVICE.test(queue.deviceId)||!Number.isSafeInteger(queue.revision)||queue.revision<1||!Number.isFinite(queue.updatedAt)||this.queues.has(queue.id))throw Error('Invalid queue metadata');
          const {id,deviceId,revision,updatedAt,...definition}=queue,value=normalizeQueue(definition);
          if(data.version>=6&&!value.routes)throw Error('Missing private queue routes');
          // 旧版引用在内存中转换为副本；读取不改磁盘，首次写入才迁移至 v6。
          if(!value.routes)value.routes=value.routeIds.map(routeId=>routeDefinition(this.get(deviceId,routeId)));
          this.resolveQueue(deviceId,value);
          this.queues.set(id,{id,deviceId,revision,updatedAt,...value});
        }
      }
    }catch(error){if(error.code!=='ENOENT')this.error='航线文件读取失败，已禁止保存与执行，请检查 BOAT_MISSION_FILE 和文件内容';}
  }
  list(deviceId){return [...this.routes.values()].filter(r=>r.deviceId===deviceId).map(r=>structuredClone(r));}
  get(deviceId,id){const r=this.routes.get(id);if(!r||r.deviceId!==deviceId)throw fault(404,'未找到当前无人船的航线');return structuredClone(r);}
  getHome(deviceId){return this.homes.has(deviceId)?structuredClone(this.homes.get(deviceId)):null;}
  listQueues(deviceId){return [...this.queues.values()].filter(q=>q.deviceId===deviceId).map(q=>structuredClone(q));}
  getQueue(deviceId,id){const q=this.queues.get(id);if(!q||q.deviceId!==deviceId)throw fault(404,'未找到当前无人船的任务队列');return structuredClone(q);}
  resolveQueue(deviceId,queue){
    /* 新任务组优先展开自己的routes副本，旧数据缺副本时才按来源ID查询航线库。
       这里返回完整几何供运行快照使用，并把航线内循环、转场和整组返回距离一起核验。
       来源ID相同的多个队列项仍按索引保留各自定义，不能去重合并。 */
    const routes=queue.routes?queue.routes.map((route,i)=>({id:queue.routeIds[i],deviceId,revision:queue.revision||1,updatedAt:queue.updatedAt||0,...structuredClone(route)})):queue.routeIds.map(id=>this.get(deviceId,id));let length=0;
    for(let i=0;i<routes.length;i++){
      const route=routes[i],end=route.loopEnabled?route.points[0]:route.points.at(-1);
      length+=(paths.compile(route).lengthM+(route.loopEnabled?distance(route.points.at(-1),route.points[0]):0))*(route.loopEnabled?route.loopCount:1);
      const next=routes[i+1]||(queue.loopEnabled?routes[0]:null);
      if(next){const transfer=distance(end,next.points[0]);if(transfer>20000)throw fault(400,'航线之间的直线转场距离不能超过 20 千米');length+=transfer;}
    }
    if(length>100000)throw fault(400,'队列单轮总长（含各航线循环及转场）不能超过 100 千米');
    return routes;
  }
  // 队列保存各航线的独立副本，不保存指向原航线的可变引用；同一来源重复加入也各自独立。
  // revision用于拒绝旧页面覆盖新版本，authorize在真正写入前再次核对当前账户权限。
  saveQueue(deviceId,input,id,revision,authorize){
    if(!DEVICE.test(deviceId||''))throw fault(400,'无人船标识不正确');
    const value=normalizeQueue(input),next=new Map(this.queues);let old;
    if(id!==undefined){old=this.getQueue(deviceId,id);if(old.revision!==revision)throw fault(409,'队列已被修改，请重新载入');}
    else{if(revision!==undefined)throw fault(400,'新队列不能指定版本');if(next.size>=128)throw fault(409,'最多保存 128 个任务队列');id=crypto.randomBytes(8).toString('hex');}
    // 已存在的副本允许其来源航线被修改或删除；新加入的来源必须属于当前船。
    for(const routeId of value.routeIds)if(!old?.routeIds.includes(routeId))this.get(deviceId,routeId);
    if(!value.routes){
      const previous=new Map();
      old?.routeIds.forEach((routeId,i)=>{if(!previous.has(routeId))previous.set(routeId,[]);previous.get(routeId).push(old.routes[i]);});
      value.routes=value.routeIds.map(routeId=>structuredClone(previous.get(routeId)?.shift()||routeDefinition(this.get(deviceId,routeId))));
    }
    this.resolveQueue(deviceId,value);
    const queue={id,deviceId,revision:(old?.revision||0)+1,updatedAt:this.now(),...value};next.set(id,queue);
    this.commit(this.routes,authorize,this.homes,next);return structuredClone(queue);
  }
  deleteQueue(deviceId,id,revision,authorize){const q=this.getQueue(deviceId,id);if(q.revision!==revision)throw fault(409,'队列版本已变化，请重新载入');const next=new Map(this.queues);next.delete(id);this.commit(this.routes,authorize,this.homes,next);}
  saveHome(deviceId,point,revision,authorize){
    if(!DEVICE.test(deviceId||''))throw fault(400,'无人船标识不正确');
    const value=normalizePoint(point),old=this.homes.get(deviceId);
    if(revision!==(old?.revision||0))throw fault(409,'返航点已变化，请刷新地图后再保存');
    if(!old&&this.homes.size>=128)throw fault(409,'最多保存 128 艘船的返航点');
    const home={deviceId,revision:(old?.revision||0)+1,updatedAt:this.now(),...value},next=new Map(this.homes);next.set(deviceId,home);
    this.commit(this.routes,authorize,next);return structuredClone(home);
  }
  // 航线、返航点和队列作为一份完整版本原子替换；写盘失败不先覆盖内存中的有效配置。
  commit(next,authorize=()=>{},homes=this.homes,queues=this.queues){
    if(this.error||!this.file)throw fault(503,this.error||'航线存储路径不可用');
    const dir=path.dirname(this.file),tmp=path.join(dir,'.missions-'+crypto.randomBytes(12).toString('hex')+'.tmp');let fd;
    try{
      fs.mkdirSync(dir,{recursive:true,mode:0o700});fd=fs.openSync(tmp,'wx',0o640);fs.fchmodSync(fd,0o640);
      const content=JSON.stringify({version:6,routes:[...next.values()],homes:[...homes.values()],queues:[...queues.values()]})+'\n';
      if(Buffer.byteLength(content)>8*1024*1024)throw fault(409,'航线库超过 8 MiB，请删除不用的航线');
      fs.writeFileSync(fd,content);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
      authorize();fs.renameSync(tmp,this.file);this.routes=next;this.homes=homes;this.queues=queues;
    }finally{if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(tmp);}catch(_){/* rename 后无需删除。 */}}
  }
  save(deviceId,input,id,revision,authorize){
    /* 新航线没有id/revision，修改已有航线必须携带最近读到的revision。
       在next Map里构建新版本，commit完成持久化后才替换当前目录，防止写盘失败半生效。
       返回structuredClone隔离调用方草稿，后续拖动不能通过对象引用修改服务器存储。 */
    if(!DEVICE.test(deviceId||''))throw fault(400,'无人船标识不正确');
    const value=normalizeRoute(input),next=new Map(this.routes);let old;
    if(id!==undefined){old=this.get(deviceId,id);if(revision!==old.revision)throw fault(409,'航线已被其他管理员修改，请重新载入');}
    else{if(revision!==undefined)throw fault(400,'新航线不能指定版本');if(next.size>=128)throw fault(409,'最多保存 128 条航线，请先删除不用的航线');id=crypto.randomBytes(8).toString('hex');}
    const route={id,deviceId,revision:(old?.revision||0)+1,updatedAt:this.now(),...value};next.set(id,route);this.commit(next,authorize);return structuredClone(route);
  }
  delete(deviceId,id,revision,authorize){const route=this.get(deviceId,id);if(route.revision!==revision)throw fault(409,'航线版本已变化，请重新载入');const next=new Map(this.routes);next.delete(id);this.commit(next,authorize);}
}
module.exports={MissionStore,normalizeRoute,normalizePoint,normalizeQueue,routeDefinition,fault,ID};

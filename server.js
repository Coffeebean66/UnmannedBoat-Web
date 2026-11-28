/* 无人船平台：静态页面与可选的 MQTT 实时遥测服务。 */
'use strict';
const http=require('node:http'),https=require('node:https'),fs=require('node:fs'),path=require('node:path');
const {CloudBridge}=require('./server/cloud');
const {createCloudApi}=require('./server/cloud-api');
const {createAccountApi}=require('./server/account-api');
const {createUpdateApi,readCurrentRelease}=require('./server/update-api');
const {createMapConfigApi,MAP_CONTENT_SECURITY_POLICY}=require('./server/map-config');
const {getVideoContentSecurityPolicy}=require('./server/video-protocol');
const {createMqttDeviceApi}=require('./server/mqtt-device-api');
const {createVideoMediaApi}=require('./server/video-media-api');
const {createVideoRecordingApi}=require('./server/video-recording-api');
const {createVideoSourceApi}=require('./server/video-source-api');
const {createCameraControlApi}=require('./server/camera-control-api');
const {createFirmwareApi}=require('./server/firmware-api');
const {createControlApi}=require('./server/control-api');
const {createMissionApi}=require('./server/mission-api');
const {createDriverLayoutApi}=require('./server/driver-layout-api');
const {createGamepadHapticsApi}=require('./server/gamepad-haptics-api');
const {createStartupSettingsApi}=require('./server/startup-settings-api');
const {version:packageVersion}=require('./package.json');
const ROOT=path.join(__dirname,'public');
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.glb':'model/gltf-binary','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.txt':'text/plain; charset=utf-8'};
/* 每个服务只创建一个实例：所有网页会话共享同一份设备目录、任务及互斥锁。
 * 测试可注入bridge/options，生产配置从env进入；HTTP请求本身不会新建MQTT连接。 */
function createServer({root=ROOT,key,cert,env=process.env,cloud,cloudOptions={},apiOptions={},updateOptions={},accountOptions={},mapOptions={},mqttAdminOptions={},videoMediaOptions={},videoRecordingOptions={},videoSourceOptions={},cameraOptions={},firmwareOptions={},controlOptions={},missionOptions={},driverLayoutOptions={},gamepadHapticsOptions={},startupOptions={}}={}) {
  const base=fs.realpathSync(root);
  const contentSecurityPolicy=getVideoContentSecurityPolicy(MAP_CONTENT_SECURITY_POLICY,env);
  const bridge=cloud||new CloudBridge({env,...cloudOptions});
  const accounts=createAccountApi({...accountOptions,env});
  const api=createCloudApi({bridge,env,...apiOptions,accounts});
  // 启动时只读取一次版本信息，health 与更新状态都代表同一个实际运行实例。
  const current=readCurrentRelease({version:packageVersion,releasePath:updateOptions.releasePath,instanceId:updateOptions.instanceId});
  const updateApi=createUpdateApi({...updateOptions,env,current,accounts});
  const mapApi=createMapConfigApi({...mapOptions,env,accounts});
  const driverLayoutApi=createDriverLayoutApi({...driverLayoutOptions,env,accounts});
  const gamepadHapticsApi=createGamepadHapticsApi({...gamepadHapticsOptions,env,accounts});
  const startupApi=createStartupSettingsApi({...startupOptions,env,accounts});
  const mqttDeviceApi=createMqttDeviceApi({...mqttAdminOptions,accounts});
  const videoSourceApi=createVideoSourceApi({...videoSourceOptions,env,accounts});
  const cameraApi=createCameraControlApi({sources:videoSourceApi,...cameraOptions,env,accounts});
  const videoMediaApi=createVideoMediaApi({sources:videoSourceApi,...videoMediaOptions,env,accounts});
  const videoRecordingApi=createVideoRecordingApi({sources:videoSourceApi,...videoRecordingOptions,env,accounts});
  const firmwareApi=createFirmwareApi({...firmwareOptions,env,accounts,bridge});
  const controlApi=createControlApi({...controlOptions,accounts,bridge});
  const missionApi=createMissionApi({...missionOptions,env,accounts,bridge,control:controlApi.manager});
  const handler=async(req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options','DENY');
    // 地图与视频使用明确来源；视频授权只扩展连接和媒体，不扩大脚本来源。
    res.setHeader('Content-Security-Policy',contentSecurityPolicy);
    const fail=(status,text)=>{res.writeHead(status,{'Content-Type':'text/plain; charset=utf-8'});res.end(text);};
    let pathname;
    try{pathname=decodeURIComponent((req.url||'/').split('?')[0]);}catch(_){return fail(400,'Invalid path');}
    if(pathname.includes('\0')||pathname.includes('\\')||pathname.split('/').some(x=>x==='..'||x.startsWith('.')))return fail(403,'Forbidden');
    try{
      const url=new URL(req.url||'/','http://localhost');
      // API模块返回true表示已接管请求，并自行检查权限/同源；全部未命中才尝试静态资源。
      if(await mapApi.handle(req,res,url))return;
      if(await accounts.handle(req,res,url))return;
      if(await driverLayoutApi.handle(req,res,url))return;
      if(await gamepadHapticsApi.handle(req,res,url))return;
      if(await startupApi.handle(req,res,url))return;
      if(await videoSourceApi.handle(req,res,url))return;
      if(await cameraApi.handle(req,res,url))return;
      if(await videoMediaApi.handle(req,res,url))return;
      if(await videoRecordingApi.handle(req,res,url))return;
      if(await firmwareApi.handle(req,res,url))return;
      if(await controlApi.handle(req,res,url))return;
      if(url.pathname.startsWith('/api/missions')&&await missionApi.handle(req,res,url))return;
      if(await mqttDeviceApi.handle(req,res,url))return;
      if(await updateApi.handle(req,res,url))return;
      if(await api.handle(req,res,url))return;
    }catch(_){if(!res.headersSent)return fail(500,'Service unavailable');res.destroy();return;}
    if(req.method!=='GET'&&req.method!=='HEAD'){res.setHeader('Allow','GET, HEAD');return fail(405,'Method not allowed');}
    if(pathname==='/healthz'){
      // 部署检查只读取服务就绪状态，不依赖管理员初始密码，避免改密后误判失败。
      const readiness={cloudEnabled:bridge.enabled===true,brokerConnected:bridge.list()?.brokerConnected===true,
        accountsEnabled:accounts.enabled===true,accountManagement:1,...(bridge.history?{telemetryRecording:bridge.history.status()}: {})};
      res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
      return res.end(req.method==='HEAD'?undefined:JSON.stringify({ok:true,app:'unmanned-boat-web',...current,apiVersion:1,readiness}));
    }
    if(pathname==='/')pathname='/index.html';
    const requested=path.resolve(base,'.'+pathname);
    if(!requested.startsWith(base+path.sep))return fail(403,'Forbidden');
    try {
      const actual=await fs.promises.realpath(requested);
      // 同时校验真实路径，防止 public 内部链接意外暴露其他文件。
      if(!actual.startsWith(base+path.sep))return fail(403,'Forbidden');
      const stat=await fs.promises.stat(actual);
      if(!stat.isFile())return fail(404,'Not found');
      res.writeHead(200,{'Content-Type':MIME[path.extname(actual).toLowerCase()]||'application/octet-stream','Content-Length':stat.size,'Cache-Control':'no-cache'});
      if(req.method==='HEAD')return res.end();
      const stream=fs.createReadStream(actual);stream.on('error',()=>res.destroy());stream.pipe(res);
    } catch(error){fail(error.code==='ENOENT'||error.code==='ENOTDIR'?404:500,error.code==='ENOENT'?'Not found':'File unavailable');}
  };
  const server=key&&cert?https.createServer({key,cert},handler):http.createServer(handler);
  // 关HTTP监听之外，还要清理任务、驾驶、媒体租约及后台写盘，避免留下独立计时器。
  const originalClose=server.close.bind(server);
  server.close=(callback)=>{const missionsClosed=missionApi.close();controlApi.close();firmwareApi.close();const cameraClosed=cameraApi.close();const recordingClosed=videoRecordingApi.close();const mediaClosed=videoMediaApi.close();const sourcesClosed=videoSourceApi.close();const layoutClosed=driverLayoutApi.close();const hapticsClosed=gamepadHapticsApi.close();const startupClosed=startupApi.close();mqttDeviceApi.close();mapApi.close();accounts.close();updateApi.close();api.close();const historyClosed=bridge.stop();return originalClose((...args)=>{Promise.allSettled([missionsClosed,cameraClosed,mediaClosed,recordingClosed,sourcesClosed,historyClosed,layoutClosed,hapticsClosed,startupClosed]).then(()=>callback?.(...args));});};
  server.boatCloud=bridge;server.boatCloudApi=api;server.boatUpdateApi=updateApi;server.boatRelease=current;server.boatAccounts=accounts;
  server.boatRecordingApi=videoRecordingApi;
  server.boatVideoSourceApi=videoSourceApi;
  server.boatCameraApi=cameraApi;
  server.boatDriverLayoutApi=driverLayoutApi;
  server.boatGamepadHapticsApi=gamepadHapticsApi;
  server.boatStartupApi=startupApi;
  server.boatFirmwareApi=firmwareApi;
  server.boatControlApi=controlApi;
  server.boatMissionApi=missionApi;
  bridge.start();
  return server;
}
if(require.main===module) {
  const port=Number(process.env.PORT||8080),host=process.env.HOST||'127.0.0.1';
  if(!Number.isInteger(port)||port<1||port>65535)throw Error('PORT 必须为 1—65535');
  if(!!process.env.TLS_KEY!==!!process.env.TLS_CERT)throw Error('TLS_KEY 和 TLS_CERT 必须同时设置');
  const secure=!!process.env.TLS_KEY;
  const server=createServer(secure?{key:fs.readFileSync(process.env.TLS_KEY),cert:fs.readFileSync(process.env.TLS_CERT)}:{});
  server.on('error',error=>{console.error('服务器启动失败：'+error.code);process.exitCode=1;});
  server.listen(port,host,()=>console.log('无人船监控平台：http'+(secure?'s':'')+'://'+host+':'+port+'（Ctrl+C 停止）'));
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{server.close(()=>process.exit(0));setTimeout(()=>process.exit(0),3000).unref();});
}
module.exports={createServer};

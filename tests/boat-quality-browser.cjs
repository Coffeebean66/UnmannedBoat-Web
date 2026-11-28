/* 真实Chrome验证两档GLB、IMU姿态联动、切换资源回收及窄屏控件。只使用本机模拟遥测。 */
'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const {createFixtureServer,fixtureScript}=require('./mqtt-browser-fixture.cjs');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function main(){
  const output=path.resolve(__dirname,'../.test-output');fs.mkdirSync(output,{recursive:true});
  const run=fs.mkdtempSync(path.join(output,'boat-model-state-'));
  const server=createFixtureServer({env:{BOAT_ACCOUNTS_FILE:path.join(run,'accounts.json'),BOAT_TELEMETRY_HISTORY_FILE:path.join(run,'history.json'),BOAT_MAP_CONFIG_FILE:path.join(run,'map.json'),BOAT_OTA_KEY:''}});
  server.mqttFixture.running=false;await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const profile=fs.mkdtempSync(path.join(output,'chrome-boat-quality-')),errors=[],models=[];
  const browser=spawn(process.env.CHROME_PATH||(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':'google-chrome'),
    ['--headless','--no-first-run','--no-default-browser-check','--disable-background-networking','--use-angle=swiftshader','--enable-unsafe-swiftshader','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{windowsHide:true,stdio:'ignore'});
  browser.on('error',error=>errors.push(error.message));let socket;
  const pending=new Map();
  try{
    const portFile=path.join(profile,'DevToolsActivePort');for(let i=0;i<100&&!fs.existsSync(portFile)&&!errors.length;i++)await wait(100);
    if(!fs.existsSync(portFile))throw Error(errors.join('\n')||'Chrome did not start');
    const port=fs.readFileSync(portFile,'utf8').split('\n')[0],pages=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();
    socket=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
    let serial=0;
    socket.onmessage=event=>{
      const m=JSON.parse(event.data),item=pending.get(m.id);
      if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);
      if(m.method==='Network.requestWillBeSent'&&m.params.request.url.endsWith('.glb'))models.push(m.params.request.url);
      if(item){pending.delete(m.id);clearTimeout(item.timer);m.error?item.reject(Error(m.error.message)):item.resolve(m.result);}
    };
    const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++serial,timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout: '+method));},20000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));});
    const evaluate=async expression=>{const result=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true});if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);return result.result.value;};
    const until=async expression=>{for(let i=0;i<200;i++){if(await evaluate(expression))return;await wait(75);}throw Error('Condition timed out: '+expression+'\n'+errors.join('\n'));};
    const select=async(id,key)=>{
      await evaluate('document.getElementById('+JSON.stringify(id)+').focus()');
      await send('Input.dispatchKeyEvent',{type:'keyDown',key,code:key});await send('Input.dispatchKeyEvent',{type:'keyUp',key,code:key});
    };
    const shot=async name=>{
      await evaluate("document.getElementById('attitude').scrollIntoView({block:'center',behavior:'instant'});boatMonitor.viewer.schedule(true)");await wait(150);
      const image=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});fs.writeFileSync(path.join(output,name+'.png'),Buffer.from(image.data,'base64'));
    };
    const state=()=>evaluate("(()=>{const v=boatMonitor.viewer;return {current:v.current,target:v.target,yawOffset:v.yawOffset,camera:[v.renderer.cameraYaw,v.renderer.cameraPitch],water:v.settings.water,render:v.settings.quality};})()");
    await send('Runtime.enable');await send('Page.enable');await send('Network.enable');
    await send('Network.setBlockedURLs',{urls:['https://*']});await send('Page.addScriptToEvaluateOnNewDocument',{source:fixtureScript});
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port});
    await until("window.boatMonitor?.viewer.loadedQuality==='low' && window.BoatWorkspace");
    assert.equal(models.length,1);assert.ok(models[0].endsWith('boat_final_v8_low.glb'));
    await evaluate("ensureTestLogin().then(()=>BoatWorkspace.navigate('attitude',{focus:false}))");
    await until("BoatWorkspace.current==='attitude' && boatMonitor.viewer.visible");
    await evaluate('connectTestBoat()');await evaluate('window.telemetryOverrides={roll:12,pitch:-7,yaw:35};feedTelemetry()');
    await until('boatMonitor.viewer.fresh && boatMonitor.viewer.pose.roll===12 && boatMonitor.viewer.pose.pitch===-7');await wait(150);
    await evaluate("document.getElementById('animationEnabled').click();boatMonitor.viewer.renderer.orbit(60,15);boatMonitor.viewer.schedule(true);window.previousBoatRenderer=boatMonitor.viewer.renderer");
    await select('quality','ArrowUp');assert.equal(await evaluate('boatMonitor.viewer.settings.quality'),'low');
    const before=await state();assert.notDeepEqual(before.target,[0,0,0,1]);await shot('boat-v8-low-desktop');
    await select('modelQuality','ArrowDown');await until("boatMonitor.viewer.loadedQuality==='high' && !boatMonitor.viewer.loading");
    assert.deepEqual(await state(),before);assert.equal(await evaluate('previousBoatRenderer.disposed && previousBoatRenderer.buffers.length===0'),true);
    assert.equal(await evaluate('boatMonitor.viewer.renderer.gl.getError()'),0);assert.equal(models.length,2);await shot('boat-v8-high-desktop');
    await evaluate("BoatUI.setTheme('light')");await shot('boat-v8-high-light');
    await select('modelQuality','ArrowUp');await until("boatMonitor.viewer.loadedQuality==='low' && !boatMonitor.viewer.loading");
    assert.equal(models.length,2,'切回已经解析的船体复用缓存');assert.deepEqual(await state(),before);
    await evaluate("document.getElementById('reloadModel').click()");await until('!boatMonitor.viewer.loading && boatMonitor.viewer.loadedQuality===\'low\'');
    assert.equal(models.length,3);assert.deepEqual(await state(),before);
    await select('modelQuality','ArrowDown');await until("boatMonitor.viewer.loadedQuality==='high' && !boatMonitor.viewer.loading");
    await send('Page.reload');await until("window.boatMonitor?.viewer.loadedQuality==='high' && BoatAuth.ready");
    assert.equal(await evaluate("document.getElementById('modelQuality').value"),'high');
    assert.equal(await evaluate('boatMonitor.viewer.settings.quality'),'low');assert.equal(await evaluate('boatMonitor.viewer.settings.animation'),false);
    await evaluate("ensureTestLogin().then(()=>BoatWorkspace.navigate('attitude',{focus:false}))");
    for(const width of [375,320]){
      await send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:true});await wait(200);
      const layout=await evaluate("(()=>{const row=document.querySelector('.viewer-controls .inline-controls');return {body:document.documentElement.scrollWidth,viewport:innerWidth,row:row.scrollWidth,width:row.clientWidth};})()");
      assert.ok(layout.body<=layout.viewport+1,'页面不横向溢出 '+width);assert.ok(layout.row<=layout.width+1,'两组画质控件可换行 '+width);
      await shot('boat-v8-high-mobile-'+width);
    }
    assert.deepEqual(errors,[]);console.log(JSON.stringify({passed:true,models:models.length,screenshots:['boat-v8-low-desktop','boat-v8-high-desktop','boat-v8-high-light','boat-v8-high-mobile-375','boat-v8-high-mobile-320']}));
  }finally{
    for(const item of pending.values())clearTimeout(item.timer);socket?.close();browser.kill();await new Promise(resolve=>server.close(resolve));
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});

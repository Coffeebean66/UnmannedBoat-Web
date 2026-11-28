const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const profiles=require('../public/utils/boatModelProfiles');
function setup(saved={}){
  const nodes={modelStatus:{textContent:''},modelQuality:{value:'',disabled:false}},requests=[],renderers=[];
  const storage=new Map([['boat_web_view_v1',JSON.stringify(saved)]]);
  class Renderer{
    constructor(canvas,model){this.model=model;this.cameraYaw=42;this.cameraPitch=30;this.disposals=0;renderers.push(this);}
    dispose(){this.disposals++;}
  }
  const canvas={addEventListener(){},getBoundingClientRect:()=>({width:0,height:0}),closest:()=>null};
  let serial=0;
  const context={window:{},document:{hidden:false,addEventListener(){},getElementById:id=>nodes[id]},
    localStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)},
    ResizeObserver:class{observe(){}},AbortController,devicePixelRatio:1,performance,
    setTimeout:()=>++serial,clearTimeout(){},requestAnimationFrame:()=>++serial,cancelAnimationFrame(){},
    BoatModules:{boatModelProfiles:profiles,glbModel:{parseGlb:data=>data},boatRenderer:{BoatRenderer:Renderer}},
    fetch:(url,options)=>new Promise((resolve,reject)=>requests.push({url,options,reject,resolve:(ok=true)=>resolve({ok,status:ok?200:404,arrayBuffer:async()=>({url})})}))};
  vm.createContext(context);vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/attitude-view.js'),'utf8'),context);
  const view=new context.window.AttitudeView(canvas);
  const settle=async request=>{request.resolve();await new Promise(resolve=>setImmediate(resolve));};
  return {view,nodes,requests,renderers,storage,settle};
}

test('默认仅加载低精度船体，已有水面与渲染偏好独立保留',async()=>{
  const h=setup({quality:'high',water:false,animation:false});
  assert.equal(h.requests.length,1);assert.equal(h.requests[0].url,profiles.BOAT_MODELS.low.url);
  await h.settle(h.requests[0]);assert.equal(h.view.loadedQuality,'low');
  assert.equal(h.view.settings.quality,'high');assert.equal(h.view.settings.water,false);assert.equal(h.view.settings.animation,false);
});
test('切换高精度后保留实时姿态和观察视角，完成后释放旧GPU资源',async()=>{
  const h=setup();await h.settle(h.requests[0]);
  const old=h.view.renderer;old.cameraYaw=123;old.cameraPitch=47;h.view.current=[.1,.2,.3,.9];
  const pending=h.view.configure('modelQuality','high');assert.equal(h.view.renderer,old);assert.equal(h.nodes.modelQuality.disabled,true);
  h.requests[1].resolve();await pending;
  assert.equal(h.view.loadedQuality,'high');assert.equal(h.view.renderer.cameraYaw,123);assert.equal(h.view.renderer.cameraPitch,47);
  assert.deepEqual(h.view.current,[.1,.2,.3,.9]);assert.equal(old.disposals,1);assert.equal(h.nodes.modelQuality.value,'high');
  assert.equal(JSON.parse(h.storage.get('boat_web_view_v1')).modelQuality,'high');
});
test('高精度加载失败保留可用低精度模型并恢复选择值',async()=>{
  const h=setup();await h.settle(h.requests[0]);const old=h.view.renderer;
  const pending=h.view.configure('modelQuality','high');h.requests[1].resolve(false);await pending;
  assert.equal(h.view.renderer,old);assert.equal(old.disposals,0);assert.equal(h.view.loadedQuality,'low');
  assert.equal(h.nodes.modelQuality.value,'low');assert.equal(h.nodes.modelQuality.disabled,false);assert.match(h.nodes.modelStatus.textContent,/保留当前船体/);
});
test('被取消的高精度请求迟到后不能覆盖当前低精度选择',async()=>{
  const h=setup();await h.settle(h.requests[0]);
  const high=h.view.configure('modelQuality','high'),request=h.requests[1];
  await h.view.configure('modelQuality','low');assert.equal(request.options.signal.aborted,true);
  request.resolve();await high;
  assert.equal(h.view.loadedQuality,'low');assert.equal(h.view.renderer.model.url,profiles.BOAT_MODELS.low.url);
  assert.equal(h.renderers.some(r=>r.model.url===profiles.BOAT_MODELS.high.url),false);
});
test('重新打开恢复船体精度，重载按钮重新取文件且不清姿态',async()=>{
  const h=setup({modelQuality:'high',quality:'low'});assert.equal(h.requests[0].url,profiles.BOAT_MODELS.high.url);
  await h.settle(h.requests[0]);h.view.current=[0,.1,0,.99];
  const pending=h.view.load({reload:true});assert.equal(h.requests.length,2);h.requests[1].resolve();await pending;
  assert.deepEqual(h.view.current,[0,.1,0,.99]);assert.equal(h.view.settings.quality,'low');
});

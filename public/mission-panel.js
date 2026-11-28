/* 航线编辑器只提交显式操作；轮询用于显示，切页/关闭网页不会产生停止或续航命令。 */
(() => {
  'use strict';
  const $=id=>document.getElementById(id),clone=x=>JSON.parse(JSON.stringify(x));
  const labels={preparing:'读取参数',acquiring:'等待接管',running:'执行中',stopping:'正在停止',paused:'已暂停',completed:'已完成',stopped:'已停止',failed:'异常停止'};
  class BoatMissionPanel {
    constructor(){
      this.deviceId='';this.routes=[];this.runs=[];this.home=null;this.route=this.blank();this.dirty=false;this.editing=false;this.curveEditing=-1;this.drag=null;this.busy=false;this.drafts=new Map();this.stops=new Set();this.activeRows=new Map();this.markers=[];this.position=null;this.generation=0;
      this.queues=[];this.pointsVisible=true;
      try{this.pointsVisible=localStorage.getItem('boat_web_mission_editor_waypoints_v1')!=='hidden';}catch(_){}
      for(const id of ['missionName','missionSpeed','missionRadius','missionLoopEnabled','missionLoopCount'])$(id).addEventListener('input',()=>{this.readForm();this.dirty=true;this.render();this.draw();});
      $('missionRouteSelect').addEventListener('change',()=>this.load($('missionRouteSelect').value));
      $('missionNew').onclick=()=>{this.route=this.blank();this.curveEditing=-1;this.dirty=false;this.drafts.set(this.deviceId,{route:clone(this.route),dirty:false});this.fillForm();this.renderPoints();this.render();this.draw();};
      $('missionEdit').onclick=()=>{this.editing=!this.editing;if(this.editing)this.showPoints(true);this.curveEditing=-1;this.render();this.draw();};
      $('missionWaypointsToggle').onclick=()=>{this.showPoints(!this.pointsVisible);this.render();this.draw();};
      $('missionCurveCancel').onclick=()=>{this.curveEditing=-1;this.render();this.draw();};
      $('missionFit').onclick=()=>this.fit();$('missionCenter').onclick=()=>{if(this.position)this.map?.setView(this.position,18);else this.notice('当前没有有效实时船位',true);};
      $('missionProvider').onclick=()=>this.action(async()=>{if(this.map){if(this.map.mode==='satellite')await this.map.switchMode('planar');else await this.map.switchProvider(this.map.provider==='amap'||!this.map.ready?'osm':'amap');}this.draw();});
      $('missionRefresh').onclick=()=>this.poll(true);
      $('missionAddPosition').onclick=()=>{if(this.position)this.addPoint(this.position);else this.notice('当前没有有效实时船位',true);};
      $('missionAddCenter').onclick=()=>{const p=this.map?.getCenter();if(p)this.addPoint(p);};
      $('missionClear').onclick=()=>{this.route.points=[];delete this.route.segments;this.curveEditing=-1;this.changed();};
      $('missionSave').onclick=()=>this.action(()=>this.save());
      $('missionDelete').onclick=()=>this.action(()=>this.remove());
      for(const action of ['goto','start'])$('mission'+(action==='goto'?'Goto':'Start')).onclick=()=>this.action(()=>this.execute(action));
      $('missionStartRecord').onclick=()=>this.action(()=>this.execute('start',true));
      const stop=()=>{const run=this.run();if(run)this.stop(run).catch(error=>this.notice(error.message,true));};
      $('missionStop').onclick=stop;$('driverMissionStop').onclick=stop;
      window.addEventListener('keydown',event=>{
        if(event.code==='Escape'&&this.drag){event.preventDefault();this.cancelMarkerDrag();return;}
        if(event.code==='Escape'&&this.curveEditing>=0&&window.BoatWorkspace?.current==='missions'){event.preventDefault();this.curveEditing=-1;this.render();this.draw();return;}
        if(event.code!=='Space'||event.repeat||!this.admin||!this.run()?.active||!['missions','driving'].includes(window.BoatWorkspace?.current)||event.target.closest?.('input,select,textarea,button,[contenteditable="true"]'))return;
        event.preventDefault();stop();
      });
      window.addEventListener('boat-selection-change',event=>this.select(event.detail?.selectedId||''));
      window.addEventListener('boat-view-change',event=>{if(event.detail?.view==='missions')this.initializeMap();else this.cancelMarkerDrag();});
      window.addEventListener('blur',()=>this.cancelMarkerDrag());
      document.addEventListener('visibilitychange',()=>{if(document.hidden)this.cancelMarkerDrag();});
      window.addEventListener('boat-theme-change',()=>this.map?.setTheme(document.documentElement.dataset.theme));
      window.BoatAuth?.addEventListener('change',()=>{
        const key=String(BoatAuth.generation);
        if(this.authKey!==key){this.trackSummaries=[];this.trackStorage=null;}
        if(this.authKey!==key){this.authKey=key;this.generation++;this.controller?.abort();this.polling=false;this.routes=[];this.queues=[];this.runs=[];this.home=null;this.position=null;this.editing=false;this.curveEditing=-1;this.drafts.clear();this.route=this.blank();this.dirty=false;this.fillForm();this.renderPoints();this.draw();}
        if(this.admin)this.poll(true);this.render();
      });
      this.timer=setInterval(()=>{if(!document.hidden)this.poll();},1000);
      window.addEventListener('pagehide',()=>{clearInterval(this.timer);this.controller?.abort();this.map?.destroy();});
      this.fillForm();this.renderPoints();this.render();
      if(window.BoatWorkspace?.current==='missions')this.initializeMap();
    }
    blank(){return {name:'新航线',speedMps:1,arrivalRadiusM:3,loopEnabled:false,loopCount:1,points:[]};}
    get admin(){return window.BoatAuth?.enabled===true&&BoatAuth.ready&&['admin','driver'].includes(BoatAuth.user?.role);}
    run(){return this.runs.find(r=>r.deviceId===this.deviceId);}
    runTitle(run){return run?.queue?run.queue.name+' · 航线 '+(run.queue.routeIndex+1)+' / '+run.queue.routeCount+' · '+run.routeName:run?.routeName;}
    routeInUse(){const run=this.run();return run?.active&&!run.queue&&run.routeId===this.route.id;}
    navigationState(){
      const run=this.admin?this.run():null;
      // 始终采用服务器正在执行的航线，编辑器可同时载入其他草稿。
      const visible=run?.active||run?.status==='paused',route=visible?(run.route||this.routes.find(route=>route.id===run.routeId)):null;
      return {allowed:this.admin,deviceId:this.deviceId,run:visible?run:null,route,home:this.admin?this.home:null,stale:!!this.statusError,updatedAt:this.updatedAt||0,
        tracks:this.admin?this.trackSummaries||[]:[],trackStorage:this.trackStorage||null};
    }
    readForm(){
      this.route.name=$('missionName').value;this.route.speedMps=Number($('missionSpeed').value);this.route.arrivalRadiusM=Number($('missionRadius').value);
      this.route.loopEnabled=$('missionLoopEnabled').checked;this.route.loopCount=Number($('missionLoopCount').value);
      if(!this.route.loopEnabled&&(!Number.isSafeInteger(this.route.loopCount)||this.route.loopCount<1||this.route.loopCount>999)){this.route.loopCount=1;$('missionLoopCount').value=1;}
    }
    fillForm(){ $('missionName').value=this.route.name;$('missionSpeed').value=this.route.speedMps;$('missionRadius').value=this.route.arrivalRadiusM;$('missionLoopEnabled').checked=this.route.loopEnabled===true;$('missionLoopCount').value=this.route.loopCount??1;$('missionRouteSelect').value=this.route.id||''; }
    select(id){
      /* drafts按deviceId保存编辑副本；routes/queues来自服务器航线库，runs是当前执行状态。
         切船先保留旧草稿，再清船位/目录并开启新查询，generation使旧查询无法回填。
         选择编辑航线不等于选择船舶，更不等于改动运行中的任务快照。 */
      if(id===this.deviceId)return;
      if(this.deviceId){this.readForm();this.drafts.set(this.deviceId,{route:clone(this.route),dirty:this.dirty});}
      this.deviceId=id;this.generation++;this.controller?.abort();this.routes=[];this.queues=[];this.home=null;this.position=null;this.curveEditing=-1;
      this.trackSummaries=[];this.trackStorage=null;
      const draft=this.drafts.get(id);this.route=draft?clone(draft.route):this.blank();this.dirty=!!draft?.dirty;this.editing=false;
      this.fillForm();this.renderPoints();this.render();this.draw();this.poll(true);
    }
    async request(path,options={}){
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),5000);
      try{
        const response=await fetch('/api/missions'+path,{credentials:'same-origin',cache:'no-store',redirect:'error',...options,signal:options.signal||controller.signal,headers:{Accept:'application/json',...(options.body?{'Content-Type':'application/json'}:{})}});
        const data=await response.json();if(!response.ok)throw Error(data.error||'任务请求失败');return data;
      }finally{clearTimeout(timer);}
    }
    async poll(force=false){
      /* 轮询只读状态，不发送运动心跳；网页关闭后任务是否继续由服务器执行器负责。
         force刷新会中止旧查询，返回时同时核对generation与controller对象身份。
         状态中断时清除可用船位并标记statusError，编辑草稿仍保留供用户核对。 */
      if(!this.admin)return;
      if(this.polling&&!force)return;
      if(force)this.controller?.abort();
      const generation=this.generation,id=this.deviceId,controller=new AbortController();this.controller=controller;this.polling=true;
      const timer=setTimeout(()=>controller.abort(),5000);
      try{
        const data=await this.request('?deviceId='+encodeURIComponent(id),{signal:controller.signal});
        if(generation!==this.generation||this.controller!==controller)return;
        this.routes=data.routes;this.queues=data.queues||[];this.runs=data.runs;this.home=data.home||null;this.position=data.position;this.storageError=data.storageError||'';this.statusError='';this.updatedAt=Date.now();
        this.trackSummaries=data.tracks||[];this.trackStorage=data.trackStorage||null;
        if(!this.route.id&&!this.dirty&&!this.route.points.length&&this.routes.length&&!this.drafts.has(id)){
          this.route=clone(this.routes.find(r=>r.id===this.run()?.routeId&&this.run()?.active)||this.routes[0]);this.fillForm();this.renderPoints();
        }
        this.render();this.draw();
      }catch(error){if(this.controller===controller&&generation===this.generation){this.position=null;this.statusError='状态同步中断，请刷新';this.notice('任务状态更新失败：'+(error.name==='AbortError'?'请求超时':error.message),true);this.render();this.draw();}}
      finally{clearTimeout(timer);if(this.controller===controller)this.polling=false;}
    }
    async action(fn){
      if(this.busy)return;this.busy=true;this.render();
      try{await fn();}catch(error){this.notice(error.name==='AbortError'?'请求超时，操作结果未知，请刷新任务状态':error.message,true);}
      finally{this.busy=false;this.render();this.poll(true);}
    }
    notice(text,error=false){$('missionNotice').textContent=text;$('missionNotice').dataset.error=String(error);}
    /* 编辑的是浏览器草稿，保存时连同 revision 交给服务器检查并发修改。
       generation 变化表示已切船/换账户，旧保存响应不能回填到新的编辑对象。 */
    async save(){
      const id=this.deviceId,generation=this.generation;this.readForm();
      const {name,speedMps,arrivalRadiusM,loopEnabled,loopCount,points,segments}=this.route;
      const data=await this.request('/route',{method:'POST',body:JSON.stringify({deviceId:id,route:{name,speedMps,arrivalRadiusM,loopEnabled,loopCount,points,segments},...(this.route.id?{id:this.route.id,revision:this.route.revision}:{})})});
      if(generation!==this.generation)return;
      this.route=data.route;this.curveEditing=-1;this.dirty=false;this.drafts.set(id,{route:clone(this.route),dirty:false});this.fillForm();this.renderPoints();this.draw();this.notice('航线已保存到服务器，下次可直接调用。');
    }
    async remove(){
      if(!this.route.id||!window.confirm('删除服务器中的航线“'+this.route.name+'”？'))return;
      const generation=this.generation;
      await this.request('/route',{method:'DELETE',body:JSON.stringify({deviceId:this.deviceId,id:this.route.id,revision:this.route.revision})});
      if(generation!==this.generation)return;
      this.route=this.blank();this.curveEditing=-1;this.dirty=false;this.drafts.set(this.deviceId,{route:clone(this.route),dirty:false});this.fillForm();this.renderPoints();this.draw();this.notice('航线已删除。');
    }
    load(id){
      const route=this.routes.find(r=>r.id===id);
      this.route=route?clone(route):this.blank();this.curveEditing=-1;this.dirty=false;this.drafts.set(this.deviceId,{route:clone(this.route),dirty:false});
      this.fillForm();this.renderPoints();this.render();this.draw();this.fit();
    }
    /* 启动只引用已保存的航线版本；后续航点推进和循环由服务器执行，网页不发定时舵量。
       recordTrack 只决定哪些航段留下实测轨迹，虚线段仍然正常航行。 */
    async execute(action,recordTrack=false){
      if(this.dirty)throw Error('请先保存修改后的航线');
      const id=this.deviceId,authKey=this.authKey;
      const data=await this.request('/run',{method:'POST',body:JSON.stringify({deviceId:id,routeId:this.route.id,revision:this.route.revision,action,...(recordTrack?{recordTrack:true}:{})})});
      if(authKey!==this.authKey)return;
      this.runs=this.runs.filter(r=>r.deviceId!==id).concat(data.run);if(recordTrack)window.BoatMissionTracks?.selectLatest();
      this.notice(recordTrack?'任务已提交，服务器仅记录实线航段的实际轨迹，虚线段正常航行但不记录。':'任务已提交服务器，关闭网页后仍会继续；可随时点击停止任务。');this.render();
    }
    async submitNavigation(action,options={}){
      const id=this.deviceId,run=this.run();let body={deviceId:id,action};
      if(['pause','resume','stop'].includes(action))body.runId=run?.runId;
      else if(['start','goto'].includes(action)){
        const route=this.routes.find(r=>r.id===options.routeId);if(!route)throw Error('请先选择已保存的航线');
        body={...body,routeId:route.id,revision:route.revision};
      }else body={...body,speedMps:options.speedMps,arrivalRadiusM:options.arrivalRadiusM,...(action==='home'?{homeRevision:this.home?.revision}:{})};
      return this.submitRun(body);
    }
    async submitQueue(action,{queueId,recordTrack=false}={}){
      if(!['queueGoto','queueStart'].includes(action))throw Error('无效的任务组操作');
      const queue=this.queues.find(q=>q.id===queueId);if(!queue)throw Error('请先选择已保存的任务组');
      const editor=window.BoatMissionQueue;
      if(editor?.deviceId===this.deviceId&&editor.queue.id===queueId&&editor.dirty)throw Error('任务组有未保存修改，请先保存任务组');
      if(!queue.routes)throw Error('请更新任务管理组件并重新载入任务组');
      return this.submitRun({deviceId:this.deviceId,action,queueId:queue.id,revision:queue.revision,routeRevisions:queue.routes.map(()=>queue.revision),...(recordTrack?{recordTrack:true}:{})});
    }
    async submitRun(body){
      // 单航线与任务组共用快照更新和迟到响应保护；调用方仍能取得结果并补发急停。
      const id=body.deviceId,generation=this.generation,requestedAt=Date.now();
      const data=await this.request('/run',{method:'POST',body:JSON.stringify(body)});
      if(generation===this.generation){
        const current=this.run(),newer=current&&(current.startedAt>data.run.startedAt||current.runId===data.run.runId&&this.updatedAt>requestedAt);
        if(!newer){this.runs=this.runs.filter(r=>r.deviceId!==id).concat(data.run);this.render();}
      }
      return data.run;
    }
    async saveHome(point){
      const generation=this.generation,data=await this.request('/home',{method:'POST',body:JSON.stringify({deviceId:this.deviceId,point,revision:this.home?.revision||0})});
      if(generation===this.generation){this.home=data.home;this.render();}return data.home;
    }
    async saveNavigationSpeed(routeId,speedMps,arrivalRadiusM){
      const route=this.routes.find(r=>r.id===routeId);if(!route)throw Error('请先选择已保存的航线');
      if(this.route.id===routeId&&this.dirty)throw Error('任务页有未保存的航线修改，请先在任务页保存');
      const generation=this.generation,{name,points,loopEnabled,loopCount,segments}=route;
      const data=await this.request('/route',{method:'POST',body:JSON.stringify({deviceId:this.deviceId,id:route.id,revision:route.revision,route:{name,points,loopEnabled,loopCount,segments,speedMps,arrivalRadiusM}})});
      if(generation!==this.generation)return;
      this.routes=this.routes.map(r=>r.id===routeId?data.route:r);
      if(this.route.id===routeId){this.route=clone(data.route);this.fillForm();this.renderPoints();this.draw();this.drafts.set(this.deviceId,{route:clone(this.route),dirty:false});}
      this.render();
    }
    async stop(run){
      if(this.stops.has(run.deviceId)||!this.admin)return;
      const authKey=this.authKey;
      this.stops.add(run.deviceId);this.render();
      try{
        const data=await this.request('/run',{method:'POST',body:JSON.stringify({deviceId:run.deviceId,runId:run.runId,action:'stop'})});
        if(authKey!==this.authKey)return;
        this.runs=this.runs.filter(r=>r.deviceId!==run.deviceId).concat(data.run);this.notice('已请求停止 '+run.deviceId+' 的任务，请等待船端确认。');
      }finally{this.stops.delete(run.deviceId);this.render();this.poll(true);}
    }
    changed(){this.dirty=true;this.renderPoints();this.render();this.draw();}
    showPoints(visible){
      // 显示偏好只保存在本机，不修改航线或发送船端指令。
      this.pointsVisible=visible;
      if(!visible){this.editing=false;this.curveEditing=-1;this.cancelMarkerDrag();}
      try{localStorage.setItem('boat_web_mission_editor_waypoints_v1',visible?'visible':'hidden');}catch(_){}
    }
    canEdit(){return this.admin&&!!this.deviceId&&!this.busy&&!this.routeInUse();}
    segments(route=this.route){return route.points.slice(1).map((_,i)=>route.segments?.[i]||{type:'line'});}
    setSegments(segments){if(segments.some(s=>s.type==='curve'||s.record===false))this.route.segments=segments;else delete this.route.segments;}
    geometry(route=this.route){
      const key=JSON.stringify([route.points,route.segments]);
      if(key!==this.geometryKey){
        this.geometryKey=key;this.geometryError='';
        try{this.path=BoatModules.missionPath.compile(route);}catch(error){this.geometryError=error.message;this.path={points:[],segments:[],lengthM:0};}
      }
      return this.path;
    }
    canDrag(){return this.pointsVisible&&this.canEdit()&&this.map?.ready&&!this.map.switching&&this.curveEditing<0&&window.BoatWorkspace?.current==='missions';}
    dragValid(drag){return !!drag&&this.drag===drag&&drag.route===this.route&&drag.generation===this.generation&&this.canDrag();}
    dragPoint(p){return p&&Number.isFinite(p.latitude)&&Number.isFinite(p.longitude)&&Math.abs(p.latitude)<=85&&Math.abs(p.longitude)<=180?{latitude:Number(p.latitude.toFixed(7)),longitude:Number(p.longitude.toFixed(7))}:null;}
    markerDragOptions(kind,index){
      const route=this.route,generation=this.generation;let session;
      return {draggable:this.canDrag(),
        onDragStart:(_point,marker)=>{
          if(!this.canDrag()||this.drag||route!==this.route||generation!==this.generation)return false;
          session=this.drag={kind,index,route,generation,preview:clone(route),marker};
          marker.getElement()?.classList.add('mission-dragging');
          this.notice('正在拖动'+(kind==='point'?'航点 '+(index+1):'航段 '+(index+1)+' 的弯点')+'，松手更新草稿，Esc 取消。');this.render();return true;
        },
        onDrag:point=>{
          if(!session)return;
          if(!this.dragValid(session))return this.cancelMarkerDrag(session);
          const next=this.dragPoint(point);if(!next)return;
          Object.assign(kind==='point'?session.preview.points[index]:session.preview.segments[index].control,next);
          // 只预览路线，保持正在拖动的原生标记；轮询不会拆除它。
          if(!this.dragFrame)this.dragFrame=requestAnimationFrame(()=>{this.dragFrame=0;if(this.dragValid(session))this.drawRouteLines(session.preview);});
        },
        onDragEnd:point=>{
          if(!session)return;
          if(!this.dragValid(session))return this.cancelMarkerDrag(session);
          const next=this.dragPoint(point),target=kind==='point'?this.route.points[index]:this.route.segments[index].control;
          if(!next){this.cancelMarkerDrag(session);return this.notice('拖动位置超出有效经纬度范围，已恢复原位置。',true);}
          const changed=next.latitude!==target.latitude||next.longitude!==target.longitude;
          this.endMarkerDrag();Object.assign(target,next);
          if(changed){this.changed();this.notice('位置已更新，请核对路线后点击“保存到服务器”。');}else{this.render();this.draw();}
        },
        onDragCancel:()=>{if(session)this.cancelMarkerDrag(session);}
      };
    }
    endMarkerDrag(){
      if(this.dragFrame)cancelAnimationFrame(this.dragFrame);this.dragFrame=0;
      this.drag?.marker.getElement()?.classList.remove('mission-dragging');this.drag=null;this.drawKey='';this.ignoreMapClickUntil=Date.now()+350;
    }
    cancelMarkerDrag(session=this.drag){
      if(!session||session!==this.drag)return;
      this.endMarkerDrag();this.render();this.draw();this.notice('已取消拖动，保留原位置。');
    }
    selectCurve(index){
      if(!this.canEdit()||this.route.segments?.[index]?.type!=='curve')return;
      this.showPoints(true);
      this.curveEditing=index;this.editing=true;this.render();this.draw();
      $('missionCurveEdit').scrollIntoView({block:'nearest',behavior:'smooth'});
    }
    changeSegment(index,type){
      if(!this.canEdit())return;
      const segments=this.segments();segments[index]=type==='curve'?{type,control:BoatModules.missionPath.defaultControl(this.route.points[index],this.route.points[index+1])}:{type:'line'};
      if(this.route.segments?.[index]?.record===false)segments[index].record=false;
      this.setSegments(segments);this.curveEditing=-1;this.changed();
    }
    changeRecording(index,record){
      /* segments[index]描述第index到index+1航点间的整条航段，曲线也按这一段处理。
         record默认省略即记录，显式false表示虚线不记录；这里只改草稿，保存后才持久化。
         此标志不改变航行几何和速度，只有“开始并记录轨迹”才由执行器采纳。 */
      if(!this.canEdit())return;
      const segments=this.segments();segments[index]={...segments[index]};
      if(record)delete segments[index].record;else segments[index].record=false;
      this.setSegments(segments);this.changed();
    }
    placeCurveControl(p){
      if(!this.canEdit()||!Number.isFinite(p.latitude)||!Number.isFinite(p.longitude)||Math.abs(p.latitude)>85||Math.abs(p.longitude)>180)return;
      const segment=this.route.segments?.[this.curveEditing];
      if(segment?.type==='curve'){segment.control={latitude:Number(p.latitude.toFixed(7)),longitude:Number(p.longitude.toFixed(7))};this.curveEditing=-1;this.changed();this.notice('弯曲控制点已更新，请核对蓝色实际路径后保存。');}
    }
    mutatePoints(action){
      /* 删点/换序后按原端点对象关系找仍存在的航段，保留它的曲线与记录选项。
         新产生的端点连接重置为直线，避免把旧曲线控制点错误套到完全不同的航段。 */
      const before=[...this.route.points],segments=this.segments();action();
      // 只保留端点关系未变的曲线，删点/换序产生的新连接恢复为直线。
      this.setSegments(this.route.points.slice(1).map((end,i)=>{const start=this.route.points[i],j=before.findIndex((p,k)=>p===start&&before[k+1]===end);return j>=0?segments[j]:{type:'line'};}));
      this.curveEditing=-1;this.changed();
    }
    /* 航点保持 WGS84，segments[i] 描述 points[i] 到 points[i+1] 的直线/曲线与记录选项。
       地图点击和标记拖动均由地图适配层反算坐标后进入这里，不能再次转换 GCJ-02。 */
    addPoint(p){
      if(!this.canEdit())return;
      if(!Number.isFinite(p.latitude)||!Number.isFinite(p.longitude)||Math.abs(p.latitude)>85||Math.abs(p.longitude)>180)return this.notice('航点须位于纬度 ±85° 内',true);
      if(this.route.points.length>=256)return this.notice('每条航线最多 256 个航点',true);
      const segments=this.segments();
      this.route.points.push({latitude:Number(p.latitude.toFixed(7)),longitude:Number(p.longitude.toFixed(7))});
      if(this.route.points.length>1){const type=$('missionSegmentType').value,segment=type==='curve'?{type,control:BoatModules.missionPath.defaultControl(this.route.points.at(-2),this.route.points.at(-1))}:{type:'line'};if($('missionSegmentRecord').value==='skip')segment.record=false;segments.push(segment);this.setSegments(segments);}
      this.curveEditing=-1;this.changed();
    }
    renderPoints(){
      const list=$('missionPoints');list.replaceChildren();$('missionPointsEmpty').hidden=this.route.points.length>0;
      this.route.points.forEach((point,index)=>{
        const row=document.createElement('li');row.className='mission-point-row';
        const label=document.createElement('strong');label.className='mission-point-label';label.textContent=(index+1)+' · '+(index===0?'开始点':index===this.route.points.length-1?'结束点':'中间点');row.append(label);
        for(const [key,text,max]of [['latitude','纬度',85],['longitude','经度',180]]){
          const field=document.createElement('label');field.textContent=text;
          const input=document.createElement('input');input.type='number';input.min=-max;input.max=max;input.step='0.0000001';input.value=point[key].toFixed(7);input.dataset.missionEditor='';input.setAttribute('aria-label','航点 '+(index+1)+' '+text+' WGS84');
          input.addEventListener('change',()=>{const n=Number(input.value);if(!input.value.trim()||!Number.isFinite(n)||Math.abs(n)>max){input.value=point[key].toFixed(7);return this.notice('请输入有效 WGS84 经纬度',true);}point[key]=n;this.changed();});field.append(input);row.append(field);
        }
        const tools=document.createElement('div');tools.className='mission-point-tools';
        for(const [text,action,disabled]of [['↑',()=>{[this.route.points[index-1],this.route.points[index]]=[point,this.route.points[index-1]];},index===0],['↓',()=>{[this.route.points[index+1],this.route.points[index]]=[point,this.route.points[index+1]];},index===this.route.points.length-1],['删除',()=>this.route.points.splice(index,1),false]]){
          const b=document.createElement('button');b.type='button';b.textContent=text;b.dataset.missionEditor='';b.dataset.fixedDisabled=String(disabled);b.setAttribute('aria-label','航点 '+(index+1)+' '+text);b.onclick=()=>this.mutatePoints(action);tools.append(b);
        }
        row.append(tools);
        if(index>0){
          const editor=document.createElement('div');editor.className='mission-segment-editor';
          const label=document.createElement('label');label.textContent='航段 '+index+' → '+(index+1);
          const select=document.createElement('select');select.dataset.missionEditor='';select.dataset.segmentIndex=String(index-1);select.setAttribute('aria-label','航段 '+index+' 到 '+(index+1)+' 形式');select.append(new Option('直线','line'),new Option('曲线','curve'));select.value=this.route.segments?.[index-1]?.type||'line';select.onchange=()=>this.changeSegment(index-1,select.value);label.append(select);editor.append(label);
          const segment=this.route.segments?.[index-1];
          const recordLabel=document.createElement('label');recordLabel.textContent='轨迹';
          const recordSelect=document.createElement('select');recordSelect.dataset.missionEditor='';recordSelect.dataset.segmentRecord=String(index-1);recordSelect.setAttribute('aria-label','航段 '+index+' 到 '+(index+1)+' 轨迹记录');
          recordSelect.append(new Option('实线 · 记录','record'),new Option('虚线 · 不记录','skip'));recordSelect.value=segment?.record===false?'skip':'record';recordSelect.onchange=()=>this.changeRecording(index-1,recordSelect.value==='record');recordLabel.append(recordSelect);editor.append(recordLabel);
          if(segment?.type==='curve'){
            const pick=document.createElement('button');pick.type='button';pick.className='small-button';pick.dataset.missionEditor='';pick.dataset.curvePick=String(index-1);pick.textContent='地图选弯点';pick.onclick=()=>this.selectCurve(index-1);editor.append(pick);
            const fields=document.createElement('div');fields.className='mission-curve-coordinates';
            for(const [key,text,max]of [['latitude','弯点纬度',85],['longitude','弯点经度',180]]){
              const field=document.createElement('label');field.textContent=text;const input=document.createElement('input');input.type='number';input.min=-max;input.max=max;input.step='0.0000001';input.value=segment.control[key].toFixed(7);input.dataset.missionEditor='';input.setAttribute('aria-label','航段 '+index+' '+text+' WGS84');
              input.onchange=()=>{const n=Number(input.value);if(!input.value.trim()||!Number.isFinite(n)||Math.abs(n)>max){input.value=segment.control[key].toFixed(7);return this.notice('请输入有效的弯点 WGS84 经纬度',true);}segment.control[key]=n;this.changed();};field.append(input);fields.append(field);
            }
            editor.append(fields);
          }
          row.append(editor);
        }
        list.append(row);
      });
    }
    render(){
      const run=this.run(),active=!!run?.active,locked=this.busy||!!this.drag||!this.admin||!this.deviceId,routeLocked=this.routeInUse();
      $('missionBoatName').textContent=this.deviceId||'请选择无人船';
      const select=$('missionRouteSelect'),signature=JSON.stringify(this.routes.map(r=>[r.id,r.revision,r.name]));
      if(signature!==this.routeSignature){this.routeSignature=signature;select.replaceChildren(new Option('新航线',''),...this.routes.map(r=>new Option(r.name,r.id)));}
      select.value=this.route.id||'';
      const N=BoatModules.missionNavigation;let length=this.geometry().lengthM;
      if(this.route.loopEnabled&&this.route.points.length>1)length+=N.distance(this.route.points.at(-1),this.route.points[0]);
      const validCount=Number.isSafeInteger(this.route.loopCount)&&this.route.loopCount>=1&&this.route.loopCount<=999;
      $('missionRouteSummary').textContent=this.route.points.length+' 个航点 · '+(length>=1000?(length/1000).toFixed(2)+' km':length.toFixed(1)+' m')+(this.route.loopEnabled?' / 圈 · '+(validCount?this.route.loopCount+' 圈':'次数待填写'):' · 单次')+' · '+(this.dirty?'有未保存修改':this.route.id?'已保存 v'+this.route.revision:'尚未保存');
      $('missionLoopHelp').textContent=this.route.loopEnabled?'起点 → 沿途航点 → 终点 → 直线返回起点算一圈；完成设定圈数后停在起点。':'关闭循环：执行一次，到终点后停船。';
      $('missionLoopLegend').hidden=!this.route.loopEnabled;
      $('missionWaypointsToggle').textContent=this.pointsVisible?'隐藏航点':'显示航点';
      $('missionWaypointsToggle').setAttribute('aria-pressed',String(this.pointsVisible));
      $('missionMapHint').textContent=this.pointsVisible?'拖动编号航点可调整位置；开启点选可新增航点。松手后请保存到服务器，Esc 可取消拖动。':'仅显示任务路线，航点与曲线辅助线已隐藏；显示航点后可继续编辑。';
      for(const el of document.querySelectorAll('[data-mission-point-legend]'))el.hidden=!this.pointsVisible;
      for(const id of ['missionNew','missionRouteSelect'])$(id).disabled=locked;
      for(const id of ['missionName','missionSpeed','missionRadius','missionLoopEnabled','missionEdit','missionClear','missionAddCenter','missionSegmentType','missionSegmentRecord','missionCurveCancel'])$(id).disabled=locked||routeLocked;
      $('missionLoopCount').disabled=locked||routeLocked||!this.route.loopEnabled;
      $('missionSave').disabled=locked||routeLocked||this.route.points.length<2||!!this.storageError||!validCount||!!this.geometryError;
      $('missionDelete').disabled=locked||routeLocked||!this.route.id;
      $('missionAddPosition').disabled=locked||routeLocked||!this.position;
      $('missionGoto').disabled=$('missionStart').disabled=locked||active||!this.route.id||this.dirty||!!this.storageError;
      $('missionStartRecord').disabled=$('missionStart').disabled||!!this.trackStorage?.storageError||!this.trackStorage;
      $('missionStop').disabled=!this.admin||this.stops.has(this.deviceId)||(!active&&run?.status!=='paused')||run?.status==='stopping';
      $('driverMissionStop').hidden=!this.admin||(!active&&run?.status!=='paused');$('driverMissionStop').disabled=$('missionStop').disabled;
      $('missionEdit').setAttribute('aria-pressed',String(this.editing&&!locked&&!routeLocked));$('missionEdit').textContent=this.editing?'停止点选':'开启点选航点';
      $('missionMap').dataset.editing=String(this.editing&&!locked&&!routeLocked);
      const picking=this.curveEditing>=0&&this.editing&&!locked&&!routeLocked;
      $('missionCurveEdit').hidden=!picking;
      $('missionCurveHint').textContent=picking?'点击地图设置航段 '+(this.curveEditing+1)+' → '+(this.curveEditing+2)+' 的弯曲控制点；此点击不会增加航点。':'';
      for(const el of document.querySelectorAll('[data-mission-editor]'))el.disabled=locked||routeLocked||el.dataset.fixedDisabled==='true';
      $('missionRunState').textContent=run?.waitingForFeedback?'等待反馈':labels[run?.status]||'待命';$('missionRunState').dataset.status=run?.status||'idle';
      $('missionRunMessage').textContent=run?(run.queue?run.message:run.routeName+' · '+run.message):'保存航线后可直接开始，船会先驶向起点。';
      $('missionWaypointProgress').textContent=run?(run.targetIndex+1)+' / '+run.pointCount:'--';
      $('missionDistance').textContent=Number.isFinite(run?.distanceM)?run.distanceM.toFixed(1)+' m':'--';
      $('missionHeading').textContent=Number.isFinite(run?.targetHeading)?run.targetHeading.toFixed(1)+'°':'--';
      $('missionCommandSpeed').textContent=run?run.commandSpeedMps.toFixed(2)+' m/s':'--';
      $('missionLoopProgress').textContent=run?.action==='start'?(run.queue?(run.queue.currentLoop+' / '+run.queue.loopCount+' 轮（队列）'):run.loopEnabled?run.currentLoop+' / '+run.loopCount+' 圈':'单次'):'--';
      $('missionLoopProgress').title=run?run.queue?'队列已完成 '+run.queue.completedLoops+' 轮；当前航线已完成 '+run.completedLoops+' 圈':'已完成 '+(run.completedLoops??0)+' 圈':'';
      const algorithm=run?.active?run.algorithm:window.boatMonitor?.link?.devices?.find(d=>d.id===this.deviceId)?.controlAlgorithm?.id;
      $('missionAlgorithm').textContent='任务算法：'+(algorithm===1?'最优控制 · LQR航线＋船速LQI/航向LQR':algorithm===0?'原算法 · 前视航线＋PID':'等待船端状态；旧固件沿用原算法');
      $('missionPhase').textContent=run?.waitingForFeedback?'零 PWM 等待':run?.status==='running'?({approach:'前往起点',route:'沿线航行',returning:'返回起点',transit:'前往下一航线',queueReturning:'队列返回起点',goto:'前往起点',home:'返回返航点',hold:'定点保持'}[run.phase]||'沿线航行'):(labels[run?.status]||'--');
      // 驾驶台展示服务器的真实执行状态；查询失败时保留数据并明确标为状态过期。
      const driverRun=this.admin?run:null;
      $('driverMissionState').textContent=this.statusError?'状态过期':driverRun?.waitingForFeedback?'等待反馈':labels[driverRun?.status]||'待命';
      $('driverMissionState').dataset.status=this.statusError?'stale':driverRun?.status||'idle';
      $('driverMissionName').textContent=this.runTitle(driverRun)||'暂无运行中的任务';
      $('driverMissionProgress').textContent=driverRun?(driverRun.targetIndex+1)+' / '+driverRun.pointCount:'--';
      $('driverMissionDistance').textContent=Number.isFinite(driverRun?.distanceM)?driverRun.distanceM.toFixed(1)+' m':'--';
      $('driverMissionPhase').textContent=driverRun?.waitingForFeedback?'零 PWM 等待':driverRun?.status==='running'?({approach:'前往起点',route:'沿线航行',returning:'返回起点',transit:'前往下一航线',queueReturning:'队列返回起点',goto:'前往起点',home:'返回返航点',hold:'定点保持'}[driverRun.phase]||'沿线航行'):(labels[driverRun?.status]||'--');
      $('driverMissionLoop').textContent=driverRun?.action==='start'?(driverRun.queue?driverRun.queue.currentLoop+' / '+driverRun.queue.loopCount+' 轮':driverRun.loopEnabled?driverRun.currentLoop+' / '+driverRun.loopCount+' 圈':'单次'):'--';
      this.renderRunningBar();
      window.dispatchEvent(new CustomEvent('boat-mission-change',{detail:this.navigationState()}));
      if(this.storageError||this.geometryError)this.notice(this.storageError||this.geometryError,true);
      else if(BoatAuth.enabled===false)this.notice('航线任务需要启用平台账户，并使用管理员或驾驶员登录。');
      else if(!this.admin)this.notice('航线任务界面仅供管理员或驾驶员使用。');
    }
    renderRunningBar(){
      const bar=$('missionActiveBar'),runs=this.admin?this.runs.filter(r=>r.active):[],keys=new Set(runs.map(r=>r.runId));bar.hidden=!runs.length;
      for(const [key,value]of this.activeRows)if(!keys.has(key)){value.row.remove();this.activeRows.delete(key);}
      for(const run of runs){
        let item=this.activeRows.get(run.runId);
        if(!item){
          const row=document.createElement('div');row.className='mission-active-item';const text=document.createElement('p'),name=document.createElement('strong'),message=document.createElement('span');name.textContent=run.deviceId+' · '+run.routeName;text.append(name,message);row.append(text);
          const buttons=document.createElement('div');buttons.className='mission-actions';buttons.style.marginTop='0';const a=document.createElement('a');a.href='#missions';a.textContent='任务页面';a.onclick=event=>{event.preventDefault();Promise.resolve(window.boatMonitor?.selectBoat(run.deviceId,false)).then(()=>BoatWorkspace.navigate('missions')).catch(error=>this.notice(error.message,true));};buttons.append(a);
          const b=document.createElement('button');b.type='button';b.className='small-button mission-danger';b.textContent='停止 '+run.deviceId;b.onclick=()=>this.stop(run).catch(error=>this.notice(error.message,true));buttons.append(b);row.append(buttons);bar.append(row);
          item={row,name,message,button:b};this.activeRows.set(run.runId,item);
        }
        item.name.textContent=run.deviceId+' · '+this.runTitle(run);item.message.textContent=this.statusError||run.message;item.button.disabled=!this.admin||this.stops.has(run.deviceId)||run.status==='stopping';
      }
    }
    async initializeMap(){
      if(window.BoatWorkspace?.canAccessView&&!BoatWorkspace.canAccessView('missions'))return;
      if(this.map){this.map.invalidateSize();this.draw();return;}
      this.map=new BoatMapView('missionMap');
      this.map.on('rotationchange',()=>this.cancelMarkerDrag());
      this.map.on('click',p=>{
        if(!this.pointsVisible||!this.editing||!this.canEdit()||this.drag||Date.now()<this.ignoreMapClickUntil)return;
        if(this.curveEditing<0)return this.addPoint(p);
        this.placeCurveControl(p);
      });
      this.map.on('status',s=>{$('missionMapStatus').textContent=s.message;});
      this.map.on('providerchange',()=>this.draw());
      this.map.on('switching',switching=>{if(switching)this.cancelMarkerDrag();this.draw();});
      await this.map.initialize();this.draw();this.fit();
    }
    draw(){
      if(!this.map?.ready)return;
      if(this.drag&&!this.dragValid(this.drag)){this.cancelMarkerDrag();return;}
      const points=this.route.points,run=this.run(),current=run?.active&&!run.queue&&run.routeId===this.route.id&&!this.dirty?run.targetIndex:-1;
      const key=JSON.stringify([points,this.route.segments,current,this.route.loopEnabled,this.map.provider,this.pointsVisible,this.editing,this.curveEditing,this.canDrag(),this.generation]);
      if(this.drag)this.drawRouteLines(this.drag.preview);
      else if(key!==this.drawKey||this.markerRoute!==this.route){
        this.drawKey=key;this.markerRoute=this.route;for(const m of this.markers)m.remove();this.markers=[];
        if(this.pointsVisible&&this.editing)this.segments().forEach((segment,i)=>{
          if(segment.type!=='curve')return;
          const marker=this.map.createMarker(segment.control,{className:'mission-curve-pin',html:'<span data-selected="'+(i===this.curveEditing)+'">◇</span>',iconSize:[26,26],iconAnchor:[13,13],bubble:false,interactive:this.curveEditing<0,title:'航段 '+(i+1)+' 弯曲控制点，可拖动或点击后选点',...this.markerDragOptions('curve',i),onClick:this.curveEditing<0?()=>this.selectCurve(i):undefined});if(marker)this.markers.push(marker);
        });
        this.drawRouteLines();
        if(this.pointsVisible)points.forEach((p,i)=>{
          const kind=i===0?'start':i===points.length-1?'end':'via';
          const m=this.map.createMarker(p,{className:'mission-pin',html:'<span data-kind="'+kind+'" data-current="'+(i===current)+'">'+(i+1)+'</span>',iconSize:[28,28],iconAnchor:[14,14],bubble:false,interactive:true,title:'航点 '+(i+1)+'，拖动调整位置',...this.markerDragOptions('point',i),onClick:()=>this.curveEditing>=0?this.placeCurveControl(p):this.map.setView(p,Math.max(this.map.getZoom(),17))});if(m)this.markers.push(m);
        });
      }
      if(this.position){
        if(this.boatMarker)this.boatMarker.setPosition(this.position);
        else this.boatMarker=this.map.createMarker(this.position,{className:'mission-boat-pin',html:'<span>▲</span>',iconSize:[26,26],iconAnchor:[13,13],interactive:false,title:'当前实时船位'});
      }else{this.boatMarker?.remove();this.boatMarker=null;}
    }
    drawRouteLines(route=this.route){
      const points=route.points;let lines=[];
      try{lines=BoatModules.missionPath.routeLines(route,{color:'#467dff',width:3});}catch(_){/* 无效草稿在保存前显示错误，不绘制误导航线。 */}
      if(this.pointsVisible&&this.editing)this.segments(route).forEach((segment,i)=>{if(segment.type==='curve')lines.push({points:[points[i],segment.control,points[i+1]],color:'#a983e8',width:1,dashed:true});});
      if(route.loopEnabled&&points.length>1)lines.push({points:[points.at(-1),points[0]],color:'#d5952b',width:3,dashed:true});
      this.map.setTrackLines(lines);
    }
    fit(){if(this.route.points.length)this.map?.fitLocations(this.geometry().points,{maxZoom:18,padding:[35,35]});else if(this.position)this.map?.setView(this.position,17);}
  }
  window.BoatMissions=new BoatMissionPanel();
})();

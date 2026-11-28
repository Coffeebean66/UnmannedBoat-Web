const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {parseGlb}=require('../public/utils/glbModel');
const {BOAT_MODELS}=require('../public/utils/boatModelProfiles');
const {transformPoint,quaternionMatrix,renderQuaternion}=require('../public/utils/boatAttitude');
const near=(value,expected,tolerance=1e-5)=>assert.ok(Math.abs(value-expected)<tolerance,`${value} ≈ ${expected}`);
const variants=Object.fromEntries(Object.entries(BOAT_MODELS).map(([quality,profile])=>{
  const bytes=fs.readFileSync(path.join(__dirname,'../public',profile.url));
  return [quality,{bytes,document:JSON.parse(bytes.subarray(20,20+bytes.readUInt32LE(12))),model:parseGlb(bytes)}];
}));

test('V8两档船模来自同一源文件，保留完整20部件、金属材质和设备',()=>{
  const high=variants.high.document,low=variants.low.document;
  assert.equal(high.asset.extras.source,'boat_final_v8.blend');
  assert.match(high.asset.extras.sourceSha256,/^[a-f0-9]{64}$/);
  assert.equal(high.asset.extras.sourceSha256,low.asset.extras.sourceSha256);
  assert.deepEqual(high.meshes.map(m=>m.name),low.meshes.map(m=>m.name));
  assert.equal(high.meshes.length,20);
  for(const name of ['GEO-hull','GEO-deck','GEO-tower','GEO-thruster','GEO-rails','GEO-gunwale','DTL-hatch_cover'])
    assert.ok(high.meshes.some(m=>m.name===name),name);
  assert.equal(high.asset.extras.triangles,1075659);
  assert.ok(low.asset.extras.triangles<80000&&low.asset.extras.triangles<high.asset.extras.triangles/10);
  assert.ok(variants.low.bytes.length<3*1024*1024&&variants.high.bytes.length<40*1024*1024);
  for(const doc of [high,low]){
    assert.equal(doc.materials.length,11);
    assert.ok(doc.materials.some(m=>m.name==='Alu_silver'&&m.pbrMetallicRoughness.metallicFactor===1));
    assert.equal((doc.textures||[]).length,0,'无需在线加载Blender环境图或外部纹理');
    assert.equal((doc.extensionsRequired||[]).length,0);
    for(const mesh of doc.meshes)for(const p of mesh.primitives)assert.notEqual(p.attributes.NORMAL,undefined);
  }
});

test('两档归一化中心、比例及水线一致，切换不改变船体方向和大小',()=>{
  const h=variants.high.model,l=variants.low.model;
  assert.deepEqual(h.bounds.center,l.bounds.center);assert.equal(h.bounds.scale,l.bounds.scale);
  assert.equal(h.waterLevel,l.waterLevel);near(h.waterLevel/h.bounds.scale+h.bounds.center[1],0.18);
  near(h.bounds.max[0]-h.bounds.min[0],3.2011886);
  near(h.bounds.max[2]-h.bounds.min[2],1.4697247);
  for(const quality of ['high','low']){
    const axes=variants[quality].document.nodes[0].matrix;
    assert.deepEqual(transformPoint(axes,[0,0,1]),[0,1,0]);
    const rotation=quaternionMatrix(renderQuaternion({roll:0,pitch:0,yaw:90}));
    const forward=transformPoint(rotation,transformPoint(axes,[1,0,0]));
    near(forward[0],0);near(forward[2],-1);
  }
});

test('两档法线/渐变色有效，网格均可用WebGL1 uint16索引绘制',()=>{
  for(const [quality,{model,document}]of Object.entries(variants)){
    let colored=false,total=0;
    for(const mesh of model.primitives){
      const count=mesh.positions.length/3;total+=mesh.indices.length/3;
      assert.ok(count<=65536);assert.ok(mesh.indices instanceof Uint16Array);
      assert.ok(mesh.indices.every(i=>i<count));assert.ok(mesh.positions.every(Number.isFinite));
      assert.equal(mesh.normals.length,mesh.positions.length);
      for(let i=0;i<mesh.normals.length;i+=3)near(Math.hypot(...mesh.normals.subarray(i,i+3)),1,1e-4);
      if(mesh.colors){colored=true;assert.equal(mesh.colors.length,mesh.positions.length);assert.ok(mesh.colors.every(v=>Number.isFinite(v)&&v>=0&&v<=1));}
    }
    assert.ok(colored,'保留源雷达环渐变色');assert.equal(total,document.asset.extras.triangles);
    assert.equal(model.primitives.some(m=>m.deckTread),quality==='high');
  }
});

function encode(document,binary){
  let json=Buffer.from(JSON.stringify(document));json=Buffer.concat([json,Buffer.alloc((4-json.length%4)%4,32)]);
  const bin=Buffer.concat([binary,Buffer.alloc((4-binary.length%4)%4)]),header=Buffer.alloc(20),chunk=Buffer.alloc(8);
  header.writeUInt32LE(0x46546c67,0);header.writeUInt32LE(2,4);header.writeUInt32LE(28+json.length+bin.length,8);
  header.writeUInt32LE(json.length,12);header.writeUInt32LE(0x4e4f534a,16);chunk.writeUInt32LE(bin.length,0);chunk.writeUInt32LE(0x004e4942,4);
  return Buffer.concat([header,json,chunk,bin]);
}

test('加载器保留显式法线，用逆转置处理非均匀缩放并保留顶点颜色',()=>{
  const positions=new Float32Array([0,0,0,1,0,0,0,1,0]);
  const n=Math.SQRT1_2,normals=new Float32Array([n,n,0,n,n,0,n,n,0]),colors=new Float32Array([1,0,0,0,1,0,0,0,1]);
  const binary=Buffer.concat([Buffer.from(positions.buffer),Buffer.from(normals.buffer),Buffer.from(colors.buffer)]);
  const doc={asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[{mesh:0,scale:[2,1,.5]}],
    meshes:[{primitives:[{attributes:{POSITION:0,NORMAL:1,COLOR_0:2}}]}],buffers:[{byteLength:binary.length}],
    bufferViews:[0,36,72].map(byteOffset=>({buffer:0,byteOffset,byteLength:36})),
    accessors:[0,1,2].map(bufferView=>({bufferView,componentType:5126,count:3,type:'VEC3'}))};
  const model=parseGlb(encode(doc,binary)),mesh=model.primitives[0];
  near(mesh.normals[0],1/Math.sqrt(5));near(mesh.normals[1],2/Math.sqrt(5));near(mesh.normals[2],0);
  assert.deepEqual([...mesh.colors],[...colors]);
  doc.asset.extras={normalizationBounds:{min:[10,10,10],max:[20,20,20]}};
  assert.throws(()=>parseGlb(encode(doc,binary)),/显示边界/);
});

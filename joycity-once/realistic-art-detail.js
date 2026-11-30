import * as THREE from 'three';

const sizeOf = level => Math.max(level.width, level.height);
const mipmappedBytes = (width, height) => Math.ceil(width*height*4*4/3);

async function loadTexture(plan, renderer, signal) {
  const response = await fetch(new URL(plan.src,import.meta.url),{signal});
  if (!response.ok) throw new Error('高清作品读取失败');
  const url = URL.createObjectURL(await response.blob());
  const source = new Image();
  try {
    source.src = url;
    await source.decode();
    if (signal.aborted) throw signal.reason;
    if (source.naturalWidth !== plan.sourceWidth || source.naturalHeight !== plan.sourceHeight) throw new Error('作品高清文件与清单不符');
    let pixels = source;
    if (plan.width !== source.naturalWidth || plan.height !== source.naturalHeight) {
      pixels = document.createElement('canvas');
      pixels.width = plan.width; pixels.height = plan.height;
      const ctx = pixels.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, 0, 0, plan.width, plan.height);
    }
    const texture = new THREE.Texture(pixels);
    texture.name = '近看 · '+plan.id;
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = Math.min(16,renderer.capabilities.getMaxAnisotropy());
    texture.needsUpdate = true;
    return texture;
  } finally { URL.revokeObjectURL(url); }
}

// Raster budget is for additional textures only. Keep the original low-resolution map for instant fallback.
export async function prepareArtDetails(renderer, exhibition, stats) {
  const response = await fetch(new URL('library/walk-detail/manifest.json',import.meta.url));
  if (!response.ok) throw new Error('作品近看清单未能读取');
  const manifest = await response.json();
  const entries = [];
  for (const [id,work] of exhibition.works) {
    const mesh = work.children.find(o => o.isMesh && o.userData.source);
    if (!mesh) continue;
    const print = work.userData.type === 'glass' && mesh.material.uniforms?.printMap;
    const levels = print ? [{src:mesh.userData.source,width:mesh.userData.nativePixels[0],height:mesh.userData.nativePixels[1]}] : manifest[id];
    if (!levels?.length) continue;
    const base = print ? print.value : mesh.material.map;
    const baseLong = Math.max(base.image.width,base.image.height);
    if (levels.every(level => sizeOf(level) <= baseLong)) continue;
    const {width,height} = mesh.geometry.parameters;
    const point = (u,v) => mesh.localToWorld(new THREE.Vector3(width*u, height*v, 0));
    const points = [point(-.5,-.5),point(.5,-.5),point(.5,.5),point(-.5,.5)];
    const center = point(0,0), normal = new THREE.Vector3(0,0,1).applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld));
    const setMap = texture => { if (print) print.value = texture; else mesh.material.map = texture; };
    entries.push({id,mesh,points,center,normal,print,levels,base,baseLong,setMap,active:null,retryAt:0});
  }
  const coarse = matchMedia('(pointer:coarse)').matches;
  const maxSide = Math.min(renderer.capabilities.maxTextureSize,coarse ? 2048 : 4096);
  const budget = (coarse ? 38 : 112)*1048576;
  const limit = coarse ? 2 : 3;
  const frustum = new THREE.Frustum(), matrix = new THREE.Matrix4(), drawing = new THREE.Vector2(), direction = new THREE.Vector3();
  const projected = Array.from({length:4},()=>new THREE.Vector3());
  const screen = Array.from({length:4},()=>new THREE.Vector2());
  let last = -Infinity, closed = false, pending = null;
  const state = {resident:{}, pending:null, budgetMiB:budget/1048576, bytes:0, loads:0, errors:0};
  stats.closeImages = state;

  function demand(entry,camera) {
    if (!frustum.intersectsObject(entry.mesh)) return 0;
    direction.subVectors(camera.position,entry.center);
    if (!entry.print && direction.dot(entry.normal) < 0) return 0;
    let zFront=0;
    for(let i=0;i<4;i++) {
      const v=projected[i].copy(entry.points[i]).applyMatrix4(camera.matrixWorldInverse);
      if (v.z < -camera.near) zFront++;
      v.applyMatrix4(camera.projectionMatrix);
      screen[i].set((v.x*.5+.5)*drawing.x, (.5-v.y*.5)*drawing.y);
    }
    if (!zFront) return 0;
    if (zFront!==4) return maxSide;
    const width = Math.max(screen[0].distanceTo(screen[1]),screen[2].distanceTo(screen[3]));
    const height = Math.max(screen[0].distanceTo(screen[3]),screen[1].distanceTo(screen[2]));
    return Math.max(width,height);
  }
  function planFor(entry, pixels) {
    const need = Math.min(pixels*1.15,maxSide);
    const bucket = [1536,2048,3072,4096].find(n=>n>=need) || maxSide;
    const source = entry.levels.find(level=>sizeOf(level)>=bucket) || entry.levels.at(-1);
    const scale = Math.min(1,bucket/sizeOf(source),maxSide/sizeOf(source));
    const width=Math.round(source.width*scale), height=Math.round(source.height*scale);
    return {entry,id:entry.id,src:source.src,width,height,sourceWidth:source.width,sourceHeight:source.height,
      key:source.src+'@'+width,bytes:mipmappedBytes(width,height)};
  }
  function release(entry) {
    if (!entry.active) return;
    entry.setMap(entry.base);
    entry.active.texture.dispose();
    state.bytes -= entry.active.bytes;
    delete state.resident[entry.id];
    entry.active = null;
  }
  function update(camera) {
    const now=performance.now();
    if (closed || !camera || now-last < 160) return;
    last=now;
    camera.updateMatrixWorld();
    matrix.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(matrix);
    renderer.getDrawingBufferSize(drawing);
    const eligible=[];
    for (const entry of entries) {
      if (now<entry.retryAt) continue;
      const pixels=demand(entry,camera);
      if (pixels < entry.baseLong*(entry.active ? .61 : .79)) continue;
      const closest = direction.subVectors(entry.center,camera.position).projectOnPlane(entry.normal).length();
      const priority = Math.min(pixels,maxSide*2)/(1+.20*closest);
      eligible.push({entry,pixels,priority});
    }
    eligible.sort((a,b)=>b.priority-a.priority);
    const wanted=new Map();
    let remaining=budget;
    for (const {entry,pixels} of eligible) {
      if (wanted.size>=limit) break;
      let plan=planFor(entry,pixels);
      if (plan.bytes>remaining) plan=planFor(entry,1536);
      if (Math.max(plan.width,plan.height)<=entry.baseLong || plan.bytes>remaining) continue;
      wanted.set(entry.id,plan);remaining-=plan.bytes;
    }
    if (pending && wanted.get(pending.plan.id)?.key !== pending.plan.key) pending.controller.abort();
    for (const entry of entries) if (entry.active && !wanted.has(entry.id)) release(entry);
    if (pending) return;
    const next=[...wanted.values()].find(plan=>plan.entry.active?.key!==plan.key);
    if (!next) return;
    const controller=new AbortController();
    pending={plan:next,controller};state.pending=next.id;
    loadTexture(next,renderer,controller.signal).then(texture=>{
      if (closed || controller.signal.aborted) {texture.dispose();return;}
      release(next.entry);
      // A neighbouring image may still have last frame's larger tier while stepping away.
      if (state.bytes+next.bytes>budget) {
        for (const entry of entries) if (entry.active && entry.active.key!==wanted.get(entry.id)?.key) release(entry);
      }
      next.entry.active={key:next.key,bytes:next.bytes,texture};
      next.entry.setMap(texture);state.bytes+=next.bytes;state.loads++;
      state.resident[next.id]=[next.width,next.height];
    }).catch(()=>{
      if (!controller.signal.aborted) {next.entry.retryAt=performance.now()+12000;state.errors++;}
    }).finally(()=>{pending=null;state.pending=null;});
  }
  function dispose() {
    closed=true;pending?.controller.abort();
    for (const entry of entries) release(entry);
  }
  return {update,dispose};
}

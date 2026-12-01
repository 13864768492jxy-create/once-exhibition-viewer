import * as THREE from 'three';
import {installBDoor} from './b-door.js?v=a263207796d7';
import { applyWalkArt } from './realistic-walk-art.js?v=ea2ffbc097d3';

const lightRoot = new URL('./realistic/walk-light/', import.meta.url);
const envRoot = new URL('./realistic/walk-env/', import.meta.url);
const clamp = THREE.MathUtils.clamp;
const luma = rgb => .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
const srgb = value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;

function readPixels(image) {
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d', {willReadFrequently:true});
  ctx.drawImage(image, 0, 0);
  return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
}

async function reflection(renderer, name, position, revision) {
  const image = await new THREE.ImageLoader().loadAsync(new URL(name + '.png?v='+revision, envRoot).href);
  const pixels = readPixels(image);
  const buffer = new Uint16Array(pixels.length);
  const decode = Array.from({length:256}, (_, q) => THREE.DataUtils.toHalfFloat((2 ** (8*q/255) - 1)/8));
  for (let y=0; y<image.height; y++) {
    for (let x=0; x<image.width; x++) {
      const src=(y*image.width+x)*4, dst=((image.height-1-y)*image.width+x)*4;
      for (let c=0; c<3; c++) buffer[dst+c]=decode[pixels[src+c]];
      buffer[dst+3]=THREE.DataUtils.toHalfFloat(1);
    }
  }
  const source = new THREE.DataTexture(buffer,image.width,image.height,THREE.RGBAFormat,THREE.HalfFloatType);
  source.colorSpace=THREE.LinearSRGBColorSpace;
  source.mapping=THREE.EquirectangularReflectionMapping;
  source.minFilter=source.magFilter=THREE.LinearFilter;
  source.needsUpdate=true;
  const pmrem=new THREE.PMREMGenerator(renderer);
  const target=pmrem.fromEquirectangular(source);
  target.texture.name='Cycles room reflection · '+name;
  source.dispose(); pmrem.dispose();
  return {position:new THREE.Vector3(...position), texture:target.texture, target};
}

async function loadManifest() {
  const response=await fetch(new URL('manifest.json',lightRoot),{cache:'no-cache'});
  if (!response.ok) throw new Error('无法读取写实光照数据');
  const manifest=await response.json();
  if(manifest.coordinates!=='three-world-y-up-negative-z-toward-B') throw new Error('光照与展厅坐标不一致');
  return manifest;
}

async function loadFields(renderer,manifest,root=lightRoot) {
  const entries=await Promise.all(Object.entries(manifest.fields).map(async ([id,info])=>{
    const texture=await new THREE.TextureLoader().loadAsync(new URL(info.url+'?v='+manifest.sourceSHA256+'-'+manifest.samples,root).href);
    texture.colorSpace=THREE.SRGBColorSpace;
    texture.channel=1;
    texture.anisotropy=Math.min(renderer.capabilities.getMaxAnisotropy(),8);
    const data={...info,id,texture,pixels:readPixels(texture.image)};
    for(const key of ['origin','normal','uAxis','vAxis']) data[key]=new THREE.Vector3(...info[key]);
    return [id,data];
  }));
  return Object.fromEntries(entries);
}

function makeSampler(fields) {
  const architectural=Object.values(fields).filter(f=>f.kind!=='artwork');
  const displacement=new THREE.Vector3();
  return (point,normal,id)=>{
    if(fields[id]?.kind==='artwork') return luma(fields[id].typicalGain);
    let bestScore=Infinity, best=null, u=0, v=0;
    for(const f of architectural) {
      displacement.subVectors(point,f.origin);
      const a=displacement.dot(f.uAxis), b=displacement.dot(f.vAxis);
      const du=a-clamp(a,0,f.sizeM[0]), dv=b-clamp(b,0,f.sizeM[1]);
      const score=Math.abs(displacement.dot(f.normal))+Math.hypot(du,dv)*2+(normal?1-clamp(normal.dot(f.normal),-1,1):0)*2;
      if(score<bestScore) {bestScore=score;best=f;u=a/f.sizeM[0];v=b/f.sizeM[1];}
    }
    if(!best) return 1;
    const {width,height}=best.texture.image;
    const x=Math.round(clamp(u,0,1)*(width-1)), y=Math.round((1-clamp(v,0,1))*(height-1));
    const p=(y*width+x)*4;
    return best.linearScale*luma([srgb(best.pixels[p]/255),srgb(best.pixels[p+1]/255),srgb(best.pixels[p+2]/255)]);
  };
}

// High-frequency texture supplies the surface grain. Metre-scale light already
// contains real lamp footprints, bounce, occlusion and contact with works.
function terrazzo(renderer) {
  const size=256, data=new Uint8Array(size*size*4);
  let seed=1993;
  function rand(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}
  for(let i=0;i<size*size;i++){
    const pepper=rand();
    const shade=Math.round(246+5*rand()-(pepper<.025?6*rand():0));
    data.set([shade,shade,shade,255],i*4);
  }
  const tex=new THREE.DataTexture(data,size,size);
  tex.wrapS=tex.wrapT=THREE.RepeatWrapping;
  tex.minFilter=THREE.LinearMipmapLinearFilter;tex.magFilter=THREE.LinearFilter;tex.generateMipmaps=true;
  tex.anisotropy=Math.min(renderer.capabilities.getMaxAnisotropy(),8);
  tex.needsUpdate=true;
  return tex;
}

function physical(name,rgb,roughness,metalness=0){
  const material=new THREE.MeshStandardMaterial({color:new THREE.Color(...rgb),roughness,metalness});
  material.name=name;
  return material;
}

function bakedMaterial(base,field,tile) {
  const material=base.clone();
  material.name=base.name+' · '+field.id;
  material.lightMap=field.texture;material.lightMapIntensity=field.linearScale;
  material.dithering=true;
  material.onBeforeCompile=shader=>{
    // Irradiance was baked on a white Lambertian receiver, so the recorded
    // quantity is outgoing diffuse radiance for albedo=1. Preserve PBR specular.
    shader.fragmentShader=shader.fragmentShader.replace('#include <lights_fragment_end>',`
      #include <lights_fragment_end>
      reflectedLight.directDiffuse=vec3(0.0);
      reflectedLight.indirectDiffuse=diffuseColor.rgb*texture2D(lightMap,vLightMapUv).rgb*lightMapIntensity;
    `);
    if(tile) {
      shader.uniforms.walkTile={value:tile};
      shader.fragmentShader='uniform vec2 walkTile;\n'+shader.fragmentShader;
      shader.fragmentShader=shader.fragmentShader.replace('#include <map_fragment>',`
        #include <map_fragment>
        vec2 tileCoord=vMapUv;
        vec2 distToSeam=abs(fract(tileCoord+0.5)-0.5);
        vec2 footprint=max(fwidth(tileCoord),vec2(.0002));
        vec2 joint=1.0-smoothstep(-footprint*.5,footprint*.5,distToSeam-vec2(walkTile.y/(2.0*walkTile.x)));
        // Thin grouting integrates into the tile at glancing angles.
        joint*=min(vec2(1.0),vec2(.016)/footprint);
        diffuseColor.rgb*=1.0-.54*max(joint.x,joint.y);
      `);
    }
  };
  material.customProgramCacheKey=()=>tile?'walk-baked-stone-v1':'walk-baked-paint-v1';
  return material;
}

// UVs come from the physical face, including the angled entrance and reversed
// partition faces. Transforming existing geometry also preserves its cut outline.
function lightGeometry(mesh,candidates,base,materials,tile=null){
  candidates=candidates.filter(Boolean);
  if(!candidates.length){mesh.material=base;return;}
  mesh.updateWorldMatrix(true,false);
  const src=mesh.geometry;
  const geom=src.index?src.toNonIndexed():src.clone();
  const vertices=geom.attributes.position, normals=geom.attributes.normal;
  const uv1=new Float32Array(vertices.count*2), uv0=tile?new Float32Array(vertices.count*2):null;
  const normalTransform=new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
  const p=new THREE.Vector3(), n=new THREE.Vector3(), delta=new THREE.Vector3();
  geom.clearGroups();
  let previous=-1, start=0;
  for(let i=0; i<vertices.count; i+=3){
    p.fromBufferAttribute(vertices,i).applyMatrix4(mesh.matrixWorld);
    n.fromBufferAttribute(normals,i).applyMatrix3(normalTransform).normalize();
    let selected=0,score=Infinity;
    for(let j=0;j<candidates.length;j++){
      const f=candidates[j],alignment=n.dot(f.normal);
      if(alignment<.90)continue;
      const d=Math.abs(delta.subVectors(p,f.origin).dot(f.normal))+(1-alignment)*2;
      if(d<score){score=d;selected=j+1;}
    }
    if(selected!==previous){
      if(previous>=0)geom.addGroup(start,i-start,previous);
      previous=selected;start=i;
    }
    const f=candidates[selected-1];
    for(let v=i;v<i+3;v++){
      p.fromBufferAttribute(vertices,v).applyMatrix4(mesh.matrixWorld);
      if(f){
        delta.subVectors(p,f.origin);
        uv1[v*2]=delta.dot(f.uAxis)/f.sizeM[0];uv1[v*2+1]=delta.dot(f.vAxis)/f.sizeM[1];
      }
      if(tile){uv0[v*2]=(p.x-tile.originX)/tile.size;uv0[v*2+1]=(p.z+tile.originZ)/tile.size;}
    }
  }
  geom.addGroup(start,vertices.count-start,previous);
  geom.setAttribute('uv1',new THREE.BufferAttribute(uv1,2));
  if(uv0)geom.setAttribute('uv',new THREE.BufferAttribute(uv0,2));
  mesh.geometry=geom;
  mesh.material=[base,...candidates.map(f=>{
    const key=base.name+'/'+f.id;
    if(!materials.has(key))materials.set(key,bakedMaterial(base,f,tile&&new THREE.Vector2(tile.size,tile.grout)));
    return materials.get(key);
  })];
}

function box(parent,name,dimensions,position,material){
  const mesh=new THREE.Mesh(new THREE.BoxGeometry(...dimensions),material);
  mesh.name=name;mesh.position.set(...position);parent.add(mesh);return mesh;
}

function finishRoom({scene,groups,walls,space,fields,doorFields,renderer,trackWash}){
  const root=new THREE.Group();root.name='写实室内构造';scene.add(root);
  const paint=physical('乳胶漆',[.81,.805,.78],.88);
  const ceiling=physical('顶面',[.80,.79,.76],.88);
  const tile=physical('磨石地砖',[.435,.425,.40],.27);
  tile.map=terrazzo(renderer);tile.envMapIntensity=.52;
  const metal=physical('地面金属嵌条',[.50,.485,.451],.24,.89);
  const green=physical('原有横杆',[.054,.111,.064],.62,.12);
  const white=physical('轨道与灯壳',[.81,.80,.76],.54,.13);
  const dark=physical('轨道内槽',[.095,.098,.091],.79);
  const trim=physical('风口框',[.69,.685,.66],.54);
  const louvre=physical('风口深部',[.21,.212,.205],.76);
  const materials=new Map();
  const height=fields.ceiling.origin.y;
  const ratio=height/space.room.modelWallHeight;
  for(const w of [walls.left,walls.right]){w.scale.y*=ratio;w.position.y*=ratio;}
  const floor=groups.shell.children.find(o=>o.name.startsWith('地面_'));
  lightGeometry(floor,[fields.floor],tile,materials,space.tile);
  lightGeometry(walls.left,[fields['once-entry-fold'],fields['once-main']],paint,materials);
  lightGeometry(walls.right,[fields['other-main']],paint,materials);
  scene.traverse(o=>{
    if(o.userData.partitionId){
      const name=o.userData.partitionId;
      lightGeometry(o,[fields[name+'-A'],fields[name+'-B'],fields[name+'-tip']],paint,materials);
    }
  });
  const entrance=groups.shell.getObjectByName('A口斜端墙_斜角待测');
  const doorPaint=physical('入口侧门',[.64,.65,.61],.72);
  const entranceFields=[fields['end-a-inside'],fields['end-a-outside']];
  if(entrance){
    const slope=space.ends.A.slope;
    const span=(space.room.width-space.leftWallTurn.points[0][0])/Math.cos(Math.atan2(slope.rightZ-slope.leftZ,space.room.width));
    box(entrance,'入口通长过梁',[span,height-space.room.modelWallHeight,.10],[0,(height+space.room.modelWallHeight)/2,-.05],paint);
    entrance.traverse(o=>{if(o.isMesh)lightGeometry(o,entranceFields,o.name.startsWith('侧门_')?doorPaint:paint,materials);});
  }
  const slab=box(root,'吊顶',[7,.10,35],[2.5,height+.05,-14.9],ceiling);
  lightGeometry(slab,[fields.ceiling],ceiling,materials);
  box(root,'入口外相连地坪',[9,.08,7],[2.5,-.048,3.48],tile);
  const doorway=installBDoor(root,space,height);
  doorway.traverse(mesh=>{
    const ids=mesh.userData.doorFields;
    if(!ids)return;
    if(ids[0]==='floor')lightGeometry(mesh,[doorFields.floor],tile,materials,space.tile);
    else lightGeometry(mesh,ids.map(id=>doorFields[id]),mesh.material,materials);
  });
  groups.endB.visible=false;
  for(const z of [4.9,13.25,21.6,29.8]){
    box(root,'风口边框',[.69,.022,.69],[2.51,height-.011,-z],trim);
    box(root,'风口回风缝',[.47,.016,.42],[2.51,height-.025,-z],louvre);
    for(let i=0;i<10;i++)box(root,'回风细叶',[.47,.010,.027],[2.51,height-.035,-z+.19-i*.042],trim);
  }
  groups.tiles.visible=false;
  groups.strips.traverse(o=>{if(o.isMesh)o.material=metal;});
  groups.bars.traverse(o=>{if(o.isMesh)o.material=green;});
  const litFace=new THREE.MeshBasicMaterial({color:new THREE.Color(3.8,3.58,3.08)});
  const unlitFace=physical('熄灯镜片',[.09,.09,.085],.28);
  groups.lighting.traverse(o=>{
    if(!o.isMesh)return;
    if(o.userData.trackLens){
      const [row,column]=o.parent.userData.trackIndices;
      o.material=trackWash.headActive(row,column,true)?litFace:unlitFace;
    }else{
      o.material=o.name.includes('黑槽')?dark:white;
    }
  });
  return {materials,ceilingHeight:height,root,floor,floorSurface:materials.get(tile.name+'/floor')};
}

// Batch static hardware by finish. Hundreds of identical, opaque track fittings
// otherwise cost a separate draw each even when looking straight down the hall.
function batchHardware(root,scene,filter=()=>true){
  root.updateWorldMatrix(true,true);
  const bins=new Map();
  root.traverse(o=>{
    if(!o.isMesh || Array.isArray(o.material) || !filter(o))return;
    if(!bins.has(o.material))bins.set(o.material,{positions:[],normals:[],original:[]});
    const bin=bins.get(o.material);bin.original.push(o);
    const geo=o.geometry,p=geo.attributes.position,n=geo.attributes.normal;
    const nm=new THREE.Matrix3().getNormalMatrix(o.matrixWorld);
    const flip=o.matrixWorld.determinant()<0;
    const v=new THREE.Vector3();
    const count=geo.index?.count??p.count;
    for(let i=0;i<count;i++){
      const order=flip?(i%3===1?i+1:i%3===2?i-1:i):i;
      const j=geo.index?geo.index.getX(order):order;
      v.fromBufferAttribute(p,j).applyMatrix4(o.matrixWorld);bin.positions.push(v.x,v.y,v.z);
      v.fromBufferAttribute(n,j).applyMatrix3(nm).normalize();bin.normals.push(v.x,v.y,v.z);
    }
  });
  for(const [mat,bin] of bins){
    const geom=new THREE.BufferGeometry();
    geom.setAttribute('position',new THREE.Float32BufferAttribute(bin.positions,3));
    geom.setAttribute('normal',new THREE.Float32BufferAttribute(bin.normals,3));
    geom.computeBoundingSphere();
    const mesh=new THREE.Mesh(geom,mat);mesh.name='写实固定构件 · '+mat.name;scene.add(mesh);
    bin.original.forEach(item=>{item.visible=false;});
  }
}

// The polished tile needs the scene in front of the visitor, especially the
// nearby printed glass and the wall opposite. Render a small mirrored view and
// soften the reflection according to the floor's roughness. Diffuse lighting
// stays baked, while nearby objects retain their parallax in the reflection.
function makeFloorReflection(renderer,scene,floor,material) {
  const camera=new THREE.PerspectiveCamera();
  const reflection=new THREE.WebGLRenderTarget(512,288,{
    type:THREE.HalfFloatType, minFilter:THREE.LinearMipmapLinearFilter,
    magFilter:THREE.LinearFilter,generateMipmaps:true
  });
  reflection.texture.name='Low-gloss floor reflection';
  const projection=new THREE.Matrix4(),normal=new THREE.Vector3(0,1,0);
  const direction=new THREE.Vector3(),up=new THREE.Vector3(),targetPoint=new THREE.Vector3();
  const previous=new THREE.Matrix4(),previousProjection=new THREE.Matrix4();
  const size=new THREE.Vector2();
  let last=-Infinity,w=0,h=0;
  const materialCompile=material.onBeforeCompile;
  material.onBeforeCompile=function(shader,renderer) {
    materialCompile(shader,renderer);
    shader.uniforms.walkReflection={value:reflection.texture};
    shader.uniforms.walkReflectMatrix={value:projection};
    shader.vertexShader='uniform mat4 walkReflectMatrix; varying vec4 walkReflectClip;\n'+shader.vertexShader;
    shader.vertexShader=shader.vertexShader.replace('#include <project_vertex>',
      '#include <project_vertex>\n walkReflectClip=walkReflectMatrix*modelMatrix*vec4(transformed,1.0);');
    shader.fragmentShader='uniform sampler2D walkReflection; varying vec4 walkReflectClip;\n'+shader.fragmentShader;
    shader.fragmentShader=shader.fragmentShader.replace('#include <aomap_fragment>',`
      #include <aomap_fragment>
      vec2 reflectedUv=walkReflectClip.xy/walkReflectClip.w*.5+.5;
      float cosine=clamp(dot(normal,normalize(vViewPosition)),0.0,1.0);
      float fresnel=.038+.73*pow(1.0-cosine,5.0);
      float edgeFade=smoothstep(0.0,.018,min(min(reflectedUv.x,reflectedUv.y),min(1.0-reflectedUv.x,1.0-reflectedUv.y)));
      vec3 polished=textureLod(walkReflection,clamp(reflectedUv,0.0,1.0),mix(2.8,4.4,cosine)).rgb;
      reflectedLight.indirectSpecular=mix(reflectedLight.indirectSpecular,polished*fresnel,.78*edgeFade);
    `);
  };
  material.customProgramCacheKey=()=>'walk-floor-reflection-v2';
  material.needsUpdate=true;
  return function updateFloor(visitor){
    visitor.updateMatrixWorld();
    renderer.getSize(size);
    const width=Math.min(size.x<650?320:576,Math.round(size.x*.55));
    const height=Math.max(96,Math.round(width*size.y/Math.max(1,size.x)));
    const changedSize=width!==w||height!==h;
    const now=performance.now();
    if(!changedSize&&(now-last<100 || (previous.equals(visitor.matrixWorld)&&previousProjection.equals(visitor.projectionMatrix))))return;
    if(changedSize){w=width;h=height;reflection.setSize(w,h);}
    previous.copy(visitor.matrixWorld);previousProjection.copy(visitor.projectionMatrix);last=now;
    camera.position.copy(visitor.position).reflect(normal);
    visitor.getWorldDirection(direction).reflect(normal);
    up.set(0,1,0).applyQuaternion(visitor.quaternion).reflect(normal);
    camera.up.copy(up);camera.lookAt(targetPoint.copy(camera.position).add(direction));
    camera.projectionMatrix.copy(visitor.projectionMatrix);camera.projectionMatrixInverse.copy(visitor.projectionMatrixInverse);
    camera.updateMatrixWorld();projection.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);
    const previousTarget=renderer.getRenderTarget();
    const visible=floor.visible;
    floor.visible=false;
    try{
      renderer.setRenderTarget(reflection);renderer.clear();renderer.render(scene,camera);
    }finally{
      renderer.setRenderTarget(previousTarget);floor.visible=visible;
    }
  };
}

export async function applyRealisticWalk({scene,renderer,layout,space,camera,exhibition,groups,walls,roomLights,trackWash}){
  const manifest=await loadManifest();
  const revision=manifest.sourceSHA256;
  const doorRoot=new URL('realistic/walk-env/b-door/',import.meta.url);
  const doorMaps=fetch(new URL('manifest.json',doorRoot),{cache:'no-cache'}).then(async response=>{
    if(!response.ok)throw new Error('无法读取B口光照数据');
    const local=await response.json();
    // Keep material-cache keys distinct from the main room floor and walls.
    const entries=await loadFields(renderer,local,doorRoot);
    for(const data of Object.values(entries))data.id='b-door-'+data.id;
    return entries;
  });
  const [fields,doorFields,...reflectionProbes]=await Promise.all([loadFields(renderer,manifest),doorMaps,
    reflection(renderer,'hall',[2.65,1.28,-8.3],revision),reflection(renderer,'glass',[2.94,1.21,-24.18],revision)]);

  scene.environment=reflectionProbes[0].texture;
  scene.environmentIntensity=.9;
  scene.background=new THREE.Color(.78,.77,.74);
  renderer.toneMapping=THREE.AgXToneMapping;
  renderer.toneMappingExposure=2**manifest.exposureEV;
  roomLights.ambient.intensity=.43;roomLights.sunlight.intensity=.46;roomLights.fill.intensity=.19;
  const room=finishRoom({scene,groups,walls,space,fields,doorFields,renderer,trackWash});
  batchHardware(groups.lighting,scene);batchHardware(groups.strips,scene);batchHardware(groups.bars,scene);
  batchHardware(room.root,scene,o=>/^(风口边框|风口回风缝|回风细叶)$/.test(o.name));
  for(const fitting of exhibition.group.children){
    if(fitting.userData.role!=='visitorFitting')continue;
    fitting.traverse(o=>{
      if(!o.isInstancedMesh || !/_(foot|post)$/.test(o.name))return;
      const metal=o.material.clone();
      const instance=new THREE.Matrix4();
      o.getMatrixAt(0,instance);
      const pos=new THREE.Vector3().setFromMatrixPosition(instance).applyMatrix4(o.matrixWorld);
      metal.envMap=reflectionProbes[pos.z<-17?1:0].texture;
      metal.metalness=.92;metal.roughness=o.name.endsWith('_foot')?.38:.29;
      metal.color.setRGB(.55,.56,.57);metal.envMapIntensity=.89;
      o.material=metal;
    });
  }
  scene.updateMatrixWorld(true);
  const art=await applyWalkArt({scene,renderer,layout,space,camera,exhibition,fields,reflectionProbes,studyRevision:revision,lightAt:makeSampler(fields)});
  const updateFloor=makeFloorReflection(renderer,scene,room.floor,room.floorSurface);
  const pillow=layout.works.find(work=>work.projectionVideo);
  const centre=pillow && exhibition.focusTarget(pillow.id)?.target;
  const projected=centre && new THREE.Vector3(centre[0],centre[1],-centre[2]);
  const toScreen=new THREE.Vector3(), forward=new THREE.Vector3();
  let metering=0;
  return {stats:{floorReflection:true,fields:Object.keys(fields).length,source:manifest.source,samples:manifest.samples,exposureEV:manifest.exposureEV,
    hdrProbes:reflectionProbes.length,ceilingM:room.ceilingHeight,art:art?.stats},
    update(visitor,dt=1/60){
      let weight=0;
      if(projected && exhibition.pillowProjectionActive){
        toScreen.subVectors(projected,visitor.position);
        const distance=toScreen.length();
        const facing=visitor.getWorldDirection(forward).dot(toScreen.normalize());
        weight=(1-THREE.MathUtils.smoothstep(distance,4,6)) * THREE.MathUtils.smoothstep(facing,.64,.93);
      }
      // Expose for the film as it fills the visitor's view. Apply exposure
      // to the entire frame, so the surrounding wall and white cotton agree.
      metering+=(weight-metering)*(-Math.expm1(-4.5*dt));
      renderer.toneMappingExposure=2**(manifest.exposureEV-1.65*metering);
      art?.update?.(visitor);updateFloor(visitor);
    }};
}

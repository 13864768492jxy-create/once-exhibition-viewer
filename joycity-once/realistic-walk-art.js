import * as THREE from 'three';
import { prepareArtDetails } from './realistic-art-detail.js?v=11ee1955bbc6';

// A plane keeps its source UVs. Light is applied to reflectance only and never to the ink mask.
function illuminate(mesh, material, lightAt, workId, field) {
  const geometry = mesh.geometry.clone();
  const vertices = geometry.getAttribute('position');
  const normal = new THREE.Vector3(0, 0, 1).applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld));
  const point = new THREE.Vector3();
  if (field) {
    const uv = new Float32Array(vertices.count * 2);
    for (let i = 0; i < vertices.count; i++) {
      point.fromBufferAttribute(vertices, i).applyMatrix4(mesh.matrixWorld).sub(field.origin);
      uv[i*2] = point.dot(field.uAxis) / field.sizeM[0];
      uv[i*2+1] = point.dot(field.vAxis) / field.sizeM[1];
    }
    geometry.setAttribute('uv1', new THREE.BufferAttribute(uv,2));
    material.lightMap = field.texture;
    // MeshBasicMaterial expects incident irradiance / pi. These Cycles fields already contain
    // outgoing radiance for a white Lambertian receiver, as do the baked architectural walls.
    material.lightMapIntensity = Math.PI * field.linearScale;
    return geometry;
  }
  const colors = new Float32Array(vertices.count * 3);
  for (let i = 0; i < vertices.count; i++) {
    point.fromBufferAttribute(vertices, i).applyMatrix4(mesh.matrixWorld);
    const value = lightAt(point, normal, workId);
    const light = Number.isFinite(value) ? Math.max(0, value) : 1;
    colors.fill(light, 3 * i, 3 * i + 3);
  }
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  material.vertexColors = true;
  return geometry;
}

const glassVertex = `
  varying vec2 printUv;
  varying vec3 worldPoint;
  varying vec3 worldNormal;
  void main() {
    printUv = uv;
    worldPoint = (modelMatrix * vec4(position, 1.)).xyz;
    worldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * vec4(worldPoint, 1.);
  }`;

const glassFragment = `
  #include <common>
  #ifdef WALK_PMREM
    #include <cube_uv_reflection_fragment>
    uniform sampler2D walkEnvironment;
  #else
    uniform samplerCube walkEnvironment;
  #endif
  uniform vec3 roomMin, roomMax, probeCenter;
  uniform float lightOpacity, darkOpacity, densityGamma, reflectionStrength, fresnelF0;
  uniform float imageReady, inkLight, surfaceRoughness;
  #ifdef WALK_INK_FIELD
    uniform sampler2D inkField;
    uniform vec3 fieldOrigin, fieldU, fieldV;
    uniform vec2 fieldSize;
    uniform float fieldScale;
  #endif
  uniform vec2 printContain;
  uniform sampler2D printMap;
  varying vec2 printUv;
  varying vec3 worldPoint;
  varying vec3 worldNormal;

  vec3 reflectionSample(vec3 ray) {
    // Box projection anchors the reflection in the hall as the viewer passes each pane.
    vec3 direction = mix(vec3(-1.), vec3(1.), step(vec3(0.), ray));
    vec3 safeRay = direction * max(abs(ray), vec3(.00001));
    vec3 offset = (mix(roomMin, roomMax, step(vec3(0.), ray)) - worldPoint) / safeRay;
    float distance = max(.001, min(min(offset.x, offset.y), offset.z));
    vec3 lookup = normalize(worldPoint + ray * distance - probeCenter);
    #ifdef WALK_PMREM
      return textureCubeUV(walkEnvironment, lookup, surfaceRoughness).rgb;
    #else
      return textureCube(walkEnvironment, lookup, surfaceRoughness * 4.).rgb;
    #endif
  }
  void main() {
    vec3 incoming = vec3(0.);
    float coverage = 0.;
    #ifdef WALK_PRINT
      vec2 uv = (printUv - .5) / printContain + .5;
      vec4 ink = texture2D(printMap, clamp(uv, 0., 1.));
      float inside = step(0.,uv.x) * step(uv.x,1.) * step(0.,uv.y) * step(uv.y,1.);
      float density = pow(1. - clamp(dot(ink.rgb, vec3(.2126,.7152,.0722)), 0., 1.), densityGamma);
      coverage = inside * ink.a * mix(lightOpacity, darkOpacity, density) * imageReady;
      #ifdef WALK_INK_FIELD
        vec3 delta = worldPoint - fieldOrigin;
        vec2 lightUv = vec2(dot(delta,fieldU),dot(delta,fieldV)) / fieldSize;
        incoming = ink.rgb * texture2D(inkField,clamp(lightUv,0.,1.)).rgb * fieldScale;
      #else
        incoming = ink.rgb * inkLight;
      #endif
      #ifdef TONE_MAPPING
        incoming = toneMapping(incoming);
      #endif
    #elif defined(WALK_DISPLAY)
      incoming = texture2D(printMap, printUv).rgb;
      coverage = 1.;
    #endif
    vec3 v = isOrthographic ? normalize(vec3(viewMatrix[0][2],viewMatrix[1][2],viewMatrix[2][2])) : normalize(cameraPosition - worldPoint);
    vec3 n = normalize(worldNormal);
    float fresnel = fresnelF0 + (1. - fresnelF0) * pow(1. - abs(dot(v, n)), 5.);
    float reflectedCoverage = fresnel * reflectionStrength;
    vec3 reflected = reflectionSample(reflect(-v, n));
    #ifdef TONE_MAPPING
      reflected = toneMapping(reflected);
    #endif
    float alpha = coverage * (1. - reflectedCoverage) + reflectedCoverage;
    vec3 rgb = (incoming * coverage * (1. - reflectedCoverage) + reflected * reflectedCoverage) / max(alpha, .00001);
    gl_FragColor = vec4(rgb, alpha);
    #include <colorspace_fragment>
  }`;

function reflectionMaterial(original, kind, probe, roomBounds, gain, field) {
  const pmrem = probe.texture.mapping === THREE.CubeUVReflectionMapping;
  const defines = {};
  if (kind === 'print') defines.WALK_PRINT = 1;
  if (field && kind === 'print') defines.WALK_INK_FIELD = 1;
  if (kind === 'display') defines.WALK_DISPLAY = 1;
  if (pmrem) {
    const {width, height} = probe.texture.image;
    Object.assign(defines, {WALK_PMREM: 1, ENVMAP_TYPE_CUBE_UV: 1,
      CUBEUV_TEXEL_WIDTH: 1 / width, CUBEUV_TEXEL_HEIGHT: 1 / height,
      CUBEUV_MAX_MIP: (Math.log2(height / 4)).toFixed(1)});
  }
  const legacy = original.uniforms || {};
  const uniform = value => ({value});
  const material = new THREE.ShaderMaterial({
    defines, vertexShader: glassVertex, fragmentShader: glassFragment,
    uniforms: {
      ...legacy, // Share printMap, printContain and density controls with the canonical material.
      printMap: legacy.printMap || uniform(original.map || null),
      printContain: legacy.printContain || uniform(new THREE.Vector2(1, 1)),
      imageReady: legacy.imageReady || uniform(1),
      fresnelF0: legacy.fresnelF0 || uniform(.04),
      reflectionStrength: legacy.reflectionStrength || uniform(kind === 'display' ? .27 : kind === 'framing' ? .4 : .78),
      surfaceRoughness: uniform(kind === 'framing' ? .13 : kind === 'display' ? .2 : (original.userData.printedGlassStudy?.roughness ?? .08)),
      ...(field ? {inkField:uniform(field.texture), fieldOrigin:uniform(field.origin), fieldU:uniform(field.uAxis),
        fieldV:uniform(field.vAxis), fieldSize:uniform(new THREE.Vector2(...field.sizeM)), fieldScale:uniform(field.linearScale)} : {}),
      inkLight: uniform(gain), walkEnvironment: uniform(probe.texture),
      probeCenter: uniform(probe.position), roomMin: uniform(roomBounds.min), roomMax: uniform(roomBounds.max)
    },
    transparent: kind !== 'display', depthWrite: kind === 'display', toneMapped: true,
    side: kind === 'screen' || kind === 'framing' ? THREE.FrontSide : THREE.DoubleSide, forceSinglePass: true
  });
  material.name = `Walk / ${kind}`;
  material.userData = {...original.userData};
  return material;
}

// The existing pillow projection updates the live cloth material and its video uniform on play/pause.
// Keep that instance. The microscopic weave disappears below the pixel footprint.
function dressCloth(mesh, irradiance) {
  const material = mesh.material;
  const geometry = mesh.geometry;
  const bakedGeometry = geometry.clone();
  bakedGeometry.setAttribute('clothRadiance', new THREE.Float32BufferAttribute(irradiance, 3));
  mesh.geometry = bakedGeometry;
  const original = material.onBeforeCompile;
  const key = material.customProgramCacheKey;
  const previousKey = key.call(material);
  material.onBeforeCompile = function(shader, renderer) {
    original.call(this, shader, renderer);
    shader.vertexShader = 'attribute vec3 clothRadiance; varying vec3 measuredFabricLight;\n' +
      shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nmeasuredFabricLight = clothRadiance;');
    shader.fragmentShader = 'varying vec3 measuredFabricLight;\n' + shader.fragmentShader;
    // This field includes the two dimmed wall washers and the ordinary aisle
    // lighting. The film adds light to the same piece of cotton.
    shader.fragmentShader = shader.fragmentShader.replace('#include <aomap_fragment>', `
      reflectedLight.directDiffuse = vec3(0.);
      reflectedLight.indirectDiffuse = measuredFabricLight * diffuseColor.rgb * vec3(.92,.92,.90);
      #include <aomap_fragment>`);
  };
  material.customProgramCacheKey = () => previousKey + '/walk-linen';
  material.needsUpdate = true;
  return () => {
    material.onBeforeCompile = original; material.customProgramCacheKey = key; material.needsUpdate = true;
    mesh.geometry = geometry; bakedGeometry.dispose();
  };
}

async function loadPaperReceivers(revision) {
  const directory = new URL('./realistic/walk-env/paper/',import.meta.url);
  const asset = name => {
    const url = new URL(name,directory);
    if (revision) url.searchParams.set('v',revision);
    return url;
  };
  const response = await fetch(asset('manifest.json'));
  if (!response.ok) throw new Error('装裱纸面光照未能读取');
  const {receivers} = await response.json();
  const entries = Object.entries(receivers);
  const loader = new THREE.TextureLoader();
  return Object.fromEntries(await Promise.all(entries.map(async ([id,r])=>{
    const texture = await loader.loadAsync(asset(r.url).href);
    texture.channel=1; texture.colorSpace=THREE.SRGBColorSpace;
    return [id,{...r,id,texture,origin:new THREE.Vector3(...r.origin),
      uAxis:new THREE.Vector3(...r.uAxis),vAxis:new THREE.Vector3(...r.vAxis)}];
  })));
}

export async function applyWalkArt({scene, renderer, layout, space, exhibition, studyRevision, fields = {}, reflectionProbes = [], lightAt = () => 1}) {
  await exhibition.ready;
  scene.updateMatrixWorld(true);
  const changes = [], clothUndo = [], liveProbes = [], excludeFromCapture = new Set();
  const paperReceivers = await loadPaperReceivers(studyRevision);
  const pillows = [...exhibition.works.values()].flatMap(work => work.children.filter(mesh => mesh.material?.userData?.clothLight));
  let pillowRadiance = null;
  if (pillows.length) {
    const file = pillows[0].userData.individualShell ? 'traveler-cloth-radiance.bin' : 'pillow-irradiance.bin';
    const url = new URL('./realistic/walk-env/'+file, import.meta.url);
    if (studyRevision) url.searchParams.set('v',studyRevision);
    const response = await fetch(url);
    if (!response.ok) throw new Error('未能读取枕头的现场光照');
    const packed = new Uint16Array(await response.arrayBuffer());
    const expected = pillows.reduce((total, mesh) => total + 3 * mesh.geometry.attributes.position.count, 0);
    if (packed.length !== expected) throw new Error('枕头模型与烘焙顶点数不符');
    pillowRadiance = Float32Array.from(packed, THREE.DataUtils.fromHalfFloat);
  }
  let pillowOffset = 0;
  const stats = {photos: 0, large: 0, paperMats: 0, frameRails: 0, poems: 0, wallGuides: 0,
    paperReceivers: Object.keys(paperReceivers).length, clothLightVertices: 0, printLightFields: 0, glassLightFields: 0, printedGlass: 0, clearGlass: 0, displays: 0, pillows: 0, titles: 0, probes: 0, captures: 0};
  // Both longest walls and the folded entry are included in the parallax approximation.
  const ends = (layout.surfaces || []).flatMap(s => [s.a, s.b]);
  const roomBounds = new THREE.Box3(new THREE.Vector3(0, 0, -Math.max(space?.room?.length || 0, ...ends.map(p => p[1]))),
    new THREE.Vector3(Math.max(space?.room?.width || 0, ...ends.map(p => p[0])), fields.ceiling?.origin?.y || space?.room?.modelWallHeight || 2.95, -Math.min(0,...ends.map(p => p[1]))));
  const probes = reflectionProbes.filter(p => p?.position?.isVector3 && (p.texture?.mapping === THREE.CubeUVReflectionMapping || p.texture?.isCubeTexture));
  if (!probes.length) {
    for (const position of [new THREE.Vector3(2.65,1.28,-8.3), new THREE.Vector3(2.94,1.21,-24.18)]) {
      const target = new THREE.WebGLCubeRenderTarget(128, {generateMipmaps:true,minFilter:THREE.LinearMipmapLinearFilter});
      const camera = new THREE.CubeCamera(.06, 65, target);
      camera.position.copy(position); liveProbes.push(camera); probes.push({position,texture:target.texture});
    }
  }
  stats.probes = probes.length;
  stats.probeSource = liveProbes.length ? 'scene-cubemap' : 'Cycles room radiance';

  function replace(mesh, material, geometry = null) {
    changes.push({mesh, oldMaterial:mesh.material, oldGeometry:mesh.geometry, material, geometry});
    mesh.material = material;
    if (geometry) mesh.geometry = geometry;
  }
  const architecture = Object.values(fields).filter(field => field.kind !== 'artwork');
  function nearbyField(mesh) {
    const world = mesh.getWorldPosition(new THREE.Vector3());
    const n = new THREE.Vector3(0,0,1).applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld));
    const delta = new THREE.Vector3();
    let best = null, min = Infinity;
    for (const field of architecture) {
      delta.subVectors(world,field.origin);
      const u = delta.dot(field.uAxis), v = delta.dot(field.vAxis);
      const du = u - THREE.MathUtils.clamp(u,0,field.sizeM[0]), dv = v - THREE.MathUtils.clamp(v,0,field.sizeM[1]);
      const score = Math.abs(delta.dot(field.normal)) + 2*Math.hypot(du,dv) + 2*(1-n.dot(field.normal));
      if (score < min) { min = score; best = field; }
    }
    return best;
  }
  function matte(mesh, workId, receiver) {
    const old = mesh.material, material = old.clone();
    // The calibrated exposure supersedes legacy frame/paper boost; the custom poem ink stays intact.
    if (old.map) { material.onBeforeCompile = old.onBeforeCompile; material.customProgramCacheKey = old.customProgramCacheKey.bind(old); }
    const field = receiver || fields[workId] || nearbyField(mesh);
    material.toneMapped = true;
    const geometry = illuminate(mesh, material, lightAt, workId, field);
    if (workId && mesh.userData.source && field?.id === workId) stats.printLightFields++;
    replace(mesh, material, geometry);
  }
  function frame(mesh, aluminum = false) {
    const material = new THREE.MeshStandardMaterial({color:mesh.material.color, side:THREE.DoubleSide,
      roughness:aluminum ? .39 : .57, metalness:aluminum ? .70 : .1, envMapIntensity:.75});
    material.name = aluminum ? 'Walk / aluminum frame' : 'Walk / frame';
    replace(mesh, material); stats.frameRails += mesh.userData.frameRails;
  }
  function reflective(mesh, kind, workId) {
    const pos = mesh.getWorldPosition(new THREE.Vector3());
    const probe = probes.reduce((a,b) => pos.distanceToSquared(a.position) <= pos.distanceToSquared(b.position) ? a : b);
    const n = new THREE.Vector3(0,0,1).applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld));
    const field = workId ? fields[workId] : null;
    const value = kind === 'print' ? lightAt(pos, n, workId) : 1;
    if (field && kind === 'print') stats.glassLightFields++;
    replace(mesh, reflectionMaterial(mesh.material,kind,probe,roomBounds,Number.isFinite(value) ? Math.max(0,value) : 1,field));
    excludeFromCapture.add(mesh);
  }
  for (const [id,work] of exhibition.works) {
    const type = work.userData.type;
    if (type === 'photo') stats.photos++;
    if (type === 'large') stats.large++;
    if (type === 'text') stats.titles++;
    for (const mesh of work.children) {
      if (!mesh.isMesh) continue;
      if ((type === 'photo' || type === 'large') && (mesh.userData.source || mesh.name === '白卡纸')) {
        matte(mesh,id); if (mesh.name === '白卡纸') stats.paperMats++;
      } else if ((type === 'photo' || type === 'large') && mesh.userData.frameRails) {
        frame(mesh,id === 'once_20' || id === 'once_21');
      } else if (type === 'glass' && mesh.material.uniforms?.printMap) {
        reflective(mesh,'print',id); stats.printedGlass++;
      } else if (type === 'text' && mesh.material.isMeshBasicMaterial) {
        matte(mesh);
      } else if (type === 'video' && mesh.material.userData.clothLight) {
        const vertexCount = mesh.geometry.attributes.position.count;
        const end = pillowOffset + vertexCount * 3;
        clothUndo.push(dressCloth(mesh, pillowRadiance.subarray(pillowOffset, end)));
        pillowOffset = end; stats.pillows++; stats.clothLightVertices += vertexCount;
      } else if (type === 'video' && mesh.userData.source) {
        reflective(mesh,'display'); stats.displays++;
      }
    }
  }
  for (const carrier of exhibition.poetryGlassPanels.values()) {
    for (const mesh of carrier.children) if (mesh.material?.uniforms?.printMap) { reflective(mesh,'plain'); stats.clearGlass++; }
  }
  for (const screen of exhibition.textScreens.values()) {
    const pane = screen.getObjectByName('文字屏透明面_材质厚度待核');
    if (pane) { reflective(pane,'screen'); stats.clearGlass++; }
  }
  for (const poem of exhibition.poemGroups.values()) {
    stats.poems++;
    for (const mesh of poem.children) {
      if (!mesh.isMesh) continue;
      if (mesh.name === '纸上诗_玻璃') { reflective(mesh,'framing'); stats.clearGlass++; }
      else if (mesh.userData.frameRails) frame(mesh);
      else if (poem.userData.kind==='floorPoem' && poem.userData.layout.preserveAuthoredInk && mesh.material.map) {
        // Ink covers the lit terrazzo. A pale grey stroke must still be
        // darker than its own tile as the viewing angle or illumination changes.
        const ink=mesh.material.clone();
        ink.toneMapped=false;
        ink.transparent=true;
        ink.premultipliedAlpha=true;
        ink.blending=THREE.MultiplyBlending;
        ink.onBeforeCompile=shader=>{
          shader.fragmentShader=shader.fragmentShader.replace('#include <map_fragment>',
            '#include <map_fragment>\n diffuseColor.rgb=max(diffuseColor.rgb,vec3(.012));');
        };
        ink.customProgramCacheKey=()=>'walk-floor-pigment';
        replace(mesh,ink);
      }
      else if (mesh.material.isMeshBasicMaterial) matte(mesh, undefined, paperReceivers[poem.userData.poemId]);
    }
  }
  for (const mount of exhibition.group.children) {
    if (mount.userData.role !== 'wallGuide') continue;
    for (const mesh of mount.children) if (mesh.isMesh && mesh.userData.source) { matte(mesh,undefined,paperReceivers['guide-'+mount.userData.guideId]); stats.wallGuides++; }
  }
  function refreshReflections() {
    if (!liveProbes.length) return false;
    const visible = Array.from(excludeFromCapture, mesh => [mesh,mesh.visible]);
    for (const [mesh] of visible) mesh.visible = false;
    try { for (const probe of liveProbes) { probe.update(renderer,scene); stats.captures++; } }
    finally { for (const [mesh,prior] of visible) mesh.visible = prior; }
    return true;
  }
  refreshReflections();
  let detail;
  try { detail = await prepareArtDetails(renderer,exhibition,stats); }
  catch (error) { stats.closeImages = {errors:1,message:error.message}; }
  return {stats, refreshReflections, update:detail?.update, dispose() {
    detail?.dispose();
    for (const {mesh,oldMaterial,oldGeometry,material,geometry} of changes) {
      mesh.material = oldMaterial; mesh.geometry = oldGeometry; material.dispose(); geometry?.dispose();
    }
    for (const receiver of Object.values(paperReceivers)) receiver.texture.dispose();
    for (const restore of clothUndo) restore();
    for (const probe of liveProbes) probe.renderTarget.dispose();
  }};
}

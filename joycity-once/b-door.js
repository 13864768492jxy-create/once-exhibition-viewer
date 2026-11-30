import * as THREE from 'three';

// Build in Three world coordinates; +Z faces the observer in the gallery.
export function installBDoor(parent, space, height) {
  const {width,length} = space.room;
  const door = space.ends.B;
  const [left, middle, right] = door.panelDivisions;
  const angle = (door.previewAngleDegrees??0) * Math.PI/180;
  const frame = new THREE.Group();
  frame.position.z = -length;
  frame.name = 'B口 · 421 SPACE';
  parent.add(frame);
  const panel = new THREE.MeshStandardMaterial({color:0xdfdfd9,roughness:.73});
  const wall = new THREE.MeshStandardMaterial({color:0xe9e8e2,roughness:.92});
  const tile = new THREE.MeshStandardMaterial({color:0xbdbab3,roughness:.55});
  const leafH = 2.918, leafD = .045;
  function box(group,name,w,h,d,x,y,z,material,fields) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w,h,d),material);
    mesh.name=name; mesh.userData.doorFields=fields;
    mesh.position.set(x,y,z);group.add(mesh);
    return mesh;
  }
  const headerBottom=2.94;
  box(frame,'上过梁',width,height-headerBottom,.09,width/2,(height+headerBottom)/2,-.025,wall,['header']);
  box(frame,'左边板',left-.006,leafH,leafD,left/2,1.462,-.015,panel,['side-left']);
  box(frame,'右边板',width-right-.006,leafH,leafD,(right+width)/2,1.462,-.015,panel,['side-right']);
  const mark=new THREE.TextureLoader().load(new URL('./media/421-door-sign.png',import.meta.url).href);
  mark.colorSpace=THREE.SRGBColorSpace;
  const ink=new THREE.MeshBasicMaterial({map:mark,transparent:true,depthWrite:false});
  for (const [hinge,dir] of [[left,1],[right,-1]]) {
    const group=new THREE.Group();
    group.position.set(hinge,0,-.015);group.rotation.y=dir*angle;
    group.name=dir===1?'左开启扇':'右开启扇';frame.add(group);
    const w=Math.abs(middle-hinge);
    const side=dir===1?'left':'right';
    box(group,'门扇',w-.006,leafH,leafD,dir*w/2,1.462,0,panel,['leaf-'+side+'-front','leaf-'+side+'-back']);
    const signW=1.23;
    const geo=new THREE.PlaneGeometry(signW/2,.615);
    const uv=geo.attributes.uv;
    for(let i=0;i<uv.count;i++)uv.setX(i,(uv.getX(i)+(dir===1?0:1))/2);
    const text=new THREE.Mesh(geo,ink);
    text.position.set(dir*(w-signW/4),1.90,leafD/2+.001);
    group.add(text);
  }
  // A short neutral interior return gives the open threshold depth.
  if(!door.previewBeyondM)return frame;
  const depth=door.previewBeyondM+2, widthBeyond=width+2.8;
  box(frame,'邻室地坪',widthBeyond,.08,depth,width/2,-.04,-depth/2,tile,['floor']);
  const roofStart=height>3 ? 32.4-length : 0;
  box(frame,'邻室顶面',widthBeyond,.08,depth-roofStart,width/2,height+.04,-(depth+roofStart)/2,wall,['roof']);
  box(frame,'邻室远墙',widthBeyond,height,.10,width/2,height/2,-depth,wall,['back']);
  for(const x of [(width-widthBeyond)/2,(width+widthBeyond)/2])
    box(frame,'邻室侧墙',.1,height,depth,x,height/2,-depth/2,wall,[x<0?'return-left':'return-right']);
  return frame;
}

// Restrict visitors only where a fixed panel or either angled door occupies the threshold.
export function bDoorClear(space,x,z,r) {
  const d=space.ends.B, t=z-space.room.length;
  if(!d.previewBeyondM)return t<=-r;
  if(t < -r-.04)return true;
  const [left,middle,right]=d.panelDivisions;
  if(t<=r+.03 && (x<left+r || x>right-r))return false;
  const angle=d.previewAngleDegrees*Math.PI/180;
  for(const hinge of [left,right]){
    const dx=(middle-hinge)*Math.cos(angle), dz=Math.abs(middle-hinge)*Math.sin(angle);
    const fraction=THREE.MathUtils.clamp(((x-hinge)*dx+t*dz)/(dx*dx+dz*dz),0,1);
    if(Math.hypot(x-hinge-fraction*dx,t-fraction*dz)<r+.023)return false;
  }
  return true;
}

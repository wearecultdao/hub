import * as THREE from "three";
import { CONFIG } from "./config.js?v=20261129-space-provenance";
import { packZkfolWallets } from "./v3-packing.js?v=20261129-space-provenance";
import { planFlowCircle, flowCirclePoint, flowCircleTangent, visibleFlowRanges } from "./flow-routing.js?v=20261129-space-provenance";
import { validateSpherePacking, createSphereCollisionQuery } from "./supply-packing.js?v=20261129-space-provenance";
import { addressKey, buildZkfolSupply, bridgePlacement, approachSharedHolder, fitNativeEnvelope, dockOutsideCommunity, walletDefinition, excludesCultTestBalance, poolReservePlacement, zkfolEnvelopeItems, placeSharedOnBoundary, selectMigrationBridge, dockReferenceToHolder } from "./v3-model.js?v=20261129-space-provenance";

const VIOLET = 0xa28aff;
const ASH = 0xa7adb0;
const WETH = 0xa8c7ff;
const OUTFLOW = 0xdba46c;
const SHIMMER = 0xffe4b8;
const detachedMargin = (shellRadius) => Math.max(4, shellRadius * .65);
const detachedPairGap = (shellRadius) => Math.max(3.5, shellRadius * .5);
const short = (address) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const vector = (position) => new THREE.Vector3(position.x, position.y, position.z);
function placeOnOuterPole(center, direction, minimumDistance, radius, obstacles, preferred = direction) {
  const across=new THREE.Vector3().crossVectors(direction,Math.abs(direction.y)<.85?new THREE.Vector3(0,1,0):new THREE.Vector3(1,0,0)).normalize();
  const up=new THREE.Vector3().crossVectors(across,direction),directions=[preferred,direction];
  for(const degrees of [15,25,35,45,55])for(let index=0;index<32;index++){
    const angle=degrees*Math.PI/180,phase=index*Math.PI*2/32;
    directions.push(direction.clone().multiplyScalar(Math.cos(angle))
      .addScaledVector(across,Math.sin(angle)*Math.cos(phase)).addScaledVector(up,Math.sin(angle)*Math.sin(phase)));
  }
  // Keep the reference at the same detached level as the tax wallet, within
  // the outer polar cap. Only increase distance when that cap has no room.
  for(let step=0;step<=16;step++)for(const candidate of directions){
    const point=center.clone().addScaledVector(candidate,minimumDistance+step*Math.max(.2,radius*.15));
    if(obstacles.every(obstacle=>point.distanceTo(vector(obstacle.position))>=radius+obstacle.radius+.025))return point;
  }
  const blocked = obstacles.flatMap(obstacle => {
    const delta=vector(obstacle.position).sub(center),along=delta.dot(direction);
    const perpendicular=Math.max(0,delta.lengthSq()-along*along),reach=radius+obstacle.radius+.025;
    if(perpendicular>=reach*reach)return [];
    const half=Math.sqrt(reach*reach-perpendicular);
    return [[along-half,along+half]];
  }).sort((a,b)=>a[0]-b[0]);
  let distance=minimumDistance;
  for(const [start,end] of blocked)if(distance>=start&&distance<=end)distance=end+.025;
  return center.clone().addScaledVector(direction,distance);
}
const material = (color, opacity = 0.9, glow = 0.1) => new THREE.MeshStandardMaterial({
  color, emissive: color, emissiveIntensity: glow, roughness: 0.38,
  metalness: 0.12, transparent: opacity < 1, opacity, depthWrite: opacity > 0.55
});

function addSphere(view, group, position, radius, color, selection, focusGroups, detail = 20) {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, detail, Math.max(10, detail / 2)), material(color));
  mesh.position.copy(position);
  mesh.scale.setScalar(radius);
  mesh.userData.selection = selection;
  mesh.userData.selectionColor = color;
  mesh.userData.focusGroups = focusGroups;
  mesh.userData.disableFastFocus = true;
  view.interactive.push(mesh);
  group.add(mesh);
  return mesh;
}

function pulseTexture(view) {
  if (view.flowPulseTexture) return view.flowPulseTexture;
  const size = 32, pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const r = Math.hypot((x + .5) / size * 2 - 1, (y + .5) / size * 2 - 1);
    const index = (y * size + x) * 4;
    pixels[index] = pixels[index + 1] = pixels[index + 2] = 255;
    pixels[index + 3] = Math.round(255 * Math.exp(-r * r * 8) * Math.max(0, 1 - r));
  }
  const texture = new THREE.DataTexture(pixels, size, size);
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  view.flowPulseTexture = texture;
  return texture;
}

class RoutedFlowCircle extends THREE.Curve {
  constructor(options) {
    super();
    this.type = "RoutedFlowCircle";
    this.plan = planFlowCircle(options);
  }

  getPoint(t, target = new THREE.Vector3()) {
    return target.copy(flowCirclePoint(this.plan, t));
  }

  getTangent(t, target = new THREE.Vector3()) {
    return target.copy(flowCircleTangent(this.plan, t));
  }
}

class VisibleFlowSection extends THREE.Curve {
  constructor(logicalCurve,start,end){
    super();this.logicalCurve=logicalCurve;this.plan=logicalCurve.plan;this.start=start;this.end=end;
  }
  getPoint(t,target=new THREE.Vector3()){return this.logicalCurve.getPoint(this.start+(this.end-this.start)*t,target);}
  getTangent(t,target=new THREE.Vector3()){return this.logicalCurve.getTangent(this.start+(this.end-this.start)*t,target);}
}

function clipFlowMaterial(material,sourceHull,targetHull){
  material.onBeforeCompile=shader=>{
    Object.assign(shader.uniforms,{
      flowSourceCentre:{value:vector(sourceHull.position)},flowSourceRadius:{value:sourceHull.radius},
      flowTargetCentre:{value:vector(targetHull.position)},flowTargetRadius:{value:targetHull.radius}
    });
    shader.vertexShader=shader.vertexShader.replace("#include <common>","#include <common>\nvarying vec3 vFlowPosition;")
      .replace("#include <begin_vertex>","#include <begin_vertex>\nvFlowPosition=position;");
    shader.fragmentShader=shader.fragmentShader.replace("#include <common>",`#include <common>
      varying vec3 vFlowPosition;uniform vec3 flowSourceCentre;uniform float flowSourceRadius;
      uniform vec3 flowTargetCentre;uniform float flowTargetRadius;`)
      .replace("#include <clipping_planes_fragment>",`#include <clipping_planes_fragment>
        if(distance(vFlowPosition,flowSourceCentre)<flowSourceRadius
          ||distance(vFlowPosition,flowTargetCentre)<flowTargetRadius)discard;`);
  };
  return material;
}

function addFlowConnection(group, {
  view, sourceSphere, targetSphere, sourceEnvelope, envelopes, obstacles,
  boundsCenter, groups, selections = [], connectedSelections = [], connectedVisuals = [], route = null,
  kind = "outflow", valueUsd = null, maximumValueUsd = 0, color = OUTFLOW, compact = false, targetHull = targetSphere
}) {
  const reservedRoutes=(view.flowRoutes ||= []);
  const sphereKey=sphere=>[sphere.position.x,sphere.position.y,sphere.position.z,sphere.radius].map(value=>value.toFixed(7)).join(":");
  const sourceKey=sphereKey(sourceSphere),targetKey=sphereKey(targetSphere);
  const bundles=(view.flowBundles ||= new Map()),bundleKey=`${sourceKey}>${targetKey}`;
  const bundle=kind!=="lp-funding"?bundles.get(bundleKey):null;
  const curve = new RoutedFlowCircle({ source: sourceSphere, target: targetSphere,
    sourceEnvelope, routingEnvelope: envelopes.find(row=>row.name==="zkFOL"),
    avoidEnvelope: envelopes.find(row=>row.name==="CULT"), envelopes, obstacles, reservedRoutes, compact,
    bundleRoute:bundle?.route,bundleLane:bundle?.count||0,bundleKey });
  if(kind!=="lp-funding"){
    if(bundle)bundle.count++;else bundles.set(bundleKey,{route:curve.plan,count:1});
  }
  reservedRoutes.push(curve.plan);
  const visibleRanges=visibleFlowRanges(curve.plan,[sourceSphere,targetHull]);
  if(!visibleRanges.length)return 0;
  const visibleCurve=new THREE.CurvePath();
  visibleCurve.logicalCurve=curve;visibleCurve.plan=curve.plan;
  for(const [start,end] of visibleRanges)visibleCurve.add(new VisibleFlowSection(curve,start,end));
  // Width follows the square root of each route's share, with a readable
  // minimum. A source-only tax annotation has no invented historical value.
  const share = valueUsd > 0 && maximumValueUsd > 0 ? Math.min(1, valueUsd / maximumValueUsd) : 0;
  const width = sourceEnvelope.name === "Outflow cluster"
    ? Math.min(.015,Math.max(.005,Math.min(sourceSphere.radius,targetSphere.radius)*.18))
    : .04 + .05 * Math.sqrt(share);
  const routeSelection = route ? { space: "zkfol", kind: "flow-connection", ...route } : null;
  const relatedSelections = [...new Set([...selections, ...connectedSelections,
    ...(routeSelection ? [routeSelection] : [])].filter(Boolean))];
  const decorate = (line) => {
    line.userData.focusGroups = groups;
    line.userData.keepTransparency = true;
    line.userData.flowLine = true;
    line.userData.connectionKind = kind;
    line.userData.connectionSelections = relatedSelections;
    line.userData.independentRoleReference = true;
    line.userData.flowValueUsd = valueUsd;
    return line;
  };
  let coreLine = null;
  for (const [scale, opacity] of [[1, .45], [2.5, .075], [4, .02]]) {
    const line = new THREE.Mesh(new THREE.TubeGeometry(visibleCurve, 96, width * scale, 8, false),
      clipFlowMaterial(new THREE.MeshBasicMaterial({ color, transparent: true,
        opacity, depthWrite: false }),sourceSphere,targetHull));
    group.add(decorate(line));
    if (scale === 1) coreLine = line;
  }
  if (sourceEnvelope) {
    const otherEnvelope = envelopes.find(row => row.name === "zkFOL" && row !== sourceEnvelope)
      || envelopes.find(row => row.name === "CULT") || sourceEnvelope;
    const interior = new THREE.Mesh(new THREE.TubeGeometry(visibleCurve, 96, width, 8, false), new THREE.ShaderMaterial({
      uniforms: { shellOpacity: { value: .18 }, lineColor: { value: new THREE.Color(color) },
        envelopeCenter: { value: vector(sourceEnvelope.center) }, envelopeRadius: { value: sourceEnvelope.radius },
        otherCenter: { value: vector(otherEnvelope.center) }, otherRadius: { value: otherEnvelope.radius },
        sourceCentre:{value:vector(sourceSphere.position)},sourceRadius:{value:sourceSphere.radius},
        targetCentre:{value:vector(targetHull.position)},targetRadius:{value:targetHull.radius} },
      vertexShader: `varying vec3 vLinePosition;
        void main(){vLinePosition=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}`,
      fragmentShader: `uniform float shellOpacity;uniform vec3 lineColor;uniform vec3 envelopeCenter;
        uniform float envelopeRadius;uniform vec3 otherCenter;uniform float otherRadius;
        uniform vec3 sourceCentre;uniform float sourceRadius;uniform vec3 targetCentre;uniform float targetRadius;varying vec3 vLinePosition;
        void main(){if(distance(vLinePosition,sourceCentre)<sourceRadius||distance(vLinePosition,targetCentre)<targetRadius)discard;
          float inside=max(1.0-smoothstep(envelopeRadius-.12,envelopeRadius+.06,distance(vLinePosition,envelopeCenter)),
          1.0-smoothstep(otherRadius-.12,otherRadius+.06,distance(vLinePosition,otherCenter)));
          if(inside<.01)discard;gl_FragColor=vec4(lineColor,shellOpacity*inside);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      transparent: true, depthTest: false, depthWrite: false
    }));
    interior.renderOrder = 3;
    decorate(interior).userData.flowInterior = true;
    group.add(interior);
  }
  if (routeSelection && view) {
    const picker = decorate(new THREE.Mesh(new THREE.TubeGeometry(visibleCurve, 96, Math.max(.09, width * 2), 8, false),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, colorWrite: false, depthWrite: false })));
    picker.userData.selection = routeSelection;
    picker.userData.flowPickTarget = true;
    picker.userData.flowCoreMesh = coreLine;
    picker.userData.disableFastFocus = true;
    picker.userData.connectedSelections = connectedSelections.filter(Boolean);
    picker.userData.connectedVisuals = connectedVisuals;
    picker.userData.flowEndpointBodies = [sourceSphere,targetSphere];
    picker.userData.flowVisibleHulls = [sourceSphere,targetHull];
    view.interactive.push(picker);
    group.add(picker);
    const pulseColor = kind === "lp-funding" ? 0xd9dfe3 : 0xffd7a0;
    const pulse = new THREE.Sprite(new THREE.SpriteMaterial({ map: pulseTexture(view), color: pulseColor,
      transparent: true, opacity: 0, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending }));
    pulse.scale.setScalar(sourceEnvelope.name === "Outflow cluster" ? .12 : .5);
    pulse.renderOrder = 9;
    pulse.userData.flowPulse = true;
    pulse.userData.focusGroups = groups;
    pulse.userData.connectionSelections = relatedSelections;
    pulse.userData.focusAttenuation = 1;
    group.add(pulse);
    if (kind === "lp-tax") view.taxFlowConnection = { curve, source: sourceSphere, target: targetSphere };
    const pulses = (view.flowPulses ||= []);
    pulses.push({ sprite:pulse,curve,visibleRanges,period:8,travel:5.5,delay:pulses.length*.2,
      startedAt:view.clock?.getElapsedTime?.()||0,maxCycles:kind==="lp-funding"?10:Infinity });
  }
  return curve.getPoints(96).reduce((extent, point) => Math.max(extent, point.distanceTo(boundsCenter) + width * 4), 0);
}

function addShimmer(view, group, position, radius, focusGroups, strength = 1) {
  const key=[position.x,position.y,position.z,radius].map(value=>value.toFixed(7)).join(":");
  const existing=(group.userData.roleShimmers ||= new Map()).get(key);
  if(existing){
    existing.forEach(rim=>{rim.userData.focusGroups=[...new Set([...rim.userData.focusGroups,...focusGroups])];});
    return;
  }
  const rims=[];
  for(const [scale,opacity]of[[1.012,.32],[1.045,.075]]){
    const rim=view.addShell({center:position,radius:radius*scale,color:0xffffff,opacity:opacity*strength,parent:group});
    rim.material.depthTest=false;
    rim.material.side=THREE.FrontSide;
    rim.material.uniforms.shellFill.value=0;
    rim.material.uniforms.shellRimPower.value=3.2;
    rim.renderOrder=4;
    rim.userData.focusGroups=[...focusGroups];
    rim.userData.roleShimmer=true;
    rim.userData.keepTransparency=true;
    rims.push(rim);
  }
  group.userData.roleShimmers.set(key,rims);
}

function registerGroups(view, groups, position) {
  for (const key of groups) {
    view.focusGroupCounts.set(key, (view.focusGroupCounts.get(key) || 0) + 1);
    if (!view.groupFocusAnchors.has(key)) view.groupFocusAnchors.set(key, position.clone());
  }
}

function cultHolderHit(view, address, atomId = null) {
  const key = addressKey(address);
  for (const object of view.interactive) {
    if (object.parent !== view.supplyGroup) continue;
    if (object.isInstancedMesh) {
      const instanceId = (object.userData.instanceSelections || []).findIndex((selection,index) => addressKey(selection.address) === key
        && (!atomId||object.userData.instanceAtomIds?.[index]===atomId));
      if (instanceId >= 0) return { object, instanceId };
    } else if (addressKey(object.userData.selection?.address) === key
      && (!atomId||object.userData.supplyAtomId===atomId)) return { object };
  }
  return null;
}

function cultVisualForHit(hit) {
  return Number.isInteger(hit.instanceId) ? hit.object.userData.instanceVisuals[hit.instanceId]
    : { position: hit.object.position.clone(), radius: hit.object.scale.x,
      color: hit.object.userData.selectionColor };
}

function moveCultHolder(row, hit, position) {
  row.position={x:position.x,y:position.y,z:position.z};
  if(Number.isInteger(hit.instanceId)){
    hit.object.userData.instanceVisuals[hit.instanceId].position.copy(position);
    const matrix=new THREE.Matrix4().compose(vector(position),new THREE.Quaternion(),new THREE.Vector3().setScalar(row.radius));
    hit.object.setMatrixAt(hit.instanceId,matrix);
    hit.object.instanceMatrix.needsUpdate=true;
    hit.object.computeBoundingSphere();
  }else hit.object.position.copy(position);
}

export function zkfolOverview(data, model = null) {
  const info = data.zkfol;
  if (!info?.available) return {
    space: "zkfol", kind: "cluster", kicker: "zkFOL SPACE", title: "zkFOL",
    description: "zkFOL data is currently unavailable. Refresh to retry.",
    metrics: [["Data", "Unavailable"]]
  };
  const supply = model || buildZkfolSupply(info, CONFIG.v3);
  const migrationCult = CONFIG.v3.wallets.filter((wallet) => wallet.migration || wallet.migrationRecipient)
    .reduce((sum, wallet) => sum + Number((data.wallets || []).find((row) => addressKey(row.address) === wallet.address)?.cult
      || (data.specials || []).find((row) => addressKey(row.address) === wallet.address)?.cult || 0), 0);
  return {
    space: "zkfol", kind: "cluster", kicker: "MAXIMUM SUPPLY", title: "zkFOL",
    description: "The complete zkFOL supply, valued at the current pool price. CULT held by migration/team wallets and historical outflows are excluded. Their future use is not assumed.",
    address: info.token.address, tokenAmount: supply.total, tokenSymbol: "zkFOL",
    valueUsd: supply.total * (info.unitUsd || 0),
    metrics: [
      ["Burned", { amount: supply.burned, symbol: "zkFOL" }],
      ["WETH currently in pool", { amount: info.pool?.wethAmount || 0, symbol: "WETH" }],
      ...(migrationCult > 0 ? [["Linked CULT · excluded", { amount: migrationCult, symbol: "CULT" }]] : []),
      ["Holder data", info.completeness.complete ? "Complete index" : "Partial index"],
      ["Size scale", info.unitUsd > 0 && data.market.cultUsd > 0 ? "Common USD volume" : "Within each token supply"],
      ...(supply.reserveRaw !== "0" ? [["Unindexed supply", { amount: Number(supply.reserveRaw) / 10 ** info.token.decimals, symbol: "zkFOL" }]] : [])
    ]
  };
}

export function addV3Space(view, data, cultLayout) {
  if (!data.zkfol?.available) return null;
  const info = data.zkfol;
  const model = buildZkfolSupply(info, CONFIG.v3);
  if (!(model.total > 0)) return null;
  const cultByAddress = new Map([...(data.specials || []), ...(data.wallets || [])]
    .map((row) => [addressKey(row.address), row]));
  const zkByAddress = new Map(model.atoms.filter((row) => row.address).map((row) => [addressKey(row.address), row]));
  const balancesAt = (address) => {
    const key = addressKey(address);
    const cult = cultByAddress.get(key);
    return { cult: excludesCultTestBalance(key, CONFIG.v3) ? 0 : Number(cult?.cult || 0),
      dcult: Number(cult?.dcult || 0), zkfol: zkByAddress.get(key)?.amount || 0 };
  };
  const sharedAddresses = new Set([...zkByAddress.keys()].filter((key) => {
    const balances = balancesAt(key);
    return balances.cult > 0 || balances.dcult > 0;
  }));
  const group = new THREE.Group();
  group.name = "zkfol-space";
  view.supplyGroup.add(group);
  const cultValue = Number(data.tokens.cult.totalSupply || 0) * Number(data.market.cultUsd || 0);
  const valueScale = cultValue > 0 && info.unitUsd > 0;
  const radiusFor = (amount) => 7.6 * Math.cbrt(Math.max(0, valueScale
    ? amount * info.unitUsd / cultValue : amount / model.total));
  const migration = model.atoms.find((row) => row.role === "migration");
  const rows = model.atoms.map((atom) => {
    const recipient = Boolean(walletDefinition(atom.address, CONFIG.v3.wallets)?.migrationRecipient);
    return { ...atom, dock: atom.dock && !sharedAddresses.has(addressKey(atom.address)),
      radius: radiusFor(atom.amount), category: atom.role === "burn" ? "burn" : "zkfol",
      surfacePriority: atom.role === "migration" ? 120 : atom.role === "pool" ? 110 : recipient ? 105 : atom.role === "burn" ? 100 : 0,
      requiredShellContact: atom.role === "migration" || atom.role === "pool" || Boolean(recipient),
      requiredContactIds: recipient && migration && migration.amount > atom.amount ? [migration.id] : [] };
  });
  const singleShared = new Map();
  for (const row of rows) {
    if(row.role!=="holder"||!sharedAddresses.has(addressKey(row.address))
      ||walletDefinition(row.address,CONFIG.v3.wallets)?.migrationRecipient)continue;
    const cultRow=view.supplyPacking.items.find(item=>addressKey(item.address)===addressKey(row.address)&&item.sharedZkfol>0);
    const hit=cultRow?cultHolderHit(view,row.address,cultRow.id):null;
    if(hit&&cultRow)singleShared.set(addressKey(row.address),{row,hit,cultRow});
  }
  const internal = rows.filter((row) => !row.dock&&!singleShared.has(addressKey(row.address)));
  if (!internal.length) return null;
  const packing = packZkfolWallets(internal, { seed: `zkfol:${data.blockTag || "index"}` });
  const cultMigration = view.supplyPacking.items.find((row) => addressKey(row.address) === CONFIG.v3.migration);
  const localCenter = vector(packing.center);
  let shellRadius = packing.radius;
  const migrationRow = packing.items.find((row) => row.role === "migration");
  const bridgeRows = selectMigrationBridge(view.supplyPacking.items, packing.items, CONFIG.v3);
  const cultBridge = bridgeRows?.cult;
  const bridgeRow = bridgeRows?.zkfol;
  let rotation = new THREE.Quaternion();
  let translation;
  if (cultBridge && bridgeRow) {
    const bridge = bridgePlacement({
      cultCenter: cultLayout.center, cultAnchor: cultBridge.position,
      zkCenter: packing.center, zkAnchor: bridgeRow.position,
      cultRadius: cultBridge.radius, zkRadius: bridgeRow.radius
    });
    const outward = vector(bridge.direction);
    const from = vector(bridgeRow.position).sub(localCenter).normalize();
    if (from.lengthSq() > 0) rotation.setFromUnitVectors(from, outward.clone().negate());
    const target = vector(cultBridge.position).addScaledVector(outward, cultBridge.radius + bridgeRow.radius);
    translation = target.sub(vector(bridgeRow.position).sub(localCenter).applyQuaternion(rotation));
  } else {
    translation = cultLayout.center.clone().add(new THREE.Vector3(cultLayout.shellRadius + shellRadius + 0.8, 0, 0));
  }
  const transformed = (position) => vector(position).sub(localCenter).applyQuaternion(rotation).add(translation);
  packing.items.forEach((row) => { row.position = transformed(row.position); });
  if (!bridgeRows && singleShared.size) {
    const native=fitNativeEnvelope(packing.items,translation);
    const largestShared=Math.max(...[...singleShared.values()].map(({cultRow})=>cultRow.radius));
    const distance=cultLayout.shellRadius+native.radius-2*largestShared-.02;
    const direction=vector(native.center).sub(cultLayout.center).normalize();
    const target=cultLayout.center.clone().addScaledVector(direction,Math.max(0,distance));
    const shift=target.sub(vector(native.center));
    packing.items.forEach(row=>row.position.add(shift));translation.add(shift);
  }
  // Keep the migration touching point fixed while choosing a compact native
  // pose. CULT-side linked balances never enter the violet hull calculation.
  if(bridgeRow&&cultBridge){
    const pivot=bridgeRow.position.clone();
    const forward=translation.clone().sub(pivot).normalize();
    const source=packing.items.map(row=>({...row,position:row.position.clone()}));
    const sourceCore=source.filter(row=>row.role!=="pool");
    let best={radius:fitNativeEnvelope(sourceCore,translation,{fast:true}).radius,
      quaternion:new THREE.Quaternion(),valid:validateSpherePacking([...view.supplyPacking.items,...sourceCore],{tolerance:1e-7}).valid};
    for(let index=0;index<80;index++){
      const y=1-2*(index+.5)/80;const radial=Math.sqrt(1-y*y);
      const direction=new THREE.Vector3(Math.cos(index*2.399963229728653)*radial,y,Math.sin(index*2.399963229728653)*radial);
      if(direction.dot(forward)<-.1)continue;
      const quaternion=new THREE.Quaternion().setFromUnitVectors(forward,direction);
      const trial=source.map(row=>({...row,position:row.position.clone().sub(pivot).applyQuaternion(quaternion).add(pivot)}));
      const core=trial.filter(row=>row.role!=="pool");
      const centre=translation.clone().sub(pivot).applyQuaternion(quaternion).add(pivot);
      const radius=fitNativeEnvelope(core,centre,{fast:true}).radius;
      if(best.valid&&radius>=best.radius-1e-7)continue;
      if(!validateSpherePacking([...view.supplyPacking.items,...core],{tolerance:1e-7}).valid)continue;
      best={radius,quaternion,valid:true};
    }
    packing.items.forEach(row=>row.position.sub(pivot).applyQuaternion(best.quaternion).add(pivot));
    translation.sub(pivot).applyQuaternion(best.quaternion).add(pivot);
    packing.stats.overlapPoseOptimized=true;
  }
  const positioningRows=[...packing.items,...[...singleShared.values()].map(({row})=>({...row,
    position:bridgeRow?.position||translation,radius:bridgeRow?.radius||0}))];
  for (const zkRow of positioningRows) {
    if (zkRow.role !== "holder" || !sharedAddresses.has(addressKey(zkRow.address))) continue;
    const single=singleShared.get(addressKey(zkRow.address));
    const hit = single?.hit||cultHolderHit(view, zkRow.address);
    const cultRow = single?.cultRow||view.supplyPacking.items.find((row) => addressKey(row.address) === addressKey(zkRow.address));
    const recipient = walletDefinition(zkRow.address, CONFIG.v3.wallets)?.migrationRecipient;
    if (!hit || !cultRow || (cultRow.requiredShellContact && !recipient)
      || ["burn", "pool", "treasury", "unicrypt-claim"].includes(cultRow.role)) continue;
    const position = vector(cultRow.requiredShellContact ? cultRow.position : approachSharedHolder(cultRow, view.supplyPacking.items, {
      center: cultLayout.center, radius: cultLayout.shellRadius, target: zkRow,
      obstacles: packing.items.filter((row) => row.role !== "reserve")
    }));
    cultRow.sharedApproachBefore = { ...cultRow.position };
    moveCultHolder(cultRow,hit,position);
    if (recipient) {
      const directions = [translation.clone().sub(position).normalize(), position.clone().sub(cultLayout.center).normalize()];
      for (let index = 0; index < 256; index += 1) {
        const y = 1 - 2 * (index + 0.5) / 256;
        const radial = Math.sqrt(1 - y * y);
        directions.push(new THREE.Vector3(Math.cos(index * 2.399963229728653) * radial, y,
          Math.sin(index * 2.399963229728653) * radial));
      }
      const obstacles = [...view.supplyPacking.items.filter((row) => row !== cultRow),
        ...packing.items.filter((row) => row !== zkRow && row.role !== "reserve")];
      const touching = directions.map((direction) => position.clone().addScaledVector(direction, cultRow.radius + zkRow.radius))
        .find((candidate) => obstacles.every((row) => candidate.distanceTo(vector(row.position)) >= zkRow.radius + row.radius - 1e-7));
      if (touching) {
        zkRow.position.copy(touching);
        zkRow.requiredShellContact = false;
      }
    }
  }
  // Fit native zkFOL and shared holders. The two CULT-side migration links
  // remain visually linked, but do not enlarge the violet supply envelope.
  const pool = packing.items.find((row) => row.role === "pool");
  const poolWethRadius = info.pool?.wethAmount > 0
    ? valueScale && data.market.ethUsd > 0
      ? 7.6 * Math.cbrt(info.pool.wethAmount * data.market.ethUsd / cultValue)
      : radiusFor(info.pool.tokenAmount)
    : 0;
  const nativeCore = packing.items.filter((row) => row !== pool);
  const recipientAddress = CONFIG.v3.wallets.find((wallet) => wallet.migrationRecipient)?.address;
  const recipientCult = view.supplyPacking.items.find((row) => addressKey(row.address) === recipientAddress);
  const cultLinks = [cultMigration, recipientCult].filter(Boolean);
  const mergedReferences=[...singleShared.values()].map(({cultRow})=>cultRow);
  let boundaryEnclosure=null;
  // Fit the native body first. Shared holders must find free boundary slots
  // inside both communities, rather than dictate an oversized violet hull.
  if (mergedReferences.length) {
    const fallback=fitNativeEnvelope([...nativeCore,...mergedReferences],translation);
    const nativeEnvelope=fitNativeEnvelope(packing.items,translation);
    const sharedIds=new Set(mergedReferences.map(row=>row.id));
    const cultCollides=createSphereCollisionQuery(view.supplyPacking.items.filter(row=>!sharedIds.has(row.id)),1e-7);
    const pivot = bridgeRow?.position.clone()||vector(nativeEnvelope.center);
    const recipientZk = nativeCore.find(row => walletDefinition(row.address, CONFIG.v3.wallets)?.migrationRecipient);
    const moving = packing.items.filter(row => row !== recipientZk);
    const forward=vector(nativeEnvelope.center).sub(pivot);
    if(forward.lengthSq()<1e-12)forward.set(1,0,0);
    forward.normalize();
    const rotations=[new THREE.Quaternion()];
    const directionCount=Math.max(48,Math.min(512,Math.floor(200000/Math.max(1,nativeCore.length))));
    for (let index = 0; index < directionCount; index += 1) {
      const y = 1 - 2 * (index + .5) / directionCount;
      const radial = Math.sqrt(1 - y * y);
      const direction = new THREE.Vector3(Math.cos(index * 2.399963229728653) * radial, y,
        Math.sin(index * 2.399963229728653) * radial);
      const turn=new THREE.Quaternion().setFromUnitVectors(forward,direction);
      // The roll also matters: it lets the large native holders pass around
      // CULT-side obstacles while the migration contact stays fixed.
      for(let roll=0;roll<8;roll++)rotations.push(new THREE.Quaternion()
        .setFromAxisAngle(direction,roll*Math.PI/4).multiply(turn));
    }
    let best=null;
    const search={tried:0,clear:0,intersecting:0};
    const fallbackPoses=[];
    const makeTrial=quaternion=>moving.map(row=>({...row,
      position:row.position.clone().sub(pivot).applyQuaternion(quaternion).add(pivot)}));
    const largestShared=Math.max(...mergedReferences.map(row=>row.radius));
    const makePlan=(nativeTrial,enclosure)=>{
      const nativeCollides=createSphereCollisionQuery(nativeTrial,1e-7);
      return placeSharedOnBoundary(mergedReferences,{
        cult:{center:cultLayout.center,radius:cultLayout.shellRadius},zkfol:enclosure,
        isClear:(position,r)=>!cultCollides(position,r)&&!nativeCollides(position,r)
      });
    };
    for(const quaternion of rotations){
      search.tried+=1;
      const trial=makeTrial(quaternion);
      const nativeTrial=[...trial,...(recipientZk?[recipientZk]:[])];
      const center=vector(nativeEnvelope.center).sub(pivot).applyQuaternion(quaternion).add(pivot);
      const fitted=recipientZk?fitNativeEnvelope(nativeTrial,center):{center,radius:nativeEnvelope.radius};
      const radius=Math.max(fitted.radius,largestShared);
      if(radius>fallback.radius+1e-7)continue;
      const between=vector(fitted.center).distanceTo(cultLayout.center);
      if(between>cultLayout.shellRadius+fallback.radius-2*largestShared+1e-7)continue;
      fallbackPoses.push({quaternion,enclosure:{center:fitted.center,radius},between});
      if(between>cultLayout.shellRadius+radius-2*largestShared+1e-7)continue;
      search.intersecting+=1;
      if(nativeTrial.some(row=>cultCollides(row.position,row.radius)))continue;
      if(recipientZk&&!validateSpherePacking(nativeTrial,{tolerance:1e-7}).valid)continue;
      const trialPool=nativeTrial.find(row=>row.role==="pool");
      if(trialPool&&poolWethRadius>0&&!poolReservePlacement({center:fitted.center,token:trialPool,
        reserveRadius:poolWethRadius,otherReserve:cultLayout.poolExterior}).clear)continue;
      search.clear+=1;
      const enclosure={center:fitted.center,radius};
      const plan=makePlan(nativeTrial,enclosure);
      if(plan){best={trial,plan,enclosure};break;}
    }
    // If the native radius has no valid joint slots, contract the previously
    // valid envelope toward it. Never enlarge beyond the existing layout.
    if(!best)for(const pose of fallbackPoses.sort((a,b)=>a.between-b.between).slice(0,32)){
      const trial=makeTrial(pose.quaternion);
      const nativeTrial=[...trial,...(recipientZk?[recipientZk]:[])];
      if(nativeTrial.some(row=>cultCollides(row.position,row.radius)))continue;
      if(recipientZk&&!validateSpherePacking(nativeTrial,{tolerance:1e-7}).valid)continue;
      let upper=best?.enclosure.radius??fallback.radius;
      let lower=pose.enclosure.radius;
      let plan=makePlan(nativeTrial,{center:pose.enclosure.center,radius:upper});
      if(!plan)continue;
      for(let iteration=0;iteration<12&&upper-lower>1e-5;iteration++){
        const radius=(lower+upper)*.5;
        const candidate=makePlan(nativeTrial,{center:pose.enclosure.center,radius});
        if(candidate){upper=radius;plan=candidate;}else lower=radius;
      }
      best={trial,plan,enclosure:{center:pose.enclosure.center,radius:upper}};
    }
    if(best){
      const nativePositions=new Map(best.trial.map(row=>[row.id,row.position]));
      moving.forEach(row=>row.position.copy(nativePositions.get(row.id)));
      const sharedPositions=new Map(best.plan.map(row=>[row.id,row.position]));
      for(const {cultRow,hit}of singleShared.values())moveCultHolder(cultRow,hit,sharedPositions.get(cultRow.id));
      boundaryEnclosure=best.enclosure;
    }
    packing.stats.overlapEnvelopeBeforeRefine=fallback.radius;
    packing.stats.overlapEnvelopeAfterRefine=best?.enclosure.radius??fallback.radius;
    packing.stats.sharedBoundaryCompactUsed=Boolean(best);
    packing.stats.sharedBoundarySearch=search;
    packing.stats.nativeCoreRadiusWithoutShared=nativeEnvelope.radius;
  }
  const envelopeCore = zkfolEnvelopeItems(nativeCore.length ? nativeCore : packing.items, mergedReferences, cultLinks);
  const enclosure = boundaryEnclosure||fitNativeEnvelope(envelopeCore, translation);
  translation = vector(enclosure.center);
  shellRadius = Math.max(enclosure.radius, pool?.radius || 0);
  const compactCoreRadius = shellRadius;
  if (pool && nativeCore.length) {
      const preferred = pool.position.clone().sub(translation).normalize();
      const directions = [preferred];
      for (let index = 0; index < 256; index += 1) {
        const y = 1 - 2 * (index + 0.5) / 256;
        const radial = Math.sqrt(1 - y * y);
        directions.push(new THREE.Vector3(Math.cos(index * 2.399963229728653) * radial, y,
          Math.sin(index * 2.399963229728653) * radial));
      }
      let candidate;
      let previousTrialRadius = compactCoreRadius;
      const poolObstacles = [...envelopeCore, ...view.supplyPacking.items].sort((a,b) => b.radius-a.radius);
      const reserveAt = (position) => poolReservePlacement({ center:translation,
        token:{position,radius:pool.radius}, reserveRadius:poolWethRadius, otherReserve:cultLayout.poolExterior });
      const slotAt = (radius) => directions.map((direction) => translation.clone().addScaledVector(direction, radius - pool.radius))
        .find((position) => (!(poolWethRadius > 0) || reserveAt(position).clear)
          && poolObstacles.every((row) => position.distanceTo(vector(row.position)) >= pool.radius + row.radius - 1e-7));
      // At most two pool radii beyond the fitted core always leaves a free
      // boundary slot. Usually the native core already has enough room.
      for (let step = 0; step <= 32 && !candidate; step += 1) {
        const trialRadius = compactCoreRadius + step * pool.radius / 16;
        candidate = slotAt(trialRadius);
        if (candidate) {
          shellRadius = trialRadius;
          // The coarse scan only brackets a feasible boundary. Contract away
          // its step-size padding while preserving a verified tangent slot.
          let lower = previousTrialRadius;
          for (let iteration = 0; iteration < 20 && shellRadius - lower > 1e-7; iteration += 1) {
            const middle = (lower + shellRadius) * .5;
            const tighter = slotAt(middle);
            if (tighter) { shellRadius = middle; candidate = tighter; }
            else lower = middle;
          }
        } else previousTrialRadius = trialRadius;
      }
      if (!candidate) throw new Error("No clear zkFOL pool boundary position");
      pool.position.copy(candidate);
  }
  if (migrationRow) migrationRow.requiredShellContact = false;
  if (bridgeRow) bridgeRow.requiredShellContact = false;
  if(boundaryEnclosure&&mergedReferences.length&&shellRadius>boundaryEnclosure.radius+1e-6){
    const ids=new Set(mergedReferences.map(row=>row.id));
    const cultCollides=createSphereCollisionQuery(view.supplyPacking.items.filter(row=>!ids.has(row.id)),1e-7);
    const nativeCollides=createSphereCollisionQuery(packing.items,1e-7);
    const plan=placeSharedOnBoundary(mergedReferences,{cult:{center:cultLayout.center,radius:cultLayout.shellRadius},
      zkfol:{center:translation,radius:shellRadius},isClear:(p,r)=>!cultCollides(p,r)&&!nativeCollides(p,r)});
    if(plan){const positions=new Map(plan.map(row=>[row.id,row.position]));
      for(const {cultRow,hit}of singleShared.values())moveCultHolder(cultRow,hit,positions.get(cultRow.id));}
  }
  if(!bridgeRows&&!mergedReferences.length){
    const direction=translation.clone().sub(cultLayout.center);
    const distance=direction.length(),minimumDistance=cultLayout.shellRadius+shellRadius+.8;
    if(distance<minimumDistance){
      if(distance<1e-9)direction.set(1,0,0);else direction.divideScalar(distance);
      const shift=direction.multiplyScalar(minimumDistance-distance);
      packing.items.forEach(row=>row.position.add(shift));translation.add(shift);
    }
  }
  packing.stats.nativeEnvelopeOnly = true;
  packing.stats.nativeEnvelopeCount = packing.items.length;
  packing.stats.migrationBridgeReferenceCount = 0;
  packing.stats.migrationCultLinkCount = cultLinks.length;
  packing.stats.migrationBridgeCultAddress = cultBridge ? addressKey(cultBridge.address) : null;
  packing.stats.migrationBridgeZkfolAddress = bridgeRow ? addressKey(bridgeRow.address) : null;
  packing.stats.migrationBridgeViaRecipient = Boolean(bridgeRows?.recipientAnchor);
  packing.stats.envelopeContributorIds = zkfolEnvelopeItems(packing.items, mergedReferences, cultLinks).map(item=>item.id);
  packing.stats.mergedHolderCount = mergedReferences.length;
  packing.stats.sharedBoundaryTargetCount=mergedReferences.length;
  packing.stats.sharedBoundaryDockedCount=mergedReferences.filter(row=>Math.abs(vector(row.position).distanceTo(translation)+row.radius-shellRadius)<1e-5).length;
  packing.stats.nativeCoreRadius = compactCoreRadius;
  packing.stats.poolHullPadding = shellRadius-compactCoreRadius;
  packing.stats.enclosureContractionPolicy = "cult-shared";
  packing.stats.nativeShellRadiusBeforeFit = packing.radius;
  packing.center = { x: translation.x, y: translation.y, z: translation.z };
  packing.radius = shellRadius;
  const shell = view.addShell({
    id: "zkfol-supply", center: translation, radius: shellRadius, color: VIOLET,
    opacity: 0.13, selection: zkfolOverview(data, model), parent: group
  });
  shell.userData.focusGroups = ["zkfol"];
  const shared = new Map([...singleShared].map(([key,{hit}])=>[key,{...cultVisualForHit(hit),single:true}]));
  const referenceBalances = (address) => info.wallets.find((row) => addressKey(row.address) === addressKey(address));
  const selectionFor = (atom) => {
    const balances = balancesAt(atom.address);
    const tracked = atom.address ? referenceBalances(atom.address) : null;
    return {
      space: "zkfol", kind: atom.role === "reserve" ? "cluster" : "wallet", kicker: atom.role === "burn" ? "zkFOL BURN" : atom.role === "reserve" ? "UNINDEXED SUPPLY" : "zkFOL HOLDER",
      title: atom.label, address: atom.address || undefined,
      description: atom.role === "reserve"
        ? "The difference between the verified supply and loaded balances. This is not an identified wallet."
        : atom.dock ? "This wallet is docked outside the zkFOL shell. Its zkFOL balance is included once in the total supply."
          : "A zkFOL holder inside the conserved token supply.",
      tokenAmount: atom.amount, tokenSymbol: "zkFOL", valueUsd: atom.amount * info.unitUsd,
      metrics: [
        ...(atom.roles.length ? [["Wallet roles", atom.roles.join(" · ")]] : []),
        ...(excludesCultTestBalance(atom.address, CONFIG.v3) ? [["CULT test balance", "Excluded"]] : []),
        ...(balances.cult > 0 ? [["Also holds CULT", { amount: balances.cult, symbol: "CULT" }]] : []),
        ...(balances.dcult > 0 ? [["Also holds dCULT", { amount: balances.dcult, symbol: "dCULT" }]] : []),
        ...(tracked?.assets || []).filter((asset) => !["CULT", "zkFOL"].includes(asset.symbol))
          .map((asset) => [asset.symbol, { amount: asset.amount, symbol: asset.symbol }]),
        ["Accounting", atom.verified ? "On-chain / conserved" : "Indexed / conserved"],
        ...(tracked && !tracked.assetsComplete ? [["Other balances", "Partially available"]] : [])
      ]
    };
  };
  const visuals = new Map();
  const selections = new Map();
  const batches = new Map();
  const addRow = (row, position) => {
    const selection = selectionFor(row);
    const groups = ["zkfol", ...(row.role === "burn" ? ["zkfol-burn"] : []),
      ...(row.role === "pool" ? ["zkfol-pool"] : []),
      ...(row.role === "migration" || walletDefinition(row.address, CONFIG.v3.wallets)?.migrationRecipient ? ["migration"] : []),
      ...(row.roles.length ? ["team"] : [])];
    const color = row.role === "burn" ? ASH : VIOLET;
    const visual = { position: position.clone(), radius: row.radius, color };
    visuals.set(addressKey(row.address) || row.id, visual);
    selections.set(addressKey(row.address) || row.id, selection);
    registerGroups(view, groups, position);
    if (row.surfacePriority > 0 || row.role === "reserve" || row.dock || row.radius >= shellRadius * 0.047 || row.roles.length) {
      const mesh = addSphere(view, group, position, row.radius, color, selection, groups, 28);
      if (row.role === "burn") {
        const cultBurn=view.interactive.find(object=>object.userData.nestedPickContainer&&object.material?.isMeshStandardMaterial);
        if(cultBurn){
          mesh.material.dispose();mesh.material=cultBurn.material.clone();
          mesh.geometry.dispose();mesh.geometry=cultBurn.geometry.clone();
        }
        mesh.material.opacity = 0.34;
        mesh.material.transparent = true;
        mesh.material.depthWrite = false;
        mesh.material.emissiveIntensity = 0.045;
        mesh.renderOrder = 2;
        mesh.userData.keepTransparency = true;
        const rim = view.addShell({ center: position, radius: row.radius * 1.002,
          color: ASH, opacity: 0.58, parent: group });
        rim.userData.focusGroups = groups;
        rim.userData.keepTransparency = true;
        rim.renderOrder = 5;
      }
      if (row.role === "reserve") {
        mesh.material.opacity = 0.06;
        mesh.material.transparent = true;
        mesh.material.depthWrite = false;
        mesh.material.emissiveIntensity = 0.025;
        mesh.userData.keepTransparency = true;
      }
      if (row.roles.length) addShimmer(view, group, position, row.radius, groups);
      visual.mesh = mesh;
    } else {
      const key = groups.slice().sort().join(":");
      if (!batches.has(key)) batches.set(key, { groups, color, rows: [] });
      batches.get(key).rows.push({ row, position, selection });
    }
    if (row.address && !["burn", "pool"].includes(row.role) && sharedAddresses.has(addressKey(row.address))) shared.set(addressKey(row.address), visual);
    return visual;
  };
  packing.items.forEach((row) => addRow(row, row.position));
  let externalExtent = shellRadius;
  const docked = rows.filter((row) => row.dock&&!singleShared.has(addressKey(row.address)));
  const dockedRows = [];
  const poolRow = packing.items.find((row) => row.role === "pool");
  let poolExterior = null;
  if (poolRow && info.pool?.wethAmount > 0) {
    const reserve = poolReservePlacement({ center:translation, token:poolRow,
      reserveRadius:poolWethRadius, otherReserve:cultLayout.poolExterior });
    if (!reserve.clear) throw new Error("LP ETH reserves must keep a positive surface gap");
    poolExterior = { position:vector(reserve.position), radius:reserve.radius };
    packing.stats.poolWethSurfaceGap = reserve.surfaceGap;
    packing.stats.poolWethMinimumGap = reserve.minimumGap;
  }
  const dockPosition = (radius, detached = false) => vector(dockOutsideCommunity({
    center: translation, shellRadius: shellRadius + (detached ? detachedMargin(shellRadius) : 0), radius, awayFrom: cultLayout.center,
    obstacles: [
      { position: cultLayout.center, radius: cultLayout.shellRadius },
      ...(poolExterior ? [poolExterior] : []), ...(cultLayout.poolExterior ? [cultLayout.poolExterior] : []), ...dockedRows
    ].map(obstacle => detached ? { ...obstacle, radius: obstacle.radius + detachedPairGap(shellRadius) } : obstacle)
  }).position);
  const monetaryRecipient = (wallet) => !cultLinks.length && walletDefinition(wallet.address, CONFIG.v3.wallets)?.migrationRecipient;
  const referenceRows = info.wallets.filter((wallet) => walletDefinition(wallet.address, CONFIG.v3.wallets)?.externalReference
    && !cultHolderHit(view, wallet.address)
    && (!visuals.has(addressKey(wallet.address)) || monetaryRecipient(wallet))
    && !docked.some((row) => addressKey(row.address) === addressKey(wallet.address)))
    .map((wallet) => {
      const assets = (wallet.assets || []).filter((asset) => (asset.symbol !== "CULT"
        || !excludesCultTestBalance(wallet.address, CONFIG.v3))
        && !(monetaryRecipient(wallet) && ["CULT","zkFOL"].includes(asset.symbol)));
      const valueUsd = assets.reduce((sum, asset) => sum + Number(asset.valueUsd || 0), 0);
      const partner=monetaryRecipient(wallet)?visuals.get(addressKey(wallet.address))||visuals.get(CONFIG.v3.migration):null;
      return { wallet, assets, valueUsd, partner, radius: valueScale && valueUsd > 0 ? 7.6 * Math.cbrt(valueUsd / cultValue)
        : monetaryRecipient(wallet) ? .025 : 0.12 };
    }).filter(row=>!visuals.has(addressKey(row.wallet.address))||row.valueUsd>0);
  const dockPositions = new Map();
  const exteriorRows = [
    ...docked.map((row) => ({ address: row.address, radius: row.radius })),
    ...referenceRows.map((row) => ({ address: row.wallet.address, radius: row.radius,
      detached: true, partner:row.partner }))
  ].sort((first, second) => second.radius - first.radius || addressKey(first.address).localeCompare(addressKey(second.address)));
  for (const row of exteriorRows) {
    const touching=row.partner?dockReferenceToHolder(row.partner,row.radius,
      {center:translation,radius:shellRadius},{center:cultLayout.center,radius:cultLayout.shellRadius},
      [...packing.items.filter(item=>vector(item.position).distanceTo(row.partner.position)>1e-7),
        ...(poolExterior?[poolExterior]:[]),...(cultLayout.poolExterior?[cultLayout.poolExterior]:[]),...dockedRows]):null;
    const position = touching?vector(touching):dockPosition(row.radius, row.detached);
    dockPositions.set(addressKey(row.address), position);
    dockedRows.push({ position, radius: row.radius, detached: Boolean(row.detached) });
  }
  docked.forEach((row) => {
    const position = dockPositions.get(addressKey(row.address));
    addRow(row, position);
    externalExtent = Math.max(externalExtent, position.distanceTo(translation) + row.radius);
  });
  for (const { groups, color, rows: batch } of batches.values()) {
    const mesh = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 12, 8), material(color), batch.length);
    const matrix = new THREE.Matrix4();
    const scale = new THREE.Vector3();
    batch.forEach(({ row, position }, index) => {
      matrix.compose(position, new THREE.Quaternion(), scale.setScalar(row.radius));
      mesh.setMatrixAt(index, matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.userData.instanceSelections = batch.map((row) => row.selection);
    mesh.userData.instanceVisuals = batch.map(({ row, position }) => ({ position: position.clone(), radius: row.radius }));
    mesh.userData.instanceColor = color;
    mesh.userData.focusGroups = groups;
    mesh.userData.disableFastFocus = true;
    view.interactive.push(mesh);
    view.instancePickTargets.push(mesh);
    group.add(mesh);
  }
  if (poolRow && poolExterior) {
    const tokenVisual = visuals.get(CONFIG.v3.pool);
    const wethRadius = poolExterior.radius;
    const position = poolExterior.position;
    const poolSelection = {
      space: "zkfol", kind: "wallet", kicker: "UNISWAP V2 POOL", title: "zkFOL / WETH", address: CONFIG.v3.pool,
      description: "Team-owned liquidity. The zkFOL reserve is included inside the zkFOL supply; the WETH reserve is outside. Both halves are selected together.",
      valueUsd: info.pool.tokenAmount * info.unitUsd + info.pool.wethAmount * data.market.ethUsd,
      metrics: [["LP ownership", "Team"], ["zkFOL reserve", { amount: info.pool.tokenAmount, symbol: "zkFOL" }], ["WETH reserve", { amount: info.pool.wethAmount, symbol: "WETH" }]]
    };
    const wethMesh = addSphere(view, group, position, wethRadius, WETH, poolSelection, ["zkfol", "zkfol-pool", "team"], 32);
    const pair = [tokenVisual, { position, radius: wethRadius, color: WETH }];
    tokenVisual.mesh.userData.selection = poolSelection;
    tokenVisual.mesh.userData.focusGroups.push("team");
    tokenVisual.mesh.userData.teamPool = wethMesh.userData.teamPool = true;
    tokenVisual.mesh.userData.selectionGroupVisuals = pair;
    wethMesh.userData.selectionGroupVisuals = pair;
    addShimmer(view,group,tokenVisual.position,tokenVisual.radius,["zkfol","zkfol-pool","team"],.45);
    addShimmer(view,group,position,wethRadius,["zkfol","zkfol-pool","team"],.45);
    registerGroups(view,["team"],tokenVisual.position);
    externalExtent = Math.max(externalExtent, position.distanceTo(translation) + wethRadius);
  }
  const envelopes = [{ center: cultLayout.center, radius: cultLayout.shellRadius, name: "CULT" },
    { center: translation, radius: shellRadius, name: "zkFOL" }];
  view.supplyGroup.updateWorldMatrix(true, true);
  const portfolioObstacles=(view.portfolioOrbit?.rows||[]).map(row=>({radius:row.radius,
    position:view.supplyGroup.worldToLocal(row.mesh.getWorldPosition(new THREE.Vector3()))}));
  const routingObstacles = [...view.supplyPacking.items, ...packing.items, ...dockedRows,
    ...portfolioObstacles,
    ...(poolExterior ? [poolExterior] : []), ...(cultLayout.poolExterior ? [cultLayout.poolExterior] : [])];
  // Team assets other than zkFOL are references. CULT stays in its original
  // ledger and never becomes a second counted amount in these external balls.
  for (const { wallet, assets, valueUsd, radius } of referenceRows) {
    const position = dockPositions.get(addressKey(wallet.address));
    const definition = walletDefinition(wallet.address, CONFIG.v3.wallets);
    const taxRecipient = Boolean(definition?.taxRecipient);
    const migrationRecipient = Boolean(definition?.migrationRecipient);
    const groups = taxRecipient ? ["team", "tax-recipient"] : migrationRecipient ? ["migration", "team", "outflow"] : ["zkfol", "team"];
    const selection = {
      space: "zkfol", kind: taxRecipient ? "tax-reference" : "role-reference",
      kicker: taxRecipient ? "TEAM WALLET · LP TAX RECIPIENT" : "TEAM WALLET", title: wallet.label,
      address: wallet.address, valueUsd,
      description: taxRecipient
        ? "Recipient of the 4% tax from the zkFOL / WETH pool. These current wallet balances are outside the zkFOL sphere and excluded from its total value. They are shown separately from cumulative migration outflows."
        : migrationRecipient
        ? "The migration recipient's remaining assets, outside both token supply spheres. Confirmed CULT-pool sale proceeds are connected to their source; current balances and cumulative external outflows remain separate."
        : excludesCultTestBalance(wallet.address, CONFIG.v3)
        ? "An external reference to this tracked wallet. Its CULT test balance is excluded from the map and valuation."
        : "An external reference to this tracked wallet. CULT held here remains counted only inside the CULT sphere.",
      metrics: [["Wallet roles", wallet.roles.join(" · ")],
        ...(excludesCultTestBalance(wallet.address, CONFIG.v3) ? [["CULT test balance", "Excluded"]] : []),
        ...assets.map((asset) => [asset.symbol, { amount: asset.amount, symbol: asset.symbol }]),
        ...(!assets.length ? [["Current tracked assets", wallet.assetsComplete ? "No positive balance" : "Unavailable"]] : []),
        ["Accounting", taxRecipient ? "External · excluded from zkFOL value" : "Reference · no added token supply"],
        ...(valueUsd <= 0 ? [["Display", "Role marker · not value-scaled"]] : []),
        ...(!wallet.assetsComplete ? [["Balances", "Partially available"]] : []),
        ...(wallet.roles.includes("Outflow tracking") ? [["Historical outflow", "Analysis pending"]] : [])]
    };
    const referenceMesh = addSphere(view, group, position, radius, taxRecipient || migrationRecipient ? OUTFLOW : VIOLET, selection, groups);
    const partner=referenceRows.find(row=>row.wallet===wallet)?.partner;
    if(partner&&Math.abs(position.distanceTo(partner.position)-radius-partner.radius)<1e-6){
      const pair=[partner,{position,radius,color:OUTFLOW}];
      referenceMesh.userData.selectionGroupVisuals=pair;
      partner.mesh.userData.selectionGroupVisuals=pair;
      referenceMesh.userData.connectedSelections=[partner.mesh.userData.selection];
      partner.mesh.userData.connectedSelections=[selection];
      selection.metrics.push(["Docked token wallet",partner.mesh.userData.selection.address],
        ["Docking accounting","External monetary half · excluded from token supply"]);
      packing.stats.recipientMonetaryDocked=true;
    }
    if (!(valueUsd > 0)) {
      referenceMesh.material.wireframe = !migrationRecipient;
      referenceMesh.material.opacity = 0.55; referenceMesh.material.transparent = true;
      referenceMesh.userData.markerOnly = true;
    }
    addShimmer(view, group, position, radius, groups);
    if (taxRecipient) {
      const tokenSource = visuals.get(CONFIG.v3.pool);
      if (tokenSource) {
        const source = poolExterior || tokenSource;
        externalExtent = Math.max(externalExtent, addFlowConnection(group, {
            view, boundsCenter: translation, sourceSphere: source, targetSphere: { position, radius },
            sourceEnvelope: envelopes[1], envelopes, obstacles: routingObstacles,
            groups, selections: [selection], kind: "lp-tax",
            connectedSelections: [tokenSource.mesh?.userData.selection, selection],
            connectedVisuals: [tokenSource, ...(poolExterior ? [poolExterior] : []), { position, radius }],
            route: { kicker: "LP TAX CONNECTION", title: "zkFOL pool → Team tax recipient",
              description: "Source connection for the 4% LP tax. The recipient's current assets remain outside the zkFOL total; this connection does not assert cumulative tax revenue.",
              metrics: [["Source", "zkFOL / WETH pool"], ["Pool address", CONFIG.v3.pool],
                ["Recipient", wallet.address], ["Tax", "4%"]],
              explorerUrl: `${CONFIG.network.explorer}${wallet.address}` }
          }));
      }
    }
    registerGroups(view, groups, position);
    externalExtent = Math.max(externalExtent, position.distanceTo(translation) + radius);
  }
  // Fully emptied contracts remain only as tiny endpoints when real history
  // still refers to them. These annotations have no token or monetary volume.
  const historicalAddresses=new Set([
    ...(data.outflow?.internalTransfers||[]).flatMap(row=>[addressKey(row.from),addressKey(row.to)]),
    ...(data.outflow?.poolRealizations||[]).flatMap(row=>[...(row.sellers||[]).map(addressKey),addressKey(row.to)])
  ]);
  for(const definition of CONFIG.v3.wallets.filter(wallet=>wallet.migration||wallet.migrationRecipient)){
    if(!historicalAddresses.has(definition.address)||cultHolderHit(view,definition.address)
      ||view.interactive.some(object=>addressKey(object.userData.selection?.address)===definition.address))continue;
    const radius=.025,position=dockPosition(radius,true);
    const selection={space:"zkfol",kind:"historical-endpoint",kicker:"MIGRATION · HISTORICAL ENDPOINT",
      title:definition.label,address:definition.address,
      description:"A tiny endpoint for observed historical transfers. No current token supply or monetary value is added by this marker.",
      metrics:[["Wallet roles",definition.roles.join(" · ")],["Display","Historical endpoint · no added volume"]]};
    const marker=addSphere(view,group,position,radius,OUTFLOW,selection,["migration","team","outflow"],12);
    marker.userData.markerOnly=true;marker.userData.keepTransparency=true;
    registerGroups(view,["migration","team","outflow"],position);
    dockedRows.push({position,radius});routingObstacles.push({position,radius});
    externalExtent=Math.max(externalExtent,position.distanceTo(translation)+radius);
  }
  // A target is a map annotation, not a valuation of an unrelated wallet.
  if (CONFIG.v3.flowTarget && !data.outflow) {
    const radius = Math.min(0.16, Math.max(0.08, shellRadius * 0.025));
    const position = dockPosition(radius);
    const selection = { space: "zkfol", kind: "flow-target", kicker: "FLOW-TRACING TARGET",
      title: "Migration flow target", address: CONFIG.v3.flowTarget,
      description: "Address retained for later migration-flow tracing. This marker has no value-scaled volume.",
      metrics: [["Migration outflow", "Not yet attributed"], ["Display", "Target marker only"]] };
    const marker = addSphere(view, group, position, radius, SHIMMER, selection, ["zkfol", "flow-target"], 12);
    marker.material.wireframe = true;
    marker.material.transparent = true;
    marker.material.opacity = 0.65;
    marker.userData.markerOnly = true;
    marker.userData.keepTransparency = true;
    externalExtent = Math.max(externalExtent, position.distanceTo(translation) + radius);
  }
  // Associate the two physical token amounts of one address with one card.
  for (const [key, zkVisual] of shared) {
    const cultHit = singleShared.get(key)?.hit||cultHolderHit(view, key);
    if (!cultHit) continue;
    const cultVisual = cultVisualForHit(cultHit);
    const balances = balancesAt(key);
    const definition = walletDefinition(key, CONFIG.v3.wallets);
    const trackedWallet = referenceBalances(key);
    const otherAssets = (trackedWallet?.assets || []).filter((asset) => !["CULT", "zkFOL"].includes(asset.symbol));
    const migration = key === CONFIG.v3.migration;
    const migrationRecipient = Boolean(definition?.migrationRecipient);
    const oldSelection = view.selectionForHit(cultHit);
    const selection = {
      ...oldSelection, space: migration ? "migration" : "cult", kind: "wallet", address: key,
      title: definition?.label || oldSelection.title,
      kicker: migration ? "MIGRATION · CULT × zkFOL" : migrationRecipient ? "MIGRATION RECIPIENT · CULT × zkFOL" : "SHARED HOLDER · CULT × zkFOL",
      description: migration ? "Two connected token bubbles for one migration contract. Each balance is included once in its own token supply."
        : migrationRecipient ? "The receiving wallet's CULT and zkFOL remain separate token bubbles. Its full CULT balance stays on the CULT side, separately visible from zkFOL."
          : "One shared wallet in the overlap between CULT and zkFOL. Its size follows the combined token value; its colour follows the higher-value asset.",
      tokenAmount: undefined,
      valueUsd: (balances.cult + balances.dcult) * data.market.cultUsd + balances.zkfol * info.unitUsd,
      metrics: [
        ["CULT", { amount: balances.cult, symbol: "CULT" }],
        ...(balances.dcult > 0 ? [["dCULT", { amount: balances.dcult, symbol: "dCULT" }]] : []),
        ["zkFOL", { amount: balances.zkfol, symbol: "zkFOL" }],
        ...(zkVisual.single ? [["Primary asset",singleShared.get(key).cultRow.sharedPrimary==="zkfol"?"zkFOL":singleShared.get(key).cultRow.sharedPrimary==="dcult"?"dCULT":"CULT"]] : []),
        ...(definition?.roles.length ? [["Wallet roles", definition.roles.join(" · ")]] : []),
        ...otherAssets.map((asset) => [asset.symbol, { amount: asset.amount, symbol: asset.symbol }]),
        ...(trackedWallet && !trackedWallet.assetsComplete ? [["Other balances", "Partially available"]] : []),
        ...oldSelection.metrics.filter(([label]) => ["Filter labels", "UNCX status", "Remaining in UNCX", "Withdrawable now"].includes(label)),
        ["Accounting", "One balance per token supply"]
      ]
    };
    const cultColor = cultHit.object.userData.selectionColor || cultHit.object.userData.instanceColor || cultVisual.color || 0xff5252;
    const pair = [{ ...cultVisual, color: cultColor }, ...(zkVisual.single?[]:[zkVisual])];
    if(zkVisual.single)(view.mergedWalletHits ||= new Map()).set(key,cultHit);
    const linkedGroups = migration || migrationRecipient ? ["migration", "team"]
      : ["shared-v3", ...(definition ? ["team"] : [])];
    if (Number.isInteger(cultHit.instanceId)) {
      cultHit.object.userData.instanceSelections[cultHit.instanceId] = selection;
      (cultHit.object.userData.instanceGroupVisuals ||= {})[cultHit.instanceId] = pair;
    } else {
      cultHit.object.userData.selection = selection;
      cultHit.object.userData.selectionGroupVisuals = pair;
      cultHit.object.userData.focusGroups.push(...linkedGroups);
      cultHit.object.userData.disableFastFocus = true;
    }
    if (!zkVisual.single&&zkVisual.mesh) {
      zkVisual.mesh.userData.selection = selection;
      zkVisual.mesh.userData.selectionGroupVisuals = pair;
      zkVisual.mesh.userData.focusGroups.push(...linkedGroups);
    } else if (!zkVisual.single) {
      for (const batch of group.children.filter((child) => child.isInstancedMesh)) {
        const index = batch.userData.instanceSelections.findIndex((entry) => addressKey(entry.address) === key);
        if (index < 0) continue;
        batch.userData.instanceSelections[index] = selection;
        (batch.userData.instanceGroupVisuals ||= {})[index] = pair;
      }
    }
    if (migration || migrationRecipient) {
      addShimmer(view, view.supplyGroup, cultVisual.position, cultVisual.radius, ["migration", "team", "cult-space"]);
      view.groupFocusAnchors.set("migration", cultVisual.position.clone().lerp(zkVisual.position, 0.5));
    } else if (definition?.roles.length) {
      addShimmer(view, view.supplyGroup, cultVisual.position, cultVisual.radius, linkedGroups);
      registerGroups(view, ["shared-v3"], cultVisual.position);
    }
  }
  // Once CULT has left the migration contract, its recipient becomes the
  // contact on the CULT side. Keep both real addresses explicit in the cards.
  if (cultBridge && bridgeRow && addressKey(cultBridge.address) !== addressKey(bridgeRow.address)) {
    const cultHit = cultHolderHit(view, cultBridge.address);
    const zkVisual = visuals.get(addressKey(bridgeRow.address));
    if (cultHit && zkVisual?.mesh) {
      const cultVisual = cultVisualForHit(cultHit);
      const cultSelection = view.selectionForHit(cultHit);
      const zkSelection = zkVisual.mesh.userData.selection;
      cultSelection.metrics.push(["Migration bridge", "Remaining migration-linked CULT"], ["Linked zkFOL wallet", bridgeRow.address]);
      zkSelection.metrics.push(["Migration bridge", "Remaining migration-linked CULT"], ["CULT wallet", cultBridge.address]);
      zkSelection.description = "This wallet's remaining zkFOL touches the remaining migration-linked CULT held at the wallet shown below. The two addresses and token balances remain separate.";
      const pair = [cultVisual, zkVisual];
      if (Number.isInteger(cultHit.instanceId)) {
        (cultHit.object.userData.instanceGroupVisuals ||= {})[cultHit.instanceId] = pair;
      } else {
        cultHit.object.userData.selectionGroupVisuals = pair;
        cultHit.object.userData.connectedSelections = [zkSelection];
      }
      zkVisual.mesh.userData.selectionGroupVisuals = pair;
      zkVisual.mesh.userData.connectedSelections = [cultSelection];
      addShimmer(view, view.supplyGroup, cultVisual.position, cultVisual.radius, ["migration", "team", "cult-space"]);
      view.groupFocusAnchors.set("migration", cultVisual.position.clone().lerp(zkVisual.position, .5));
    }
  }
  for (const definition of CONFIG.v3.wallets.filter((wallet) => !wallet.migration)) {
    const hit = cultHolderHit(view, definition.address);
    if (!hit) continue;
    const visual = Number.isInteger(hit.instanceId) ? hit.object.userData.instanceVisuals[hit.instanceId]
      : { position: hit.object.position, radius: hit.object.scale.x };
    addShimmer(view, view.supplyGroup, visual.position, visual.radius, ["cult-space", "team"]);
  }
  const devAllocations=new Set(CONFIG.holderFilters.devAllocation.addresses.map(addressKey));
  for(const object of view.interactive){
    if(object.parent!==view.supplyGroup)continue;
    if(object.isInstancedMesh){
      (object.userData.instanceSelections||[]).forEach((selection,index)=>{
        if(!devAllocations.has(addressKey(selection.address)))return;
        const visual=object.userData.instanceVisuals[index];
        addShimmer(view,view.supplyGroup,visual.position,visual.radius,["cult-space","devAllocation"]);
      });
    }else if(devAllocations.has(addressKey(object.userData.selection?.address))){
      addShimmer(view,view.supplyGroup,object.position,object.scale.x,["cult-space","devAllocation"]);
    }
  }
  if(data.outflow){
    const flowLayout=addMigrationOutflow(view,data,{group,center:translation,shellRadius,cultLayout,
      envelopes,routingObstacles,poolVisual:visuals.get(CONFIG.v3.pool),poolExterior,
      obstacles:[...(poolExterior?[poolExterior]:[]),...(cultLayout.poolExterior?[cultLayout.poolExterior]:[]),...dockedRows]});
    externalExtent=Math.max(externalExtent,flowLayout.extent);
  }
  const offset = translation.clone().sub(cultLayout.center);
  const distance = offset.length();
  const combinedRadius = Math.max(cultLayout.radius, externalExtent, (distance + cultLayout.radius + externalExtent) / 2);
  const combinedCenter = cultLayout.center.clone();
  if (distance > 1e-9) combinedCenter.addScaledVector(offset, (combinedRadius - cultLayout.radius) / distance);
  view.groupFocusAnchors.set("zkfol", translation.clone());
  view.zkfolModel = model;
  view.zkfolPacking = packing;
  return { center: combinedCenter, radius: combinedRadius + 0.25, shellCenter: translation, shellRadius };
}

function addMigrationOutflow(view,data,{group,center,shellRadius,cultLayout,envelopes,routingObstacles,obstacles,poolVisual,poolExterior}){
  const flow=data.outflow,color=OUTFLOW;
  const cultValue=Number(data.tokens.cult.totalSupply)*Number(data.market.cultUsd);
  const scaled=flow.valueUsd>0&&cultValue>0;
  const radius=scaled?7.6*Math.cbrt(flow.valueUsd/cultValue):.13;
  const margin=detachedMargin(shellRadius);
  const taxLane=view.taxFlowConnection;
  const laneObstacles=[];
  if(taxLane){
    const laneRadius=Math.max(.8,shellRadius*.12);
    for(let index=0;index<=32;index++){
      laneObstacles.push({position:taxLane.source.position.clone().lerp(taxLane.target.position,index/32),radius:laneRadius});
      laneObstacles.push({position:taxLane.curve.getPoint(index/32),radius:laneRadius});
    }
  }
  const pole=center.clone().sub(cultLayout.center).normalize();
  const preferred=pole.clone();
  if(taxLane){
    const side=taxLane.target.position.clone().sub(center).projectOnPlane(pole);
    if(side.lengthSq()<1e-8)side.copy(taxLane.source.position).sub(center).projectOnPlane(pole);
    if(side.lengthSq()<1e-8)side.crossVectors(pole,new THREE.Vector3(0,1,0));
    if(side.lengthSq()<1e-8)side.crossVectors(pole,new THREE.Vector3(1,0,0));
    if(side.lengthSq()>1e-8)preferred.multiplyScalar(Math.cos(Math.PI/4)).addScaledVector(side.normalize(),-Math.sin(Math.PI/4));
  }
  const position=placeOnOuterPole(center,pole,shellRadius+margin+radius,radius,
    [{position:cultLayout.center,radius:cultLayout.shellRadius+detachedPairGap(shellRadius)},
      ...obstacles.map(obstacle=>({...obstacle,radius:obstacle.radius+detachedPairGap(shellRadius)})),...laneObstacles],preferred);
  const groups=["outflow"],metrics=[
    ...flow.totals.map(asset=>[asset.symbol,{amount:asset.amount,symbol:asset.symbol}]),
    ["History",!flow.available?"Unavailable":flow.retainedHistory?"Previous history retained":flow.complete?"Complete indexed history":"Partial history"],
    ["Scope","Realised ETH / WETH / stablecoin proceeds"],
    ["Internal transfers","Excluded"],
    ["LP deposits / swaps","Excluded from outflow"],
    ["Gas","Excluded from outflow"],
    ["Mixed funds","Unrelated funding spent first"],
    ["Valuation","Cumulative amounts × current prices"],
    ...(flow.review?.length?[["Awaiting classification",flow.review.length]]:[]),
    ...(!flow.valuationComplete&&flow.totals.length?[["Prices","Some assets unpriced"]]:[]),
    ["Recipients",flow.recipients.length],
    ["Through block",flow.blockTag||"Unavailable"]
  ];
  const selection={space:"zkfol",kind:"outflow-aggregate",kicker:"CUMULATIVE EXTERNAL OUTFLOW",title:"Migration / team outflow",
    description:"Historical payments from migration-derived proceeds to addresses outside the known migration/team wallets. Forwarding after the first exit never adds volume. This history reference is excluded from both supply spheres; unknown recipient ownership is not inferred.",
    ...(flow.available?{valueUsd:flow.valueUsd}:{}),metrics,
    flowTransactions:flow.transactions,flowReview:flow.review||[],flowWarnings:flow.warnings||[],
    flowRecipients:flow.recipients,explorerUrl:`${CONFIG.network.explorer}${CONFIG.v3.migration}`};
  const aggregateGroups=[...groups,"team"];
  const mesh=addSphere(view,group,position,radius,color,selection,aggregateGroups,32);
  mesh.material.opacity=scaled?.24:.5;mesh.material.transparent=true;mesh.material.depthWrite=false;
  mesh.material.wireframe=!scaled;mesh.userData.keepTransparency=true;mesh.userData.markerOnly=!scaled;
  mesh.userData.flowAggregateContainer=true;
  registerGroups(view,aggregateGroups,position);
  const rim=view.addShell({center:position,radius:radius*1.008,color,opacity:scaled?.23:.08,parent:group});
  rim.userData.focusGroups=aggregateGroups;rim.userData.keepTransparency=true;
  addShimmer(view,group,position,radius,aggregateGroups);
  const outward=position.clone().sub(center).normalize();
  const across=new THREE.Vector3().crossVectors(outward,Math.abs(outward.y)<.9?new THREE.Vector3(0,1,0):new THREE.Vector3(1,0,0)).normalize();
  const up=new THREE.Vector3().crossVectors(across,outward);
  const clusterRadius=Math.min(radius*.28,.32);
  const markerRadius=Math.min(.055,radius*.075,radius*.3/Math.sqrt(Math.max(1,flow.recipients.length)));
  const targets=[];
  flow.recipients.forEach((recipient,index)=>{
    const axial=1-2*(index+.5)/Math.max(1,flow.recipients.length);
    const radial=Math.sqrt(Math.max(0,1-axial*axial)),angle=index*2.399963229728653;
    const target=position.clone().addScaledVector(outward,axial*clusterRadius)
      .addScaledVector(across,Math.cos(angle)*radial*clusterRadius)
      .addScaledVector(up,Math.sin(angle)*radial*clusterRadius);
    const targetSelection={space:"zkfol",kind:"flow-recipient",kicker:"OUTFLOW · FIRST EXTERNAL RECIPIENT",
      title:short(recipient.address),address:recipient.address,valueUsd:recipient.valueUsd,
      description:"Cumulative migration-derived payments received at the first exit from the known migration/team wallets. This marker is inside the combined outflow bubble; value is represented only by the outer bubble. Recipient ownership is not established by the transfer alone.",
      metrics:[...recipient.totals.map(asset=>[asset.symbol,{amount:asset.amount,symbol:asset.symbol}]),
        ["Team relationship","Not verified"]],flowTransactions:recipient.transactions};
    const marker=addSphere(view,group,target,markerRadius,0xf3c98a,targetSelection,groups,20);
    marker.material.opacity=.78;marker.material.transparent=true;marker.material.depthWrite=false;
    marker.material.emissiveIntensity=.28;marker.renderOrder=2;
    marker.userData.markerOnly=true;marker.userData.keepTransparency=true;
    marker.userData.flowRecipientContainer=mesh;
    targets.push(marker);
  });
  const targetMarkers=new Map(targets.map(marker=>[addressKey(marker.userData.selection.address),marker]));
  const aggregateObstacle={position,radius};
  const clusterEnvelope={center:position,radius,name:"Outflow cluster"};
  const flowEnvelopes=[...envelopes,clusterEnvelope];
  const connectionObstacles=[...routingObstacles,aggregateObstacle,...targets.map(marker=>({position:marker.position,radius:marker.scale.x,clusterMarker:true}))];
  const unitValues=new Map(flow.totals.map(asset=>[asset.id,asset.amount>0?asset.valueUsd/asset.amount:0]));
  const sourceValues=new Map();
  for(const transaction of flow.transactions){
    const address=addressKey(transaction.from);
    const valueUsd=Number(transaction.raw)/10**transaction.decimals*(unitValues.get(transaction.asset)||0);
    sourceValues.set(address,(sourceValues.get(address)||0)+valueUsd);
  }
  const maximumValueUsd=Math.max(0,...sourceValues.values(),...flow.recipients.map(recipient=>recipient.valueUsd));
  let extent=center.distanceTo(position)+radius;
  const walletHit=address=>cultHolderHit(view,address)||view.interactive.map(object=>({object}))
    .find(hit=>addressKey(hit.object.userData.selection?.address)===addressKey(address)&&hit.object.parent===group);
  const transitTargets=[];
  for(const definition of CONFIG.v3.wallets.filter(wallet=>wallet.flowTransit)){
    const hit=walletHit(definition.address);
    if(!hit||hit.object.parent!==group||!hit.object.userData.selection?.kind.endsWith("reference"))continue;
    const marker=hit.object,previous=marker.position.clone(),oldRadius=marker.scale.x;
    marker.position.copy(position);marker.scale.setScalar(markerRadius);
    marker.userData.flowTransit=true;marker.userData.flowRecipientContainer=mesh;
    marker.userData.markerOnly=true;marker.userData.keepTransparency=true;
    marker.userData.focusGroups=["outflow","team"];
    marker.material.color.setHex(0xf3c98a);marker.material.emissive.setHex(0xf3c98a);
    marker.userData.selectionColor=0xf3c98a;marker.material.opacity=.78;marker.material.wireframe=false;
    marker.material.depthWrite=false;marker.renderOrder=2;
    group.children.filter(child=>child.userData.roleShimmer&&child.position.distanceTo(previous)<1e-6)
      .forEach(child=>{child.position.copy(position);child.scale.multiplyScalar(markerRadius/oldRadius);});
    for(const obstacle of routingObstacles)if(vector(obstacle.position).distanceTo(previous)<1e-6&&Math.abs(obstacle.radius-oldRadius)<1e-6){
      obstacle.position=marker.position;obstacle.radius=markerRadius;obstacle.clusterMarker=true;
    }
    Object.assign(marker.userData.selection,{kind:"flow-transit",kicker:"TEAM · TRANSFER WALLET",
      valueUsd:sourceValues.get(definition.address)||0,
      description:"A known team-transfer wallet shown as a small marker inside the historical outflow cluster. Its outgoing payments are represented by the outer aggregate. This internal forwarding marker adds no value to that total."});
    marker.userData.selection.metrics.push(["Accounting","Internal forwarding marker · no added volume"]);
    transitTargets.push(marker);
  }
  const envelopeFor=hit=>hit.object.userData.flowRecipientContainer?clusterEnvelope
    :hit.object.parent===view.supplyGroup?envelopes[0]:envelopes[1];
  const clusterCentre={position,radius:0};
  const routeObstacles=(sourceHit,targetHit,grouped=false)=>sourceHit.object.userData.flowRecipientContainer||targetHit?.object.userData.flowRecipientContainer
    ?connectionObstacles.filter(obstacle=>obstacle!==aggregateObstacle&&(!grouped||!obstacle.clusterMarker)):connectionObstacles;
  const paymentRoutes=new Map();
  for(const payment of flow.transactions){
    const id=`${addressKey(payment.from)}:${addressKey(payment.to)}`;
    if(!paymentRoutes.has(id))paymentRoutes.set(id,[]);
    paymentRoutes.get(id).push(payment);
  }
  for(const transactions of paymentRoutes.values()){
    const sourceHit=walletHit(transactions[0].from),target=targetMarkers.get(addressKey(transactions[0].to));
    if(!sourceHit||!target)continue;
    const sourceVisual=cultVisualForHit(sourceHit);
    const grouped=!sourceHit.object.userData.flowRecipientContainer;
    const targetVisual=grouped?clusterCentre:{position:target.position,radius:target.scale.x};
    const sourceSelection=view.selectionForHit(sourceHit),targetSelection=target.userData.selection;
    const valueUsd=transactions.reduce((sum,tx)=>sum+Number(tx.raw)/10**tx.decimals*(unitValues.get(tx.asset)||0),0);
    const sourceEnvelope=envelopeFor(sourceHit);
    extent=Math.max(extent,addFlowConnection(group,{
      view,boundsCenter:center,sourceSphere:sourceVisual,targetSphere:targetVisual,
      targetHull:grouped?aggregateObstacle:targetVisual,
      sourceEnvelope,envelopes:flowEnvelopes,obstacles:routeObstacles(sourceHit,{object:target},grouped),groups,
      selections:[selection],valueUsd,maximumValueUsd,kind:"outflow",
      connectedSelections:[selection,sourceSelection,targetSelection],connectedVisuals:[sourceVisual,targetVisual],
      route:{kicker:"MIGRATION OUTFLOW CONNECTION",title:`${sourceSelection.title} → ${targetSelection.title}`,
        description:"Cumulative realised payments between these wallets. External routes meet at the centre of the combined outflow sphere; the individual recipient remains selectable inside it. Each payment is counted only once in the outer aggregate.",
        valueUsd,metrics:[["From",sourceSelection.title],["Source wallet",sourceSelection.address],
          ["Source sphere",sourceEnvelope.name],["To",targetSelection.title],["Recipient wallet",targetSelection.address],
          ["Payments",transactions.length],["Valuation","Cumulative amounts × current prices"]],
        explorerUrl:`${CONFIG.network.explorer}${sourceSelection.address}`,flowTransactions:transactions}
    }));
  }
  const internalRoutes=new Map();
  for(const transfer of flow.internalTransfers||[]){
    const id=`${addressKey(transfer.from)}:${addressKey(transfer.to)}`;
    if(!internalRoutes.has(id))internalRoutes.set(id,[]);
    internalRoutes.get(id).push(transfer);
  }
  const assetPrices=new Map([["eth",data.market.ethUsd],[addressKey(CONFIG.tokens.cult.address),data.market.cultUsd],
    ...CONFIG.v3.balanceTokens.map(asset=>[addressKey(asset.address),data.market[asset.priceKey]])]);
  for(const transfers of internalRoutes.values()){
    const from=transfers[0].from,to=transfers[0].to,sourceHit=walletHit(from),targetHit=walletHit(to);
    if(!sourceHit||!targetHit)continue;
    const sourceVisual=cultVisualForHit(sourceHit);
    const grouped=Boolean(targetHit.object.userData.flowRecipientContainer)&&!sourceHit.object.userData.flowRecipientContainer;
    const targetVisual=grouped?clusterCentre:cultVisualForHit(targetHit);
    const sourceSelection=view.selectionForHit(sourceHit),targetSelection=view.selectionForHit(targetHit);
    const totals=new Map();
    for(const transfer of transfers){
      if(!totals.has(transfer.asset))totals.set(transfer.asset,{symbol:transfer.symbol,decimals:transfer.decimals,raw:0n});
      totals.get(transfer.asset).raw+=BigInt(transfer.raw);
    }
    const assets=[...totals].map(([id,asset])=>({...asset,id,amount:Number(asset.raw)/10**asset.decimals}));
    const valueUsd=assets.reduce((sum,asset)=>sum+asset.amount*Number(assetPrices.get(asset.id)||0),0);
    const sourceEnvelope=envelopeFor(sourceHit);
    extent=Math.max(extent,addFlowConnection(group,{view,boundsCenter:center,sourceSphere:sourceVisual,targetSphere:targetVisual,
      targetHull:grouped?aggregateObstacle:targetVisual,
      sourceEnvelope,envelopes:flowEnvelopes,
      obstacles:routeObstacles(sourceHit,targetHit,grouped),groups:["outflow","migration","team"],
      kind:"internal-transfer",compact:addressKey(from)===CONFIG.v3.migration
        &&Boolean(walletDefinition(to,CONFIG.v3.wallets)?.migrationRecipient),
      valueUsd,maximumValueUsd:Math.max(maximumValueUsd,valueUsd),
      connectedSelections:[sourceSelection,targetSelection,...(targetHit.object.userData.flowRecipientContainer?[selection]:[])],connectedVisuals:[sourceVisual,targetVisual],
      route:{kicker:"INTERNAL TRANSFER · NOT ADDED TO OUTFLOW",title:`${sourceSelection.title} → ${targetSelection.title}`,
        description:"Observed transfers between the tracked migration/team wallets before external payments or LP funding. These show the preceding wallet steps; the amounts are not added to the cumulative outflow. Different asset steps do not imply a one-to-one allocation of mixed funds.",
        valueUsd,metrics:[["From",sourceSelection.title],["Source wallet",from],["To",targetSelection.title],["Recipient wallet",to],
          ...assets.map(asset=>[asset.symbol,{amount:asset.amount,symbol:asset.symbol}]),
          ["Transfers",transfers.length],["Outflow accounting","Internal · excluded"]],
        explorerUrl:`${CONFIG.network.explorer}${from}`,flowTransactions:transfers}
    }));
  }
  const fundingRoutes=new Map();
  for(const deposit of flow.liquidityDeposits||[]){
    if(!deposit.pools?.includes(CONFIG.v3.pool))continue;
    if(!fundingRoutes.has(deposit.from))fundingRoutes.set(deposit.from,[]);
    fundingRoutes.get(deposit.from).push(deposit);
  }
  for(const [from,records]of fundingRoutes){
    const sourceHit=walletHit(from);
    if(!sourceHit||!poolVisual)continue;
    const sourceVisual=cultVisualForHit(sourceHit),sourceSelection=view.selectionForHit(sourceHit);
    const deposits=new Map();
    for(const record of records)for(const deposit of record.poolFunding||[]){
      if(deposit.pool===CONFIG.v3.pool)deposits.set(`${record.hash}:${deposit.logIndex}:${deposit.asset}`,deposit);
    }
    const totals=new Map();
    for(const deposit of deposits.values()){
      if(!totals.has(deposit.asset))totals.set(deposit.asset,{symbol:deposit.symbol,decimals:deposit.decimals,raw:0n});
      totals.get(deposit.asset).raw+=BigInt(deposit.raw);
    }
    const assets=[...totals].map(([id,asset])=>({...asset,id,amount:Number(asset.raw)/10**asset.decimals}));
    const valueUsd=assets.reduce((sum,asset)=>sum+asset.amount*Number(assetPrices.get(asset.id)||0),0);
    const target=poolExterior||poolVisual;
    extent=Math.max(extent,addFlowConnection(group,{view,boundsCenter:center,sourceSphere:sourceVisual,targetSphere:target,
      sourceEnvelope:sourceHit.object.parent===view.supplyGroup?envelopes[0]:envelopes[1],envelopes,obstacles:connectionObstacles,
      groups:["migration","zkfol-pool","team"],kind:"lp-funding",color:ASH,valueUsd,maximumValueUsd:Math.max(maximumValueUsd,valueUsd),
      connectedSelections:[sourceSelection,poolVisual.mesh.userData.selection],
      connectedVisuals:[sourceVisual,poolVisual,...(poolExterior?[poolExterior]:[])],
      route:{kicker:"LP CREATION / FUNDING",title:`${sourceSelection.title} → zkFOL / WETH pool`,
        description:"A confirmed liquidity-mint transaction for the zkFOL pool. Where canonical receipt data is available, amounts show assets actually transferred into the pool. This retained liquidity is excluded from cumulative external outflows.",
        ...(assets.length?{valueUsd}:{}),metrics:[["From",sourceSelection.title],["Source wallet",from],
          ["To","zkFOL / WETH pool"],["Pool address",CONFIG.v3.pool],
          ...assets.map(asset=>[`${asset.symbol} into pool`,{amount:asset.amount,symbol:asset.symbol}]),
          ...(!assets.length?[["Pool transfer amounts","Unavailable"]]:[]),["Outflow accounting","LP funding · excluded"],
          ["Animation","10 pulse passes · historical funding"]],
        flowTransactions:records,explorerUrl:`${CONFIG.network.explorer}${CONFIG.v3.pool}`}
    }));
  }
  const cultPoolHit=walletHit(CONFIG.protocol.cultWethPair);
  const realizationRoutes=new Map();
  for(const record of flow.poolRealizations||[]){
    if(addressKey(record.pool)!==addressKey(CONFIG.protocol.cultWethPair))continue;
    const recipient=addressKey(record.to);
    if(!realizationRoutes.has(recipient))realizationRoutes.set(recipient,[]);
    realizationRoutes.get(recipient).push(record);
  }
  for(const [recipient,records]of realizationRoutes){
    const targetHit=walletHit(recipient);
    if(!cultPoolHit||!targetHit)continue;
    const tokenVisual=cultVisualForHit(cultPoolHit);
    const sourceVisual=cultLayout.poolExterior||tokenVisual;
    const targetVisual=cultVisualForHit(targetHit);
    const sourceSelection=view.selectionForHit(cultPoolHit),targetSelection=view.selectionForHit(targetHit);
    const totals=new Map(),swaps=new Map();
    for(const record of records){
      if(!totals.has(record.asset))totals.set(record.asset,{symbol:record.symbol,decimals:record.decimals,raw:0n});
      totals.get(record.asset).raw+=BigInt(record.raw);
      swaps.set(record.hash,record);
    }
    const assets=[...totals].map(([id,asset])=>({...asset,id,amount:Number(asset.raw)/10**asset.decimals}));
    const valueUsd=assets.reduce((sum,asset)=>sum+asset.amount*Number(assetPrices.get(asset.id)||0),0);
    const cultIn=[...swaps.values()].reduce((sum,record)=>sum+BigInt(record.cultInRaw),0n);
    const wethOut=[...swaps.values()].reduce((sum,record)=>sum+BigInt(record.poolWethOutRaw),0n);
    extent=Math.max(extent,addFlowConnection(group,{view,boundsCenter:center,
      sourceSphere:sourceVisual,targetSphere:targetVisual,sourceEnvelope:envelopes[0],
      envelopes:flowEnvelopes,obstacles:connectionObstacles,groups:["pool","migration","team","outflow"],
      kind:"cult-realization",valueUsd,maximumValueUsd:Math.max(maximumValueUsd,valueUsd),
      connectedSelections:[sourceSelection,targetSelection],
      connectedVisuals:[tokenVisual,sourceVisual,targetVisual],
      route:{kicker:"CULT POOL · REALISED SALE PROCEEDS",title:`CULT / WETH pool → ${targetSelection.title}`,
        description:"Receipt-confirmed CULT sales released WETH from the CULT pool and delivered these migration-derived monetary proceeds to this wallet. This conversion is shown as provenance; it adds no volume to the cumulative external-outflow bubble. Payments to third parties are counted separately when they leave the tracked wallets.",
        valueUsd,metrics:[["Source","CULT / WETH pool"],["Pool address",CONFIG.protocol.cultWethPair],
          ["Recipient wallet",recipient],["Confirmed sale transactions",swaps.size],
          ["Migration CULT into pool",{amount:Number(cultIn)/1e18,symbol:"CULT"}],
          ["Pool WETH released · gross",{amount:Number(wethOut)/1e18,symbol:"WETH"}],
          ...assets.map(asset=>[`${asset.symbol} received · attributed`,{amount:asset.amount,symbol:asset.symbol}]),
          ["Accounting","Conversion · excluded from external outflow"]],
        flowTransactions:records,explorerUrl:`${CONFIG.network.explorer}${recipient}`}
    }));
  }
  view.groupFocusAnchors.set("outflow",position.clone());
  view.outflowVisual={mesh,radius,position,selection,targets,transitTargets,recipientCluster:{center:position.clone(),radius:clusterRadius}};
  return{extent:extent+.1};
}


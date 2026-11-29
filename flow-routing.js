const TAU = Math.PI * 2;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const add = (a, b) => ({ x:a.x+b.x, y:a.y+b.y, z:a.z+b.z });
const sub = (a, b) => ({ x:a.x-b.x, y:a.y-b.y, z:a.z-b.z });
const mul = (a, s) => ({ x:a.x*s, y:a.y*s, z:a.z*s });
const dot = (a, b) => a.x*b.x+a.y*b.y+a.z*b.z;
const cross = (a, b) => ({ x:a.y*b.z-a.z*b.y, y:a.z*b.x-a.x*b.z, z:a.x*b.y-a.y*b.x });
const length = a => Math.hypot(a.x,a.y,a.z);
const unit = a => mul(a,1/(length(a)||1));
const point = row => row.position || row.center || row;
const distance = (a,b) => length(sub(a,b));

export function flowCirclePoint(route, t) {
  const angle=route.startAngle+(route.endAngle-route.startAngle)*t;
  return add(route.center,add(mul(route.u,route.radius*Math.cos(angle)),mul(route.v,route.radius*Math.sin(angle))));
}

export function flowCircleTangent(route, t) {
  const angle=route.startAngle+(route.endAngle-route.startAngle)*t;
  return add(mul(route.u,-Math.sin(angle)),mul(route.v,Math.cos(angle)));
}

// Exact circle/sphere intersection intervals, clipped to the displayed arc.
export function flowCircleIntersections(route, sphere, padding=0) {
  const d=sub(point(sphere),route.center),r=sphere.radius+padding;
  const x=dot(d,route.u),y=dot(d,route.v),plane=dot(d,route.normal);
  if(Math.abs(plane)>r)return [];
  const radial=Math.hypot(x,y);
  if(plane*plane+(radial-route.radius)**2>r*r)return [];
  if(radial<1e-9)return [[route.startAngle,route.endAngle]];
  const cosine=(dot(d,d)+route.radius**2-r*r)/(2*route.radius*radial);
  if(cosine>1)return [];
  if(cosine<=-1)return [[route.startAngle,route.endAngle]];
  const angle=Math.atan2(y,x),half=Math.acos(clamp(cosine,-1,1)),ranges=[];
  for(let turn=-1;turn<=1;turn++){
    const start=Math.max(route.startAngle,angle-half+turn*TAU);
    const end=Math.min(route.endAngle,angle+half+turn*TAU);
    if(end-start>1e-7)ranges.push([start,end]);
  }
  return ranges;
}

// Keep the logical centre-to-centre circle unchanged. Only its portions
// outside the endpoint hulls are rendered.
export function visibleFlowRanges(route, spheres) {
  const inside=spheres.filter(sphere=>sphere.radius>0).flatMap(sphere=>flowCircleIntersections(route,sphere))
    .sort((a,b)=>a[0]-b[0]);
  const visible=[];let cursor=route.startAngle;
  for(const [start,end] of inside){
    if(start>cursor+1e-7)visible.push([cursor,start]);
    cursor=Math.max(cursor,end);
  }
  if(cursor<route.endAngle-1e-7)visible.push([cursor,route.endAngle]);
  const span=route.endAngle-route.startAngle;
  return visible.map(([start,end])=>[(start-route.startAngle)/span,(end-route.startAngle)/span]);
}

function circleForDirection(source,target,direction) {
  const from=point(source),to=point(target),chord=sub(to,from);
  const perpendicular=sub(chord,mul(direction,dot(chord,direction))),span=length(perpendicular);
  if(span<length(chord)*1e-4)return null;
  const radius=dot(chord,chord)/(2*span),towardCenter=unit(perpendicular);
  const center=add(from,mul(towardCenter,radius)),u=mul(towardCenter,-1),v=direction;
  const relative=sub(to,center);
  let sweep=Math.atan2(dot(relative,v),dot(relative,u));
  if(sweep<=0)sweep+=TAU;
  return {center,radius,u,v,normal:unit(cross(u,v)),startAngle:0,endAngle:sweep,sweep};
}

const sameSphere=(a,b)=>Math.abs(a.radius-b.radius)<1e-5&&distance(point(a),point(b))<1e-5;
function better(a,b) {
  if(!b)return true;
  for(let index=0;index<a.length;index++){
    if(Math.abs(a[index]-b[index])<1e-8)continue;
    return a[index]<b[index];
  }
  return false;
}

export function planFlowCircle({source,target,sourceEnvelope,routingEnvelope=sourceEnvelope,avoidEnvelope=null,
  envelopes=[],obstacles=[],reservedRoutes=[],compact=false,bundleRoute=null,bundleLane=0,bundleKey=null}) {
  const from=point(source),to=point(target),chord=sub(to,from),direct=unit(chord);
  if(length(chord)<1e-8)throw new Error("A flow connection needs distinct centres");
  const radial=unit(sub(from,sourceEnvelope.center)),forward=length(radial)?radial:direct;
  const across=unit(cross(forward,Math.abs(forward.y)<.85?{x:0,y:1,z:0}:{x:1,y:0,z:0}));
  const up=unit(cross(across,forward));
  const side=unit(cross(direct,Math.abs(direct.y)<.85?{x:0,y:1,z:0}:{x:1,y:0,z:0}));
  const vertical=unit(cross(side,direct));
  const others=obstacles.filter(row=>row.radius>0&&!sameSphere(row,source)&&!sameSphere(row,target));
  const routes=[];
  let desiredBundle=null;
  // Nested circular lanes share their actual centres, without spreading the
  // same origin/destination group into unrelated planes.
  if(bundleRoute){
    const oldMiddle=mul(add(bundleRoute.start,bundleRoute.end),.5);
    const oldBow=sub(flowCirclePoint(bundleRoute,.5),oldMiddle);
    const bow=unit(sub(oldBow,mul(direct,dot(oldBow,direct))));
    const baseTurn=bundleRoute.endAngle-bundleRoute.startAngle;
    const derivative=length(chord)/(8*Math.cos(baseTurn/4)**2);
    const lane=Math.ceil(bundleLane/2)*(bundleLane%2?1:-1);
    const step=clamp(.14/Math.max(.1,derivative),.001,.08);
    for(const extra of [0,-.5,.5,-1,1])for(const twist of [0,-.5,.5,-1,1]){
      const turn=clamp(baseTurn+(lane+extra)*step,Math.PI*.81,TAU-.15),theta=turn/2;
      const angle=twist*Math.PI/180;
      const tilted=add(mul(bow,Math.cos(angle)),mul(cross(direct,bow),Math.sin(angle)));
      const route=circleForDirection(source,target,add(mul(direct,Math.cos(theta)),mul(tilted,Math.sin(theta))));
      if(!route)continue;
      if(!desiredBundle)desiredBundle=route;
      routes.push(route);
    }
  }
  const directions=[forward];
  for(const degrees of [20,35,50,65,78])for(let index=0;index<20;index++){
    const angle=degrees*Math.PI/180,phase=index*TAU/20;
    directions.push(unit(add(mul(forward,Math.cos(angle)),
      add(mul(across,Math.sin(angle)*Math.cos(phase)),mul(up,Math.sin(angle)*Math.sin(phase))))));
  }
  for(const degrees of compact?[30,45,60,75,90]:[75,82,88,95,105,115,125,140])for(let index=0;index<48;index++){
    const angle=degrees*Math.PI/180,phase=index*TAU/48;
    directions.push(unit(add(mul(direct,Math.cos(angle)),
      add(mul(side,Math.sin(angle)*Math.cos(phase)),mul(vertical,Math.sin(angle)*Math.sin(phase))))));
  }
  for(let index=0;index<96;index++){
    const y=1-2*(index+.5)/96,ring=Math.sqrt(1-y*y),phase=index*2.399963229728653;
    const guide=add(routingEnvelope.center,mul({x:Math.cos(phase)*ring,y,z:Math.sin(phase)*ring},routingEnvelope.radius*1.2));
    const towardGuide=sub(guide,from),normal=cross(chord,towardGuide),square=dot(normal,normal);
    if(square<1e-8)continue;
    const offset=mul(add(mul(cross(towardGuide,normal),dot(chord,chord)),mul(cross(normal,chord),dot(towardGuide,towardGuide))),1/(2*square));
    let direction=unit(cross(normal,mul(offset,-1)));
    const circle=circleForDirection(source,target,direction);if(!circle)continue;
    const relative=sub(guide,circle.center);
    let angle=Math.atan2(dot(relative,circle.v),dot(relative,circle.u));if(angle<0)angle+=TAU;
    if(angle>circle.sweep)direction=mul(direction,-1);
    directions.push(direction);
  }
  routes.push(...directions.map(direction=>circleForDirection(source,target,direction)).filter(Boolean));
  let best=null,bestScore=null;
  for(const route of routes){
    if(desiredBundle&&best?.bundleDeviation<1e-8&&bestScore.slice(0,3).every(value=>value===0))break;
    const turn=route.endAngle;
    if(turn<(compact?Math.PI/3:sourceEnvelope.name==="Outflow cluster"?Math.PI/4:Math.PI*.8))continue;
    let farthest=0;
    for(let step=0;step<=32;step++)farthest=Math.max(farthest,distance(flowCirclePoint(route,step/32),sourceEnvelope.center));
    if(!compact&&sourceEnvelope.name!=="Outflow cluster"&&farthest<sourceEnvelope.radius+.12)continue;
    let communityCrossings=0,outsideCrossings=0,sourceCrossings=0,exitAngle=0;
    for(const envelope of envelopes){
      const ranges=flowCircleIntersections(route,{position:envelope.center,radius:envelope.radius},.03);
      const containsSource=distance(from,envelope.center)<=envelope.radius+.03;
      const containsTarget=distance(to,envelope.center)<=envelope.radius+.03;
      if(containsSource){
        communityCrossings+=Math.max(0,ranges.length-(containsTarget?2:1));
        if(ranges.length)exitAngle=Math.max(exitAngle,ranges[0][1]);
      }else communityCrossings+=Math.max(0,ranges.length-(containsTarget?1:0));
    }
    // Passing through the two endpoint bodies is intentional. Re-entering an
    // endpoint on the way around, or crossing another wallet, is penalised.
    outsideCrossings+=Math.max(0,flowCircleIntersections(route,source).length-1)
      +Math.max(0,flowCircleIntersections(route,target).length-1);
    if(bestScore&&(communityCrossings>bestScore[0]||communityCrossings===bestScore[0]&&outsideCrossings>bestScore[1]))continue;
    for(const obstacle of others){
      const ranges=flowCircleIntersections(route,obstacle,.015);
      if(!ranges.length)continue;
      if(ranges.some(range=>range[1]>exitAngle+1e-6))outsideCrossings++;else sourceCrossings++;
      if(bestScore&&communityCrossings===bestScore[0]&&(outsideCrossings>bestScore[1]
        ||outsideCrossings===bestScore[1]&&sourceCrossings>bestScore[2]))break;
    }
    const spacingSamples=Array.from({length:9},(_,index)=>flowCirclePoint(route,.2+index*.075));
    const bundleDeviation=desiredBundle?spacingSamples.reduce((sum,p,index)=>sum+distance(p,flowCirclePoint(desiredBundle,.2+index*.075)),0)/9:0;
    let lineOverlap=0;
    for(const previous of reservedRoutes){
      if(bundleKey&&previous.bundleKey===bundleKey)continue;
      for(const sample of spacingSamples)lineOverlap+=Math.max(0,.22-Math.min(...previous.spacingSamples.map(p=>distance(sample,p))));
    }
    let rearward=0;
    if(avoidEnvelope){
      const outward=unit(sub(routingEnvelope.center,avoidEnvelope.center));
      const baseline=Math.min(dot(sub(from,routingEnvelope.center),outward),dot(sub(to,routingEnvelope.center),outward));
      for(let step=0;step<=24;step++)rearward=Math.max(rearward,baseline-dot(sub(flowCirclePoint(route,step/24),routingEnvelope.center),outward));
    }
    const routeLength=turn*route.radius,exitLength=exitAngle*route.radius;
    const roundness=Math.abs(turn-(compact?Math.PI*2/3:Math.PI))*sourceEnvelope.radius;
    const alignment=1-dot(flowCircleTangent(route,0),forward);
    const shape=compact?routeLength+roundness*.2:exitLength*.7+routeLength*.15
      +distance(route.center,routingEnvelope.center)*.3+rearward+roundness*.9+alignment*sourceEnvelope.radius*.3;
    const score=[communityCrossings,outsideCrossings,sourceCrossings,bundleDeviation,lineOverlap,shape];
    if(better(score,bestScore)){
      best={...route,sourceCrossings,outsideCrossings,communityCrossings,exitAngle,sourceEnvelope,compact,
        spacingSamples,bundleKey,bundleDeviation,lineOverlap,anchorStyle:"centres",initialDirection:flowCircleTangent(route,0)};
      bestScore=score;
    }
  }
  if(!best)throw new Error("Unable to construct a circular flow connection");
  best.start=flowCirclePoint(best,0);best.end=flowCirclePoint(best,1);
  return best;
}

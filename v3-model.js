import { tightenSphereEnclosure } from "./supply-packing.js?v=20261129-space-provenance";

// Integer token accounting. Reference assets never enter either token ledger.
export const addressKey = (value) => String(value || "").trim().toLowerCase();

// Keep the community contact on the remaining migration-linked CULT. Empty
// balances never become substitute token bubbles or change wallet ownership.
export function selectMigrationBridge(cultItems, zkfolItems, config) {
  const recipient = config.wallets.find(wallet => wallet.migrationRecipient)?.address;
  const addresses = [config.migration, recipient].filter(Boolean).map(addressKey);
  const positive = row => {
    if (!row || !(row.radius > 0)) return false;
    if (row.amountRaw != null) return BigInt(row.amountRaw) > 0n;
    return Number(row.amount ?? row.radius) > 0;
  };
  const find = (items, address) => items.find(row => addressKey(row.address) === address && positive(row));
  const cult = addresses.map(address => find(cultItems, address)).find(Boolean);
  if (!cult) return null;
  const zkfol = find(zkfolItems, addressKey(cult.address))
    || addresses.map(address => find(zkfolItems, address)).find(Boolean);
  return zkfol ? { cult, zkfol, recipientAnchor: addressKey(cult.address) === addressKey(recipient) } : null;
}

// An external monetary balance may touch its remaining native token half,
// while staying out of CULT and out of the conserved zkFOL token ledger.
export function dockReferenceToHolder(holder, radius, nativeEnvelope, cultEnvelope, obstacles = []) {
  if (!holder || !(radius > 0)) return null;
  const center = holder.position;
  const delta = { x:center.x-nativeEnvelope.center.x, y:center.y-nativeEnvelope.center.y, z:center.z-nativeEnvelope.center.z };
  const length = Math.hypot(delta.x,delta.y,delta.z);
  const directions = [length>1e-12 ? { x:delta.x/length, y:delta.y/length, z:delta.z/length } : {x:1,y:0,z:0}];
  for (let index=0;index<2048;index++) {
    const y=1-2*(index+.5)/2048, radial=Math.sqrt(1-y*y);
    directions.push({x:Math.cos(index*2.399963229728653)*radial,y,z:Math.sin(index*2.399963229728653)*radial});
  }
  const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
  const candidates = directions.map(direction=>({x:center.x+direction.x*(holder.radius+radius),
    y:center.y+direction.y*(holder.radius+radius),z:center.z+direction.z*(holder.radius+radius)}))
    .filter(position=>distance(position,cultEnvelope.center)>=radius+cultEnvelope.radius+1e-7
      && obstacles.every(obstacle=>distance(position,obstacle.position)>=radius+obstacle.radius-1e-7));
  candidates.sort((a,b)=>distance(b,nativeEnvelope.center)-distance(a,nativeEnvelope.center));
  return candidates[0]||null;
}

// CULT-side migration links are annotations, not members of the zkFOL hull.
// Use atom ids so the zkFOL half of the same wallet remains included.
export function zkfolEnvelopeItems(nativeItems, sharedItems = [], cultLinks = []) {
  const excluded = new Set(cultLinks.map(item => item.id));
  return [...new Map([...nativeItems, ...sharedItems]
    .filter(item => !excluded.has(item.id)).map(item => [item.id,item])).values()];
}

// Plan shared wallets on the native zkFOL boundary, inside CULT as well.
// Prefer the exact circle where both inset boundaries meet. If that circle
// is obstructed, use another point on zkFOL's boundary within CULT.
export function placeSharedOnBoundary(items, { cult, zkfol, isClear, samples = 512 }) {
  const delta = { x:zkfol.center.x-cult.center.x, y:zkfol.center.y-cult.center.y, z:zkfol.center.z-cult.center.z };
  const distance = Math.hypot(delta.x,delta.y,delta.z);
  const axis = distance>1e-12 ? {x:delta.x/distance,y:delta.y/distance,z:delta.z/distance} : {x:1,y:0,z:0};
  const cross = (a,b)=>({x:a.y*b.z-a.z*b.y,y:a.z*b.x-a.x*b.z,z:a.x*b.y-a.y*b.x});
  const unit = p=>{const n=Math.hypot(p.x,p.y,p.z)||1;return{x:p.x/n,y:p.y/n,z:p.z/n};};
  const u=unit(cross(axis,Math.abs(axis.y)<.9?{x:0,y:1,z:0}:{x:1,y:0,z:0}));
  const v=cross(axis,u);
  const sq=(a,b)=>(a.x-b.x)**2+(a.y-b.y)**2+(a.z-b.z)**2;
  const planned=[];
  const rows=[...items].sort((a,b)=>b.radius-a.radius||String(a.id).localeCompare(String(b.id)));
  for(const item of rows){
    const a=cult.radius-item.radius, b=zkfol.radius-item.radius;
    if(a<0||b<0||distance>a+b+1e-7)return null;
    const candidates=[];
    if(distance>1e-12 && distance>=Math.abs(a-b)-1e-7){
      const along=(a*a-b*b+distance*distance)/(2*distance);
      const circle=Math.sqrt(Math.max(0,a*a-along*along));
      const centre={x:cult.center.x+axis.x*along,y:cult.center.y+axis.y*along,z:cult.center.z+axis.z*along};
      for(let i=0;i<samples;i++){
        const angle=i*2*Math.PI/samples;
        candidates.push({x:centre.x+circle*(u.x*Math.cos(angle)+v.x*Math.sin(angle)),
          y:centre.y+circle*(u.y*Math.cos(angle)+v.y*Math.sin(angle)),
          z:centre.z+circle*(u.z*Math.cos(angle)+v.z*Math.sin(angle))});
      }
    }
    for(let i=0;i<samples;i++){
      const y=1-2*(i+.5)/samples, radial=Math.sqrt(1-y*y);
      const p={x:zkfol.center.x+b*Math.cos(i*2.399963229728653)*radial,
        y:zkfol.center.y+b*y,z:zkfol.center.z+b*Math.sin(i*2.399963229728653)*radial};
      if(sq(p,cult.center)<=(a+1e-7)**2)candidates.push(p);
    }
    const boundaryGap=p=>Math.max(0,a-Math.sqrt(sq(p,cult.center)));
    candidates.sort((p,q)=>boundaryGap(p)-boundaryGap(q)||sq(p,item.position)-sq(q,item.position));
    const position=candidates.find(p=>isClear(p,item.radius,item)
      && planned.every(other=>sq(p,other.position)>=(item.radius+other.radius-1e-7)**2));
    if(!position)return null;
    planned.push({...item,position});
  }
  return planned;
}

// Keep an LP reserve tangent to its token half, with visible free space from
// the other LP's ETH reserve. All positions share the supply-group frame.
export function poolReservePlacement({ center, token, reserveRadius, otherReserve = null }) {
  let direction = { x: token.position.x-center.x, y: token.position.y-center.y, z: token.position.z-center.z };
  let length = Math.hypot(direction.x,direction.y,direction.z);
  if (length < 1e-12 && otherReserve) {
    direction = { x: token.position.x-otherReserve.position.x,
      y: token.position.y-otherReserve.position.y, z: token.position.z-otherReserve.position.z };
    length = Math.hypot(direction.x,direction.y,direction.z);
  }
  direction = length > 1e-12
    ? { x:direction.x/length, y:direction.y/length, z:direction.z/length }
    : { x:1, y:0, z:0 };
  const offset = token.radius + reserveRadius;
  const position = { x:token.position.x+direction.x*offset,
    y:token.position.y+direction.y*offset, z:token.position.z+direction.z*offset };
  const minimumGap = otherReserve ? Math.max(.18, (reserveRadius+otherReserve.radius)*.12) : 0;
  const surfaceGap = otherReserve ? Math.hypot(position.x-otherReserve.position.x,
    position.y-otherReserve.position.y, position.z-otherReserve.position.z)-reserveRadius-otherReserve.radius : null;
  return { position, radius:reserveRadius, minimumGap, surfaceGap,
    clear: !otherReserve || surfaceGap >= minimumGap-1e-7 };
}

// Match the packer's geometric ordering. Raw balances that differ by one wei
// can round to the same display radius; the id then decides which goes first.
export function selectSurfaceAnchor(items) {
  let anchor = null;
  for (const item of items) {
    if (!anchor || item.radius > anchor.radius
      || (item.radius === anchor.radius && String(item.id) < String(anchor.id))) anchor = item;
  }
  return anchor;
}

export function walletDefinition(address, definitions = []) {
  return definitions.find((row) => addressKey(row.address) === addressKey(address)) || null;
}

export function excludesCultTestBalance(address, config) {
  return walletDefinition(address, config.wallets)?.excludeCultTestBalance === true;
}

// Keep the on-chain ledger intact, but omit explicitly excluded test CULT
// from physical wallet volume. Do not turn it into another wallet or reserve.
export function cultDisplayProjection(model, config) {
  let excludedCultRaw = 0n;
  const atoms = model.atoms.flatMap((atom) => {
    if (atom.role !== "holder" || !excludesCultTestBalance(atom.address, config)) return [atom];
    const cultRaw = BigInt(atom.cultRaw || "0");
    if (cultRaw === 0n) return [atom];
    excludedCultRaw += cultRaw;
    const amountRaw = BigInt(atom.amountRaw) - cultRaw;
    if (amountRaw === 0n) return [];
    return [{ ...atom, cultRaw: "0", cult: 0, amountRaw: String(amountRaw),
      amount: Number(amountRaw) / 1e18, category: "dcult" }];
  });
  const displayedRaw = atoms.reduce((sum, atom) => sum + BigInt(atom.amountRaw), 0n);
  if (displayedRaw + excludedCultRaw !== BigInt(model.totalRaw)) {
    throw new Error("CULT display and excluded test balance do not match the ledger");
  }
  return { atoms, displayedRaw: String(displayedRaw), excludedCultRaw: String(excludedCultRaw) };
}

export function buildZkfolSupply(data, config) {
  const token = data.token;
  const totalRaw = BigInt(token.totalSupplyRaw || "0");
  const decimals = Number(token.decimals ?? 18);
  const definitions = config.wallets || [];
  const burns = new Set(config.burns.map(addressKey));
  const balances = new Map();
  for (const row of data.holders || []) {
    const key = addressKey(row.address);
    const raw = BigInt(row.balanceRaw || "0");
    if (!key || raw <= 0n) continue;
    const previous = balances.get(key);
    if (!previous || (row.verified && !previous.verified)
      || (Boolean(row.verified) === Boolean(previous.verified) && raw > previous.raw)) {
      balances.set(key, { ...row, key, raw });
    }
  }
  const rows = [...balances.values()].sort((a, b) => a.key.localeCompare(b.key));
  const sum = rows.reduce((acc, row) => acc + row.raw, 0n);
  const allocations = new Map(rows.map((row) => [row.key, row.raw]));
  if (sum > totalRaw) {
    let remaining = totalRaw;
    // Preserve direct chain checks before reducing stale indexed amounts.
    for (const verified of [true, false]) {
      const bucket = rows.filter((row) => Boolean(row.verified) === verified);
      const bucketTotal = bucket.reduce((acc, row) => acc + row.raw, 0n);
      const target = bucketTotal < remaining ? bucketTotal : remaining;
      const shares = bucket.map((row) => ({
        row,
        raw: bucketTotal > 0n ? row.raw * target / bucketTotal : 0n,
        remainder: bucketTotal > 0n ? row.raw * target % bucketTotal : 0n
      }));
      let assigned = shares.reduce((acc, share) => acc + share.raw, 0n);
      shares.sort((a, b) => a.remainder === b.remainder
        ? a.row.key.localeCompare(b.row.key) : a.remainder > b.remainder ? -1 : 1);
      for (let i = 0; assigned < target; i += 1, assigned += 1n) shares[i].raw += 1n;
      shares.forEach((share) => allocations.set(share.row.key, share.raw));
      remaining -= target;
    }
  }
  const atoms = rows.map((row) => {
    const definition = walletDefinition(row.address, definitions);
    const raw = allocations.get(row.key);
    return {
      id: `zkfol:${row.key}`,
      address: row.address,
      label: definition?.label || row.label || `${row.address.slice(0, 6)}…${row.address.slice(-4)}`,
      amountRaw: String(raw),
      amount: Number(raw) / 10 ** decimals,
      sourceRaw: String(row.raw),
      verified: Boolean(row.verified),
      role: burns.has(row.key) ? "burn" : row.key === addressKey(config.pool) ? "pool"
        : definition?.migration ? "migration" : "holder",
      roles: definition?.roles || [],
      // A token holder belongs inside its supply. Wallet roles only annotate
      // it; external references are reserved for assets without a native atom.
      dock: false
    };
  }).filter((row) => BigInt(row.amountRaw) > 0n);
  const representedRaw = atoms.reduce((acc, row) => acc + BigInt(row.amountRaw), 0n);
  if (representedRaw < totalRaw) atoms.push({
    id: "zkfol:unindexed", address: null, label: "Unindexed zkFOL supply", role: "reserve",
    amountRaw: String(totalRaw - representedRaw),
    amount: Number(totalRaw - representedRaw) / 10 ** decimals,
    verified: false, roles: [], dock: false
  });
  atoms.sort((a, b) => BigInt(a.amountRaw) === BigInt(b.amountRaw)
    ? a.id.localeCompare(b.id) : BigInt(a.amountRaw) > BigInt(b.amountRaw) ? -1 : 1);
  const conservedRaw = atoms.reduce((acc, row) => acc + BigInt(row.amountRaw), 0n);
  if (conservedRaw !== totalRaw) throw new Error("zkFOL supply is not conserved");
  return {
    atoms, totalRaw: String(totalRaw), total: Number(totalRaw) / 10 ** decimals,
    burned: atoms.filter((row) => row.role === "burn").reduce((sum, row) => sum + row.amount, 0),
    reserveRaw: String(totalRaw - representedRaw), conserved: true
  };
}

export function bothTokenBalances(address, data) {
  const key = addressKey(address);
  const cult = (data.wallets || []).find((row) => addressKey(row.address) === key)
    || (data.specials || []).find((row) => addressKey(row.address) === key);
  const zkfol = (data.zkfol?.holders || []).find((row) => addressKey(row.address) === key);
  return { cult: Number(cult?.cult || 0), dcult: Number(cult?.dcult || 0), zkfol: Number(zkfol?.amount || 0) };
}

// A rigid transform aligns the finished second packing with the first. No
// packed wallet is relocated and the migration balls remain exactly tangent.
export function bridgePlacement({ cultCenter, cultAnchor, zkCenter, zkAnchor, cultRadius, zkRadius }) {
  const direction = {
    x: cultAnchor.x - cultCenter.x,
    y: cultAnchor.y - cultCenter.y,
    z: cultAnchor.z - cultCenter.z
  };
  const length = Math.hypot(direction.x, direction.y, direction.z);
  if (length > 1e-9) {
    direction.x /= length; direction.y /= length; direction.z /= length;
  } else {
    direction.x = 1; direction.y = 0; direction.z = 0;
  }
  const target = {
    x: cultAnchor.x + direction.x * (cultRadius + zkRadius),
    y: cultAnchor.y + direction.y * (cultRadius + zkRadius),
    z: cultAnchor.z + direction.z * (cultRadius + zkRadius)
  };
  return { direction, target, zkCenter, zkAnchor };
}

// Only explicitly shared CULT holders may approach the second community.
// Keep their native radius and stay inside CULT without moving any neighbour.
export function approachSharedHolder(item, items, { center, radius, target, obstacles = [] }) {
  const distance2 = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
  const unit = (p) => { const n = Math.hypot(p.x, p.y, p.z) || 1; return { x: p.x / n, y: p.y / n, z: p.z / n }; };
  const toward = (a, b) => unit({ x: b.x - a.x, y: b.y - a.y, z: b.z - a.z });
  const offset = (p, d, r) => ({ x: p.x + d.x * r, y: p.y + d.y * r, z: p.z + d.z * r });
  const neighbours = items.filter((other) => other.id !== item.id);
  const sameRegion = neighbours.filter((other) => other.clusterKey === item.clusterKey
    || (item.sharedZkfol > 0 && other.clusterKey === "migration-cult"))
    .sort((a, b) => distance2(a.position, target.position) - distance2(b.position, target.position)).slice(0, 64);
  const directions = [];
  for (let index = 0; index < 32; index += 1) {
    const y = 1 - 2 * (index + 0.5) / 32;
    const radial = Math.sqrt(1 - y * y);
    directions.push({ x: Math.cos(index * 2.399963229728653) * radial, y, z: Math.sin(index * 2.399963229728653) * radial });
  }
  const candidates = [toward(target.position, center), ...directions]
    .map((direction) => offset(target.position, direction, target.radius + item.radius));
  if(item.sharedZkfol>0){
    const forward=toward(center,target.position);
    for(let index=0;index<1024;index++){
      const y=1-2*(index+.5)/1024;const radial=Math.sqrt(1-y*y);
      const direction={x:Math.cos(index*2.399963229728653)*radial,y,z:Math.sin(index*2.399963229728653)*radial};
      if(direction.x*forward.x+direction.y*forward.y+direction.z*forward.z<.45)continue;
      candidates.push(offset(center,direction,radius-item.radius));
    }
  }
  for (const anchor of sameRegion) {
    for (const direction of [toward(anchor.position, target.position), ...directions]) {
      candidates.push(offset(anchor.position, direction, anchor.radius + item.radius));
    }
  }
  const before = distance2(item.position, target.position);
  const boundaryRank=position=>Math.floor(Math.max(0,radius-item.radius-Math.sqrt(distance2(position,center)))/Math.max(.04,item.radius*.08));
  candidates.sort((a, b) => (item.sharedZkfol>0?boundaryRank(a)-boundaryRank(b):0)
    ||distance2(a, target.position) - distance2(b, target.position));
  const blockers = [...neighbours, ...obstacles];
  const fits = (position) => radius >= item.radius && distance2(position, center) <= (radius - item.radius + 1e-7) ** 2
    && blockers.every((other) => distance2(position, other.position) >= (item.radius + other.radius - 1e-7) ** 2);
  const result = candidates.find((position) => (distance2(position, target.position) < before - 1e-8
    || (item.sharedZkfol>0 && boundaryRank(position)<boundaryRank(item.position)
      && Math.sqrt(distance2(position,target.position))<Math.sqrt(before)+item.radius*.8)) && fits(position));
  return result || { ...item.position };
}

export function dockMigrationPair(items, migrationId, recipientId, center, radius) {
  const migration = items.find(row=>row.id===migrationId);
  const recipient = items.find(row=>row.id===recipientId);
  if (!migration || !recipient || radius<migration.radius+recipient.radius) return null;
  const blockers = items.filter(row=>row!==migration&&row!==recipient).sort((a,b)=>b.radius-a.radius);
  const clear = (p,r) => blockers.every(row=>Math.hypot(p.x-row.position.x,p.y-row.position.y,p.z-row.position.z)>=r+row.radius-1e-7);
  const norm = p=>{const d=Math.hypot(p.x,p.y,p.z)||1;return{x:p.x/d,y:p.y/d,z:p.z/d};};
  const cross = (a,b)=>({x:a.y*b.z-a.z*b.y,y:a.z*b.x-a.x*b.z,z:a.x*b.y-a.y*b.x});
  const directions=[norm({x:migration.position.x-center.x,y:migration.position.y-center.y,z:migration.position.z-center.z})];
  for(let i=0;i<2048;i++){const y=1-2*(i+.5)/2048;const d=Math.sqrt(1-y*y);directions.push({x:Math.cos(i*2.399963229728653)*d,y,z:Math.sin(i*2.399963229728653)*d});}
  const d=radius-migration.radius, shell=radius-recipient.radius, contact=migration.radius+recipient.radius;
  if(d<1e-10)return null;
  const axial=(shell*shell-contact*contact+d*d)/(2*d);
  const ring=Math.sqrt(Math.max(0,shell*shell-axial*axial));
  for(const direction of directions){
    const m={x:center.x+direction.x*d,y:center.y+direction.y*d,z:center.z+direction.z*d};
    if(!clear(m,migration.radius))continue;
    const u=norm(cross(direction,Math.abs(direction.y)<.9?{x:0,y:1,z:0}:{x:1,y:0,z:0}));const v=cross(direction,u);
    for(let i=0;i<512;i++){const a=i*Math.PI*2/512;const r={x:center.x+direction.x*axial+ring*(u.x*Math.cos(a)+v.x*Math.sin(a)),y:center.y+direction.y*axial+ring*(u.y*Math.cos(a)+v.y*Math.sin(a)),z:center.z+direction.z*axial+ring*(u.z*Math.cos(a)+v.z*Math.sin(a))};
      if(clear(r,recipient.radius))return{migration:m,recipient:r};
    }
  }
  return null;
}

// Fit actual native token spheres, never a previous empty envelope or CULT
// counterparts. Several deterministic orders avoid depending on input order.
export function fitNativeEnvelope(spheres, preferredCenter = null, { fast = false } = {}) {
  if (!spheres.length) return { center: { x: 0, y: 0, z: 0 }, radius: 0 };
  const rows = [...spheres].sort((a, b) => b.radius - a.radius || String(a.id || "").localeCompare(String(b.id || "")));
  const expand = (order) => {
    const result = { center: { ...order[0].position }, radius: order[0].radius };
    for (const holder of order.slice(1)) {
      const delta = { x: holder.position.x - result.center.x, y: holder.position.y - result.center.y, z: holder.position.z - result.center.z };
      const distance = Math.hypot(delta.x, delta.y, delta.z);
      if (distance + holder.radius <= result.radius) continue;
      if (distance + result.radius <= holder.radius) {
        result.center = { ...holder.position };
        result.radius = holder.radius;
        continue;
      }
      const expanded = (result.radius + distance + holder.radius) / 2;
      const shift = distance > 1e-12 ? (expanded - result.radius) / distance : 0;
      result.center.x += delta.x * shift;
      result.center.y += delta.y * shift;
      result.center.z += delta.z * shift;
      result.radius = expanded;
    }
    return result;
  };
  const orders = [rows, [...rows].reverse(),
    [...rows].sort((a, b) => a.position.x - b.position.x),
    [...rows].sort((a, b) => a.position.y - b.position.y),
    [...rows].sort((a, b) => a.position.z - b.position.z)];
  const radiusAt = (center) => rows.reduce((radius, row) => Math.max(radius,
    Math.hypot(row.position.x-center.x,row.position.y-center.y,row.position.z-center.z)+row.radius),0);
  const candidates = orders.map(expand);
  if (preferredCenter) candidates.push({center:{x:preferredCenter.x,y:preferredCenter.y,z:preferredCenter.z},radius:radiusAt(preferredCenter)});
  let best = candidates.sort((a,b)=>a.radius-b.radius)[0];
  if (fast) return best;
  // The final hull contracts with the exact function used by CULT packing,
  // including its candidate centres, farthest-surface descent and tolerances.
  const tightened = tightenSphereEnclosure(rows, best);
  return { center: tightened.center, radius: tightened.radius };
}

export function dockOutsideCommunity({ center, shellRadius, radius, awayFrom, obstacles = [] }) {
  const norm = (p) => {
    const length = Math.hypot(p.x, p.y, p.z) || 1;
    return { x: p.x / length, y: p.y / length, z: p.z / length };
  };
  const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
  const delta = { x: center.x - awayFrom.x, y: center.y - awayFrom.y, z: center.z - awayFrom.z };
  const outward = Math.hypot(delta.x, delta.y, delta.z) > 1e-9 ? norm(delta) : { x: 1, y: 0, z: 0 };
  const across = norm(cross(outward, Math.abs(outward.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: 1 }));
  const up = cross(across, outward);
  const positionAt = (direction, distance) => ({ x: center.x + direction.x * distance, y: center.y + direction.y * distance, z: center.z + direction.z * distance });
  const fits = (point) => obstacles.every((obstacle) => Math.hypot(
    point.x - obstacle.position.x, point.y - obstacle.position.y, point.z - obstacle.position.z
  ) >= radius + obstacle.radius + 0.025);
  // Search tangent positions on the hemisphere pointing away from CULT.
  // Larger wallets are planned first, so the dominant one gets the clear
  // outward tangent instead of an arbitrary camera/world-axis placement.
  const directions = [outward];
  for (let index = 1; index <= 256; index += 1) {
    const axial = 1 - index / 256 * 0.95;
    const radial = Math.sqrt(1 - axial * axial);
    const angle = index * 2.399963229728653;
    directions.push({
      x: outward.x * axial + radial * (across.x * Math.cos(angle) + up.x * Math.sin(angle)),
      y: outward.y * axial + radial * (across.y * Math.cos(angle) + up.y * Math.sin(angle)),
      z: outward.z * axial + radial * (across.z * Math.cos(angle) + up.z * Math.sin(angle))
    });
  }
  for (let step = 0; step <= 24; step += 1) {
    const gap = step * Math.max(0.04, shellRadius * 0.04);
    for (const direction of directions) {
      const position = positionAt(direction, shellRadius + radius + gap);
      if (fits(position)) return { position, gap };
    }
  }
  const distance = obstacles.reduce((largest, obstacle) => Math.max(largest,
    Math.hypot(obstacle.position.x - center.x, obstacle.position.y - center.y, obstacle.position.z - center.z)
      + obstacle.radius + radius + 0.05), shellRadius + radius);
  return { position: positionAt(outward, distance), gap: distance - shellRadius - radius };
}

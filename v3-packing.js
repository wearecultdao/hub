import { packSpheres, validateSpherePacking } from "./supply-packing.js?v=20261129-space-provenance";

// Use the same compact-sizing policy as CULT: retry landmark placement at
// one fixed radius, never multiply the shell to force an otherwise empty gap.
// The scene fits native/shared holders and docks the pool on the final hull.
export function packZkfolWallets(items, { seed = "zkfol", minimumRadius = 0 } = {}) {
  const options = { seed, gap: 0, verify: true, categoryClustering: false,
    candidateBudget: 96, interiorSamples: 20, recenter: true };
  const probe = packSpheres(items.map((item) => ({ ...item, requiredShellContact: false,
    requiredContactIds: [], surfacePriority: 0 })), options);
  if (!items.length) return probe;
  const firstRadius = probe.items[0].radius;
  const firstId = probe.items[0].id;
  // Place the dominant native balances on the sizing boundary together.
  // Leaving the second-largest balance in the centre can block the pool's
  // boundary slot; moving the pool afterwards then inflates an empty hull.
  const constrainedItems = items.map((item) => {
    const boundary=item.requiredShellContact||item.radius>=firstRadius*.5;
    return{...item,requiredShellContact:boundary,
      requiredContactIds:item.requiredContactIds?.length?item.requiredContactIds
        :boundary&&item.id!==firstId?[firstId]:[]};
  });
  const failures = [];
  const radius = Math.max(probe.radius, firstRadius, minimumRadius);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const packing = packSpheres(constrainedItems, { ...options, seed: `${seed}:boundary:${attempt}`,
        _fixedEnclosure: { center: { x: 0, y: 0, z: 0 }, radius },
        _initialPosition: { x: radius - firstRadius, y: 0, z: 0 } });
      const missingContact = packing.items.find((item) => item.requiredShellContact
        && Math.abs(Math.hypot(item.position.x - packing.center.x, item.position.y - packing.center.y,
          item.position.z - packing.center.z) + item.radius - packing.radius) > 1e-6);
      const verification = validateSpherePacking(packing, { tolerance: 1e-7 });
      if (missingContact || !verification.valid || packing.items.length !== items.length) {
        throw new Error(missingContact ? `Missing boundary contact: ${missingContact.id}` : "Invalid zkFOL packing");
      }
      packing.stats.zkfolBoundaryExpansion = 1;
      packing.stats.zkfolSizingRadius = radius;
      packing.stats.zkfolBoundaryReplay = true;
      return packing;
    } catch (error) { failures.push(error.message); }
  }
  const verification = validateSpherePacking(probe, { tolerance: 1e-7 });
  if (!verification.valid || probe.items.length !== items.length) throw new Error("Invalid compact zkFOL packing");
  Object.assign(probe.stats, { zkfolBoundaryExpansion: 1, zkfolSizingRadius: radius,
    zkfolBoundaryReplay: false, zkfolBoundaryRelaxed: true, zkfolBoundaryFailures: failures });
  return probe;
}

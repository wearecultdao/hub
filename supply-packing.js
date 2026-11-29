/*
 * Deterministic, dependency-free sphere packing for the complete CULT supply.
 *
 * This is deliberately a bounded heuristic rather than an exact optimiser (the
 * latter is not practical for 20k+ differently sized spheres in a browser):
 * larger spheres are placed first, exact three-/two-/one-contact candidates are
 * preferred, and low-discrepancy probes look for otherwise missed inner gaps.
 * The enclosing sphere is only expanded after every generated inner candidate
 * has been rejected. A bounded deterministic pass removes avoidable enclosure
 * slack without moving wallets. Optional `surfacePriority` items then claim
 * outer slots in that tightened fixed-radius sphere; displaced ordinary
 * spheres are repacked without changing it. Hard shell geometry keeps its own
 * centre; an optional inward-landmark interface can separately guide only the
 * soft fill preferences. A multi-level spatial hash keeps checks local.
 */

const TAU = Math.PI * 2;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const UINT32_RANGE = 0x100000000;

const DEFAULTS = Object.freeze({
  seed: 0x6c756c74,
  gap: 0,
  candidateBudget: 112,
  anchorCount: 10,
  anchorDirections: 3,
  edgeCount: 9,
  edgeSamples: 3,
  triangleCount: 9,
  interiorSamples: 20,
  frontierSize: 128,
  collisionTolerance: 1e-10,
  preferLargeContacts: true,
  largeContactMinRadiusRatio: 0.3,
  enclosureTightening: true,
  enclosureTighteningIterations: 64,
  surfacePriorityEnabled: true,
  surfacePrepack: true,
  surfaceCandidateBudget: 144,
  surfaceBand: null,
  surfaceBandRatio: 0.015,
  surfaceMaxDisplacements: 256,
  surfaceDisplacementAttempts: 6,
  surfaceRepackSamples: 300,
  surfaceTendrilMaxItems: 36,
  categoryClustering: false,
  categoryCandidateBudget: 80,
  categoryAnchorCount: 14,
  categoryAnchorDirections: 5,
  categoryFallbackChecks: 320,
  categoryContactGap: 0,
  categoryInterClusterGap: 0,
  categoryLocalityNeighbors: 6,
  categoryRepairMaxComponents: 32,
  categoryRepairDonorCount: 16,
  categoryRepairAnchorCount: 48,
  categoryRepairSamples: 20,
  radialSizeBias: false,
  radialSizeBiasMinRatio: 0.08,
  gravityCenter: "enclosure",
  categoryHemispherePreferences: null,
  hemispherePreferenceBandRatio: 1,
  recenter: false,
  verify: false
});

function finiteNumber(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new TypeError(`${label} must be a finite number`);
  return number;
}

function hashString(value) {
  const text = String(value);
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function mix32(value) {
  let mixed = value >>> 0;
  mixed ^= mixed >>> 16;
  mixed = Math.imul(mixed, 0x7feb352d);
  mixed ^= mixed >>> 15;
  mixed = Math.imul(mixed, 0x846ca68b);
  mixed ^= mixed >>> 16;
  return mixed >>> 0;
}

function normalizedSeed(seed) {
  if (typeof seed === "number" && Number.isFinite(seed)) return seed >>> 0;
  return hashString(seed);
}

function sourceClusterKey(item) {
  const value = item?.row?.clusterKey ?? item?.clusterKey ?? item?.category;
  if (value == null || value === "") return null;
  return String(value);
}

function normalizedHemispherePreference(value, label) {
  const preference = finiteNumber(value, label);
  if (preference !== -1 && preference !== 0 && preference !== 1) {
    throw new RangeError(`${label} must be -1, 0, or 1`);
  }
  return preference;
}

function normalizedCategoryHemispherePreferences(value) {
  const preferences = new Map();
  if (value == null) return preferences;
  const entries = value instanceof Map
    ? [...value.entries()]
    : typeof value === "object" && !Array.isArray(value)
      ? Object.entries(value)
      : null;
  if (!entries) {
    throw new TypeError("categoryHemispherePreferences must be an object or Map");
  }
  for (const [keyValue, preferenceValue] of entries) {
    const key = String(keyValue);
    if (!key) throw new TypeError("categoryHemispherePreferences keys must not be empty");
    preferences.set(
      key,
      normalizedHemispherePreference(
        preferenceValue,
        `categoryHemispherePreferences.${key}`
      )
    );
  }
  return preferences;
}

function rowHemispherePreference(row, settings) {
  if (row.hemispherePreference != null) return row.hemispherePreference;
  if (row.clusterKey == null) return null;
  return settings.categoryHemispherePreferences.has(row.clusterKey)
    ? settings.categoryHemispherePreferences.get(row.clusterKey)
    : null;
}

function isHemisphereAxisLandmark(row, settings) {
  return row.idKey === settings._hemisphereAnchorId
    || row.idKey === settings._hemisphereOppositeId;
}

function add(a, b) {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function subtract(a, b) {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function scaled(vector, amount) {
  return { x: vector.x * amount, y: vector.y * amount, z: vector.z * amount };
}

function addScaled(point, vector, amount) {
  return {
    x: point.x + vector.x * amount,
    y: point.y + vector.y * amount,
    z: point.z + vector.z * amount
  };
}

function dot(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x
  };
}

function lengthSquared(vector) {
  return dot(vector, vector);
}

function distanceSquared(a, b) {
  const x = a.x - b.x;
  const y = a.y - b.y;
  const z = a.z - b.z;
  return x * x + y * y + z * z;
}

function distance(a, b) {
  return Math.sqrt(distanceSquared(a, b));
}

function normalized(vector) {
  const vectorLength = Math.sqrt(lengthSquared(vector));
  if (!(vectorLength > 1e-15)) return null;
  return scaled(vector, 1 / vectorLength);
}

function fibonacciDirection(index, phase = 0) {
  // A fixed-size lattice lets a seed choose any repeatable subsequence.
  const latticeIndex = index & 4095;
  const z = 1 - 2 * ((latticeIndex + 0.5) / 4096);
  const ring = Math.sqrt(Math.max(0, 1 - z * z));
  const angle = latticeIndex * GOLDEN_ANGLE + phase;
  return { x: Math.cos(angle) * ring, y: Math.sin(angle) * ring, z };
}

function halton(index, base) {
  let fraction = 1;
  let result = 0;
  let value = index;
  while (value > 0) {
    fraction /= base;
    result += fraction * (value % base);
    value = Math.floor(value / base);
  }
  return result;
}

function pointInSphere(sequenceIndex, center, radius, seed) {
  const seedA = (seed & 0xffff) / 0x10000;
  const seedB = (seed >>> 16) / 0x10000;
  const u = (halton(sequenceIndex, 2) + seedA) % 1;
  const v = (halton(sequenceIndex, 3) + seedB) % 1;
  const w = halton(sequenceIndex, 5);
  const z = 1 - 2 * u;
  const ring = Math.sqrt(Math.max(0, 1 - z * z));
  const angle = TAU * v;
  const radial = radius * Math.cbrt(w);
  return {
    x: center.x + Math.cos(angle) * ring * radial,
    y: center.y + Math.sin(angle) * ring * radial,
    z: center.z + z * radial
  };
}

class MultiLevelSpatialHash {
  constructor(gap = 0) {
    this.gap = gap;
    this.levels = new Map();
  }

  levelFor(radius) {
    const effectiveDiameter = Math.max(Number.MIN_VALUE, radius * 2 + this.gap);
    return Math.max(-512, Math.min(512, Math.ceil(Math.log2(effectiveDiameter))));
  }

  static cellKey(x, y, z) {
    return `${x}|${y}|${z}`;
  }

  add(item) {
    const levelIndex = this.levelFor(item.radius);
    let level = this.levels.get(levelIndex);
    if (!level) {
      level = {
        cellSize: 2 ** levelIndex,
        maxRadius: item.radius,
        cells: new Map()
      };
      this.levels.set(levelIndex, level);
    } else if (item.radius > level.maxRadius) {
      level.maxRadius = item.radius;
    }
    const x = Math.floor(item.position.x / level.cellSize);
    const y = Math.floor(item.position.y / level.cellSize);
    const z = Math.floor(item.position.z / level.cellSize);
    const key = MultiLevelSpatialHash.cellKey(x, y, z);
    const bucket = level.cells.get(key);
    if (bucket) bucket.push(item);
    else level.cells.set(key, [item]);
    item._spatialLevel = levelIndex;
    item._spatialKey = key;
  }

  remove(item) {
    const level = this.levels.get(item._spatialLevel);
    const bucket = level?.cells.get(item._spatialKey);
    if (!bucket) return false;
    const index = bucket.indexOf(item);
    if (index < 0) return false;
    bucket.splice(index, 1);
    if (!bucket.length) level.cells.delete(item._spatialKey);
    item._spatialLevel = null;
    item._spatialKey = null;
    return true;
  }

  forEachNeighbor(position, radius, extraDistance, visitor) {
    for (const level of this.levels.values()) {
      const reach = radius + level.maxRadius + extraDistance;
      const minimumX = Math.floor((position.x - reach) / level.cellSize);
      const maximumX = Math.floor((position.x + reach) / level.cellSize);
      const minimumY = Math.floor((position.y - reach) / level.cellSize);
      const maximumY = Math.floor((position.y + reach) / level.cellSize);
      const minimumZ = Math.floor((position.z - reach) / level.cellSize);
      const maximumZ = Math.floor((position.z + reach) / level.cellSize);
      const cellVisits = (maximumX - minimumX + 1)
        * (maximumY - minimumY + 1)
        * (maximumZ - minimumZ + 1);

      // A very large query sphere against a fine-radius level can span
      // millions of empty grid cells (the real supply has roughly a 200:1
      // radius ratio). In that case walking the occupied buckets is strictly
      // cheaper and keeps giant Pool/Burn QA proportional to item count.
      if (cellVisits > Math.max(27, level.cells.size * 2)) {
        for (const bucket of level.cells.values()) {
          for (const other of bucket) {
            if (visitor(other) === false) return false;
          }
        }
        continue;
      }
      for (let x = minimumX; x <= maximumX; x += 1) {
        for (let y = minimumY; y <= maximumY; y += 1) {
          for (let z = minimumZ; z <= maximumZ; z += 1) {
            const bucket = level.cells.get(MultiLevelSpatialHash.cellKey(x, y, z));
            if (!bucket) continue;
            for (const other of bucket) {
              if (visitor(other) === false) return false;
            }
          }
        }
      }
    }
    return true;
  }

  overlaps(
    position,
    radius,
    tolerance,
    ignored = null,
    limit = Infinity,
    clusterKey = null,
    categoryContactGap = null,
    categoryInterClusterGap = null
  ) {
    const overlaps = [];
    const maximumGap = Math.max(
      this.gap,
      categoryContactGap ?? this.gap,
      categoryInterClusterGap ?? this.gap
    );
    this.forEachNeighbor(position, radius, maximumGap, (other) => {
      if (other === ignored || ignored?.has?.(other)) return true;
      const otherClusterKey = other.row?.clusterKey ?? sourceClusterKey(other);
      const categorizedPair = clusterKey != null && otherClusterKey != null;
      const requiredGap = categorizedPair
        ? clusterKey === otherClusterKey
          ? categoryContactGap ?? this.gap
          : categoryInterClusterGap ?? this.gap
        : this.gap;
      const minimumDistance = radius + other.radius + requiredGap;
      const allowedError = tolerance * Math.max(1, minimumDistance);
      const threshold = Math.max(0, minimumDistance - allowedError);
      if (distanceSquared(position, other.position) < threshold * threshold) {
        overlaps.push(other);
        if (overlaps.length >= limit) return false;
      }
      return true;
    });
    return overlaps;
  }

  collides(
    position,
    radius,
    tolerance,
    ignored = null,
    clusterKey = null,
    categoryContactGap = null,
    categoryInterClusterGap = null
  ) {
    return this.overlaps(
      position,
      radius,
      tolerance,
      ignored,
      1,
      clusterKey,
      categoryContactGap,
      categoryInterClusterGap
    ).length > 0;
  }
}

// Read-only collision queries for subsequent layout constraints. Reuse the
// packer's multi-level index rather than scanning every holder per candidate.
export function createSphereCollisionQuery(items, tolerance = 1e-8) {
  const spatial = new MultiLevelSpatialHash(0);
  for (const item of items) spatial.add({ radius:item.radius, position:{...item.position} });
  return (position, radius) => spatial.collides(position, radius, tolerance);
}

function pairContactCandidates(first, second, radius, gap, samples, phase, secondGap = gap) {
  const axisVector = subtract(second.position, first.position);
  const axisLength = Math.sqrt(lengthSquared(axisVector));
  if (!(axisLength > 1e-12)) return [];
  const firstDistance = first.radius + radius + gap;
  const secondDistance = second.radius + radius + secondGap;
  if (axisLength > firstDistance + secondDistance + 1e-9) return [];
  if (axisLength < Math.abs(firstDistance - secondDistance) - 1e-9) return [];

  const axis = scaled(axisVector, 1 / axisLength);
  const along = (firstDistance * firstDistance - secondDistance * secondDistance
    + axisLength * axisLength) / (2 * axisLength);
  const circleRadiusSquared = firstDistance * firstDistance - along * along;
  if (circleRadiusSquared < -1e-8 * Math.max(1, firstDistance * firstDistance)) return [];
  const circleRadius = Math.sqrt(Math.max(0, circleRadiusSquared));
  const circleCenter = addScaled(first.position, axis, along);
  const reference = Math.abs(axis.z) < 0.82 ? { x: 0, y: 0, z: 1 } : { x: 0, y: 1, z: 0 };
  const basisU = normalized(cross(axis, reference));
  if (!basisU) return [];
  const basisV = cross(axis, basisU);
  const candidates = [];
  for (let sample = 0; sample < samples; sample += 1) {
    const angle = phase + TAU * sample / samples;
    candidates.push(add(
      circleCenter,
      addScaled(scaled(basisU, circleRadius * Math.cos(angle)), basisV, circleRadius * Math.sin(angle))
    ));
  }
  return candidates;
}

function fixedDistanceCircleCandidates(firstPosition, firstDistance, secondPosition, secondDistance, samples, phase) {
  const axisVector = subtract(secondPosition, firstPosition);
  const axisLength = Math.sqrt(lengthSquared(axisVector));
  if (!(axisLength > 1e-12)) return [];
  if (axisLength > firstDistance + secondDistance + 1e-9) return [];
  if (axisLength < Math.abs(firstDistance - secondDistance) - 1e-9) return [];
  const axis = scaled(axisVector, 1 / axisLength);
  const along = (firstDistance * firstDistance - secondDistance * secondDistance
    + axisLength * axisLength) / (2 * axisLength);
  const circleRadiusSquared = firstDistance * firstDistance - along * along;
  if (circleRadiusSquared < -1e-8 * Math.max(1, firstDistance * firstDistance)) return [];
  const circleRadius = Math.sqrt(Math.max(0, circleRadiusSquared));
  const circleCenter = addScaled(firstPosition, axis, along);
  const reference = Math.abs(axis.z) < 0.82 ? { x: 0, y: 0, z: 1 } : { x: 0, y: 1, z: 0 };
  const basisU = normalized(cross(axis, reference));
  if (!basisU) return [];
  const basisV = cross(axis, basisU);
  const candidates = [];
  for (let sample = 0; sample < samples; sample += 1) {
    const angle = phase + TAU * sample / samples;
    candidates.push(add(
      circleCenter,
      addScaled(scaled(basisU, circleRadius * Math.cos(angle)), basisV, circleRadius * Math.sin(angle))
    ));
  }
  return candidates;
}

function tripleFixedDistanceCandidates(
  firstPosition,
  firstDistance,
  secondPosition,
  secondDistance,
  thirdPosition,
  thirdDistance
) {
  const betweenFirstSecond = subtract(secondPosition, firstPosition);
  const firstSecondDistance = Math.sqrt(lengthSquared(betweenFirstSecond));
  if (!(firstSecondDistance > 1e-12)) return [];
  const axisX = scaled(betweenFirstSecond, 1 / firstSecondDistance);
  const firstToThird = subtract(thirdPosition, firstPosition);
  const projection = dot(axisX, firstToThird);
  const orthogonal = subtract(firstToThird, scaled(axisX, projection));
  const orthogonalLength = Math.sqrt(lengthSquared(orthogonal));
  if (!(orthogonalLength > 1e-12)) return [];
  const axisY = scaled(orthogonal, 1 / orthogonalLength);
  const axisZ = cross(axisX, axisY);

  const x = (firstDistance * firstDistance - secondDistance * secondDistance
    + firstSecondDistance * firstSecondDistance) / (2 * firstSecondDistance);
  const y = (firstDistance * firstDistance - thirdDistance * thirdDistance
    + projection * projection + orthogonalLength * orthogonalLength - 2 * projection * x)
    / (2 * orthogonalLength);
  const zSquared = firstDistance * firstDistance - x * x - y * y;
  if (zSquared < -1e-8 * Math.max(1, firstDistance * firstDistance)) return [];
  const z = Math.sqrt(Math.max(0, zSquared));
  const base = add(firstPosition, addScaled(scaled(axisX, x), axisY, y));
  if (z <= 1e-12) return [base];
  return [addScaled(base, axisZ, z), addScaled(base, axisZ, -z)];
}

function tripleContactCandidates(
  first,
  second,
  third,
  radius,
  gap,
  secondGap = gap,
  thirdGap = gap
) {
  return tripleFixedDistanceCandidates(
    first.position,
    first.radius + radius + gap,
    second.position,
    second.radius + radius + secondGap,
    third.position,
    third.radius + radius + thirdGap
  );
}

function expandedEnclosure(enclosure, position, radius) {
  const centerDistance = distance(enclosure.center, position);
  if (centerDistance + radius <= enclosure.radius) return enclosure;
  if (centerDistance + enclosure.radius <= radius) {
    return { center: { ...position }, radius };
  }
  if (!(centerDistance > 1e-15)) {
    return { center: { ...enclosure.center }, radius: Math.max(enclosure.radius, radius) };
  }
  const expandedRadius = (enclosure.radius + centerDistance + radius) * 0.5;
  const shift = (expandedRadius - enclosure.radius) / centerDistance;
  return {
    center: {
      x: enclosure.center.x + (position.x - enclosure.center.x) * shift,
      y: enclosure.center.y + (position.y - enclosure.center.y) * shift,
      z: enclosure.center.z + (position.z - enclosure.center.z) * shift
    },
    radius: expandedRadius
  };
}

function candidateEnclosingRadius(enclosure, position, radius) {
  const centerDistance = distance(enclosure.center, position);
  if (centerDistance + radius <= enclosure.radius) return enclosure.radius;
  if (centerDistance + enclosure.radius <= radius) return radius;
  return (enclosure.radius + centerDistance + radius) * 0.5;
}

function measuredEnclosureAtCenter(placed, center) {
  let radius = 0;
  let farthest = null;
  for (const item of placed) {
    const extent = distance(item.position, center) + item.radius;
    if (extent > radius || (extent === radius && item.index < (farthest?.index ?? Infinity))) {
      radius = extent;
      farthest = item;
    }
  }
  return { center: { ...center }, radius, farthest };
}

/*
 * The incremental packer keeps a valid enclosure while items are added, but
 * that order-dependent sphere can retain avoidable empty shell space. The
 * objective max_i(|center-position_i| + radius_i) is convex. Starting from a
 * few deterministic centers, bounded farthest-constraint descent tightens it
 * without moving a wallet. Every trial is remeasured against all items, so the
 * returned sphere is always a real enclosure, not a volume estimate.
 */
function tightenEnclosure(placed, enclosure, settings, stats) {
  stats.enclosureTighteningEnabled = settings.enclosureTightening;
  stats.enclosingRadiusBeforeTightening = enclosure.radius;
  stats.enclosingRadiusAfterTightening = enclosure.radius;
  stats.enclosureTighteningImprovement = 0;
  stats.enclosureTighteningCenterShift = 0;
  stats.enclosureTighteningIterationsUsed = 0;
  if (!settings.enclosureTightening || !settings.enclosureTighteningIterations || placed.length < 2) {
    return enclosure;
  }

  let minimumX = Infinity;
  let minimumY = Infinity;
  let minimumZ = Infinity;
  let maximumX = -Infinity;
  let maximumY = -Infinity;
  let maximumZ = -Infinity;
  let centerX = 0;
  let centerY = 0;
  let centerZ = 0;
  let weightedX = 0;
  let weightedY = 0;
  let weightedZ = 0;
  let weightTotal = 0;
  for (const item of placed) {
    minimumX = Math.min(minimumX, item.position.x - item.radius);
    minimumY = Math.min(minimumY, item.position.y - item.radius);
    minimumZ = Math.min(minimumZ, item.position.z - item.radius);
    maximumX = Math.max(maximumX, item.position.x + item.radius);
    maximumY = Math.max(maximumY, item.position.y + item.radius);
    maximumZ = Math.max(maximumZ, item.position.z + item.radius);
    centerX += item.position.x;
    centerY += item.position.y;
    centerZ += item.position.z;
    const weight = item.radius * item.radius * item.radius;
    weightedX += item.position.x * weight;
    weightedY += item.position.y * weight;
    weightedZ += item.position.z * weight;
    weightTotal += weight;
  }
  const countInverse = 1 / placed.length;
  const candidateCenters = [
    enclosure.center,
    {
      x: (minimumX + maximumX) * 0.5,
      y: (minimumY + maximumY) * 0.5,
      z: (minimumZ + maximumZ) * 0.5
    },
    { x: centerX * countInverse, y: centerY * countInverse, z: centerZ * countInverse },
    weightTotal > 0
      ? { x: weightedX / weightTotal, y: weightedY / weightTotal, z: weightedZ / weightTotal }
      : enclosure.center
  ];

  let best = measuredEnclosureAtCenter(placed, candidateCenters[0]);
  for (let index = 1; index < candidateCenters.length; index += 1) {
    const candidate = measuredEnclosureAtCenter(placed, candidateCenters[index]);
    if (candidate.radius < best.radius) best = candidate;
  }

  let step = Math.max(best.radius * 0.12, Number.EPSILON);
  const minimumStep = Math.max(1e-13, best.radius * 1e-10);
  const improvementTolerance = Math.max(1e-14, best.radius * 1e-12);
  for (let iteration = 0;
    iteration < settings.enclosureTighteningIterations && step > minimumStep;
    iteration += 1) {
    stats.enclosureTighteningIterationsUsed = iteration + 1;
    const towardFarthest = normalized(subtract(best.farthest.position, best.center));
    if (!towardFarthest) break;
    const trialCenter = addScaled(best.center, towardFarthest, step);
    const trial = measuredEnclosureAtCenter(placed, trialCenter);
    if (trial.radius < best.radius - improvementTolerance) {
      best = trial;
      step *= 1.08;
    } else {
      step *= 0.5;
    }
  }

  // The original sphere remains the fallback, making tightening monotonic even
  // for degenerate inputs or a caller-supplied zero-iteration configuration.
  if (!(best.radius < enclosure.radius)) {
    best = { center: { ...enclosure.center }, radius: enclosure.radius };
  }
  const tightened = { center: best.center, radius: best.radius };
  stats.enclosingRadiusAfterTightening = tightened.radius;
  stats.enclosureTighteningImprovement = Math.max(0, enclosure.radius - tightened.radius);
  stats.enclosureTighteningCenterShift = distance(enclosure.center, tightened.center);
  return tightened;
}

// Reuse the packer's contraction policy for a finished, transformed layout.
// Only the envelope changes; wallet positions and radii are read-only.
export function tightenSphereEnclosure(items, enclosure, { iterations = DEFAULTS.enclosureTighteningIterations } = {}) {
  if (!Array.isArray(items)) throw new TypeError("items must be a sphere array");
  const placed = items.map((item, index) => {
    const radius = finiteNumber(item.radius, `items[${index}].radius`);
    if (radius < 0) throw new RangeError("sphere radius must not be negative");
    return { index, radius, position: {
      x: finiteNumber(item.position?.x, `items[${index}].position.x`),
      y: finiteNumber(item.position?.y, `items[${index}].position.y`),
      z: finiteNumber(item.position?.z, `items[${index}].position.z`)
    } };
  });
  const center = {
    x: finiteNumber(enclosure.center?.x, "enclosure.center.x"),
    y: finiteNumber(enclosure.center?.y, "enclosure.center.y"),
    z: finiteNumber(enclosure.center?.z, "enclosure.center.z")
  };
  const requestedRadius = finiteNumber(enclosure.radius, "enclosure.radius");
  if (requestedRadius < 0) throw new RangeError("enclosure radius must not be negative");
  const count = Math.floor(finiteNumber(iterations, "iterations"));
  if (count < 0) throw new RangeError("iterations must not be negative");
  const initial = { center, radius: Math.max(requestedRadius, measuredEnclosureAtCenter(placed, center).radius) };
  const stats = {};
  const result = tightenEnclosure(placed, initial, {
    enclosureTightening: true, enclosureTighteningIterations: count
  }, stats);
  return { ...result, stats };
}

function selectIndices(total, count, seed, preferred = []) {
  if (total <= count) return Array.from({ length: total }, (_, index) => index);
  const selected = [];
  const seen = new Set();
  const addIndex = (index) => {
    if (index < 0 || index >= total || seen.has(index) || selected.length >= count) return;
    seen.add(index);
    selected.push(index);
  };
  preferred.forEach(addIndex);
  addIndex(0);
  addIndex(total - 1);
  addIndex(total - 2);
  let state = seed >>> 0;
  while (selected.length < count) {
    state = mix32(state + 0x9e3779b9);
    addIndex(state % total);
  }
  return selected;
}

function normalizeOptions(options = {}) {
  const settings = { ...DEFAULTS, ...options };
  settings.seed = normalizedSeed(settings.seed);
  settings.gap = finiteNumber(settings.gap, "gap");
  settings.collisionTolerance = finiteNumber(settings.collisionTolerance, "collisionTolerance");
  if (settings.gap < 0) throw new RangeError("gap must be zero or positive");
  if (settings.collisionTolerance < 0) throw new RangeError("collisionTolerance must be zero or positive");
  for (const key of [
    "candidateBudget", "anchorCount", "anchorDirections", "edgeCount", "edgeSamples",
    "triangleCount", "interiorSamples", "frontierSize", "enclosureTighteningIterations",
    "surfaceCandidateBudget",
    "surfaceMaxDisplacements", "surfaceDisplacementAttempts", "surfaceRepackSamples",
    "surfaceTendrilMaxItems",
    "categoryCandidateBudget", "categoryAnchorCount", "categoryAnchorDirections",
    "categoryFallbackChecks", "categoryLocalityNeighbors", "categoryRepairMaxComponents",
    "categoryRepairDonorCount", "categoryRepairAnchorCount", "categoryRepairSamples"
  ]) {
    settings[key] = Math.max(0, Math.floor(finiteNumber(settings[key], key)));
  }
  settings.candidateBudget = Math.max(16, settings.candidateBudget);
  settings.anchorDirections = Math.max(1, settings.anchorDirections);
  settings.edgeSamples = Math.max(1, settings.edgeSamples);
  settings.frontierSize = Math.max(8, settings.frontierSize);
  settings.enclosureTightening = settings.enclosureTightening !== false;
  settings.preferLargeContacts = settings.preferLargeContacts !== false;
  settings.largeContactMinRadiusRatio = finiteNumber(
    settings.largeContactMinRadiusRatio,
    "largeContactMinRadiusRatio"
  );
  if (settings.largeContactMinRadiusRatio < 0) {
    throw new RangeError("largeContactMinRadiusRatio must be zero or positive");
  }
  settings.enclosureTighteningIterations = Math.max(0, settings.enclosureTighteningIterations);
  settings.surfaceCandidateBudget = Math.max(8, settings.surfaceCandidateBudget);
  settings.surfacePrepack = settings.surfacePrepack !== false;
  settings.surfaceMaxDisplacements = Math.max(0, settings.surfaceMaxDisplacements);
  settings.surfaceDisplacementAttempts = Math.max(0, settings.surfaceDisplacementAttempts);
  settings.surfaceBandRatio = finiteNumber(settings.surfaceBandRatio, "surfaceBandRatio");
  if (settings.surfaceBandRatio < 0) throw new RangeError("surfaceBandRatio must be zero or positive");
  if (settings.surfaceBand != null) {
    settings.surfaceBand = finiteNumber(settings.surfaceBand, "surfaceBand");
    if (settings.surfaceBand < 0) throw new RangeError("surfaceBand must be zero or positive");
  }
  settings.categoryClustering = settings.categoryClustering === true
    || settings.categoryClustering === "strong";
  settings.categoryCandidateBudget = Math.max(16, settings.categoryCandidateBudget);
  settings.categoryAnchorCount = Math.max(2, settings.categoryAnchorCount);
  settings.categoryAnchorDirections = Math.max(2, settings.categoryAnchorDirections);
  settings.categoryFallbackChecks = Math.max(0, settings.categoryFallbackChecks);
  settings.categoryLocalityNeighbors = Math.max(1, settings.categoryLocalityNeighbors);
  settings.categoryRepairDonorCount = Math.max(1, settings.categoryRepairDonorCount);
  settings.categoryRepairAnchorCount = Math.max(2, settings.categoryRepairAnchorCount);
  settings.categoryRepairSamples = Math.max(4, settings.categoryRepairSamples);
  settings.radialSizeBias = settings.radialSizeBias === true
    ? 1
    : settings.radialSizeBias === false || settings.radialSizeBias == null
      ? 0
      : finiteNumber(settings.radialSizeBias, "radialSizeBias");
  settings.radialSizeBiasMinRatio = finiteNumber(
    settings.radialSizeBiasMinRatio,
    "radialSizeBiasMinRatio"
  );
  if (settings.radialSizeBias < 0 || settings.radialSizeBiasMinRatio < 0) {
    throw new RangeError("radial size bias values must be zero or positive");
  }
  if (settings.gravityCenter !== "enclosure"
    && settings.gravityCenter !== "opposite-shell-interface") {
    throw new RangeError(
      "gravityCenter must be \"enclosure\" or \"opposite-shell-interface\""
    );
  }
  settings.categoryHemispherePreferences = normalizedCategoryHemispherePreferences(
    settings.categoryHemispherePreferences
  );
  settings.hemispherePreferenceBandRatio = finiteNumber(
    settings.hemispherePreferenceBandRatio,
    "hemispherePreferenceBandRatio"
  );
  if (settings.hemispherePreferenceBandRatio < 0) {
    throw new RangeError("hemispherePreferenceBandRatio must be zero or positive");
  }
  settings.categoryContactGap = finiteNumber(settings.categoryContactGap, "categoryContactGap");
  settings.categoryInterClusterGap = finiteNumber(settings.categoryInterClusterGap, "categoryInterClusterGap");
  if (settings.categoryContactGap < 0 || settings.categoryInterClusterGap < 0) {
    throw new RangeError("category contact gaps must be zero or positive");
  }
  if (settings._fixedEnclosure != null) {
    const fixed = settings._fixedEnclosure;
    settings._fixedEnclosure = {
      center: {
        x: finiteNumber(fixed.center?.x, "_fixedEnclosure.center.x"),
        y: finiteNumber(fixed.center?.y, "_fixedEnclosure.center.y"),
        z: finiteNumber(fixed.center?.z, "_fixedEnclosure.center.z")
      },
      radius: finiteNumber(fixed.radius, "_fixedEnclosure.radius")
    };
    if (!(settings._fixedEnclosure.radius > 0)) {
      throw new RangeError("_fixedEnclosure.radius must be greater than zero");
    }
    settings.enclosureTightening = false;
  }
  if (settings._initialPosition != null) {
    settings._initialPosition = {
      x: finiteNumber(settings._initialPosition.x, "_initialPosition.x"),
      y: finiteNumber(settings._initialPosition.y, "_initialPosition.y"),
      z: finiteNumber(settings._initialPosition.z, "_initialPosition.z")
    };
  }
  if (settings._gravityCenter != null) {
    settings._gravityCenter = {
      x: finiteNumber(settings._gravityCenter.x, "_gravityCenter.x"),
      y: finiteNumber(settings._gravityCenter.y, "_gravityCenter.y"),
      z: finiteNumber(settings._gravityCenter.z, "_gravityCenter.z")
    };
  }
  if (settings._gravitySurfaceGap != null) {
    settings._gravitySurfaceGap = finiteNumber(
      settings._gravitySurfaceGap,
      "_gravitySurfaceGap"
    );
  }
  if (settings._hemisphereAxis != null) {
    const axis = {
      x: finiteNumber(settings._hemisphereAxis.x, "_hemisphereAxis.x"),
      y: finiteNumber(settings._hemisphereAxis.y, "_hemisphereAxis.y"),
      z: finiteNumber(settings._hemisphereAxis.z, "_hemisphereAxis.z")
    };
    settings._hemisphereAxis = normalized(axis);
    if (!settings._hemisphereAxis) {
      throw new RangeError("_hemisphereAxis must have non-zero length");
    }
  }
  if (settings._hemisphereOrigin != null) {
    settings._hemisphereOrigin = {
      x: finiteNumber(settings._hemisphereOrigin.x, "_hemisphereOrigin.x"),
      y: finiteNumber(settings._hemisphereOrigin.y, "_hemisphereOrigin.y"),
      z: finiteNumber(settings._hemisphereOrigin.z, "_hemisphereOrigin.z")
    };
  }
  settings._hemisphereAnchorId = settings._hemisphereAnchorId == null
    ? null
    : String(settings._hemisphereAnchorId);
  settings._hemisphereOppositeId = settings._hemisphereOppositeId == null
    ? null
    : String(settings._hemisphereOppositeId);
  return settings;
}

function normalizeItems(items, { allowForwardContacts = false } = {}) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  const rows = items.map((item, originalIndex) => {
    if (!item || typeof item !== "object") throw new TypeError(`items[${originalIndex}] must be an object`);
    const radius = finiteNumber(item.radius, `items[${originalIndex}].radius`);
    if (!(radius > 0)) throw new RangeError(`items[${originalIndex}].radius must be greater than zero`);
    const surfacePriority = item.surfacePriority == null
      ? 0
      : finiteNumber(item.surfacePriority, `items[${originalIndex}].surfacePriority`);
    const surfaceAperture = item.surfaceAperture == null
      ? 0
      : finiteNumber(item.surfaceAperture, `items[${originalIndex}].surfaceAperture`);
    if (surfaceAperture < 0) {
      throw new RangeError(`items[${originalIndex}].surfaceAperture must be zero or positive`);
    }
    const preferLargeContacts = typeof item.preferLargeContacts === "boolean"
      ? item.preferLargeContacts
      : null;
    const outerClusterBias = item.outerClusterBias === true
      ? 1
      : item.outerClusterBias == null || item.outerClusterBias === false
        ? 0
        : finiteNumber(item.outerClusterBias, `items[${originalIndex}].outerClusterBias`);
    if (outerClusterBias < 0) {
      throw new RangeError(`items[${originalIndex}].outerClusterBias must be zero or positive`);
    }
    const hemispherePreference = item.hemispherePreference == null
      ? null
      : normalizedHemispherePreference(
        item.hemispherePreference,
        `items[${originalIndex}].hemispherePreference`
      );
    const surfaceApertureSoft = item.surfaceApertureSoft === true;
    const requiredShellContact = item.requiredShellContact === true;
    const outerSeamContact = item.outerSeamContact === true;
    const deferRequiredContactClusters = outerSeamContact && requiredShellContact;
    const requiredContactClusters = Array.isArray(item.requiredContactClusters)
      ? [...new Set(item.requiredContactClusters
        .filter((value) => value != null && value !== "")
        .map((value) => String(value)))]
      : [];
    const requiredContactIds = Array.isArray(item.requiredContactIds)
      ? [...new Set(item.requiredContactIds
        .filter((value) => value != null && value !== "")
        .map((value) => String(value)))]
      : [];
    const requiredOppositeShellContactId = item.requiredOppositeShellContactId == null
      || item.requiredOppositeShellContactId === ""
      ? null
      : String(item.requiredOppositeShellContactId);
    const clusterKey = sourceClusterKey(item);
    const id = item.id == null ? originalIndex : item.id;
    return {
      source: item,
      id,
      idKey: String(id),
      radius,
      surfacePriority,
      surfaceAperture,
      surfaceApertureSoft,
      requiredShellContact,
      outerSeamContact,
      deferRequiredContactClusters,
      requiredContactClusters,
      requiredContactIds,
      requiredOppositeShellContactId,
      outerClusterBias,
      hemispherePreference,
      preferLargeContacts,
      clusterKey,
      originalIndex
    };
  }).sort((first, second) => (
    second.radius - first.radius
    || (first.idKey < second.idKey ? -1 : first.idKey > second.idKey ? 1 : 0)
    || first.originalIndex - second.originalIndex
  ));
  const knownIds = new Set(rows.map((row) => row.idKey));
  for (const row of rows) {
    if (row.requiredContactIds.includes(row.idKey)) {
      throw new RangeError(`${row.idKey} cannot require contact with itself`);
    }
    if (row.requiredOppositeShellContactId === row.idKey) {
      throw new RangeError(`${row.idKey} cannot be opposite itself`);
    }
    const unknownId = row.requiredContactIds.find((idKey) => !knownIds.has(idKey));
    if (unknownId != null) {
      throw new RangeError(`${row.idKey} requires unknown contact id ${unknownId}`);
    }
    if (row.requiredOppositeShellContactId != null
      && !knownIds.has(row.requiredOppositeShellContactId)) {
      throw new RangeError(
        `${row.idKey} requires unknown opposite-shell id ${row.requiredOppositeShellContactId}`
      );
    }
    if (row.requiredContactIds.length > 3) {
      throw new RangeError(`${row.idKey} may require at most three exact contact ids`);
    }
  }
  // A boundary landmark may depend on a colour whose largest member is much
  // smaller. Pull only that first colour seed forward, immediately before the
  // landmark; the remaining wallets stay in descending order. This lets the
  // Treasury establish the CULT/dCULT boundary before either region is dense.
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row.requiredContactClusters.length || row.deferRequiredContactClusters) continue;
    let landmarkIndex = rowIndex;
    for (const clusterKey of row.requiredContactClusters) {
      if (rows.slice(0, landmarkIndex).some((candidate) => candidate.clusterKey === clusterKey)) continue;
      const dependencyIndex = rows.findIndex((candidate, candidateIndex) => (
        candidateIndex > landmarkIndex && candidate.clusterKey === clusterKey
      ));
      if (dependencyIndex < 0) continue;
      const [dependency] = rows.splice(dependencyIndex, 1);
      dependency.promotedForRequiredContacts = true;
      dependency.requiredSeedContactClusters = row.requiredContactClusters
        .filter((requiredKey) => requiredKey !== dependency.clusterKey);
      dependency.requiredFollower = {
        idKey: row.idKey,
        radius: row.radius,
        clusterKey: row.clusterKey,
        requiredShellContact: row.requiredShellContact,
        outerSeamContact: row.outerSeamContact
      };
      rows.splice(landmarkIndex, 0, dependency);
      landmarkIndex += 1;
    }
    rowIndex = landmarkIndex;
  }
  // An outer two-colour landmark must claim its dock before the ordinary fill
  // can close that seam. Place it immediately after the fixed axis foundation,
  // then place one seed from each required phase directly behind it. Those two
  // seeds are hard-linked to the landmark and establish its final red/cyan
  // contacts from the inside; no packed wallet is moved afterwards.
  for (const landmark of rows.filter((row) => (
    row.deferRequiredContactClusters && row.requiredContactClusters.length === 2
  ))) {
    const axisIds = new Set();
    for (const row of rows) {
      if (row.requiredOppositeShellContactId == null) continue;
      axisIds.add(row.idKey);
      axisIds.add(row.requiredOppositeShellContactId);
    }
    rows.splice(rows.indexOf(landmark), 1);
    const foundationIndex = rows.reduce((latest, row, index) => (
      axisIds.has(row.idKey) ? Math.max(latest, index) : latest
    ), -1);
    rows.splice(foundationIndex + 1, 0, landmark);
    const phaseSeeds = landmark.requiredContactClusters.map((clusterKey) => (
      rows
        .filter((candidate) => (
          candidate !== landmark
          && candidate.clusterKey === clusterKey
          && !axisIds.has(candidate.idKey)
        ))
        .sort((first, second) => (
          second.radius - first.radius
          || first.originalIndex - second.originalIndex
        ))[0]
    ));
    if (phaseSeeds.some((seed) => !seed)) continue;
    phaseSeeds.forEach((seed) => rows.splice(rows.indexOf(seed), 1));
    const landmarkIndex = rows.indexOf(landmark);
    rows.splice(landmarkIndex + 1, 0, ...phaseSeeds);
    for (const seed of phaseSeeds) {
      const phaseFoundation = rows.find((candidate) => (
        axisIds.has(candidate.idKey)
        && candidate.clusterKey === seed.clusterKey
      ));
      seed.requiredContactIds = [...new Set([
        ...seed.requiredContactIds,
        landmark.idKey,
        ...(phaseFoundation ? [phaseFoundation.idKey] : [])
      ])];
      seed.requiredSeamSeed = true;
      seed.requiredSeamFoundationId = phaseFoundation?.idKey ?? null;
    }
    landmark.deferredContactSeeds = phaseSeeds.map((seed) => ({
      idKey: seed.idKey,
      radius: seed.radius,
      clusterKey: seed.clusterKey,
      hemispherePreference: seed.hemispherePreference,
      requiredSeamFoundationId: seed.requiredSeamFoundationId
    }));
  }
  // Exact-id constraints are intentionally unambiguous: their anchors must be
  // larger (and therefore already placed) when the constrained sphere is
  // processed. Silently accepting a forward reference would turn a hard
  // geometric promise into a heuristic.
  // Explicit relaxed-probe fallback preserves ids, amounts and radii while
  // dropping landmark geometry, so forward ordering is irrelevant there.
  if (allowForwardContacts) return rows;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    const forwardId = row.requiredContactIds.find((idKey) => (
      rows.findIndex((candidate) => candidate.idKey === idKey) >= rowIndex
    ));
    if (forwardId != null) {
      throw new RangeError(
        `${row.idKey} requires contact id ${forwardId}, which must be placed earlier`
      );
    }
    if (row.requiredOppositeShellContactId != null
      && rows.findIndex((candidate) => candidate.idKey === row.requiredOppositeShellContactId) >= rowIndex) {
      throw new RangeError(
        `${row.idKey} opposite-shell id ${row.requiredOppositeShellContactId} must be placed earlier`
      );
    }
  }
  return rows;
}

function makeCandidate(position, contacts, kind, order) {
  return { position, contacts, kind, order, enclosingRadius: Infinity, inside: false };
}

function categoryPairGap(firstKey, secondKey, settings) {
  if (!settings.categoryClustering || firstKey == null || secondKey == null) return settings.gap;
  return firstKey === secondKey
    ? settings.categoryContactGap
    : settings.categoryInterClusterGap;
}

function categoryCollisionArguments(settings) {
  return settings.categoryClustering
    ? [settings.categoryContactGap, settings.categoryInterClusterGap]
    : [null, null];
}

function violatesSurfaceAperture(
  position,
  radius,
  placed,
  ignored = null,
  tolerance = 0,
  allowSoft = false
) {
  for (const priority of placed) {
    if (priority === ignored || !(priority.row?.surfaceAperture > 0) || !priority.apertureDirection) continue;
    if (allowSoft && priority.row.surfaceApertureSoft) continue;
    const contactPoint = addScaled(
      priority.position,
      priority.apertureDirection,
      priority.radius
    );
    const clearanceRadius = priority.radius * priority.row.surfaceAperture;
    const minimum = clearanceRadius + radius + tolerance;
    if (distanceSquared(position, contactPoint) < minimum * minimum) return true;
  }
  return false;
}

function supportContactCandidate(placed, clusterKey, radius, settings, direction, allowedIndices = null) {
  let anchor = null;
  let bestSupport = -Infinity;
  const consider = (item) => {
    const requiredGap = categoryPairGap(clusterKey, item.row.clusterKey, settings);
    const support = dot(item.position, direction) + item.radius + requiredGap;
    if (support > bestSupport
      || (support === bestSupport && item.radius > (anchor?.radius ?? -Infinity))
      || (support === bestSupport
        && item.radius === (anchor?.radius ?? -Infinity)
        && item.index < (anchor?.index ?? Infinity))) {
      bestSupport = support;
      anchor = item;
    }
  };
  if (allowedIndices) allowedIndices.forEach((index) => consider(placed[index]));
  else placed.forEach(consider);
  if (!anchor) return null;
  const contactGap = categoryPairGap(clusterKey, anchor.row.clusterKey, settings);
  return {
    position: addScaled(anchor.position, direction, anchor.radius + radius + contactGap),
    anchorIndex: anchor.index
  };
}

function contactTier(inside, contactCount) {
  if (inside) {
    if (contactCount >= 3) return 0;
    if (contactCount >= 2) return 1;
    if (contactCount >= 1) return 2;
    return 6;
  }
  if (contactCount >= 3) return 3;
  if (contactCount >= 2) return 4;
  if (contactCount >= 1) return 5;
  return 6;
}

function insideEnclosure(position, radius, enclosure, tolerance) {
  return distance(position, enclosure.center) + radius
    <= enclosure.radius + tolerance * Math.max(1, enclosure.radius);
}

function boundaryDistance(item, enclosure) {
  return Math.max(0, enclosure.radius - (distance(item.position, enclosure.center) + item.radius));
}

function touchesResultingShell(position, radius, enclosure, tolerance) {
  const resultingEnclosure = expandedEnclosure(enclosure, position, radius);
  const extent = distance(position, resultingEnclosure.center) + radius;
  const allowedError = Math.max(tolerance, 1e-8) * Math.max(1, resultingEnclosure.radius);
  return Math.abs(resultingEnclosure.radius - extent) <= allowedError;
}

function repackDisplacedItems({
  displaced,
  vacancyPositions,
  cavity,
  placed,
  spatial,
  enclosure,
  settings,
  seed
}) {
  const apertureItems = placed.filter((candidate) => (
    candidate.row?.surfaceAperture > 0 && candidate.apertureDirection
  ));
  const committed = [];
  const ordered = displaced.slice().sort((first, second) => (
    second.radius - first.radius || first.index - second.index
  ));

  // The priority sphere's former volume is a guaranteed empty cavity. Packing
  // all blockers locally inside it is both denser and safer than scattering
  // them through unrelated gaps: every external sphere already respected this
  // cavity (including `gap`) before the priority sphere moved.
  if (!settings.categoryClustering
    && cavity
    && ordered.length
    && ordered.every((item) => item.radius <= cavity.radius)) {
    const localRows = ordered.map((item, index) => ({
      id: index,
      radius: item.radius,
      clusterKey: item.row.clusterKey
    }));
    const localPacking = packSpheres(localRows, {
      seed: mix32(seed ^ 0xca717),
      gap: settings.gap,
      candidateBudget: Math.min(96, settings.candidateBudget),
      anchorCount: settings.anchorCount,
      anchorDirections: settings.anchorDirections,
      edgeCount: settings.edgeCount,
      edgeSamples: settings.edgeSamples,
      triangleCount: settings.triangleCount,
      interiorSamples: settings.interiorSamples,
      frontierSize: settings.frontierSize,
      collisionTolerance: settings.collisionTolerance,
      categoryClustering: settings.categoryClustering,
      categoryCandidateBudget: settings.categoryCandidateBudget,
      categoryAnchorCount: settings.categoryAnchorCount,
      categoryAnchorDirections: settings.categoryAnchorDirections,
      categoryFallbackChecks: settings.categoryFallbackChecks,
      categoryContactGap: settings.categoryContactGap,
      categoryInterClusterGap: settings.categoryInterClusterGap,
      surfacePriorityEnabled: false,
      recenter: true,
      verify: false
    });
    if (localPacking.radius <= cavity.radius
      + settings.collisionTolerance * Math.max(1, cavity.radius)) {
      let localSuccess = true;
      for (const localItem of localPacking.items) {
        const item = ordered[Number(localItem.id)];
        item.position = add(cavity.center, localItem.position);
        const [sameCategoryGap, interCategoryGap] = categoryCollisionArguments(settings);
        if (spatial.collides(
          item.position,
          item.radius,
          settings.collisionTolerance,
          null,
          item.row.clusterKey,
          sameCategoryGap,
          interCategoryGap
        )) {
          localSuccess = false;
          break;
        }
        spatial.add(item);
        committed.push(item);
      }
      if (localSuccess) return { success: true, committed };
      committed.forEach((item) => spatial.remove(item));
      committed.length = 0;
    }
  }

  for (let displacedIndex = 0; displacedIndex < ordered.length; displacedIndex += 1) {
    const item = ordered[displacedIndex];
    const itemSeed = mix32(seed ^ Math.imul(displacedIndex + 1, 0x9e3779b1) ^ hashString(item.row.idKey));
    const candidates = [];
    let order = 0;
    const addRepackCandidate = (position, contacts = 0, sameContact = false) => {
      if (!insideEnclosure(position, item.radius, enclosure, settings.collisionTolerance)) return;
      if (violatesSurfaceAperture(
        position,
        item.radius,
        apertureItems,
        item,
        settings.collisionTolerance
      )) return;
      candidates.push({
        position,
        contacts,
        sameContact,
        extent: distance(position, enclosure.center) + item.radius,
        order: order++
      });
    };

    // Vacated centers are exact, high-value holes and are tried before global
    // probes. Collision checks decide whether a larger displaced sphere fits.
    vacancyPositions.forEach((position) => addRepackCandidate(position, 2, false));

    const sameActiveAnchors = settings.categoryClustering && item.row.clusterKey != null
      ? placed.filter((anchor) => (
        anchor !== item
        && anchor._spatialKey != null
        && anchor.row.clusterKey === item.row.clusterKey
      ))
      : [];
    const sameAnchorIndices = selectIndices(
      sameActiveAnchors.length,
      Math.min(settings.categoryAnchorCount * 2, sameActiveAnchors.length),
      mix32(itemSeed ^ 0xca7e60),
      [sameActiveAnchors.length - 1, sameActiveAnchors.length - 2, 0]
    );
    for (const sameAnchorIndex of sameAnchorIndices) {
      const anchor = sameActiveAnchors[sameAnchorIndex];
      const tangentDistance = anchor.radius + item.radius + settings.categoryContactGap;
      const towardCenter = normalized(subtract(enclosure.center, anchor.position));
      if (towardCenter) {
        addRepackCandidate(addScaled(anchor.position, towardCenter, tangentDistance), 1, true);
      }
      for (let sample = towardCenter ? 1 : 0; sample < settings.categoryAnchorDirections + 2; sample += 1) {
        const direction = fibonacciDirection(
          mix32(itemSeed ^ Math.imul(anchor.index + 1, 0x9e3779b1) ^ sample) & 4095,
          itemSeed / UINT32_RANGE * TAU
        );
        addRepackCandidate(addScaled(anchor.position, direction, tangentDistance), 1, true);
      }
    }

    const preferredAnchors = [placed.length - 1, placed.length - 2, 0];
    const anchorIndices = selectIndices(
      placed.length,
      Math.min(14, placed.length),
      mix32(itemSeed ^ 0x51face),
      preferredAnchors
    );
    for (const anchorIndex of anchorIndices) {
      const anchor = placed[anchorIndex];
      if (anchor._spatialKey == null) continue;
      const tangentDistance = anchor.radius + item.radius
        + categoryPairGap(item.row.clusterKey, anchor.row.clusterKey, settings);
      const inward = normalized(subtract(enclosure.center, anchor.position));
      if (inward) addRepackCandidate(addScaled(anchor.position, inward, tangentDistance), 1, false);
      const direction = fibonacciDirection(
        mix32(itemSeed ^ Math.imul(anchorIndex + 1, 0x85ebca6b)) & 4095,
        itemSeed / UINT32_RANGE * TAU
      );
      addRepackCandidate(addScaled(anchor.position, direction, tangentDistance), 1, false);
    }

    const availableRadius = Math.max(0, enclosure.radius - item.radius);
    const sequenceBase = 1 + (item.index + displacedIndex * 37) * Math.max(1, settings.surfaceRepackSamples);
    for (let sample = 0; sample < settings.surfaceRepackSamples; sample += 1) {
      addRepackCandidate(
        pointInSphere(sequenceBase + sample, enclosure.center, availableRadius, itemSeed),
        0,
        false
      );
    }
    candidates.sort((first, second) => (
      Number(second.sameContact) - Number(first.sameContact)
      || second.contacts - first.contacts
      || first.extent - second.extent
      || first.order - second.order
    ));

    const [sameCategoryGap, interCategoryGap] = categoryCollisionArguments(settings);
    let accepted = candidates.find((candidate) => (
      (!sameActiveAnchors.length || candidate.sameContact)
      && !spatial.collides(
        candidate.position,
        item.radius,
        settings.collisionTolerance,
        null,
        item.row.clusterKey,
        sameCategoryGap,
        interCategoryGap
      )
    ));
    if (!accepted) {
      accepted = candidates.find((candidate) => !spatial.collides(
        candidate.position,
        item.radius,
        settings.collisionTolerance,
        null,
        item.row.clusterKey,
        sameCategoryGap,
        interCategoryGap
      ));
    }
    if (!accepted) return { success: false, committed };
    item.position = accepted.position;
    spatial.add(item);
    committed.push(item);
  }
  return { success: true, committed };
}

function trySurfaceTendril({ item, anchors, placed, spatial, enclosure, settings, seed }) {
  if (!settings.categoryClustering || item.row.clusterKey == null || !anchors.length) return null;
  const donorPool = placed.filter((candidate) => (
    candidate !== item
    && candidate.row.clusterKey === item.row.clusterKey
    && candidate.row.surfacePriority <= 0
    && !candidate.categoryBridge
    && candidate._spatialKey != null
    && !anchors.includes(candidate)
  )).sort((first, second) => first.radius - second.radius || second.index - first.index);
  if (!donorPool.length) return null;
  const [sameCategoryGap, interCategoryGap] = categoryCollisionArguments(settings);
  const maximumDonors = Math.min(settings.surfaceTendrilMaxItems, donorPool.length);
  const targetCenterDistance = enclosure.radius - item.radius;
  const anchorPool = anchors.slice(0, Math.min(12, anchors.length));

  for (let anchorIndex = 0; anchorIndex < anchorPool.length; anchorIndex += 1) {
    const anchor = anchorPool[anchorIndex];
    const radial = normalized(subtract(anchor.position, enclosure.center));
    if (!radial) continue;
    for (let directionAttempt = 0; directionAttempt < 4; directionAttempt += 1) {
      const direction = directionAttempt === 0
        ? radial
        : normalized(add(
          radial,
          scaled(
            fibonacciDirection(
              mix32(seed ^ Math.imul(anchor.index + 1, 0x9e3779b1) ^ directionAttempt) & 4095,
              directionAttempt * GOLDEN_ANGLE
            ),
            0.16
          )
        ));
      if (!direction) continue;
      const targetPosition = addScaled(enclosure.center, direction, targetCenterDistance);
      const anchorToTarget = distance(anchor.position, targetPosition);
      let maximumPath = anchor.radius + item.radius + settings.categoryContactGap;
      let donorCount = 0;
      while (donorCount < maximumDonors && maximumPath < anchorToTarget - 1e-9) {
        maximumPath += donorPool[donorCount].radius * 2 + settings.categoryContactGap;
        donorCount += 1;
      }
      if (!donorCount || maximumPath < anchorToTarget - 1e-8) continue;
      const donors = donorPool.slice(0, donorCount);
      const originalItemPosition = item.position;
      const originalDonorPositions = donors.map((donor) => donor.position);
      spatial.remove(item);
      donors.forEach((donor) => spatial.remove(donor));
      const committed = [];
      let previous = anchor;
      let failed = false;
      const lineDirection = normalized(subtract(targetPosition, anchor.position));
      for (let donorIndex = 0; donorIndex < donors.length - 1; donorIndex += 1) {
        const donor = donors[donorIndex];
        donor.position = addScaled(
          previous.position,
          lineDirection,
          previous.radius + donor.radius + settings.categoryContactGap
        );
        if (!insideEnclosure(donor.position, donor.radius, enclosure, settings.collisionTolerance)
          || spatial.collides(
            donor.position,
            donor.radius,
            settings.collisionTolerance,
            null,
            donor.row.clusterKey,
            sameCategoryGap,
            interCategoryGap
          )) {
          failed = true;
          break;
        }
        spatial.add(donor);
        committed.push(donor);
        previous = donor;
      }

      let lastDonor = null;
      if (!failed) {
        lastDonor = donors[donors.length - 1];
        const positions = fixedDistanceCircleCandidates(
          previous.position,
          previous.radius + lastDonor.radius + settings.categoryContactGap,
          targetPosition,
          lastDonor.radius + item.radius + settings.categoryContactGap,
          20,
          seed / UINT32_RANGE * TAU
        );
        const acceptedPosition = positions.find((position) => (
          insideEnclosure(position, lastDonor.radius, enclosure, settings.collisionTolerance)
          && !spatial.collides(
            position,
            lastDonor.radius,
            settings.collisionTolerance,
            null,
            lastDonor.row.clusterKey,
            sameCategoryGap,
            interCategoryGap
          )
        ));
        if (!acceptedPosition) failed = true;
        else {
          lastDonor.position = acceptedPosition;
          spatial.add(lastDonor);
          committed.push(lastDonor);
        }
      }

      if (!failed) {
        item.position = targetPosition;
        if (spatial.collides(
          item.position,
          item.radius,
          settings.collisionTolerance,
          null,
          item.row.clusterKey,
          sameCategoryGap,
          interCategoryGap
        )) {
          failed = true;
        } else {
          spatial.add(item);
          return { donorCount: donors.length };
        }
      }

      committed.forEach((donor) => spatial.remove(donor));
      item.position = originalItemPosition;
      spatial.add(item);
      donors.forEach((donor, index) => {
        donor.position = originalDonorPositions[index];
        spatial.add(donor);
      });
    }
  }
  return null;
}

function tangentNeighborsAt(position, radius, clusterKey, spatial, settings, ignored = null) {
  const tolerance = Math.max(settings.collisionTolerance, 1e-7);
  const maximumGap = Math.max(
    settings.gap,
    settings.categoryContactGap,
    settings.categoryInterClusterGap
  );
  const same = [];
  const crossCategory = [];
  const all = [];
  spatial.forEachNeighbor(position, radius, maximumGap + tolerance, (other) => {
    if (other === ignored || ignored?.has?.(other)) return true;
    const otherKey = other.row?.clusterKey ?? sourceClusterKey(other);
    const target = radius + other.radius + categoryPairGap(clusterKey, otherKey, settings);
    if (Math.abs(distance(position, other.position) - target)
      > tolerance * Math.max(1, target)) return true;
    all.push(other);
    if (clusterKey != null && otherKey != null && clusterKey !== otherKey) crossCategory.push(other);
    else same.push(other);
    return true;
  });
  return { all, same, crossCategory };
}

function revalidateRequiredGeometry(
  placed,
  spatial,
  enclosure,
  settings,
  stats,
  { protect = false, throwOnFailure = true } = {}
) {
  stats.requiredContactRules = 0;
  stats.requiredContactRulesSatisfied = 0;
  stats.requiredContactIdRules = 0;
  stats.requiredContactIdRulesSatisfied = 0;
  stats.requiredContactClusterRules = 0;
  stats.requiredContactClusterRulesSatisfied = 0;
  stats.requiredShellContactRules = 0;
  stats.requiredShellContactRulesSatisfied = 0;
  stats.requiredOppositeShellRules = 0;
  stats.requiredOppositeShellRulesSatisfied = 0;
  stats.requiredContactExtraContacts = 0;
  stats.requiredContactMeanBoundaryDistance = 0;
  stats.requiredContactMaxBoundaryDistance = 0;

  const byId = new Map(placed.map((item) => [item.row.idKey, item]));
  const clusterCounts = new Map();
  for (const item of placed) {
    const key = item.row.clusterKey;
    if (key != null) clusterCounts.set(key, (clusterCounts.get(key) || 0) + 1);
  }

  const failures = [];
  const boundaryDistances = [];
  for (const item of placed) {
    const requiredIds = item.row.requiredContactIds || [];
    // A cluster requirement is active whenever another sphere from that
    // cluster exists. Missing data does not invent a geometric relationship.
    const requiredClusters = (item.row.requiredContactClusters || []).filter((clusterKey) => (
      (clusterCounts.get(clusterKey) || 0) > Number(item.row.clusterKey === clusterKey)
    ));
    const requiresShell = item.row.requiredShellContact === true;
    const oppositeAnchor = item.row.requiredOppositeShellContactId == null
      ? null
      : byId.get(item.row.requiredOppositeShellContactId);
    if (!requiresShell && !requiredIds.length && !requiredClusters.length && !oppositeAnchor) continue;

    stats.requiredContactRules += 1;
    if (requiredIds.length) stats.requiredContactIdRules += 1;
    if (requiredClusters.length) stats.requiredContactClusterRules += 1;
    if (requiresShell) stats.requiredShellContactRules += 1;
    if (oppositeAnchor) stats.requiredOppositeShellRules += 1;

    const neighbors = tangentNeighborsAt(
      item.position,
      item.radius,
      item.row.clusterKey,
      spatial,
      settings,
      item
    ).all;
    const neighborIds = new Set(neighbors.map((neighbor) => neighbor.row.idKey));
    const neighborClusters = new Set(neighbors.map((neighbor) => neighbor.row.clusterKey));
    const idsSatisfied = requiredIds.every((idKey) => neighborIds.has(idKey));
    const clustersSatisfied = requiredClusters.every((clusterKey) => neighborClusters.has(clusterKey));
    const shellTolerance = Math.max(settings.collisionTolerance, 1e-7)
      * Math.max(1, enclosure.radius);
    const shellSatisfied = !requiresShell || boundaryDistance(item, enclosure) <= shellTolerance;
    let oppositeSatisfied = !oppositeAnchor;
    if (oppositeAnchor) {
      const itemDirection = normalized(subtract(item.position, enclosure.center));
      const anchorDirection = normalized(subtract(oppositeAnchor.position, enclosure.center));
      oppositeSatisfied = Boolean(
        itemDirection
        && anchorDirection
        && boundaryDistance(item, enclosure) <= shellTolerance
        && boundaryDistance(oppositeAnchor, enclosure) <= shellTolerance
        && dot(itemDirection, anchorDirection) <= -1 + 1e-8
      );
      if (oppositeSatisfied) stats.requiredOppositeShellRulesSatisfied += 1;
    }

    if (idsSatisfied && requiredIds.length) stats.requiredContactIdRulesSatisfied += 1;
    if (clustersSatisfied && requiredClusters.length) stats.requiredContactClusterRulesSatisfied += 1;
    if (shellSatisfied && requiresShell) stats.requiredShellContactRulesSatisfied += 1;
    if (requiredClusters.length) {
      const itemBoundaryDistance = boundaryDistance(item, enclosure);
      boundaryDistances.push(itemBoundaryDistance);
      stats.requiredContactExtraContacts += Math.max(
        0,
        neighbors.length - requiredIds.length - requiredClusters.length
      );
    }

    const satisfied = idsSatisfied && clustersSatisfied && shellSatisfied && oppositeSatisfied;
    if (satisfied) stats.requiredContactRulesSatisfied += 1;
    else {
      const reasons = [];
      if (!idsSatisfied) reasons.push(`ids ${requiredIds.filter((idKey) => !neighborIds.has(idKey)).join(",")}`);
      if (!clustersSatisfied) {
        reasons.push(`clusters ${requiredClusters.filter((key) => !neighborClusters.has(key)).join(",")}`);
      }
      if (!shellSatisfied) reasons.push("outer shell");
      if (!oppositeSatisfied) reasons.push(`opposite shell ${item.row.requiredOppositeShellContactId}`);
      failures.push(`${item.row.idKey}: ${reasons.join(" + ")}`);
    }

    if (protect && satisfied) {
      item.hardConstraintProtected = true;
      if (oppositeAnchor) oppositeAnchor.hardConstraintProtected = true;
      for (const neighbor of neighbors) {
        if (requiredIds.includes(neighbor.row.idKey)
          || requiredClusters.includes(neighbor.row.clusterKey)) {
          neighbor.hardConstraintProtected = true;
        }
      }
    }
  }

  stats.requiredContactMeanBoundaryDistance = boundaryDistances.length
    ? boundaryDistances.reduce((sum, value) => sum + value, 0) / boundaryDistances.length
    : 0;
  stats.requiredContactMaxBoundaryDistance = boundaryDistances.length
    ? Math.max(...boundaryDistances)
    : 0;
  if (failures.length && throwOnFailure) {
    throw new Error(`Hard packing constraint failed: ${failures.join("; ")}`);
  }
  return failures;
}

/*
 * A surface displacement can remove a whole patch from a densely connected
 * colour region. Repacking every removed sphere with one new contact keeps the
 * moved spheres connected, but it cannot by itself reconnect a patch that was
 * attached through that removed set. This bounded post-pass repairs only those
 * rare cuts: one non-articulation sphere from each smaller component is moved
 * into an exact two-contact bridge between that component and the largest one.
 * No radius change, recolouring, global relaxation, or all-pairs scan is used.
 */
function repairCategoryConnectivity(placed, spatial, enclosure, settings, stats) {
  stats.categoryRepairComponentsBefore = 0;
  stats.categoryRepairMoves = 0;
  stats.categoryRepairUnresolved = 0;
  if (!settings.categoryClustering || !settings.categoryRepairMaxComponents) return;

  const tolerance = Math.max(settings.collisionTolerance, 1e-7);
  const adjacency = Array.from({ length: placed.length }, () => []);
  const parent = Int32Array.from({ length: placed.length }, (_, index) => index);
  const componentSize = new Int32Array(placed.length);
  componentSize.fill(1);
  const findRoot = (sourceIndex) => {
    let index = sourceIndex;
    while (parent[index] !== index) index = parent[index];
    const root = index;
    index = sourceIndex;
    while (parent[index] !== index) {
      const next = parent[index];
      parent[index] = root;
      index = next;
    }
    return root;
  };
  const join = (firstIndex, secondIndex) => {
    let firstRoot = findRoot(firstIndex);
    let secondRoot = findRoot(secondIndex);
    if (firstRoot === secondRoot) return;
    if (componentSize[firstRoot] < componentSize[secondRoot]) {
      [firstRoot, secondRoot] = [secondRoot, firstRoot];
    }
    parent[secondRoot] = firstRoot;
    componentSize[firstRoot] += componentSize[secondRoot];
  };

  // Use wrappers so this diagnostic hash cannot overwrite the live spatial
  // bookkeeping stored on each placed item.
  const contactHash = new MultiLevelSpatialHash(Math.max(
    settings.gap,
    settings.categoryContactGap,
    settings.categoryInterClusterGap
  ));
  for (const item of placed) {
    if (item.row.clusterKey == null) continue;
    const wrapper = {
      position: item.position,
      radius: item.radius,
      clusterKey: item.row.clusterKey,
      placedIndex: item.index
    };
    contactHash.forEachNeighbor(
      item.position,
      item.radius,
      settings.categoryContactGap + tolerance,
      (other) => {
        if (other.clusterKey !== item.row.clusterKey) return true;
        const target = item.radius + other.radius + settings.categoryContactGap;
        if (Math.abs(distance(item.position, other.position) - target)
          > tolerance * Math.max(1, target)) return true;
        adjacency[item.index].push(other.placedIndex);
        adjacency[other.placedIndex].push(item.index);
        join(item.index, other.placedIndex);
        return true;
      }
    );
    contactHash.add(wrapper);
  }

  const categoryComponents = new Map();
  for (const item of placed) {
    const key = item.row.clusterKey;
    if (key == null) continue;
    let roots = categoryComponents.get(key);
    if (!roots) {
      roots = new Map();
      categoryComponents.set(key, roots);
    }
    const root = findRoot(item.index);
    const members = roots.get(root);
    if (members) members.push(item.index);
    else roots.set(root, [item.index]);
  }

  const componentMark = new Int32Array(placed.length);
  let mark = 0;
  const removableWithoutCut = (candidateIndex, members) => {
    if (members.length <= 1) return true;
    mark += 1;
    for (const memberIndex of members) componentMark[memberIndex] = mark;
    let start = members[0];
    if (start === candidateIndex) start = members[1];
    const seen = new Set([start]);
    const queue = [start];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor];
      for (const neighbor of adjacency[current]) {
        if (neighbor === candidateIndex || componentMark[neighbor] !== mark || seen.has(neighbor)) continue;
        seen.add(neighbor);
        queue.push(neighbor);
      }
    }
    return seen.size === members.length - 1;
  };

  const [sameCategoryGap, interCategoryGap] = categoryCollisionArguments(settings);
  const movedBridges = new Set();
  let repairAttempts = 0;
  for (const [key, roots] of categoryComponents) {
    const components = [...roots.values()].sort((first, second) => (
      second.length - first.length || first[0] - second[0]
    ));
    stats.categoryRepairComponentsBefore += components.length;
    if (components.length <= 1) continue;
    const baseMainMembers = components[0].slice();
    const mainMembers = baseMainMembers.slice();
    const mainSet = new Set(mainMembers);

    for (let componentIndex = 1; componentIndex < components.length; componentIndex += 1) {
      if (repairAttempts >= settings.categoryRepairMaxComponents) {
        stats.categoryRepairUnresolved += components.length - componentIndex;
        break;
      }
      repairAttempts += 1;
      const minorMembers = components[componentIndex];
      const minorSet = new Set(minorMembers);
      const donorCandidates = minorMembers.filter((index) => {
        const candidate = placed[index];
        return candidate.row.surfacePriority <= 0
          && !candidate.categoryBridge
          && !candidate.hardConstraintProtected
          && !movedBridges.has(index)
          && candidate._spatialKey != null;
      }).sort((firstIndex, secondIndex) => (
        adjacency[firstIndex].length - adjacency[secondIndex].length
        || placed[secondIndex].radius - placed[firstIndex].radius
        || firstIndex - secondIndex
      ));
      const boundedDonors = donorCandidates.slice(0, settings.categoryRepairDonorCount);
      let repaired = false;

      for (const donorIndex of boundedDonors) {
        const donor = placed[donorIndex];
        if (!removableWithoutCut(donorIndex, minorMembers)) continue;
        const oldPosition = donor.position;

        // A singleton has no old side to preserve: place it at any free exact
        // contact on the main component, still inside the fixed enclosure.
        if (minorMembers.length === 1) {
          const selectedMain = selectIndices(
            mainMembers.length,
            Math.min(settings.categoryRepairAnchorCount, mainMembers.length),
            mix32(settings.seed ^ hashString(key) ^ donorIndex),
            [mainMembers.length - 1, 0]
          ).map((index) => mainMembers[index]);
          spatial.remove(donor);
          let accepted = null;
          for (const mainIndex of selectedMain) {
            const anchor = placed[mainIndex];
            const tangentDistance = anchor.radius + donor.radius + settings.categoryContactGap;
            for (let sample = 0; sample < settings.categoryRepairSamples; sample += 1) {
              const direction = fibonacciDirection(
                mix32(settings.seed ^ donorIndex ^ Math.imul(mainIndex + 1, 0x9e3779b1) ^ sample) & 4095,
                sample * GOLDEN_ANGLE
              );
              const position = addScaled(anchor.position, direction, tangentDistance);
              if (!insideEnclosure(position, donor.radius, enclosure, tolerance)) continue;
              if (spatial.collides(
                position,
                donor.radius,
                settings.collisionTolerance,
                null,
                donor.row.clusterKey,
                sameCategoryGap,
                interCategoryGap
              )) continue;
              accepted = position;
              break;
            }
            if (accepted) break;
          }
          if (accepted) {
            donor.position = accepted;
            spatial.add(donor);
            repaired = true;
          } else {
            donor.position = oldPosition;
            spatial.add(donor);
          }
        } else {
          const minorAnchors = adjacency[donorIndex]
            .filter((index) => minorSet.has(index))
            .sort((first, second) => first - second)
            .slice(0, 8);
          for (const minorIndex of minorAnchors) {
            const minorAnchor = placed[minorIndex];
            const nearbyMain = [];
            spatial.forEachNeighbor(
              minorAnchor.position,
              minorAnchor.radius + donor.radius * 2 + settings.categoryContactGap * 2,
              settings.categoryContactGap + tolerance,
              (other) => {
                if (other !== donor && other.row?.clusterKey === key && mainSet.has(other.index)) {
                  const centerDistance = distance(minorAnchor.position, other.position);
                  const maximumSpan = minorAnchor.radius + other.radius
                    + donor.radius * 2 + settings.categoryContactGap * 2;
                  const minimumSpan = Math.abs(minorAnchor.radius - other.radius);
                  if (centerDistance <= maximumSpan + tolerance
                    && centerDistance >= minimumSpan - tolerance) {
                    nearbyMain.push({ item: other, slack: maximumSpan - centerDistance });
                  }
                }
                return true;
              }
            );
            nearbyMain.sort((first, second) => (
              first.slack - second.slack || first.item.index - second.item.index
            ));
            if (!nearbyMain.length) continue;
            spatial.remove(donor);
            let accepted = null;
            for (const { item: mainAnchor } of nearbyMain.slice(0, settings.categoryRepairAnchorCount)) {
              const phase = TAU * (mix32(
                settings.seed ^ donorIndex ^ Math.imul(minorIndex + 1, 0x85ebca6b)
                  ^ Math.imul(mainAnchor.index + 1, 0x27d4eb2d)
              ) / UINT32_RANGE);
              const positions = pairContactCandidates(
                minorAnchor,
                mainAnchor,
                donor.radius,
                settings.categoryContactGap,
                settings.categoryRepairSamples,
                phase
              );
              accepted = positions.find((position) => (
                insideEnclosure(position, donor.radius, enclosure, tolerance)
                && !spatial.collides(
                  position,
                  donor.radius,
                  settings.collisionTolerance,
                  null,
                  donor.row.clusterKey,
                  sameCategoryGap,
                  interCategoryGap
                )
              ));
              if (accepted) break;
            }
            if (accepted) {
              donor.position = accepted;
              spatial.add(donor);
              repaired = true;
              break;
            }
            donor.position = oldPosition;
            spatial.add(donor);
          }
        }
        if (!repaired) continue;
        movedBridges.add(donorIndex);
        stats.categoryRepairMoves += 1;
        for (const memberIndex of minorMembers) {
          if (!mainSet.has(memberIndex)) {
            mainSet.add(memberIndex);
            mainMembers.push(memberIndex);
          }
        }
        break;
      }

      // A priority-only island (for example a Burn pair) cannot donate one of
      // its own spheres without losing the surface guarantee. Borrow a safe
      // ordinary sphere from the original main component instead. It is moved
      // to a two-contact bridge, so both its source and destination remain one
      // component.
      if (!repaired) {
        const mainDonorPool = baseMainMembers.filter((index) => {
          const candidate = placed[index];
          return candidate.row.surfacePriority <= 0
            && !candidate.categoryBridge
            && !candidate.hardConstraintProtected
            && !movedBridges.has(index)
            && candidate._spatialKey != null;
        }).sort((firstIndex, secondIndex) => (
          placed[secondIndex].radius - placed[firstIndex].radius || firstIndex - secondIndex
        ));
        const mainDonorIndices = selectIndices(
          mainDonorPool.length,
          Math.min(settings.categoryRepairDonorCount, mainDonorPool.length),
          mix32(settings.seed ^ hashString(key) ^ componentIndex ^ 0xb0110),
          [0, mainDonorPool.length - 1, Math.floor(mainDonorPool.length * 0.5)]
        ).map((index) => mainDonorPool[index]);
        const minorAnchors = minorMembers.slice().sort((firstIndex, secondIndex) => (
          placed[secondIndex].row.surfacePriority - placed[firstIndex].row.surfacePriority
          || placed[secondIndex].radius - placed[firstIndex].radius
          || firstIndex - secondIndex
        )).slice(0, 8);

        for (const donorIndex of mainDonorIndices) {
          if (!removableWithoutCut(donorIndex, baseMainMembers)) continue;
          const donor = placed[donorIndex];
          const oldPosition = donor.position;
          for (const minorIndex of minorAnchors) {
            const minorAnchor = placed[minorIndex];
            const nearbyMain = [];
            spatial.forEachNeighbor(
              minorAnchor.position,
              minorAnchor.radius + donor.radius * 2 + settings.categoryContactGap * 2,
              settings.categoryContactGap + tolerance,
              (other) => {
                if (other !== donor && other.row?.clusterKey === key && mainSet.has(other.index)) {
                  const centerDistance = distance(minorAnchor.position, other.position);
                  const maximumSpan = minorAnchor.radius + other.radius
                    + donor.radius * 2 + settings.categoryContactGap * 2;
                  const minimumSpan = Math.abs(minorAnchor.radius - other.radius);
                  if (centerDistance <= maximumSpan + tolerance
                    && centerDistance >= minimumSpan - tolerance) {
                    nearbyMain.push({ item: other, slack: maximumSpan - centerDistance });
                  }
                }
                return true;
              }
            );
            nearbyMain.sort((first, second) => (
              first.slack - second.slack || first.item.index - second.item.index
            ));
            if (!nearbyMain.length) continue;
            spatial.remove(donor);
            let accepted = null;
            for (const { item: mainAnchor } of nearbyMain.slice(0, settings.categoryRepairAnchorCount)) {
              const phase = TAU * (mix32(
                settings.seed ^ donorIndex ^ Math.imul(minorIndex + 1, 0x165667b1)
                  ^ Math.imul(mainAnchor.index + 1, 0x85ebca6b)
              ) / UINT32_RANGE);
              const positions = pairContactCandidates(
                minorAnchor,
                mainAnchor,
                donor.radius,
                settings.categoryContactGap,
                settings.categoryRepairSamples,
                phase
              );
              accepted = positions.find((position) => (
                insideEnclosure(position, donor.radius, enclosure, tolerance)
                && !spatial.collides(
                  position,
                  donor.radius,
                  settings.collisionTolerance,
                  null,
                  donor.row.clusterKey,
                  sameCategoryGap,
                  interCategoryGap
                )
              ));
              if (accepted) break;
            }
            if (accepted) {
              donor.position = accepted;
              spatial.add(donor);
              repaired = true;
              break;
            }
            donor.position = oldPosition;
            spatial.add(donor);
          }
          if (!repaired) continue;
          movedBridges.add(donorIndex);
          stats.categoryRepairMoves += 1;
          for (const memberIndex of minorMembers) {
            if (!mainSet.has(memberIndex)) {
              mainSet.add(memberIndex);
              mainMembers.push(memberIndex);
            }
          }
          break;
        }
      }
      if (!repaired) stats.categoryRepairUnresolved += 1;
    }
  }
}

function prioritizeSurfaceItems(placed, spatial, enclosure, settings, stats, phase = "final") {
  const prepack = phase === "prepack";
  const allPriorityItems = placed.filter((item) => item.row.surfacePriority > 0).sort((first, second) => (
    second.row.surfacePriority - first.row.surfacePriority
    || second.radius - first.radius
    || (first.row.idKey < second.row.idKey ? -1 : first.row.idKey > second.row.idKey ? 1 : 0)
  ));
  const priorityItems = prepack
    ? allPriorityItems.filter((item) => !item.surfacePrepacked)
    : allPriorityItems;
  const surfaceBand = settings.surfaceBand == null
    ? Math.max(settings.gap * 1.5, enclosure.radius * settings.surfaceBandRatio)
    : settings.surfaceBand;
  stats.surfacePriorityCount = prepack ? priorityItems.length : allPriorityItems.length;
  stats.surfacePrioritySatisfied = 0;
  stats.surfacePriorityMoved = prepack ? 0 : (stats.surfacePriorityPrepackMoves || 0);
  stats.surfacePriorityLateMoves = 0;
  stats.surfacePriorityDisplacements = 0;
  stats.surfacePriorityTransactions = 0;
  stats.surfacePriorityTendrils = 0;
  stats.surfacePriorityTendrilItems = 0;
  stats.surfacePriorityRejectedNoImprovement = 0;
  stats.surfacePriorityBand = surfaceBand;
  stats.surfaceEnclosingRadiusBefore = enclosure.radius;
  stats.surfaceEnclosingRadiusAfter = enclosure.radius;
  if (!settings.surfacePriorityEnabled || !priorityItems.length) {
    stats.surfacePrioritySatisfied = priorityItems.filter((item) => boundaryDistance(item, enclosure) <= surfaceBand).length;
    const distances = priorityItems.map((item) => boundaryDistance(item, enclosure));
    stats.surfacePriorityMeanDistanceToBoundary = distances.length
      ? distances.reduce((sum, value) => sum + value, 0) / distances.length
      : 0;
    stats.surfacePriorityMaxDistanceToBoundary = distances.length ? Math.max(...distances) : 0;
    return;
  }

  // The completed quantitative packing is immutable. Surface priority is
  // established while descending placement still has only larger anchors;
  // this final phase measures visibility and never reopens the packing or
  // leaves a late relocation cavity.
  if (!prepack) {
    const distances = allPriorityItems.map((item) => boundaryDistance(item, enclosure));
    stats.surfacePrioritySatisfied = distances.filter((value) => value <= surfaceBand
      + settings.collisionTolerance * Math.max(1, enclosure.radius)).length;
    stats.surfacePriorityMeanDistanceToBoundary = distances.length
      ? distances.reduce((sum, value) => sum + value, 0) / distances.length
      : 0;
    stats.surfacePriorityMaxDistanceToBoundary = distances.length ? Math.max(...distances) : 0;
    stats.surfacePriorityPrepacked = allPriorityItems.filter((item) => item.surfacePrepacked).length;
    return;
  }

  const prioritySet = new Set(allPriorityItems);
  const processedPriorities = new Set();
  for (let priorityIndex = 0; priorityIndex < priorityItems.length; priorityIndex += 1) {
    const item = priorityItems[priorityIndex];
    // During descending placement, a landmark is already surrounded only by
    // larger spheres. Lock that valid position so all later, smaller wallets
    // fill around it; a place-then-move transaction would create a cavity.
    if (prepack) {
      item.surfacePrepacked = true;
      processedPriorities.add(item);
      continue;
    }
    if (!prepack && item.surfacePrepacked) {
      processedPriorities.add(item);
      continue;
    }
    const currentContacts = tangentNeighborsAt(
      item.position,
      item.radius,
      item.row.clusterKey,
      spatial,
      settings,
      item
    );
    const currentBoundaryGap = boundaryDistance(item, enclosure);
    const largestContact = (contacts) => contacts.reduce(
      (largest, contact) => !largest || contact.radius > largest.radius ? contact : largest,
      null
    );
    const primarySameAnchor = largestContact(currentContacts.same);
    const primaryCrossAnchor = largestContact(currentContacts.crossCategory);
    const priorityChainAnchors = settings.categoryClustering && item.row.clusterKey != null
      ? [...processedPriorities].filter((other) => other.row.clusterKey === item.row.clusterKey)
      : [];
    const ordinarySameAnchors = settings.categoryClustering && item.row.clusterKey != null
      ? placed.filter((other) => (
        other !== item
        && other.row.clusterKey === item.row.clusterKey
        && other.row.surfacePriority <= 0
      )).sort((first, second) => (
        distance(second.position, enclosure.center) + second.radius
        - distance(first.position, enclosure.center) - first.radius
        || first.index - second.index
      )).slice(0, settings.categoryAnchorCount * 6)
      : [];
    const aggregateAnchors = settings.categoryClustering
      && item.row.clusterKey != null
      && !priorityChainAnchors.length
      && !ordinarySameAnchors.length
      ? currentContacts.crossCategory
      : [];
    const requiredConnectionKind = priorityChainAnchors.length
      ? "chain"
      : ordinarySameAnchors.length
        ? "same"
        : aggregateAnchors.length
          ? "aggregate"
          : null;
    const requiredConnectionAnchors = requiredConnectionKind === "chain"
      ? priorityChainAnchors
      : requiredConnectionKind === "same"
        ? ordinarySameAnchors
        : aggregateAnchors;
    const alreadyCategoryConnected = !requiredConnectionAnchors.length || requiredConnectionAnchors.some((anchor) => {
      const target = anchor.radius + item.radius
        + categoryPairGap(item.row.clusterKey, anchor.row.clusterKey, settings);
      return Math.abs(distance(anchor.position, item.position) - target)
        <= Math.max(settings.collisionTolerance, 1e-7) * Math.max(1, target);
    });
    if (boundaryDistance(item, enclosure) <= surfaceBand && alreadyCategoryConnected) {
      if (prepack) item.surfacePrepacked = true;
      processedPriorities.add(item);
      continue;
    }
    const targetDistance = enclosure.radius - item.radius;
    if (!(targetDistance >= 0)) {
      if (prepack) item.surfacePrepacked = true;
      processedPriorities.add(item);
      continue;
    }
    const itemSeed = mix32(settings.seed ^ hashString(item.row.idKey) ^ Math.imul(priorityIndex + 1, 0x27d4eb2d));
    const currentDirection = normalized(subtract(item.position, enclosure.center));
    const candidates = [];
    const ignored = new Set([item]);
    const [sameCategoryGap, interCategoryGap] = categoryCollisionArguments(settings);
    const addSurfaceCandidate = (position, order, anchorKind = null) => {
      const centerDistance = distance(position, enclosure.center);
      const boundaryGap = targetDistance - centerDistance;
      if (boundaryGap < -settings.collisionTolerance * Math.max(1, enclosure.radius)) return;
      let apertureDirection = null;
      if (item.row.surfaceAperture > 0) {
        apertureDirection = normalized(subtract(position, enclosure.center));
        if (!apertureDirection) return;
        const apertureCenter = addScaled(position, apertureDirection, item.radius);
        if (spatial.collides(
          apertureCenter,
          item.radius * item.row.surfaceAperture,
          settings.collisionTolerance,
          ignored
        )) return;
      }
      const blockers = spatial.overlaps(
        position,
        item.radius,
        settings.collisionTolerance,
        ignored,
        settings.surfaceMaxDisplacements + 1,
        item.row.clusterKey,
        sameCategoryGap,
        interCategoryGap
      );
      if (blockers.some((blocker) => prioritySet.has(blocker) || blocker.categoryBridge)) return;
      if (blockers.length > settings.surfaceMaxDisplacements) return;
      const contacts = tangentNeighborsAt(
        position,
        item.radius,
        item.row.clusterKey,
        spatial,
        settings,
        item
      );
      candidates.push({
        position,
        blockers,
        order,
        boundaryGap: Math.max(0, boundaryGap),
        contactCount: contacts.all.length,
        sameContact: contacts.same.length > 0,
        aggregateContact: contacts.crossCategory.length > 0,
        preservesPrimarySame: !primarySameAnchor || contacts.same.includes(primarySameAnchor),
        preservesPrimaryCross: !primaryCrossAnchor || contacts.crossCategory.includes(primaryCrossAnchor),
        priorityChainContact: anchorKind === "chain",
        apertureDirection
      });
    };

    if (settings.categoryClustering && item.row.clusterKey != null) {
      const connectionAnchors = [
        ...priorityChainAnchors.map((anchor) => ({ anchor, kind: "chain" })),
        ...ordinarySameAnchors.map((anchor) => ({ anchor, kind: "same" })),
        ...aggregateAnchors.map((anchor) => ({ anchor, kind: "aggregate" }))
      ];
      const anchorIndices = selectIndices(
        connectionAnchors.length,
        Math.min(settings.categoryAnchorCount * 2, connectionAnchors.length),
        mix32(itemSeed ^ 0x5face),
        [
          ...Array.from(
            { length: priorityChainAnchors.length },
            (_, index) => priorityChainAnchors.length - 1 - index
          ),
          connectionAnchors.length - 1,
          connectionAnchors.length - 2,
          0
        ]
      );
      for (const anchorIndex of anchorIndices) {
        const { anchor, kind } = connectionAnchors[anchorIndex];
        const phase = TAU * (mix32(itemSeed ^ Math.imul(anchor.index + 1, 0x165667b1)) / UINT32_RANGE);
        [1, 0.97, 0.94, 0.9, 0.85].forEach((radialFactor, radialIndex) => {
          const positions = fixedDistanceCircleCandidates(
            enclosure.center,
            targetDistance * radialFactor,
            anchor.position,
            anchor.radius + item.radius + categoryPairGap(item.row.clusterKey, anchor.row.clusterKey, settings),
            Math.max(12, settings.categoryAnchorDirections * 3),
            phase + radialIndex * GOLDEN_ANGLE
          );
          positions.forEach((position, index) => addSurfaceCandidate(
            position,
            -100000 + radialIndex * 10000 + anchorIndex * 16 + index,
            kind
          ));
        });
      }

      // Preserve a semantically important two-sided bridge while rotating it
      // toward the outermost collision-free point of its exact contact circle.
      const bridgeSame = currentContacts.same.slice(0, 6);
      const bridgeCross = currentContacts.crossCategory.slice(0, 6);
      for (let sameIndex = 0; sameIndex < bridgeSame.length; sameIndex += 1) {
        for (let crossIndex = 0; crossIndex < bridgeCross.length; crossIndex += 1) {
          const sameAnchor = bridgeSame[sameIndex];
          const crossAnchor = bridgeCross[crossIndex];
          const phase = TAU * (mix32(
            itemSeed
              ^ Math.imul(sameAnchor.index + 1, 0x85ebca6b)
              ^ Math.imul(crossAnchor.index + 1, 0x27d4eb2d)
          ) / UINT32_RANGE);
          const positions = pairContactCandidates(
            sameAnchor,
            crossAnchor,
            item.radius,
            categoryPairGap(item.row.clusterKey, sameAnchor.row.clusterKey, settings),
            Math.max(20, settings.categoryAnchorDirections * 5),
            phase,
            categoryPairGap(item.row.clusterKey, crossAnchor.row.clusterKey, settings)
          );
          positions.forEach((position, index) => addSurfaceCandidate(
            position,
            -200000 + sameIndex * 1000 + crossIndex * 100 + index,
            "same"
          ));
        }
      }
    }
    for (let candidateIndex = 0; candidateIndex < settings.surfaceCandidateBudget; candidateIndex += 1) {
      const direction = candidateIndex === 0 && currentDirection
        ? currentDirection
        : fibonacciDirection(
          mix32(itemSeed ^ Math.imul(candidateIndex + 1, 0x9e3779b1)) & 4095,
          itemSeed / UINT32_RANGE * TAU
        );
      const position = addScaled(enclosure.center, direction, targetDistance);
      addSurfaceCandidate(position, candidateIndex);
    }
    candidates.sort((first, second) => (
      Number(second.priorityChainContact) - Number(first.priorityChainContact)
      || first.boundaryGap - second.boundaryGap
      || second.contactCount - first.contactCount
      || Number(second.sameContact) - Number(first.sameContact)
      || Number(second.aggregateContact) - Number(first.aggregateContact)
      || first.blockers.length - second.blockers.length
      || first.blockers.reduce((sum, blocker) => sum + blocker.radius ** 3, 0)
        - second.blockers.reduce((sum, blocker) => sum + blocker.radius ** 3, 0)
      || first.order - second.order
    ));

    let displacementAttempts = 0;
    let surfaceMoved = false;
    for (const candidate of candidates) {
      const visibilityImprovementTolerance = Math.max(
        settings.collisionTolerance * Math.max(1, enclosure.radius),
        1e-8
      );
      if (candidate.boundaryGap >= currentBoundaryGap - visibilityImprovementTolerance) {
        stats.surfacePriorityRejectedNoImprovement += 1;
        continue;
      }
      if (candidate.contactCount < 1) continue;
      if (requiredConnectionKind === "chain" && !candidate.priorityChainContact) continue;
      if (requiredConnectionKind === "same" && !candidate.sameContact) continue;
      if (requiredConnectionKind === "aggregate" && !candidate.aggregateContact) continue;
      if (!candidate.preservesPrimarySame || !candidate.preservesPrimaryCross) continue;
      if (settings.categoryClustering) {
        // A fixed-radius cosmetic move may never cut the quantitative contact
        // graph. Multi-neighbour nodes and displaced blockers are potentially
        // articulating sets; keeping them compact is the safe bounded choice.
        if (candidate.blockers.length) continue;
        if (currentContacts.same.length > 1) continue;
        if (currentContacts.crossCategory.length && !candidate.aggregateContact) continue;
      }
      if (candidate.blockers.length && displacementAttempts >= settings.surfaceDisplacementAttempts) continue;
      if (candidate.blockers.length) displacementAttempts += 1;
      const oldItemPosition = item.position;
      const oldApertureDirection = item.apertureDirection;
      const oldBlockerPositions = candidate.blockers.map((blocker) => ({ ...blocker.position }));
      spatial.remove(item);
      candidate.blockers.forEach((blocker) => spatial.remove(blocker));

      item.position = candidate.position;
      if (candidate.apertureDirection) item.apertureDirection = candidate.apertureDirection;
      if (spatial.collides(
        item.position,
        item.radius,
        settings.collisionTolerance,
        null,
        item.row.clusterKey,
        sameCategoryGap,
        interCategoryGap
      )) {
        item.position = oldItemPosition;
        item.apertureDirection = oldApertureDirection;
        spatial.add(item);
        candidate.blockers.forEach((blocker, index) => {
          blocker.position = oldBlockerPositions[index];
          spatial.add(blocker);
        });
        continue;
      }
      spatial.add(item);

      const repacked = repackDisplacedItems({
        displaced: candidate.blockers,
        vacancyPositions: [oldItemPosition, ...oldBlockerPositions],
        cavity: { center: oldItemPosition, radius: item.radius },
        placed,
        spatial,
        enclosure,
        settings,
        seed: itemSeed
      });
      if (!repacked.success) {
        repacked.committed.forEach((blocker) => spatial.remove(blocker));
        spatial.remove(item);
        item.position = oldItemPosition;
        item.apertureDirection = oldApertureDirection;
        spatial.add(item);
        candidate.blockers.forEach((blocker, index) => {
          blocker.position = oldBlockerPositions[index];
          spatial.add(blocker);
        });
        continue;
      }

      stats.surfacePriorityMoved += 1;
      if (!prepack) stats.surfacePriorityLateMoves += 1;
      stats.surfacePriorityDisplacements += candidate.blockers.length;
      if (candidate.blockers.length) stats.surfacePriorityTransactions += 1;
      surfaceMoved = true;
      break;
    }
    if (!surfaceMoved && requiredConnectionAnchors.length) {
      const tendril = trySurfaceTendril({
        item,
        anchors: requiredConnectionAnchors,
        placed,
        spatial,
        enclosure,
        settings,
        seed: itemSeed
      });
      if (tendril) {
        if (item.row.surfaceAperture > 0) {
          item.apertureDirection = normalized(subtract(item.position, enclosure.center))
            || item.apertureDirection;
        }
        stats.surfacePriorityMoved += 1;
        if (!prepack) stats.surfacePriorityLateMoves += 1;
        stats.surfacePriorityTendrils += 1;
        stats.surfacePriorityTendrilItems += tendril.donorCount;
        surfaceMoved = true;
      }
    }
    if (prepack) item.surfacePrepacked = true;
    processedPriorities.add(item);
    // If all bounded attempts fail, keeping the valid compact position is the
    // only allowed fallback; the enclosing radius is never expanded here.
  }

  const distances = priorityItems.map((item) => boundaryDistance(item, enclosure));
  stats.surfacePrioritySatisfied = distances.filter((value) => value <= surfaceBand
    + settings.collisionTolerance * Math.max(1, enclosure.radius)).length;
  stats.surfacePriorityMeanDistanceToBoundary = distances.reduce((sum, value) => sum + value, 0) / distances.length;
  stats.surfacePriorityMaxDistanceToBoundary = Math.max(...distances);
  if (!prepack) {
    stats.surfacePriorityPrepacked = allPriorityItems.filter((item) => item.surfacePrepacked).length;
  }
}

/**
 * Pack spheres in descending radius order.
 *
 * @param {Array<{id: string|number, radius: number}>} items
 * @param {object} [options]
 * @returns {{items: Array, center: {x:number,y:number,z:number}, gravityCenter: {x:number,y:number,z:number}, radius:number, stats: object}}
 */
function packSpheresPass(items, options = {}) {
  const settings = normalizeOptions(options);
  const rows = normalizeItems(items);
  if (!rows.length) {
    return {
      items: [],
      center: { x: 0, y: 0, z: 0 },
      gravityCenter: { x: 0, y: 0, z: 0 },
      radius: 0,
      stats: {
        count: 0,
        enclosingRadius: 0,
        candidateChecks: 0,
        interiorPlacements: 0,
        growthPlacements: 0,
        fallbackPlacements: 0,
        singleContactPlacements: 0,
        multiContactPlacements: 0,
        tripleContactPlacements: 0,
        maxOverlap: 0,
        enclosureTighteningEnabled: settings.enclosureTightening,
        enclosingRadiusBeforeTightening: 0,
        enclosingRadiusAfterTightening: 0,
        enclosureTighteningImprovement: 0,
        enclosureTighteningCenterShift: 0,
        enclosureTighteningIterationsUsed: 0,
        surfacePriorityCount: 0,
        surfacePrioritySatisfied: 0,
        surfacePriorityMoved: 0,
        surfacePriorityPrepacked: 0,
        surfacePriorityPrepackMoves: 0,
        surfacePriorityLateMoves: 0,
        surfaceSoftAperturePlacements: 0,
        surfacePriorityDisplacements: 0,
        surfacePriorityTransactions: 0,
        surfacePriorityTendrils: 0,
        surfacePriorityTendrilItems: 0,
        surfacePriorityRejectedNoImprovement: 0,
        surfacePriorityBand: 0,
        surfacePriorityMeanDistanceToBoundary: 0,
        surfacePriorityMaxDistanceToBoundary: 0,
        surfaceEnclosingRadiusBefore: 0,
        surfaceEnclosingRadiusAfter: 0,
        categoryClusteringEnabled: settings.categoryClustering,
        categoryCount: 0,
        categoryItemCount: 0,
        categoryConnectedPlacements: 0,
        categoryDisconnectedPlacements: 0,
        categorySeedContacts: 0,
        categorySameContacts: 0,
        categoryCrossContacts: 0,
        categoryComponentCount: 0,
        categoryConnectedCategoryCount: 0,
        categoryContactedItemRatio: 0,
        categorySameContactedItemRatio: 0,
        categoryMultiContactItemRatio: 0,
        categoryLargestComponentItemRatio: 0,
        categoryAdjacencyCount: 0,
        categoryGraphComponentCount: 0,
        categoryAggregateConnected: true,
        categoryMultiItemCount: 0,
        categoryDockedMultiItemCount: 0,
        categoryAllMultiItemDocked: true,
        categoryLocality: 0,
        categoryRepairComponentsBefore: 0,
        categoryRepairMoves: 0,
        categoryRepairUnresolved: 0,
        requiredContactRules: 0,
        requiredContactRulesSatisfied: 0,
        requiredContactIdRules: 0,
        requiredContactIdRulesSatisfied: 0,
        requiredContactClusterRules: 0,
        requiredContactClusterRulesSatisfied: 0,
        requiredShellContactRules: 0,
        requiredShellContactRulesSatisfied: 0,
        requiredOppositeShellRules: 0,
        requiredOppositeShellRulesSatisfied: 0,
        requiredContactExtraContacts: 0,
        requiredContactMeanBoundaryDistance: 0,
        requiredContactMaxBoundaryDistance: 0,
        radialSizeBiasEnabled: settings.radialSizeBias > 0,
        radialSizeBiasEligibleCount: 0,
        radialSizeBiasInwardCount: 0,
        gravityCenterMode: "enclosure",
        gravitySurfaceGap: 0,
        hemispherePreferenceEnabled: false,
        hemispherePreferenceItemCount: 0,
        hemispherePreferenceDirectionalItemCount: 0,
        hemispherePreferenceEquatorItemCount: 0,
        hemispherePreferenceSatisfiedCount: 0,
        hemispherePreferenceSatisfiedRatio: 0,
        hemispherePreferenceMeanAlignment: 0,
        hemispherePreferenceMeanSignedAlignment: 0,
        hemispherePreferenceMeanAbsoluteEquatorDistance: 0,
        hemispherePreferenceMeanNormalizedEquatorDistance: 0,
        hemispherePreferencePreferredSideCount: 0,
        hemispherePreferenceOpposedSideCount: 0,
        hemispherePreferenceEquatorSatisfiedCount: 0,
        hemispherePreferenceAxis: null,
        hemispherePreferenceOrigin: null,
        hemispherePreferenceAxisConvention: "required-anchor-to-opposite-landmark",
        hemispherePreferenceBandRatio: settings.hemispherePreferenceBandRatio,
        outerClusterBiasItemCount: 0,
        outerClusterBiasClusterCount: 0,
        outerClusterBiasMaxAnchorBoundaryDistance: 0,
        outerClusterShellCandidates: 0,
        outerClusterShellPlacements: 0,
        outerSeamContactCount: 0,
        outerSeamShellPlacements: 0,
        outerSeamMaxBoundaryDistance: 0,
        categoryEnclosingRadius: 0
      }
    };
  }

  const placed = [];
  const edges = [];
  const triangles = [];
  const frontier = [];
  const categoryMembers = new Map();
  const categoryEdges = new Map();
  const categoryTriangles = new Map();
  const categoryCenters = new Map();
  const categoryPriorityMembers = new Map();
  const categorySeen = new Set();
  const apertureItems = [];
  const categoryRadiusRanges = new Map();
  for (const row of rows) {
    const key = row.clusterKey;
    const range = categoryRadiusRanges.get(key);
    if (range) {
      range.minimum = Math.min(range.minimum, row.radius);
      range.maximum = Math.max(range.maximum, row.radius);
    } else {
      categoryRadiusRanges.set(key, { minimum: row.radius, maximum: row.radius });
    }
  }
  const spatial = new MultiLevelSpatialHash(settings.gap);
  const stats = {
    count: rows.length,
    enclosingRadius: 0,
    candidateChecks: 0,
    interiorPlacements: 0,
    growthPlacements: 0,
    fallbackPlacements: 0,
    singleContactPlacements: 0,
    multiContactPlacements: 0,
    tripleContactPlacements: 0,
    maxOverlap: 0,
    enclosureTighteningEnabled: settings.enclosureTightening,
    enclosingRadiusBeforeTightening: 0,
    enclosingRadiusAfterTightening: 0,
    enclosureTighteningImprovement: 0,
    enclosureTighteningCenterShift: 0,
    enclosureTighteningIterationsUsed: 0,
    surfacePriorityCount: 0,
    surfacePrioritySatisfied: 0,
    surfacePriorityMoved: 0,
    surfacePriorityPrepacked: 0,
    surfacePriorityPrepackMoves: 0,
    surfacePriorityLateMoves: 0,
    surfaceSoftAperturePlacements: 0,
    surfacePriorityDisplacements: 0,
    surfacePriorityTransactions: 0,
    surfacePriorityTendrils: 0,
    surfacePriorityTendrilItems: 0,
    surfacePriorityRejectedNoImprovement: 0,
    surfacePriorityBand: 0,
    surfacePriorityMeanDistanceToBoundary: 0,
    surfacePriorityMaxDistanceToBoundary: 0,
    surfaceEnclosingRadiusBefore: 0,
    surfaceEnclosingRadiusAfter: 0,
    categoryClusteringEnabled: settings.categoryClustering,
    categoryCount: 0,
    categoryItemCount: rows.filter((row) => row.clusterKey != null).length,
    categoryConnectedPlacements: 0,
    categoryDisconnectedPlacements: 0,
    categorySeedContacts: 0,
    categorySameContacts: 0,
    categoryCrossContacts: 0,
    categoryComponentCount: 0,
    categoryConnectedCategoryCount: 0,
    categoryContactedItemRatio: 0,
    categorySameContactedItemRatio: 0,
    categoryMultiContactItemRatio: 0,
    categoryLargestComponentItemRatio: 0,
    categoryAdjacencyCount: 0,
    categoryGraphComponentCount: 0,
    categoryAggregateConnected: true,
    categoryMultiItemCount: 0,
    categoryDockedMultiItemCount: 0,
    categoryAllMultiItemDocked: true,
    categoryLocality: 0,
    categoryRepairComponentsBefore: 0,
    categoryRepairMoves: 0,
    categoryRepairUnresolved: 0,
    requiredContactRules: 0,
    requiredContactRulesSatisfied: 0,
    requiredContactIdRules: 0,
    requiredContactIdRulesSatisfied: 0,
    requiredContactClusterRules: 0,
    requiredContactClusterRulesSatisfied: 0,
    requiredShellContactRules: 0,
    requiredShellContactRulesSatisfied: 0,
    requiredOppositeShellRules: 0,
    requiredOppositeShellRulesSatisfied: 0,
    requiredContactExtraContacts: 0,
    requiredContactMeanBoundaryDistance: 0,
    requiredContactMaxBoundaryDistance: 0,
    radialSizeBiasEnabled: settings.radialSizeBias > 0,
    radialSizeBiasEligibleCount: 0,
    radialSizeBiasInwardCount: 0,
    gravityCenterMode: settings._gravityCenter
      ? "opposite-shell-interface"
      : "enclosure",
    gravitySurfaceGap: settings._gravitySurfaceGap ?? 0,
    hemispherePreferenceEnabled: Boolean(settings._hemisphereAxis),
    hemispherePreferenceItemCount: rows.filter((row) => (
      rowHemispherePreference(row, settings) != null
      && !isHemisphereAxisLandmark(row, settings)
    )).length,
    hemispherePreferenceDirectionalItemCount: rows.filter((row) => {
      const preference = rowHemispherePreference(row, settings);
      return !isHemisphereAxisLandmark(row, settings)
        && (preference === -1 || preference === 1);
    }).length,
    hemispherePreferenceEquatorItemCount: rows.filter((row) => (
      rowHemispherePreference(row, settings) === 0
      && !isHemisphereAxisLandmark(row, settings)
    )).length,
    hemispherePreferenceSatisfiedCount: 0,
    hemispherePreferenceSatisfiedRatio: 0,
    hemispherePreferenceMeanAlignment: 0,
    hemispherePreferenceMeanSignedAlignment: 0,
    hemispherePreferenceMeanAbsoluteEquatorDistance: 0,
    hemispherePreferenceMeanNormalizedEquatorDistance: 0,
    hemispherePreferencePreferredSideCount: 0,
    hemispherePreferenceOpposedSideCount: 0,
    hemispherePreferenceEquatorSatisfiedCount: 0,
    hemispherePreferenceAxis: settings._hemisphereAxis
      ? { ...settings._hemisphereAxis }
      : null,
    hemispherePreferenceOrigin: null,
    hemispherePreferenceAxisConvention: "required-anchor-to-opposite-landmark",
    hemispherePreferenceBandRatio: settings.hemispherePreferenceBandRatio,
    outerClusterBiasItemCount: rows.filter((row) => row.outerClusterBias > 0).length,
    outerClusterBiasClusterCount: 0,
    outerClusterBiasMaxAnchorBoundaryDistance: 0,
    outerClusterShellCandidates: 0,
    outerClusterShellPlacements: 0,
    outerSeamContactCount: rows.filter((row) => row.outerSeamContact).length,
    outerSeamShellPlacements: 0,
    outerSeamMaxBoundaryDistance: 0,
    categoryEnclosingRadius: 0
  };

  const firstRow = rows[0];
  const initialPosition = settings._initialPosition || { x: 0, y: 0, z: 0 };
  const first = {
    row: firstRow,
    position: { ...initialPosition },
    radius: firstRow.radius,
    index: 0
  };
  placed.push(first);
  spatial.add(first);
  frontier.push(0);
  if (firstRow.clusterKey != null) categorySeen.add(firstRow.clusterKey);
  if (settings.categoryClustering && firstRow.clusterKey != null) {
    categoryMembers.set(firstRow.clusterKey, [0]);
    categoryEdges.set(firstRow.clusterKey, []);
    categoryTriangles.set(firstRow.clusterKey, []);
    categoryCenters.set(firstRow.clusterKey, { ...first.position, count: 1 });
    if (firstRow.surfacePriority > 0) categoryPriorityMembers.set(firstRow.clusterKey, [0]);
  }
  let enclosure = settings._fixedEnclosure
    ? {
      center: { ...settings._fixedEnclosure.center },
      radius: settings._fixedEnclosure.radius
    }
    : { center: { ...first.position }, radius: first.radius };
  if (!insideEnclosure(first.position, first.radius, enclosure, settings.collisionTolerance)) {
    const error = new Error(`Fixed enclosure cannot contain ${firstRow.idKey}`);
    error.code = "FIXED_ENCLOSURE_TOO_SMALL";
    throw error;
  }
  const packingGravityCenter = () => settings._gravityCenter || enclosure.center;
  if (firstRow.surfaceAperture > 0) {
    first.apertureDirection = fibonacciDirection(mix32(settings.seed ^ hashString(firstRow.idKey)) & 4095);
    apertureItems.push(first);
  }

  for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    const radius = row.radius;
    const itemSeed = mix32(settings.seed ^ hashString(row.idKey) ^ Math.imul(rowIndex, 0x9e3779b1));
    const candidates = [];
    const categoryMode = settings.categoryClustering && row.clusterKey != null;
    const outerClusterBias = settings._fixedEnclosure && categoryMode
      ? row.outerClusterBias
      : 0;
    const sameMembers = categoryMode ? categoryMembers.get(row.clusterKey) || [] : [];
    const hasOuterClusterAnchor = categoryMode && sameMembers.some((index) => (
      placed[index].row.outerClusterBias > 0
    ));
    const outerClusterFollower = hasOuterClusterAnchor && !(row.outerClusterBias > 0);
    const priorityMembers = categoryMode ? categoryPriorityMembers.get(row.clusterKey) || [] : [];
    const categoryAnchorMembers = sameMembers.length
      ? sameMembers
      : row.surfacePriority > 0
        ? priorityMembers
        : [];
    const categoryCore = sameMembers.length ? placed[sameMembers[0]] : null;
    const largeContactReferenceRadius = categoryCore?.radius ?? rows[0].radius;
    const categoryRadiusRange = categoryRadiusRanges.get(row.clusterKey)
      || { minimum: radius, maximum: radius };
    const sizeContrastTolerance = Math.max(1e-12, categoryRadiusRange.maximum * 1e-12);
    const radialCompactnessTolerance = radius
      * Math.min(1, settings.radialSizeBias)
      * 0.05;
    const radialSizeOrderingEnabled = Boolean(
      settings._fixedEnclosure
      && settings.radialSizeBias > 0
      && Number.isFinite(radialCompactnessTolerance)
      && radialCompactnessTolerance > 0
      && !outerClusterFollower
      && categoryRadiusRange.maximum
        > categoryRadiusRange.minimum + sizeContrastTolerance
    );
    const radialSizeBiasActive = Boolean(
      radialSizeOrderingEnabled
      && radius > categoryRadiusRange.minimum + sizeContrastTolerance
      && radius >= categoryRadiusRange.maximum * settings.radialSizeBiasMinRatio
    );
    const hemispherePreference = rowHemispherePreference(row, settings);
    const hemispherePreferenceActive = Boolean(
      settings._hemisphereAxis
      && hemispherePreference != null
    );
    const hemisphereCompactnessTolerance = Math.max(
      1e-12,
      radius * settings.hemispherePreferenceBandRatio
    );
    if (radialSizeOrderingEnabled
      && row.surfacePriority <= 0
      && !(outerClusterBias > 0)) {
      if (radialSizeBiasActive) stats.radialSizeBiasEligibleCount += 1;
      else stats.radialSizeBiasInwardCount += 1;
    }
    const preferLargeContacts = row.preferLargeContacts ?? Boolean(
      settings.preferLargeContacts
      && (
        row.surfacePriority > 0
        || radius >= largeContactReferenceRadius * settings.largeContactMinRadiusRatio
      )
    );
    const candidateLimit = settings.candidateBudget
      + (categoryMode ? settings.categoryCandidateBudget : 0)
      + (settings.categoryHemispherePreferences.size ? 24 : 0);
    let candidateOrder = 0;
    const addCandidate = (position, contacts = [], kind = "contact") => {
      if (candidates.length >= candidateLimit) return;
      if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y) || !Number.isFinite(position.z)) return;
      candidates.push(makeCandidate(position, contacts, kind, candidateOrder));
      candidateOrder += 1;
    };
    const annotateHemisphereCandidate = (candidate) => {
      if (!hemispherePreferenceActive) return;
      const hemisphereOrigin = settings._hemisphereOrigin || enclosure.center;
      const signedDistance = dot(
        subtract(candidate.position, hemisphereOrigin),
        settings._hemisphereAxis
      );
      // Phase cohesion is already enforced by category connectivity and
      // same-category contact count. The soft orientation band must therefore
      // measure true distance from the shifted gravity interface, not distance
      // from an outer category seed (the Pool is CULT's largest seed). Using
      // the latter would turn every tiny CULT wallet's near-tie band into a
      // several-unit outer skin.
      const compactness = candidate.gravityExtent;
      candidate.hemisphereSignedDistance = signedDistance;
      candidate.hemisphereEquatorDistance = Math.abs(signedDistance);
      candidate.hemispherePreferredSide = hemispherePreference === 0
        || hemispherePreference * signedDistance >= 0;
      candidate.hemisphereCompactnessBand = Math.floor(
        compactness / hemisphereCompactnessTolerance
      );
      candidate.hemispherePreferenceBand = candidate.hemisphereCompactnessBand
        + (candidate.hemispherePreferredSide ? 0 : 8);
    };
    const hemisphereCandidateOrder = (firstCandidate, secondCandidate) => {
      if (!hemispherePreferenceActive) return 0;
      // Hard geometry, connectivity and contact count have already won above.
      const preferenceBandOrder = firstCandidate.hemispherePreferenceBand
        - secondCandidate.hemispherePreferenceBand;
      if (preferenceBandOrder) return preferenceBandOrder;
      if (hemispherePreference !== 0) {
        const preferredSideOrder = Number(secondCandidate.hemispherePreferredSide)
          - Number(firstCandidate.hemispherePreferredSide);
        if (preferredSideOrder) return preferredSideOrder;
      }
      return firstCandidate.hemisphereEquatorDistance
        - secondCandidate.hemisphereEquatorDistance;
    };

    for (const landmark of placed) {
      const hint = landmark.deferredSeedHints?.find((candidate) => candidate.idKey === row.idKey);
      if (!hint) continue;
      addCandidate(
        hint.position,
        [landmark.index, ...(hint.contactIndices || [])],
        "required-deferred-seed-hint"
      );
    }

    for (const seed of placed) {
      if (seed.requiredFollowerHint?.idKey !== row.idKey) continue;
      addCandidate(
        seed.requiredFollowerHint.position,
        seed.requiredFollowerHint.contacts,
        "required-follower-hint"
      );
    }

    const requiredContactIds = row.requiredContactIds || [];
    const requiredIdAnchors = requiredContactIds.map((idKey) => (
      placed.find((item) => item.row.idKey === idKey)
    ));
    if (requiredIdAnchors.some((anchor) => !anchor)) {
      throw new Error(`${row.idKey} requires a contact anchor that has not been placed`);
    }
    const requiredOppositeAnchor = row.requiredOppositeShellContactId == null
      ? null
      : placed.find((item) => item.row.idKey === row.requiredOppositeShellContactId);
    if (row.requiredOppositeShellContactId != null && !requiredOppositeAnchor) {
      throw new Error(`${row.idKey} requires an opposite-shell anchor that has not been placed`);
    }
    const requiredContactClusters = row.requiredContactClusters || [];
    const activeRequiredContactClusters = row.deferRequiredContactClusters
      ? []
      : requiredContactClusters.filter((clusterKey) => (
        placed.some((item) => item.row.clusterKey === clusterKey)
      ));
    const requiredContactsAvailable = activeRequiredContactClusters.length > 0;
    const hasHardRequirements = row.requiredShellContact
      || requiredIdAnchors.length > 0
      || requiredContactsAvailable
      || requiredOppositeAnchor != null;

    if (requiredOppositeAnchor && enclosure.radius >= radius) {
      const anchorDirection = normalized(subtract(requiredOppositeAnchor.position, enclosure.center))
        || fibonacciDirection(mix32(itemSeed ^ 0x0bb0517e) & 4095);
      addCandidate(
        addScaled(enclosure.center, anchorDirection, -(enclosure.radius - radius)),
        [],
        "required-opposite-shell-contact"
      );
    }

    if (row.requiredShellContact
      && !requiredIdAnchors.length
      && !requiredOppositeAnchor
      && enclosure.radius >= radius) {
      const shellSampleCount = Math.min(
        candidateLimit,
        Math.max(48, settings.categoryAnchorDirections * 16)
      );
      for (let sample = 0; sample < shellSampleCount; sample += 1) {
        const direction = fibonacciDirection(
          mix32(itemSeed ^ Math.imul(sample + 1, 0x51ed270b)) & 4095,
          itemSeed / UINT32_RANGE * TAU
        );
        addCandidate(
          addScaled(enclosure.center, direction, enclosure.radius - radius),
          [],
          "required-shell-contact"
        );
      }
    }

    if (requiredIdAnchors.length === 1) {
      const anchor = requiredIdAnchors[0];
      const tangentDistance = anchor.radius + radius
        + categoryPairGap(row.clusterKey, anchor.row.clusterKey, settings);
      if (row.requiredShellContact && enclosure.radius >= radius) {
        const shellPositions = fixedDistanceCircleCandidates(
          enclosure.center,
          enclosure.radius - radius,
          anchor.position,
          tangentDistance,
          Math.max(24, settings.categoryAnchorDirections * 6),
          itemSeed / UINT32_RANGE * TAU
        );
        shellPositions.forEach((position) => addCandidate(
          position,
          [anchor.index],
          "required-id-shell-contact"
        ));
      }
      const outward = normalized(subtract(anchor.position, enclosure.center));
      if (outward) {
        addCandidate(
          addScaled(anchor.position, outward, -tangentDistance),
          [anchor.index],
          "required-id-inward-contact"
        );
        addCandidate(
          addScaled(anchor.position, outward, tangentDistance),
          [anchor.index],
          "required-id-contact"
        );
      }
      const directionCount = Math.max(24, settings.categoryAnchorDirections * 6);
      for (let sample = outward ? 1 : 0; sample < directionCount; sample += 1) {
        const direction = fibonacciDirection(
          mix32(itemSeed ^ Math.imul(anchor.index + 1, 0x51ed270b) ^ sample) & 4095,
          itemSeed / UINT32_RANGE * TAU
        );
        addCandidate(
          addScaled(anchor.position, direction, tangentDistance),
          [anchor.index],
          "required-id-contact"
        );
      }
    } else if (requiredIdAnchors.length === 2) {
      const positions = pairContactCandidates(
        requiredIdAnchors[0],
        requiredIdAnchors[1],
        radius,
        categoryPairGap(row.clusterKey, requiredIdAnchors[0].row.clusterKey, settings),
        Math.max(24, settings.edgeSamples * 6),
        itemSeed / UINT32_RANGE * TAU,
        categoryPairGap(row.clusterKey, requiredIdAnchors[1].row.clusterKey, settings)
      );
      positions.forEach((position) => addCandidate(
        position,
        requiredIdAnchors.map((anchor) => anchor.index),
        "required-id-pair-contact"
      ));
    } else if (requiredIdAnchors.length === 3) {
      const positions = tripleContactCandidates(
        requiredIdAnchors[0],
        requiredIdAnchors[1],
        requiredIdAnchors[2],
        radius,
        categoryPairGap(row.clusterKey, requiredIdAnchors[0].row.clusterKey, settings),
        categoryPairGap(row.clusterKey, requiredIdAnchors[1].row.clusterKey, settings),
        categoryPairGap(row.clusterKey, requiredIdAnchors[2].row.clusterKey, settings)
      );
      positions.forEach((position) => addCandidate(
        position,
        requiredIdAnchors.map((anchor) => anchor.index),
        "required-id-triple-contact"
      ));
    }

    if (activeRequiredContactClusters.length === 2) {
      const requiredSet = new Set(activeRequiredContactClusters);
      const requiredEdgeLimit = settings.categoryAnchorCount * 3;
      let requiredEdges = edges.filter((edge) => {
        const firstKey = placed[edge[0]]?.row.clusterKey;
        const secondKey = placed[edge[1]]?.row.clusterKey;
        return firstKey !== secondKey
          && requiredSet.has(firstKey)
          && requiredSet.has(secondKey);
      }).sort((firstEdge, secondEdge) => {
        if (!row.outerSeamContact) {
          return Math.max(secondEdge[0], secondEdge[1]) - Math.max(firstEdge[0], firstEdge[1]);
        }
        const firstBoundaryGap = Math.max(
          boundaryDistance(placed[firstEdge[0]], enclosure),
          boundaryDistance(placed[firstEdge[1]], enclosure)
        );
        const secondBoundaryGap = Math.max(
          boundaryDistance(placed[secondEdge[0]], enclosure),
          boundaryDistance(placed[secondEdge[1]], enclosure)
        );
        return firstBoundaryGap - secondBoundaryGap
          || Math.max(secondEdge[0], secondEdge[1]) - Math.max(firstEdge[0], firstEdge[1]);
      }).slice(0, requiredEdgeLimit);
      if (row.outerSeamContact) {
        // The visible exterior transition may contain a Treasury-sized gap
        // between red and cyan without those two anchors already touching one
        // another. Include bounded cross-phase pairs from both outer fronts,
        // then let exact dual-contact and collision checks decide.
        const outerAnchorsFor = (clusterKey) => placed
          .filter((item) => item.row.clusterKey === clusterKey)
          .sort((first, second) => (
            boundaryDistance(first, enclosure) - boundaryDistance(second, enclosure)
            || second.radius - first.radius
            || first.index - second.index
          ))
          .slice(0, settings.categoryAnchorCount);
        const firstOuterAnchors = outerAnchorsFor(activeRequiredContactClusters[0]);
        const secondOuterAnchors = outerAnchorsFor(activeRequiredContactClusters[1]);
        const seenPairs = new Set(requiredEdges.map((edge) => (
          `${Math.min(edge[0], edge[1])}:${Math.max(edge[0], edge[1])}`
        )));
        for (const firstAnchor of firstOuterAnchors) {
          for (const secondAnchor of secondOuterAnchors) {
            const edge = [firstAnchor.index, secondAnchor.index];
            const pairKey = `${Math.min(edge[0], edge[1])}:${Math.max(edge[0], edge[1])}`;
            if (seenPairs.has(pairKey)) continue;
            seenPairs.add(pairKey);
            requiredEdges.push(edge);
          }
        }
        requiredEdges = requiredEdges.sort((firstEdge, secondEdge) => {
          const firstBoundaryGap = Math.max(
            boundaryDistance(placed[firstEdge[0]], enclosure),
            boundaryDistance(placed[firstEdge[1]], enclosure)
          );
          const secondBoundaryGap = Math.max(
            boundaryDistance(placed[secondEdge[0]], enclosure),
            boundaryDistance(placed[secondEdge[1]], enclosure)
          );
          return firstBoundaryGap - secondBoundaryGap
            || Math.max(secondEdge[0], secondEdge[1]) - Math.max(firstEdge[0], firstEdge[1]);
        }).slice(0, Math.max(requiredEdgeLimit, settings.categoryAnchorCount ** 2));
      }
      if (!requiredEdges.length) {
        const firstAnchors = placed
          .filter((item) => item.row.clusterKey === activeRequiredContactClusters[0])
          .sort((first, second) => row.outerSeamContact
            ? boundaryDistance(first, enclosure) - boundaryDistance(second, enclosure)
              || second.radius - first.radius
              || first.index - second.index
            : second.radius - first.radius || first.index - second.index)
          .slice(0, settings.categoryAnchorCount);
        const secondAnchors = placed
          .filter((item) => item.row.clusterKey === activeRequiredContactClusters[1])
          .sort((first, second) => row.outerSeamContact
            ? boundaryDistance(first, enclosure) - boundaryDistance(second, enclosure)
              || second.radius - first.radius
              || first.index - second.index
            : second.radius - first.radius || first.index - second.index)
          .slice(0, settings.categoryAnchorCount);
        for (const firstAnchor of firstAnchors) {
          for (const secondAnchor of secondAnchors) {
            requiredEdges.push([firstAnchor.index, secondAnchor.index]);
            if (requiredEdges.length >= settings.categoryAnchorCount * 3) break;
          }
          if (requiredEdges.length >= settings.categoryAnchorCount * 3) break;
        }
      }
      for (let edgeIndex = 0; edgeIndex < requiredEdges.length; edgeIndex += 1) {
        const edge = requiredEdges[edgeIndex];
        const firstGap = categoryPairGap(
          row.clusterKey,
          placed[edge[0]].row.clusterKey,
          settings
        );
        const secondGap = categoryPairGap(
          row.clusterKey,
          placed[edge[1]].row.clusterKey,
          settings
        );
        if (row.outerSeamContact && enclosure.radius >= radius) {
          const shellPositions = tripleFixedDistanceCandidates(
            placed[edge[0]].position,
            placed[edge[0]].radius + radius + firstGap,
            placed[edge[1]].position,
            placed[edge[1]].radius + radius + secondGap,
            enclosure.center,
            enclosure.radius - radius
          );
          shellPositions.forEach((position) => addCandidate(
            position,
            edge,
            "required-outer-boundary-contact"
          ));
        }
        const phase = TAU * (mix32(itemSeed ^ Math.imul(edgeIndex + 1, 0x51ed270b)) / UINT32_RANGE);
        const positions = pairContactCandidates(
          placed[edge[0]],
          placed[edge[1]],
          radius,
          firstGap,
          Math.max(8, settings.edgeSamples * 3),
          phase,
          secondGap
        );
        positions.forEach((position) => addCandidate(position, edge, "required-boundary-contact"));
      }
    }

    if (categoryMode) {
      if (categoryAnchorMembers.length) {
        if (row.surfacePriority > 0 && enclosure.radius >= radius) {
          const surfaceAnchorIndices = selectIndices(
            categoryAnchorMembers.length,
            Math.min(settings.categoryAnchorCount, categoryAnchorMembers.length),
            mix32(itemSeed ^ 0x5face0),
            [categoryAnchorMembers.length - 1, 0]
          );
          for (const memberIndex of surfaceAnchorIndices) {
            const anchorIndex = categoryAnchorMembers[memberIndex];
            const anchor = placed[anchorIndex];
            const positions = fixedDistanceCircleCandidates(
              enclosure.center,
              enclosure.radius - radius,
              anchor.position,
              anchor.radius + radius + settings.categoryContactGap,
              Math.max(16, settings.categoryAnchorDirections * 4),
              itemSeed / UINT32_RANGE * TAU
            );
            positions.forEach((position) => addCandidate(
              position,
              [anchorIndex],
              "category-shell-contact"
            ));
          }
        }
        const sameTriangles = sameMembers.length ? categoryTriangles.get(row.clusterKey) || [] : [];
        const triangleIndices = selectIndices(
          sameTriangles.length,
          Math.min(settings.triangleCount, sameTriangles.length),
          mix32(itemSeed ^ 0xc471a),
          Array.from(
            { length: Math.min(settings.triangleCount, sameTriangles.length) },
            (_, index) => sameTriangles.length - 1 - index
          )
        );
        for (const triangleIndex of triangleIndices) {
          const triangle = sameTriangles[triangleIndex];
          const contactPositions = tripleContactCandidates(
            placed[triangle[0]],
            placed[triangle[1]],
            placed[triangle[2]],
            radius,
            settings.categoryContactGap
          );
          for (const position of contactPositions) addCandidate(position, triangle, "category-triple");
        }

        const sameEdges = sameMembers.length ? categoryEdges.get(row.clusterKey) || [] : [];
        const edgeIndices = selectIndices(
          sameEdges.length,
          Math.min(settings.edgeCount, sameEdges.length),
          mix32(itemSeed ^ 0xc07ac7),
          Array.from(
            { length: Math.min(settings.edgeCount, sameEdges.length) },
            (_, index) => sameEdges.length - 1 - index
          )
        );
        for (const edgeIndex of edgeIndices) {
          const edge = sameEdges[edgeIndex];
          const phase = TAU * (mix32(itemSeed ^ Math.imul(edgeIndex + 1, 0x165667b1)) / UINT32_RANGE);
          const contactPositions = pairContactCandidates(
            placed[edge[0]],
            placed[edge[1]],
            radius,
            settings.categoryContactGap,
            settings.edgeSamples,
            phase
          );
          for (const position of contactPositions) addCandidate(position, edge, "category-pair");
        }

        const centerAccumulator = categoryCenters.get(row.clusterKey);
        const categoryCenter = centerAccumulator
          ? {
            x: centerAccumulator.x / centerAccumulator.count,
            y: centerAccumulator.y / centerAccumulator.count,
            z: centerAccumulator.z / centerAccumulator.count
          }
          : enclosure.center;
        const preferred = [
          categoryAnchorMembers[categoryAnchorMembers.length - 1],
          categoryAnchorMembers[categoryAnchorMembers.length - 2],
          categoryAnchorMembers[0]
        ];
        const anchorMemberIndices = selectIndices(
          categoryAnchorMembers.length,
          Math.min(settings.categoryAnchorCount, categoryAnchorMembers.length),
          mix32(itemSeed ^ 0xc1a55),
          preferred.map((placedIndex) => categoryAnchorMembers.indexOf(placedIndex))
        );
        for (const memberIndex of anchorMemberIndices) {
          const anchorIndex = categoryAnchorMembers[memberIndex];
          const anchor = placed[anchorIndex];
          const tangentDistance = anchor.radius + radius + settings.categoryContactGap;
          const outward = row.surfacePriority > 0
            ? normalized(subtract(anchor.position, enclosure.center))
            : null;
          if (outward) {
            addCandidate(addScaled(anchor.position, outward, tangentDistance), [anchorIndex], "category-surface-contact");
          }
          const towardGravity = row.surfacePriority <= 0 && !outerClusterFollower
            ? normalized(subtract(packingGravityCenter(), anchor.position))
            : null;
          if (towardGravity) {
            addCandidate(
              addScaled(anchor.position, towardGravity, tangentDistance),
              [anchorIndex],
              "category-gravity-contact"
            );
          }
          const towardCenter = normalized(subtract(categoryCenter, anchor.position));
          if (towardCenter) {
            addCandidate(addScaled(anchor.position, towardCenter, tangentDistance), [anchorIndex], "category-contact");
          }
          for (let sample = towardCenter ? 1 : 0; sample < settings.categoryAnchorDirections; sample += 1) {
            const direction = fibonacciDirection(
              mix32(itemSeed ^ Math.imul(anchorIndex + 1, 0x27d4eb2d) ^ sample) & 4095,
              itemSeed / UINT32_RANGE * TAU
            );
            addCandidate(addScaled(anchor.position, direction, tangentDistance), [anchorIndex], "category-contact");
          }
        }
      } else if (placed.length) {
        // First movable member of a colour: attach its seed directly to the
        // existing aggregate so category clusters themselves form one graph.
        const requiredSeedAnchors = row.promotedForRequiredContacts
          ? placed
            .filter((anchor) => row.requiredSeedContactClusters.includes(anchor.row.clusterKey))
            .map((anchor) => anchor.index)
          : [];
        const ordinaryDifferentCategoryAnchors = placed
          .filter((anchor) => anchor.row.clusterKey !== row.clusterKey && anchor.row.surfacePriority <= 0)
          .map((anchor) => anchor.index);
        const allDifferentCategoryAnchors = placed
          .filter((anchor) => anchor.row.clusterKey !== row.clusterKey)
          .map((anchor) => anchor.index);
        const outerSeedAnchors = outerClusterBias > 0
          ? allDifferentCategoryAnchors.slice().sort((firstIndex, secondIndex) => (
            boundaryDistance(placed[firstIndex], enclosure)
            - boundaryDistance(placed[secondIndex], enclosure)
            || placed[secondIndex].radius - placed[firstIndex].radius
            || firstIndex - secondIndex
          ))
          : [];
        const seedPool = outerSeedAnchors.length
          ? outerSeedAnchors
          : requiredSeedAnchors.length
            ? requiredSeedAnchors
            : ordinaryDifferentCategoryAnchors.length
              ? ordinaryDifferentCategoryAnchors
              : allDifferentCategoryAnchors.length
                ? allDifferentCategoryAnchors
                : Array.from({ length: placed.length }, (_, index) => index);
        const seedPreferred = [
          ...frontier.filter((index) => seedPool.includes(index)).slice(-Math.ceil(settings.categoryAnchorCount * 0.6)),
          seedPool[seedPool.length - 1],
          seedPool[0]
        ];
        const seedAnchorPoolIndices = outerSeedAnchors.length
          ? Array.from(
            { length: Math.min(settings.categoryAnchorCount, seedPool.length) },
            (_, index) => index
          )
          : selectIndices(
            seedPool.length,
            Math.min(settings.categoryAnchorCount, seedPool.length),
            mix32(itemSeed ^ 0x5eedc1a5),
            seedPreferred.map((placedIndex) => seedPool.indexOf(placedIndex))
          );
        for (const seedPoolIndex of seedAnchorPoolIndices) {
          const anchorIndex = seedPool[seedPoolIndex];
          const anchor = placed[anchorIndex];
          const tangentDistance = anchor.radius + radius + categoryPairGap(row.clusterKey, anchor.row.clusterKey, settings);
          if (outerClusterBias > 0 && enclosure.radius >= radius) {
            const positions = fixedDistanceCircleCandidates(
              enclosure.center,
              enclosure.radius - radius,
              anchor.position,
              tangentDistance,
              Math.max(20, settings.categoryAnchorDirections * 5),
              itemSeed / UINT32_RANGE * TAU
            );
            stats.outerClusterShellCandidates += positions.length;
            positions.forEach((position) => addCandidate(
              position,
              [anchorIndex],
              "outer-cluster-shell-seed"
            ));
          }
          const preferredSeedDirection = outerClusterBias > 0
            ? normalized(subtract(anchor.position, enclosure.center))
            : normalized(subtract(packingGravityCenter(), anchor.position));
          if (preferredSeedDirection) {
            addCandidate(
              addScaled(anchor.position, preferredSeedDirection, tangentDistance),
              [anchorIndex],
              "category-seed"
            );
          }
          const seedDirectionCount = row.promotedForRequiredContacts
            ? Math.max(24, settings.categoryAnchorDirections * 6)
            : settings.categoryAnchorDirections;
          for (let sample = preferredSeedDirection ? 1 : 0;
            sample < seedDirectionCount;
            sample += 1) {
            const direction = fibonacciDirection(
              mix32(itemSeed ^ Math.imul(anchorIndex + 1, 0x85ebca6b) ^ sample) & 4095,
              itemSeed / UINT32_RANGE * TAU
            );
            addCandidate(addScaled(anchor.position, direction, tangentDistance), [anchorIndex], "category-seed");
          }
        }
      }
    }

    const trianglePreferred = [];
    for (let index = Math.max(0, triangles.length - Math.ceil(settings.triangleCount * 0.6)); index < triangles.length; index += 1) {
      trianglePreferred.push(index);
    }
    const triangleIndices = selectIndices(
      triangles.length,
      Math.min(settings.triangleCount, triangles.length),
      mix32(itemSeed ^ 0x74a71e),
      trianglePreferred
    );
    for (const triangleIndex of triangleIndices) {
      const triangle = triangles[triangleIndex];
      const firstGap = categoryPairGap(row.clusterKey, placed[triangle[0]].row.clusterKey, settings);
      const secondGap = categoryPairGap(row.clusterKey, placed[triangle[1]].row.clusterKey, settings);
      const thirdGap = categoryPairGap(row.clusterKey, placed[triangle[2]].row.clusterKey, settings);
      const contactPositions = tripleContactCandidates(
        placed[triangle[0]],
        placed[triangle[1]],
        placed[triangle[2]],
        radius,
        firstGap,
        secondGap,
        thirdGap
      );
      for (const position of contactPositions) addCandidate(position, triangle, "triple-contact");
    }

    const edgePreferred = [];
    for (let index = Math.max(0, edges.length - Math.ceil(settings.edgeCount * 0.65)); index < edges.length; index += 1) {
      edgePreferred.push(index);
    }
    const edgeIndices = selectIndices(
      edges.length,
      Math.min(settings.edgeCount, edges.length),
      mix32(itemSeed ^ 0xed9e5),
      edgePreferred
    );
    for (const edgeIndex of edgeIndices) {
      const edge = edges[edgeIndex];
      const phase = TAU * (mix32(itemSeed ^ Math.imul(edgeIndex + 1, 0x85ebca6b)) / UINT32_RANGE);
      const firstGap = categoryPairGap(row.clusterKey, placed[edge[0]].row.clusterKey, settings);
      const secondGap = categoryPairGap(row.clusterKey, placed[edge[1]].row.clusterKey, settings);
      const contactPositions = pairContactCandidates(
        placed[edge[0]],
        placed[edge[1]],
        radius,
        firstGap,
        settings.edgeSamples,
        phase,
        secondGap
      );
      for (const position of contactPositions) addCandidate(position, edge, "pair-contact");
    }

    const rankedFrontier = frontier.slice().sort((firstIndex, secondIndex) => {
      const firstSphere = placed[firstIndex];
      const secondSphere = placed[secondIndex];
      const firstExtent = distance(firstSphere.position, enclosure.center) + firstSphere.radius;
      const secondExtent = distance(secondSphere.position, enclosure.center) + secondSphere.radius;
      return secondExtent - firstExtent || firstIndex - secondIndex;
    });
    const preferredAnchors = [
      ...rankedFrontier.slice(0, Math.ceil(settings.anchorCount * 0.55)),
      placed.length - 1,
      placed.length - 2,
      0
    ];
    const anchorIndices = selectIndices(
      placed.length,
      Math.min(settings.anchorCount, placed.length),
      mix32(itemSeed ^ 0xa6c40),
      preferredAnchors
    );
    for (const anchorIndex of anchorIndices) {
      const anchor = placed[anchorIndex];
      const tangentDistance = anchor.radius + radius + settings.gap;
      const inward = normalized(subtract(packingGravityCenter(), anchor.position));
      if (inward) addCandidate(addScaled(anchor.position, inward, tangentDistance), [anchorIndex], "single-contact");
      for (let sample = inward ? 1 : 0; sample < settings.anchorDirections; sample += 1) {
        const directionIndex = mix32(itemSeed ^ Math.imul(anchorIndex + 1, 0x27d4eb2d) ^ sample) & 4095;
        const direction = fibonacciDirection(directionIndex, (itemSeed / UINT32_RANGE) * TAU);
        addCandidate(addScaled(anchor.position, direction, tangentDistance), [anchorIndex], "single-contact");
      }
    }

    const interiorCenter = packingGravityCenter();
    const availableInteriorRadius = Math.max(
      0,
      enclosure.radius - radius - distance(interiorCenter, enclosure.center)
    );
    const sequenceBase = 1 + rowIndex * Math.max(1, settings.interiorSamples);
    for (let sample = 0; sample < settings.interiorSamples; sample += 1) {
      addCandidate(
        pointInSphere(sequenceBase + sample, interiorCenter, availableInteriorRadius, itemSeed),
        [],
        "interior-probe"
      );
    }

    for (const candidate of candidates) {
      const shellExtent = distance(candidate.position, enclosure.center) + radius;
      candidate.inside = shellExtent <= enclosure.radius
        + Math.max(settings.collisionTolerance, 1e-10) * Math.max(1, enclosure.radius);
      candidate.enclosingRadius = candidateEnclosingRadius(enclosure, candidate.position, radius);
      candidate.shellExtent = shellExtent;
      candidate.gravityExtent = distance(candidate.position, packingGravityCenter()) + radius;
      candidate.exactContacts = [...new Set(candidate.contacts)].filter((index) => {
          const anchor = placed[index];
          if (!anchor) return false;
          const target = anchor.radius + radius + categoryPairGap(row.clusterKey, anchor.row.clusterKey, settings);
          return Math.abs(distance(candidate.position, anchor.position) - target)
            <= Math.max(settings.collisionTolerance, 1e-8) * Math.max(1, target);
        });
      candidate.exactCategoryContacts = categoryMode ? candidate.exactContacts : [];
      candidate.sameCategoryContacts = categoryMode
        ? candidate.exactCategoryContacts.filter((index) => placed[index].row.clusterKey === row.clusterKey).length
        : 0;
      candidate.crossCategoryContacts = categoryMode
        ? candidate.exactCategoryContacts.filter((index) => placed[index].row.clusterKey !== row.clusterKey).length
        : 0;
      const contactClusterKeys = new Set(
        candidate.exactContacts.map((index) => placed[index]?.row.clusterKey)
      );
      const contactIdKeys = new Set(
        candidate.exactContacts.map((index) => placed[index]?.row.idKey)
      );
      candidate.requiredIdContactsSatisfied = requiredContactIds.every((idKey) => (
        contactIdKeys.has(idKey)
      ));
      candidate.requiredClusterContactsSatisfied = activeRequiredContactClusters.every((clusterKey) => (
        contactClusterKeys.has(clusterKey)
      ));
      candidate.supportsRequiredFollower = !row.requiredFollower;
      if (row.requiredFollower) {
        const seedPseudo = { position: candidate.position, radius, row };
        const follower = row.requiredFollower;
        const followerAnchors = candidate.exactContacts.filter((index) => (
          row.requiredSeedContactClusters.includes(placed[index]?.row.clusterKey)
        ));
        for (const anchorIndex of followerAnchors) {
          const anchor = placed[anchorIndex];
          const firstFollowerGap = categoryPairGap(
            follower.clusterKey,
            anchor.row.clusterKey,
            settings
          );
          const secondFollowerGap = categoryPairGap(
            follower.clusterKey,
            row.clusterKey,
            settings
          );
          const followerPositions = follower.requiredShellContact
            ? tripleFixedDistanceCandidates(
              anchor.position,
              anchor.radius + follower.radius + firstFollowerGap,
              seedPseudo.position,
              seedPseudo.radius + follower.radius + secondFollowerGap,
              enclosure.center,
              enclosure.radius - follower.radius
            )
            : pairContactCandidates(
              anchor,
              seedPseudo,
              follower.radius,
              firstFollowerGap,
              24,
              itemSeed / UINT32_RANGE * TAU,
              secondFollowerGap
            );
          const followerPosition = followerPositions.find((position) => (
            insideEnclosure(
              position,
              follower.radius,
              enclosure,
              settings.collisionTolerance
            )
            && !violatesSurfaceAperture(
              position,
              follower.radius,
              apertureItems,
              null,
              settings.collisionTolerance
            )
            && !spatial.collides(
              position,
              follower.radius,
              settings.collisionTolerance,
              null,
              follower.clusterKey,
              ...categoryCollisionArguments(settings)
            )
            && (!follower.requiredShellContact || touchesResultingShell(
              position,
              follower.radius,
              enclosure,
              settings.collisionTolerance
            ))
          ));
          if (!followerPosition) continue;
          candidate.supportsRequiredFollower = true;
          candidate.requiredFollowerHint = {
            idKey: follower.idKey,
            position: followerPosition,
            contacts: [anchorIndex, placed.length]
          };
          break;
        }
      }
      candidate.supportsDeferredSeeds = !row.deferRequiredContactClusters;
      if (row.deferRequiredContactClusters) {
        const seedSpecs = row.deferredContactSeeds || [];
        const validPositions = seedSpecs.map((seedSpec, seedIndex) => {
          const tangentDistance = radius + seedSpec.radius
            + categoryPairGap(row.clusterKey, seedSpec.clusterKey, settings);
          const inward = normalized(subtract(enclosure.center, candidate.position));
          const positions = [];
          const existingCategoryAnchors = placed.filter((item) => (
            item.row.clusterKey === seedSpec.clusterKey
            && (
              seedSpec.requiredSeamFoundationId == null
              || item.row.idKey === seedSpec.requiredSeamFoundationId
            )
          ));
          const addSeedPosition = (seedPosition, contactIndices = []) => {
            if (!insideEnclosure(
              seedPosition,
              seedSpec.radius,
              enclosure,
              settings.collisionTolerance
            )) return;
            if (violatesSurfaceAperture(
              seedPosition,
              seedSpec.radius,
              apertureItems,
              null,
              settings.collisionTolerance
            )) return;
            if (spatial.collides(
              seedPosition,
              seedSpec.radius,
              settings.collisionTolerance,
              null,
              seedSpec.clusterKey,
              ...categoryCollisionArguments(settings)
            )) return;
            // If this colour already has an axis foundation (CULT's Pool), the
            // reserved seam seed must touch it too. That makes the outer dock a
            // connected part of the phase during descending placement instead
            // of creating a protected island that would need a later move.
            if (existingCategoryAnchors.length && !contactIndices.length) return;
            // This reserved contact only realizes Treasury's fixed seam; it
            // must not become a second phase-orientation lever. Ordinary phase
            // wallets receive the hemisphere pull later, while the hard dock
            // stays identical to the unoriented control packing.
            const preference = seedSpec.hemispherePreference
              ?? settings.categoryHemispherePreferences.get(seedSpec.clusterKey)
              ?? null;
            const signedDistance = settings._hemisphereAxis
              ? dot(
                subtract(seedPosition, settings._hemisphereOrigin || enclosure.center),
                settings._hemisphereAxis
              )
              : 0;
            const sidePenalty = preference === -1 || preference === 1
              ? Math.max(0, -preference * signedDistance) * 100
              : 0;
            positions.push({
              position: seedPosition,
              contactIndices,
              score: sidePenalty
                + Math.abs(signedDistance) * 0.2
                + distance(seedPosition, packingGravityCenter()) * 0.01
            });
          };

          const landmarkPseudo = { position: candidate.position, radius, row };
          for (const anchor of existingCategoryAnchors.slice(0, settings.categoryAnchorCount)) {
            const phase = TAU * (mix32(
              itemSeed
                ^ Math.imul(seedIndex + 1, 0x85ebca6b)
                ^ Math.imul(anchor.index + 1, 0x27d4eb2d)
            ) / UINT32_RANGE);
            const bridgePositions = pairContactCandidates(
              landmarkPseudo,
              anchor,
              seedSpec.radius,
              categoryPairGap(seedSpec.clusterKey, row.clusterKey, settings),
              Math.max(24, settings.categoryAnchorDirections * 6),
              phase,
              categoryPairGap(seedSpec.clusterKey, anchor.row.clusterKey, settings)
            );
            bridgePositions.forEach((position) => addSeedPosition(position, [anchor.index]));
          }
          const directionCount = 72;
          for (let sample = 0; sample < directionCount; sample += 1) {
            const direction = sample === 0 && inward
              ? inward
              : fibonacciDirection(
                mix32(itemSeed ^ Math.imul(seedIndex + 1, 0x85ebca6b) ^ sample) & 4095,
                itemSeed / UINT32_RANGE * TAU
              );
            const seedPosition = addScaled(candidate.position, direction, tangentDistance);
            addSeedPosition(seedPosition);
          }
          return positions.sort((first, second) => first.score - second.score);
        });
        if (validPositions.length === 2 && validPositions.every((positions) => positions.length)) {
          let bestPair = null;
          for (const firstSeed of validPositions[0]) {
            for (const secondSeed of validPositions[1]) {
              const requiredGap = categoryPairGap(
                seedSpecs[0].clusterKey,
                seedSpecs[1].clusterKey,
                settings
              );
              const minimumDistance = seedSpecs[0].radius + seedSpecs[1].radius + requiredGap;
              if (distance(firstSeed.position, secondSeed.position)
                < minimumDistance - settings.collisionTolerance * Math.max(1, minimumDistance)) continue;
              const pairScore = firstSeed.score + secondSeed.score;
              if (!bestPair || pairScore < bestPair.score) {
                bestPair = { firstSeed, secondSeed, score: pairScore };
              }
            }
          }
          if (bestPair) {
            candidate.supportsDeferredSeeds = true;
            candidate.deferredSeedHints = [
              {
                idKey: seedSpecs[0].idKey,
                position: bestPair.firstSeed.position,
                contactIndices: bestPair.firstSeed.contactIndices
              },
              {
                idKey: seedSpecs[1].idKey,
                position: bestPair.secondSeed.position,
                contactIndices: bestPair.secondSeed.contactIndices
              }
            ];
          }
        }
      }
      candidate.categoryConnected = !categoryMode
        || (categoryAnchorMembers.length
          ? candidate.sameCategoryContacts > 0
            || (row.requiredSeamSeed && candidate.requiredIdContactsSatisfied)
          : candidate.crossCategoryContacts > 0
            || requiredOppositeAnchor != null
            || row.deferRequiredContactClusters
            || !placed.some((item) => item.row.clusterKey !== row.clusterKey));
      const centerAccumulator = categoryMode ? categoryCenters.get(row.clusterKey) : null;
      candidate.categoryDistance = centerAccumulator
        ? distance(candidate.position, {
          x: centerAccumulator.x / centerAccumulator.count,
          y: centerAccumulator.y / centerAccumulator.count,
          z: centerAccumulator.z / centerAccumulator.count
        })
        : candidate.gravityExtent;
      annotateHemisphereCandidate(candidate);
      candidate.contactCount = candidate.exactContacts.length;
      candidate.shellContact = (
        row.surfacePriority > 0
        || row.requiredShellContact
        || row.outerSeamContact
        || requiredOppositeAnchor != null
      )
        && touchesResultingShell(
          candidate.position,
          radius,
          enclosure,
          settings.collisionTolerance
        );
      candidate.requiredShellContactSatisfied = !row.requiredShellContact || candidate.shellContact;
      if (requiredOppositeAnchor) {
        const candidateDirection = normalized(subtract(candidate.position, enclosure.center));
        const anchorDirection = normalized(subtract(requiredOppositeAnchor.position, enclosure.center));
        const anchorShellGap = boundaryDistance(requiredOppositeAnchor, enclosure);
        const allowedError = Math.max(settings.collisionTolerance, 1e-7)
          * Math.max(1, enclosure.radius);
        candidate.requiredOppositeShellContactSatisfied = Boolean(
          candidate.shellContact
          && candidateDirection
          && anchorDirection
          && dot(candidateDirection, anchorDirection) <= -1 + 1e-8
          && anchorShellGap <= allowedError
        );
      } else {
        candidate.requiredOppositeShellContactSatisfied = true;
      }
      candidate.requiredContactSatisfied = candidate.requiredIdContactsSatisfied
        && candidate.requiredClusterContactsSatisfied
        && candidate.requiredShellContactSatisfied
        && candidate.requiredOppositeShellContactSatisfied;
      candidate.requiredContactExtraContacts = Math.max(
        0,
        candidate.exactContacts.length
          - requiredContactIds.length
          - activeRequiredContactClusters.length
      );
      candidate.semanticLandmarkContacts = candidate.exactContacts.filter((index) => (
        placed[index].semanticBoundaryLandmark
      )).length;
      candidate.effectiveContactCount = candidate.contactCount + Number(candidate.shellContact);
      candidate.contactRadiusMax = candidate.exactContacts.reduce(
        (maximum, index) => Math.max(maximum, placed[index].radius),
        0
      );
      candidate.contactRadiusSum = candidate.exactContacts.reduce(
        (sum, index) => sum + placed[index].radius,
        0
      );
      candidate.contactVolumeSum = candidate.exactContacts.reduce(
        (sum, index) => sum + placed[index].radius ** 3,
        0
      );
      candidate.oversizedCrossContacts = categoryMode && categoryAnchorMembers.length
        ? candidate.exactContacts.filter((index) => (
          placed[index].row.clusterKey !== row.clusterKey
          && placed[index].radius >= radius * 4
        )).length
        : 0;
      candidate.tier = contactTier(candidate.inside, candidate.contactCount);
    }
    candidates.sort((firstCandidate, secondCandidate) => {
      const deferredSeedOrder = Number(secondCandidate.supportsDeferredSeeds)
        - Number(firstCandidate.supportsDeferredSeeds);
      if (deferredSeedOrder) return deferredSeedOrder;
      const followerOrder = Number(secondCandidate.supportsRequiredFollower)
        - Number(firstCandidate.supportsRequiredFollower);
      if (followerOrder) return followerOrder;
      const requiredContactOrder = Number(secondCandidate.requiredContactSatisfied)
        - Number(firstCandidate.requiredContactSatisfied);
      if (requiredContactOrder) return requiredContactOrder;
      if (row.requiredSeamSeed) {
        const reservedDockOrder = Number(secondCandidate.kind === "required-deferred-seed-hint")
          - Number(firstCandidate.kind === "required-deferred-seed-hint");
        if (reservedDockOrder) return reservedDockOrder;
      }
      const categoryOrder = categoryMode
        ? Number(secondCandidate.categoryConnected) - Number(firstCandidate.categoryConnected)
        : 0;
      if (categoryOrder) return categoryOrder;

      // Reusing any valid interior contact always beats growing the shell.
      // Among interior gaps, contact multiplicity makes the packing denser.
      // Among growth candidates the primary objective remains the smallest new
      // enclosing radius, then contact multiplicity. Only exact ties favour
      // the largest already placed anchors, which interlocks the large spheres
      // without paying artificial radius growth.
      if (firstCandidate.inside !== secondCandidate.inside) {
        return Number(secondCandidate.inside) - Number(firstCandidate.inside);
      }
      if (!firstCandidate.inside) {
        const growthOrder = firstCandidate.enclosingRadius - secondCandidate.enclosingRadius;
        if (growthOrder) return growthOrder;
      }
      if (requiredContactsAvailable) {
        // A two-colour landmark (Treasury) belongs on the visible outer seam,
        // not buried in the interface. Keep the fixed enclosure objective, then
        // choose an exact two-contact position when available, then the most
        // exposed valid red/cyan point among those seam candidates.
        const extraContactOrder = firstCandidate.requiredContactExtraContacts
          - secondCandidate.requiredContactExtraContacts;
        if (extraContactOrder) return extraContactOrder;
        if (row.outerSeamContact) {
          const shellOrder = Number(secondCandidate.shellContact)
            - Number(firstCandidate.shellContact);
          if (shellOrder) return shellOrder;
        }
        const exposureOrder = secondCandidate.shellExtent - firstCandidate.shellExtent;
        if (exposureOrder) return exposureOrder;
      }
      const landmarkAvoidanceOrder = firstCandidate.semanticLandmarkContacts
        - secondCandidate.semanticLandmarkContacts;
      if (landmarkAvoidanceOrder) return landmarkAvoidanceOrder;
      if (categoryMode) {
        // Phase cohesion is lexicographically stronger than presentation:
        // red and cyan remain immiscible connected regions, while the radial
        // and hemisphere rules only arrange members inside each phase.
        const sameCategoryOrder = secondCandidate.sameCategoryContacts
          - firstCandidate.sameCategoryContacts;
        if (sameCategoryOrder) return sameCategoryOrder;
      }
      if (outerClusterBias > 0) {
        // An explicitly named outer-cluster anchor is the one exception to the
        // generic Brazil tie-break: claim its boundary slot before ordinary
        // multi-contact fill, then let all followers compact around it.
        const exposureOrder = secondCandidate.shellExtent - firstCandidate.shellExtent;
        if (exposureOrder) return exposureOrder;
      }
      const contactOrder = row.surfacePriority > 0
        ? secondCandidate.effectiveContactCount - firstCandidate.effectiveContactCount
        : secondCandidate.contactCount - firstCandidate.contactCount;
      if (contactOrder) return contactOrder;
      if (categoryMode) {
        const foreignWhaleOrder = firstCandidate.oversizedCrossContacts
          - secondCandidate.oversizedCrossContacts;
        if (foreignWhaleOrder) return foreignWhaleOrder;
      }
      if (row.surfacePriority > 0) {
        const exposureOrder = secondCandidate.shellExtent - firstCandidate.shellExtent;
        if (exposureOrder) return exposureOrder;
      }
      if (preferLargeContacts) {
        const largeContactOrder = secondCandidate.contactRadiusMax - firstCandidate.contactRadiusMax
          || secondCandidate.contactVolumeSum - firstCandidate.contactVolumeSum
          || secondCandidate.contactRadiusSum - firstCandidate.contactRadiusSum;
        if (largeContactOrder) return largeContactOrder;
      }
      const hemisphereOrder = hemisphereCandidateOrder(firstCandidate, secondCandidate);
      if (hemisphereOrder) return hemisphereOrder;
      if (radialSizeBiasActive) {
        // Brazil-nut presentation is a final tie-break among equally cohesive,
        // equally well-contacted candidates. Deterministic compactness buckets
        // keep the comparator transitive: the innermost bucket always wins,
        // then the farther candidate wins only inside that one narrow bucket.
        // The configured width is capped at five per cent of the wallet radius.
        const firstCompactnessBand = Math.floor(
          firstCandidate.gravityExtent / radialCompactnessTolerance
        );
        const secondCompactnessBand = Math.floor(
          secondCandidate.gravityExtent / radialCompactnessTolerance
        );
        const compactnessBandOrder = firstCompactnessBand - secondCompactnessBand;
        if (compactnessBandOrder) return compactnessBandOrder;
        const exposureOrder = secondCandidate.gravityExtent - firstCandidate.gravityExtent;
        if (exposureOrder) return exposureOrder;
      }
      if (outerClusterFollower) {
        const compactClusterOrder = firstCandidate.categoryDistance - secondCandidate.categoryDistance;
        if (compactClusterOrder) return compactClusterOrder;
      }
      if (radialSizeOrderingEnabled
        && !radialSizeBiasActive
        && !(outerClusterBias > 0)
        && !outerClusterFollower
        && row.surfacePriority <= 0) {
        // The complementary half of the Brazil-nut rule: once hard geometry,
        // contact multiplicity and same-phase cohesion are equal, tiny spheres
        // prefer the deepest available tangent gap. This cannot trade away a
        // contact or mix phases, and the immutable enclosure cannot grow.
        const inwardOrder = firstCandidate.gravityExtent - secondCandidate.gravityExtent;
        if (inwardOrder) return inwardOrder;
      }
      return firstCandidate.enclosingRadius - secondCandidate.enclosingRadius
        || (categoryMode
          ? firstCandidate.categoryDistance - secondCandidate.categoryDistance
          : 0)
        || firstCandidate.gravityExtent - secondCandidate.gravityExtent
        || firstCandidate.order - secondCandidate.order;
    });

    let accepted = null;
    const [sameCategoryGap, interCategoryGap] = categoryCollisionArguments(settings);
    const testCandidate = (candidate, allowSoftAperture = false) => {
      stats.candidateChecks += 1;
      if (settings._fixedEnclosure && !candidate.inside) return false;
      if (hasHardRequirements && candidate.requiredContactSatisfied !== true) return false;
      if (row.deferRequiredContactClusters && !candidate.supportsDeferredSeeds) return false;
      if (violatesSurfaceAperture(
        candidate.position,
        radius,
        apertureItems,
        null,
        settings.collisionTolerance,
        allowSoftAperture
      )) return false;
      return !spatial.collides(
        candidate.position,
        radius,
        settings.collisionTolerance,
        null,
        row.clusterKey,
        sameCategoryGap,
        interCategoryGap
      );
    };
    if (categoryMode) {
      for (const candidate of candidates) {
        if (!candidate.categoryConnected || !testCandidate(candidate)) continue;
        accepted = candidate;
        break;
      }
    }

    // A bounded second contact search prevents a buried or unlucky sampled
    // anchor from turning into a detached same-colour island.
    if (!accepted && categoryMode && settings.categoryFallbackChecks > 0) {
      const differentCategoryAnchors = !categoryAnchorMembers.length
        ? placed.filter((item) => item.row.clusterKey !== row.clusterKey).map((item) => item.index)
        : [];
      const anchorPool = categoryAnchorMembers.length
        ? categoryAnchorMembers
        : differentCategoryAnchors.length
          ? differentCategoryAnchors
          : Array.from({ length: placed.length }, (_, index) => index);
      let bestFallback = null;
      let validFallbackCount = 0;
      for (let attempt = 0; attempt < settings.categoryFallbackChecks && anchorPool.length; attempt += 1) {
        const anchorIndex = anchorPool[mix32(itemSeed + Math.imul(attempt + 1, 0x9e3779b9)) % anchorPool.length];
        const anchor = placed[anchorIndex];
        const contactGap = categoryPairGap(row.clusterKey, anchor.row.clusterKey, settings);
        const direction = fibonacciDirection(
          mix32(itemSeed ^ Math.imul(attempt + 1, 0x85ebca6b)) & 4095,
          attempt * GOLDEN_ANGLE
        );
        const position = addScaled(anchor.position, direction, anchor.radius + radius + contactGap);
        const fallback = makeCandidate(position, [anchorIndex], "category-fallback", candidateOrder + attempt);
        fallback.inside = insideEnclosure(position, radius, enclosure, settings.collisionTolerance);
        fallback.enclosingRadius = candidateEnclosingRadius(enclosure, position, radius);
        fallback.shellExtent = distance(position, enclosure.center) + radius;
        fallback.gravityExtent = distance(position, packingGravityCenter()) + radius;
        fallback.sameCategoryContacts = anchor.row.clusterKey === row.clusterKey ? 1 : 0;
        fallback.categoryConnected = true;
        fallback.contactRadiusMax = anchor.radius;
        fallback.contactRadiusSum = anchor.radius;
        fallback.contactVolumeSum = anchor.radius ** 3;
        const fallbackCenterAccumulator = categoryCenters.get(row.clusterKey);
        fallback.categoryDistance = fallbackCenterAccumulator
          ? distance(fallback.position, {
            x: fallbackCenterAccumulator.x / fallbackCenterAccumulator.count,
            y: fallbackCenterAccumulator.y / fallbackCenterAccumulator.count,
            z: fallbackCenterAccumulator.z / fallbackCenterAccumulator.count
          })
          : fallback.gravityExtent;
        annotateHemisphereCandidate(fallback);
        if (!testCandidate(fallback)) continue;
        validFallbackCount += 1;
        const fallbackOrder = bestFallback
          ? Number(bestFallback.inside) - Number(fallback.inside)
            || (!fallback.inside
              ? fallback.enclosingRadius - bestFallback.enclosingRadius
              : 0)
            || (preferLargeContacts
              ? bestFallback.contactRadiusMax - fallback.contactRadiusMax
              : 0)
            || hemisphereCandidateOrder(fallback, bestFallback)
            || fallback.enclosingRadius - bestFallback.enclosingRadius
            || fallback.order - bestFallback.order
          : -1;
        if (!bestFallback || fallbackOrder < 0) {
          bestFallback = fallback;
        }
        if (fallback.inside
          && !preferLargeContacts
          && (!hemispherePreferenceActive || validFallbackCount >= 8)) break;
      }
      accepted = bestFallback;
    }

    if (!accepted && !categoryMode) {
      for (const candidate of candidates) {
        if (candidate.contactCount < 1) continue;
        if (!testCandidate(candidate)) continue;
        accepted = candidate;
        break;
      }
    }

    // A soft aperture is presentation space, never quantitative space. Keep it
    // whenever a valid inside candidate exists; sacrifice it only when doing so
    // avoids expanding the enclosing sphere.
    const hasSoftAperture = apertureItems.some((item) => item.row.surfaceApertureSoft);
    if (hasSoftAperture && (!accepted || !accepted.inside)) {
      for (const candidate of candidates) {
        if (!candidate.inside) continue;
        if (categoryMode && !candidate.categoryConnected) continue;
        if (!categoryMode && candidate.contactCount < 1) continue;
        if (!testCandidate(candidate, true)) continue;
        accepted = candidate;
        stats.surfaceSoftAperturePlacements += 1;
        break;
      }
    }

    if (!accepted) {
      // Hard contact fallback. Sampling support planes rather than empty outer
      // points guarantees that every item after the first stays in the physical
      // tangent graph. Same-category anchors remain mandatory in strong mode.
      const emergencyPool = categoryMode && categoryAnchorMembers.length
        ? categoryAnchorMembers
        : null;
      const maximumAttempts = Math.max(256, settings.categoryFallbackChecks * 4);
      for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
        const direction = fibonacciDirection(
          mix32(itemSeed ^ Math.imul(attempt + 1, 0x9e3779b1)) & 4095,
          attempt * GOLDEN_ANGLE
        );
        const support = supportContactCandidate(
          placed,
          row.clusterKey,
          radius,
          settings,
          direction,
          emergencyPool
        );
        if (!support) continue;
        const fallback = makeCandidate(
          support.position,
          [support.anchorIndex],
          "support-fallback",
          candidateOrder + attempt
        );
        fallback.inside = insideEnclosure(
          fallback.position,
          radius,
          enclosure,
          settings.collisionTolerance
        );
        fallback.enclosingRadius = candidateEnclosingRadius(enclosure, fallback.position, radius);
        fallback.shellExtent = distance(fallback.position, enclosure.center) + radius;
        fallback.gravityExtent = distance(fallback.position, packingGravityCenter()) + radius;
        fallback.contactCount = 1;
        fallback.categoryConnected = !categoryMode
          || !categoryAnchorMembers.length
          || placed[support.anchorIndex].row.clusterKey === row.clusterKey;
        if (!fallback.categoryConnected || !testCandidate(fallback)) continue;
        accepted = fallback;
        break;
      }
      if (!accepted) {
        const error = new Error(`Unable to place ${row.idKey} with a required tangent contact`);
        if (settings._fixedEnclosure) error.code = "FIXED_ENCLOSURE_TOO_SMALL";
        else if (categoryMode) error.code = "CATEGORY_CONTACT_BLOCKED";
        throw error;
      }
    }

    const previousRadius = enclosure.radius;
    const placedItem = { row, position: accepted.position, radius, index: placed.length };
    if (hasHardRequirements) placedItem.semanticBoundaryLandmark = true;
    if (accepted.requiredFollowerHint) {
      placedItem.requiredFollowerHint = accepted.requiredFollowerHint;
    }
    if (accepted.deferredSeedHints) {
      placedItem.deferredSeedHints = accepted.deferredSeedHints;
    }
    placed.push(placedItem);
    spatial.add(placedItem);

    if (accepted.inside) {
      stats.interiorPlacements += 1;
    } else {
      enclosure = expandedEnclosure(enclosure, accepted.position, radius);
      stats.growthPlacements += 1;
      frontier.push(placedItem.index);
      if (frontier.length > settings.frontierSize * 2) {
        frontier.sort((firstIndex, secondIndex) => {
          const firstSphere = placed[firstIndex];
          const secondSphere = placed[secondIndex];
          const firstExtent = distance(firstSphere.position, enclosure.center) + firstSphere.radius;
          const secondExtent = distance(secondSphere.position, enclosure.center) + secondSphere.radius;
          return secondExtent - firstExtent || firstIndex - secondIndex;
        });
        frontier.length = settings.frontierSize;
      }
    }
    if (row.surfaceAperture > 0) {
      placedItem.apertureDirection = normalized(subtract(placedItem.position, enclosure.center))
        || fibonacciDirection(mix32(itemSeed ^ 0xa93e57) & 4095);
      apertureItems.push(placedItem);
    }
    if (accepted.kind === "support-fallback") stats.fallbackPlacements += 1;
    if (accepted.kind === "outer-cluster-shell-seed") stats.outerClusterShellPlacements += 1;

    // Orient a requested landmark while only larger spheres exist. Every
    // smaller wallet is packed afterwards and naturally fills the volume that
    // would otherwise become a late, visible vacancy. The final surface pass
    // keeps this foundation locked.
    let prepackedPriority = false;
    if (settings.surfacePrepack
      && settings.surfacePriorityEnabled
      && row.surfacePriority > 0) {
      const prepackStats = {};
      prioritizeSurfaceItems(placed, spatial, enclosure, settings, prepackStats, "prepack");
      prepackedPriority = Boolean(placedItem.surfacePrepacked);
      if (prepackedPriority) stats.surfacePriorityPrepacked += 1;
      stats.surfacePriorityPrepackMoves += prepackStats.surfacePriorityMoved || 0;
    }

    const contactIndices = prepackedPriority
      ? tangentNeighborsAt(
        placedItem.position,
        placedItem.radius,
        row.clusterKey,
        spatial,
        settings,
        placedItem
      ).all.map((anchor) => anchor.index)
      : accepted.contacts;
    const contacts = [...new Set(contactIndices)].filter((index) => index >= 0 && index < placedItem.index);
    const exactPlacementContacts = contacts.filter((index) => {
        const anchor = placed[index];
        const target = anchor.radius + radius + categoryPairGap(row.clusterKey, anchor.row.clusterKey, settings);
        return Math.abs(distance(placedItem.position, anchor.position) - target)
          <= Math.max(settings.collisionTolerance, 1e-8) * Math.max(1, target);
      });
    const exactCategoryContacts = categoryMode ? exactPlacementContacts : [];
    if (exactPlacementContacts.length >= 3) stats.tripleContactPlacements += 1;
    if (exactPlacementContacts.length >= 2) stats.multiContactPlacements += 1;
    else if (exactPlacementContacts.length === 1) stats.singleContactPlacements += 1;
    const sameContacts = categoryMode
      ? exactCategoryContacts.filter((index) => placed[index].row.clusterKey === row.clusterKey)
      : [];
    placedItem.categoryBridge = Boolean(
      categoryMode
      && row.surfacePriority <= 0
      && !categoryAnchorMembers.length
      && exactCategoryContacts.some((index) => placed[index].row.clusterKey !== row.clusterKey)
    );
    if (categoryMode) {
      if (categoryAnchorMembers.length) {
        if (sameContacts.length) stats.categoryConnectedPlacements += 1;
        else stats.categoryDisconnectedPlacements += 1;
      } else if (exactCategoryContacts.length) {
        stats.categorySeedContacts += 1;
      }
      stats.categorySameContacts += sameContacts.length;
      categorySeen.add(row.clusterKey);
    }
    for (const contactIndex of contacts) edges.push([placedItem.index, contactIndex]);
    if (contacts.length >= 2) {
      for (let firstContact = 0; firstContact < contacts.length - 1; firstContact += 1) {
        for (let secondContact = firstContact + 1; secondContact < contacts.length; secondContact += 1) {
          triangles.push([placedItem.index, contacts[firstContact], contacts[secondContact]]);
        }
      }
    }

    if (categoryMode && row.surfacePriority > 0) {
      let members = categoryPriorityMembers.get(row.clusterKey);
      if (!members) {
        members = [];
        categoryPriorityMembers.set(row.clusterKey, members);
      }
      members.push(placedItem.index);
    }
    if (categoryMode) {
      let members = categoryMembers.get(row.clusterKey);
      if (!members) {
        members = [];
        categoryMembers.set(row.clusterKey, members);
        categoryEdges.set(row.clusterKey, []);
        categoryTriangles.set(row.clusterKey, []);
        categoryCenters.set(row.clusterKey, { x: 0, y: 0, z: 0, count: 0 });
      }
      members.push(placedItem.index);
      const centerAccumulator = categoryCenters.get(row.clusterKey);
      centerAccumulator.x += placedItem.position.x;
      centerAccumulator.y += placedItem.position.y;
      centerAccumulator.z += placedItem.position.z;
      centerAccumulator.count += 1;
      const sameEdges = categoryEdges.get(row.clusterKey);
      sameContacts.forEach((contactIndex) => sameEdges.push([placedItem.index, contactIndex]));
      if (sameContacts.length >= 2) {
        const sameTriangles = categoryTriangles.get(row.clusterKey);
        for (let firstContact = 0; firstContact < sameContacts.length - 1; firstContact += 1) {
          for (let secondContact = firstContact + 1; secondContact < sameContacts.length; secondContact += 1) {
            sameTriangles.push([placedItem.index, sameContacts[firstContact], sameContacts[secondContact]]);
          }
        }
      }
    }

    // Guard against a caller-visible radius regression from floating point
    // cancellation; enclosure growth is intentionally monotonic.
    if (enclosure.radius < previousRadius) enclosure.radius = previousRadius;
  }

  // Remove order-dependent shell slack without moving wallets. Surface labels
  // are then constrained to this tighter fixed enclosure and cannot inflate it.
  enclosure = tightenEnclosure(placed, enclosure, settings, stats);
  prioritizeSurfaceItems(placed, spatial, enclosure, settings, stats);
  // Lock every constrained landmark and the exact anchors that satisfy it
  // before connectivity repair chooses any donor. The same evaluator is run
  // again afterwards so public stats describe final geometry, not placement-
  // time intent.
  revalidateRequiredGeometry(placed, spatial, enclosure, settings, stats, {
    protect: true,
    throwOnFailure: true
  });
  repairCategoryConnectivity(placed, spatial, enclosure, settings, stats);
  revalidateRequiredGeometry(placed, spatial, enclosure, settings, stats, {
    protect: false,
    throwOnFailure: true
  });
  const outerClusterAnchors = new Map();
  for (const item of placed) {
    if (!(item.row.outerClusterBias > 0) || item.row.clusterKey == null) continue;
    const current = outerClusterAnchors.get(item.row.clusterKey);
    if (!current || item.radius > current.radius) outerClusterAnchors.set(item.row.clusterKey, item);
  }
  const outerAnchorDistances = [...outerClusterAnchors.values()].map((item) => (
    boundaryDistance(item, enclosure)
  ));
  stats.outerClusterBiasClusterCount = outerClusterAnchors.size;
  stats.outerClusterBiasMaxAnchorBoundaryDistance = outerAnchorDistances.length
    ? Math.max(...outerAnchorDistances)
    : 0;
  const outerSeamDistances = placed
    .filter((item) => item.row.outerSeamContact)
    .map((item) => boundaryDistance(item, enclosure));
  const outerSeamTolerance = Math.max(settings.collisionTolerance, 1e-7)
    * Math.max(1, enclosure.radius);
  stats.outerSeamShellPlacements = outerSeamDistances.filter((value) => (
    value <= outerSeamTolerance
  )).length;
  stats.outerSeamMaxBoundaryDistance = outerSeamDistances.length
    ? Math.max(...outerSeamDistances)
    : 0;
  stats.categoryCount = new Set(rows.map((row) => row.clusterKey).filter((key) => key != null)).size;
  stats.categoryEnclosingRadius = enclosure.radius;
  if (settings.categoryClustering && stats.categoryItemCount) {
    const categoryAnalysis = analyzeCategoryPacking(placed, {
      gap: settings.gap,
      categoryClustering: true,
      categoryContactGap: settings.categoryContactGap,
      categoryInterClusterGap: settings.categoryInterClusterGap,
      contactTolerance: Math.max(settings.collisionTolerance, 1e-7)
    });
    stats.categoryComponentCount = categoryAnalysis.componentCount;
    stats.categoryConnectedCategoryCount = categoryAnalysis.connectedCategoryCount;
    stats.categorySameContacts = categoryAnalysis.sameCategoryContacts;
    stats.categoryCrossContacts = categoryAnalysis.crossCategoryContacts;
    stats.categoryContactedItemRatio = categoryAnalysis.contactedItemRatio;
    stats.categorySameContactedItemRatio = categoryAnalysis.sameCategoryContactedItemRatio;
    stats.categoryMultiContactItemRatio = categoryAnalysis.multiContactItemRatio;
    stats.categoryLargestComponentItemRatio = categoryAnalysis.largestComponentItemRatio;
    stats.categoryAdjacencyCount = categoryAnalysis.categoryAdjacencyCount;
    stats.categoryGraphComponentCount = categoryAnalysis.categoryGraphComponentCount;
    stats.categoryAggregateConnected = categoryAnalysis.categoryAggregateConnected;
    stats.categoryMultiItemCount = categoryAnalysis.multiItemCategoryCount;
    stats.categoryDockedMultiItemCount = categoryAnalysis.dockedMultiItemCategoryCount;
    stats.categoryAllMultiItemDocked = categoryAnalysis.allMultiItemCategoriesDocked;
    stats.categoryLocality = categoryAnalysis.locality;
  }

  if (settings._hemisphereAxis && stats.hemispherePreferenceItemCount) {
    let satisfiedCount = 0;
    let signedAlignmentSum = 0;
    let absoluteEquatorDistanceSum = 0;
    let normalizedEquatorDistanceSum = 0;
    let preferredSideCount = 0;
    let opposedSideCount = 0;
    let equatorSatisfiedCount = 0;
    const hemisphereOrigin = settings._hemisphereOrigin || enclosure.center;
    const enclosureCenterOffset = Math.abs(dot(
      subtract(enclosure.center, hemisphereOrigin),
      settings._hemisphereAxis
    ));
    for (const item of placed) {
      const preference = rowHemispherePreference(item.row, settings);
      if (preference == null || isHemisphereAxisLandmark(item.row, settings)) continue;
      const signedDistance = dot(
        subtract(item.position, hemisphereOrigin),
        settings._hemisphereAxis
      );
      const maximumCenterDistance = Math.max(
        1e-12,
        enclosure.radius - item.radius + enclosureCenterOffset
      );
      const absoluteEquatorDistance = Math.abs(signedDistance);
      absoluteEquatorDistanceSum += absoluteEquatorDistance;
      normalizedEquatorDistanceSum += Math.min(
        1,
        absoluteEquatorDistance / maximumCenterDistance
      );
      const equatorTolerance = Math.max(
        settings.collisionTolerance * Math.max(1, enclosure.radius),
        item.radius * settings.hemispherePreferenceBandRatio
      );
      if (preference === 0) {
        const equatorSatisfied = absoluteEquatorDistance <= equatorTolerance;
        if (equatorSatisfied) {
          satisfiedCount += 1;
          equatorSatisfiedCount += 1;
        }
        continue;
      }
      const preferredDistance = preference * signedDistance;
      if (preferredDistance >= 0) {
        satisfiedCount += 1;
        preferredSideCount += 1;
      } else {
        opposedSideCount += 1;
      }
      signedAlignmentSum += Math.max(
        -1,
        Math.min(1, preferredDistance / maximumCenterDistance)
      );
    }
    stats.hemispherePreferenceEnabled = true;
    stats.hemispherePreferenceSatisfiedCount = satisfiedCount;
    stats.hemispherePreferenceSatisfiedRatio = satisfiedCount
      / stats.hemispherePreferenceItemCount;
    stats.hemispherePreferenceMeanSignedAlignment = stats.hemispherePreferenceDirectionalItemCount
      ? signedAlignmentSum / stats.hemispherePreferenceDirectionalItemCount
      : 0;
    // Retain the original field as a compatibility alias. It now reports the
    // signed side metric rather than acting as a poleward optimisation score.
    stats.hemispherePreferenceMeanAlignment = stats.hemispherePreferenceMeanSignedAlignment;
    stats.hemispherePreferenceMeanAbsoluteEquatorDistance = absoluteEquatorDistanceSum
      / stats.hemispherePreferenceItemCount;
    stats.hemispherePreferenceMeanNormalizedEquatorDistance = normalizedEquatorDistanceSum
      / stats.hemispherePreferenceItemCount;
    stats.hemispherePreferencePreferredSideCount = preferredSideCount;
    stats.hemispherePreferenceOpposedSideCount = opposedSideCount;
    stats.hemispherePreferenceEquatorSatisfiedCount = equatorSatisfiedCount;
  } else {
    stats.hemispherePreferenceEnabled = false;
  }

  let outputCenter = { ...enclosure.center };
  let offset = { x: 0, y: 0, z: 0 };
  if (settings.recenter) {
    offset = scaled(enclosure.center, -1);
    outputCenter = { x: 0, y: 0, z: 0 };
  }
  const outputItems = placed.map((item) => ({
    ...item.row.source,
    id: item.row.id,
    radius: item.radius,
    position: add(item.position, offset),
    ...(item.apertureDirection ? { apertureDirection: { ...item.apertureDirection } } : {})
  }));
  const outputGravityCenter = add(packingGravityCenter(), offset);
  stats.enclosingRadius = enclosure.radius;
  stats.gravityCenter = { ...outputGravityCenter };
  stats.hemispherePreferenceOrigin = stats.hemispherePreferenceEnabled
    ? add(settings._hemisphereOrigin || enclosure.center, offset)
    : null;

  const result = {
    items: outputItems,
    center: outputCenter,
    gravityCenter: outputGravityCenter,
    radius: enclosure.radius,
    stats
  };
  if (settings.verify) {
    const verification = validateSpherePacking(result, {
      gap: settings.gap,
      tolerance: Math.max(settings.collisionTolerance, 1e-9),
      categoryClustering: settings.categoryClustering,
      categoryContactGap: settings.categoryContactGap,
      categoryInterClusterGap: settings.categoryInterClusterGap
    });
    result.stats.maxOverlap = verification.maxOverlap;
    result.stats.maxGapViolation = verification.maxGapViolation;
    result.stats.maxEnclosingExcess = verification.maxEnclosingExcess;
    result.stats.valid = verification.valid;
  }
  return result;
}

/**
 * Pack once to learn the compact quantitative shell, then replay the same
 * descending policy inside that immutable shell when an item explicitly
 * requires final-shell contact. The probe is not displayed and may place the
 * landmark internally; the replay starts with the final radius already known,
 * so the landmark claims its real boundary slot before any smaller wallet is
 * added. Nothing is relocated afterwards.
 *
 * A soft phase orientation can be supplied with
 * `categoryHemispherePreferences` and/or an item `hemispherePreference`.
 * Values +1 and -1 choose the Pool- and Burn-facing side respectively; zero
 * requests the equator and an omitted value has no preference. The axis runs
 * from the required opposite-shell anchor to its opposite landmark. Its origin
 * is the midpoint between their inward faces (their contact point when
 * tangent), while the immutable shell continues to use its own centre.
 * `hemispherePreferenceBandRatio` defines wallet-local, gravity-relative
 * compactness buckets. Directional values first keep a phase in its assigned
 * half-space, then compare those buckets and finally distance to the shifted
 * equator. A neutral value compares compactness before equator distance.
 * With `constraintFallback: true`, four exhausted fixed-shell attempts return
 * the verified sizing layout instead. Sizes and identities remain unchanged;
 * explicit shell/contact relationships are relaxed and reported in stats.
 * An incompatible axis setup can use that fallback before replay starts.
 */
export function packSpheres(items, options = {}) {
  if (Array.isArray(items) && items.length === 0) {
    return packSpheresPass(items, options);
  }
  const shellItems = Array.isArray(items)
    ? items.filter((item) => item?.requiredShellContact === true)
    : [];
  const outerBiasedItems = Array.isArray(items)
    ? items.filter((item) => Number(item?.outerClusterBias) > 0 || item?.outerClusterBias === true)
    : [];
  const outerSeamItems = Array.isArray(items)
    ? items.filter((item) => item?.outerSeamContact === true)
    : [];
  const requestedRadialBias = options.radialSizeBias === true
    ? 1
    : Number(options.radialSizeBias);
  const radialBiasRequested = Number.isFinite(requestedRadialBias)
    && requestedRadialBias > 0
    && Array.isArray(items)
    && items.some((item) => {
      const radius = Number(item?.radius);
      const tolerance = radius * Math.min(1, requestedRadialBias) * 0.05;
      return Number.isFinite(tolerance) && tolerance > 0;
    });
  const gravityInterfaceRequested = options.gravityCenter === "opposite-shell-interface";
  const requestedCategoryHemispherePreferences = normalizedCategoryHemispherePreferences(
    options.categoryHemispherePreferences
  );
  const hemispherePreferenceRequested = Array.isArray(items) && items.some((item) => (
    item?.hemispherePreference != null
    || requestedCategoryHemispherePreferences.has(sourceClusterKey(item))
  ));
  const sourceEntries = Array.isArray(items)
    ? items.map((source, index) => ({
      source,
      idKey: String(source?.id == null ? index : source.id)
    }))
    : [];
  let gravityPair = null;
  let gravitySetupError = null;
  if (gravityInterfaceRequested || hemispherePreferenceRequested) {
    const oppositeEntries = sourceEntries.filter(({ source }) => (
      source?.requiredOppositeShellContactId != null
      && source.requiredOppositeShellContactId !== ""
    ));
    if (oppositeEntries.length !== 1) {
      gravitySetupError = new RangeError(
        "opposite-shell preferences require exactly one opposite-shell landmark"
      );
    } else {
      const opposite = oppositeEntries[0];
      const anchorIdKey = String(opposite.source.requiredOppositeShellContactId);
      const anchor = sourceEntries.find((entry) => entry.idKey === anchorIdKey);
      if (!anchor
        || anchor.source?.requiredShellContact !== true
        || opposite.source?.requiredShellContact !== true) {
        gravitySetupError = new RangeError(
          "opposite-shell preferences require two fixed-shell landmarks"
        );
      } else {
        gravityPair = { anchor, opposite };
      }
    }
    if (gravitySetupError && options.constraintFallback !== true) throw gravitySetupError;
  }
  if ((!shellItems.length
      && !outerBiasedItems.length
      && !outerSeamItems.length
      && !radialBiasRequested
      && !gravityInterfaceRequested
      && !hemispherePreferenceRequested)
    || options._fixedEnclosure) {
    try {
      return packSpheresPass(items, options);
    } catch (error) {
      if (options._fixedEnclosure || options.constraintFallback !== true
        || error?.code !== "CATEGORY_CONTACT_BLOCKED") throw error;
      return recoverBlockedCategoryProbe(items, options, error);
    }
  }

  // The sizing probe is quantitative only. Semantic constraints can be
  // impossible in its provisional geometry (Treasury's two-colour seam was a
  // real live example) and must not be allowed to abort sizing. The immutable
  // replay below is the sole authority that enforces every relationship.
  const probeItems = items.map((item) => (
    item && typeof item === "object"
      ? {
        ...item,
        requiredShellContact: false,
        outerSeamContact: false,
        requiredContactIds: [],
        requiredContactClusters: [],
        requiredOppositeShellContactId: null
      }
      : item
  ));
  let probe;
  try {
    probe = packSpheresPass(probeItems, {
      ...options,
      recenter: false,
      verify: false
    });
  } catch (error) {
    if (options.constraintFallback !== true || error?.code !== "CATEGORY_CONTACT_BLOCKED") throw error;
    probe = quantitativeCategoryProbe(items, options, error);
  }
  if (!probe.items.length) return probe;
  if (gravitySetupError) {
    return relaxedProbePacking(probe, items, options, { error: gravitySetupError, attempts: 0 });
  }

  const firstProbeItem = probe.items[0];
  const firstSourceEntry = sourceEntries.find((entry) => (
    entry.idKey === String(firstProbeItem.id)
  ));
  const firstSource = firstSourceEntry?.source;
  if (gravityPair && gravityPair.anchor.idKey !== String(firstProbeItem.id)) {
    const error = new RangeError(
      "opposite-shell preferences require their anchor to be the largest packed sphere"
    );
    if (options.constraintFallback === true) {
      return relaxedProbePacking(probe, items, options, { error, attempts: 0 });
    }
    throw error;
  }
  const baseInitialPosition = subtract(firstProbeItem.position, probe.center);
  const categoryMode = options.categoryClustering === true || options.categoryClustering === "strong";
  const sameGap = Number(options.categoryContactGap ?? DEFAULTS.categoryContactGap);
  const crossGap = Number(options.categoryInterClusterGap ?? DEFAULTS.categoryInterClusterGap);
  const constraintTolerance = Math.max(Number(options.collisionTolerance) || 0, 1e-8);
  // Two antipodal shell landmarks that must also touch do not merely consume a
  // slot in the provisional probe: together they define the shell diameter.
  // Keeping a larger unconstrained probe radius would make those three hard
  // facts mutually impossible (both on shell + antipodal + tangent). Tighten
  // to the exact analytical radius; never expand a probe to accommodate it.
  const exactOppositeTangentRequested = Boolean(
    gravityPair
    && Array.isArray(gravityPair.opposite.source?.requiredContactIds)
    && gravityPair.opposite.source.requiredContactIds
      .map((value) => String(value))
      .includes(gravityPair.anchor.idKey)
  );
  let exactOppositeTangentRadius = null;
  if (exactOppositeTangentRequested) {
    const anchorRadius = Number(gravityPair.anchor.source?.radius);
    const oppositeRadius = Number(gravityPair.opposite.source?.radius);
    const pairGap = categoryMode
      ? sourceClusterKey(gravityPair.anchor.source) === sourceClusterKey(gravityPair.opposite.source)
        ? sameGap
        : crossGap
      : Number(options.gap ?? 0);
    exactOppositeTangentRadius = anchorRadius + oppositeRadius + pairGap / 2;
    if (exactOppositeTangentRadius > probe.radius + constraintTolerance) {
      const error = new RangeError(
        `Opposite tangent landmarks require radius ${exactOppositeTangentRadius}, which would enlarge probe radius ${probe.radius}`
      );
      if (options.constraintFallback === true) {
        return relaxedProbePacking(probe, items, options, { error, attempts: 0, exactOppositeTangentRadius });
      }
      throw error;
    }
  }

  const initialPositionForRadius = (targetRadius) => {
    const initialDirection = normalized(baseInitialPosition) || { x: 1, y: 0, z: 0 };
    // The largest sphere is part of the immutable foundation too. Putting it
    // on the target shell leaves a valid exact-contact circle for another
    // near-shell whale (notably the Pool) instead of trapping that whale behind
    // an unnecessarily central first anchor.
    let initialPosition = shellItems.length
      ? scaled(
        initialDirection,
        Math.max(0, targetRadius - Number(firstSource?.radius || firstProbeItem.radius))
      )
      : { ...baseInitialPosition };
    // A constrained shell follower may name the largest sphere explicitly.
    // Keep that anchor inside the fixed shell while ensuring their exact
    // shell-contact circle is geometrically non-empty.
    for (const shellItem of shellItems) {
      const requiredIds = Array.isArray(shellItem.requiredContactIds)
        ? shellItem.requiredContactIds.map((value) => String(value))
        : [];
      if (!requiredIds.includes(String(firstProbeItem.id))) continue;
      const shellRadius = Number(shellItem.radius);
      const anchorRadius = Number(firstSource?.radius);
      if (!(shellRadius > 0) || !(anchorRadius > 0)) continue;
      const pairGap = categoryMode
        ? sourceClusterKey(shellItem) === sourceClusterKey(firstSource) ? sameGap : crossGap
        : Number(options.gap ?? 0);
      const shellCenterDistance = targetRadius - shellRadius;
      const pairDistance = anchorRadius + shellRadius + pairGap;
      const minimumAnchorDistance = Math.abs(shellCenterDistance - pairDistance);
      const maximumAnchorDistance = Math.min(
        shellCenterDistance + pairDistance,
        targetRadius - anchorRadius
      );
      if (maximumAnchorDistance < minimumAnchorDistance - constraintTolerance) continue;
      const currentDistance = Math.sqrt(lengthSquared(initialPosition));
      const clampedDistance = Math.max(
        minimumAnchorDistance,
        Math.min(maximumAnchorDistance, currentDistance)
      );
      const direction = normalized(initialPosition)
        || initialDirection
        || { x: 1, y: 0, z: 0 };
      initialPosition = scaled(direction, Math.max(0, clampedDistance));
    }
    return initialPosition;
  };

  const gravityGeometryForRadius = (targetRadius, anchorPosition) => {
    if (!gravityPair) return null;
    const anchorRadius = Number(gravityPair.anchor.source?.radius);
    const oppositeRadius = Number(gravityPair.opposite.source?.radius);
    const anchorDirection = normalized(anchorPosition);
    if (!(anchorRadius > 0) || !(oppositeRadius > 0) || !anchorDirection) {
      throw new RangeError("opposite-shell-interface gravity has degenerate landmarks");
    }
    const oppositePosition = scaled(
      anchorDirection,
      -(targetRadius - oppositeRadius)
    );
    const towardOpposite = normalized(subtract(oppositePosition, anchorPosition));
    if (!towardOpposite) {
      throw new RangeError("opposite-shell-interface gravity has a degenerate axis");
    }
    const anchorFace = addScaled(anchorPosition, towardOpposite, anchorRadius);
    const oppositeFace = addScaled(oppositePosition, towardOpposite, -oppositeRadius);
    return {
      center: scaled(add(anchorFace, oppositeFace), 0.5),
      surfaceGap: distance(anchorPosition, oppositePosition) - anchorRadius - oppositeRadius,
      axis: normalized(subtract(oppositePosition, anchorPosition))
    };
  };

  let targetRadius = exactOppositeTangentRadius ?? probe.radius;
  let lastError = null;
  const retryReasons = [];
  const maximumAttempts = 4;
  for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
    try {
      const initialPosition = initialPositionForRadius(targetRadius);
      const gravityGeometry = gravityGeometryForRadius(targetRadius, initialPosition);
      const result = packSpheresPass(items, {
        ...options,
        seed: attempt === 0
          ? options.seed
          : `${String(options.seed ?? DEFAULTS.seed)}:fixed-replay:${attempt}`,
        _fixedEnclosure: {
          center: { x: 0, y: 0, z: 0 },
          radius: targetRadius
        },
        _initialPosition: initialPosition,
        ...(gravityGeometry && gravityInterfaceRequested
          ? {
            _gravityCenter: gravityGeometry.center,
            _gravitySurfaceGap: gravityGeometry.surfaceGap
          }
          : {}),
        ...(gravityGeometry && hemispherePreferenceRequested
          ? {
            _hemisphereAxis: gravityGeometry.axis,
            _hemisphereOrigin: gravityGeometry.center,
            _hemisphereAnchorId: gravityPair.anchor.idKey,
            _hemisphereOppositeId: gravityPair.opposite.idKey
          }
          : {})
      });
      result.stats.fixedShellProbeRadius = probe.radius;
      result.stats.fixedShellTargetRadius = targetRadius;
      result.stats.fixedShellTargetMode = exactOppositeTangentRadius == null
        ? "probe"
        : "opposite-shell-tangent-axis";
      result.stats.fixedShellAxisContactRadius = exactOppositeTangentRadius;
      result.stats.fixedShellAttempts = attempt + 1;
      result.stats.fixedShellRetryReasons = retryReasons;
      if (probe.stats.sizingProbeRecovered) {
        result.stats.sizingProbeRecovered = true;
        result.stats.sizingProbeRecoveryReason = probe.stats.sizingProbeRecoveryReason;
      }
      if (gravityPair) {
        if (gravityInterfaceRequested) {
          result.stats.gravityCenterAnchorId = gravityPair.anchor.idKey;
          result.stats.gravityCenterOppositeId = gravityPair.opposite.idKey;
        }
        if (hemispherePreferenceRequested) {
          result.stats.hemispherePreferenceAnchorId = gravityPair.anchor.idKey;
          result.stats.hemispherePreferenceOppositeId = gravityPair.opposite.idKey;
        }
      }
      return result;
    } catch (error) {
      if (error?.code !== "FIXED_ENCLOSURE_TOO_SMALL") throw error;
      lastError = error;
      retryReasons.push(error.message);
    }
  }
  const error = new Error(
    `Unable to satisfy invariant final shell radius ${targetRadius} after ${maximumAttempts} descending packing attempts: ${lastError?.message || "unknown failure"}`
  );
  error.cause = lastError;
  if (options.constraintFallback === true) {
    return relaxedProbePacking(probe, items, options, {
      error, targetRadius, attempts: maximumAttempts, retryReasons, exactOppositeTangentRadius
    });
  }
  throw error;
}

function recoverBlockedCategoryProbe(items, options, error) {
  return relaxedProbePacking(quantitativeCategoryProbe(items, options, error), items, options, { error, attempts: 0 });
}

function quantitativeCategoryProbe(items, options, error) {
  // A same-colour seed can be sealed off before its smaller followers arrive.
  // Retry the sizing pass without semantic contacts, retaining every physical
  // radius and ledger field. This is opt-in and never masks malformed input.
  const quantitative = items.map((item) => ({
    ...item,
    requiredShellContact: false,
    outerSeamContact: false,
    requiredContactIds: [],
    requiredContactClusters: [],
    requiredOppositeShellContactId: null,
    outerClusterBias: 0,
    surfacePriority: 0,
    surfaceAperture: 0,
    hemispherePreference: undefined
  }));
  const probe = packSpheresPass(quantitative, {
    ...options,
    gap: Math.max(options.gap ?? DEFAULTS.gap,
      options.categoryContactGap ?? DEFAULTS.categoryContactGap,
      options.categoryInterClusterGap ?? DEFAULTS.categoryInterClusterGap),
    categoryClustering: false,
    categoryHemispherePreferences: {},
    gravityCenter: "enclosure",
    radialSizeBias: false,
    recenter: false,
    verify: false
  });
  Object.assign(probe.stats, {
    sizingProbeRecovered: true,
    sizingProbeRecoveryReason: error.message
  });
  return probe;
}

function relaxedProbePacking(probe, items, options, {
  error, targetRadius = null, attempts, retryReasons = [], exactOppositeTangentRadius = null
}) {
  normalizeItems(items, { allowForwardContacts: true });
  // Reuse the complete probe, not a partially placed failed replay. This
  // relaxes landmark geometry without dropping or resizing any holder.
  const offset = options.recenter ? scaled(probe.center, -1) : { x: 0, y: 0, z: 0 };
  const fallback = {
    ...probe,
    center: options.recenter ? { x: 0, y: 0, z: 0 } : { ...probe.center },
    gravityCenter: add(probe.gravityCenter, offset),
    items: probe.items.map((item) => ({
      ...item,
      position: add(item.position, offset)
    })),
    stats: {
      ...probe.stats,
      fixedShellProbeRadius: probe.radius,
      fixedShellTargetRadius: targetRadius,
      fixedShellTargetMode: "relaxed-probe",
      fixedShellAxisContactRadius: exactOppositeTangentRadius,
      fixedShellAttempts: attempts,
      fixedShellRetryReasons: retryReasons,
      constraintFallbackUsed: true,
      constraintFallbackReason: error.message,
      ...(probe.stats.sizingProbeRecovered ? {
        probeFallbackUsed: true,
        probeFallbackReason: probe.stats.sizingProbeRecoveryReason,
        probeFallbackMode: "unclustered-sizing"
      } : {})
    }
  };
  const verification = validateSpherePacking(fallback, {
    gap: options.gap ?? DEFAULTS.gap,
    tolerance: Math.max(Number(options.collisionTolerance ?? DEFAULTS.collisionTolerance), 1e-9),
    categoryClustering: options.categoryClustering,
    categoryContactGap: options.categoryContactGap ?? DEFAULTS.categoryContactGap,
    categoryInterClusterGap: options.categoryInterClusterGap ?? DEFAULTS.categoryInterClusterGap
  });
  if (!verification.valid || fallback.items.length !== items.length) {
    throw new Error("Relaxed packing failed geometry or holder-count verification", { cause: error });
  }
  Object.assign(fallback.stats, {
    gravityCenter: { ...fallback.gravityCenter },
    maxOverlap: verification.maxOverlap,
    maxGapViolation: verification.maxGapViolation,
    maxEnclosingExcess: verification.maxEnclosingExcess,
    valid: verification.valid
  });
  return fallback;
}

/** Alias that states the intended largest-to-smallest policy explicitly. */
export const packDescendingSpheres = packSpheres;

/**
 * Fast O(n)-expected QA for a packing (the spatial hash avoids an O(n^2)
 * all-pairs pass). The returned `enclosingRadius` is measured around the
 * supplied center; `maxOverlap` ignores the optional visual gap while
 * `maxGapViolation` includes it.
 */
export function validateSpherePacking(packing, options = {}) {
  const gap = finiteNumber(options.gap ?? 0, "gap");
  const tolerance = finiteNumber(options.tolerance ?? 1e-9, "tolerance");
  const categoryClustering = options.categoryClustering === true || options.categoryClustering === "strong";
  const categoryContactGap = finiteNumber(options.categoryContactGap ?? gap, "categoryContactGap");
  const categoryInterClusterGap = finiteNumber(options.categoryInterClusterGap ?? gap, "categoryInterClusterGap");
  if (gap < 0 || tolerance < 0 || categoryContactGap < 0 || categoryInterClusterGap < 0) {
    throw new RangeError("gaps and tolerance must be zero or positive");
  }
  const sourceItems = Array.isArray(packing) ? packing : packing?.items;
  if (!Array.isArray(sourceItems)) throw new TypeError("packing must be an item array or a packSpheres result");
  const centerSource = Array.isArray(packing) ? options.center : packing.center;
  const center = centerSource == null ? { x: 0, y: 0, z: 0 } : {
    x: finiteNumber(centerSource.x, "center.x"),
    y: finiteNumber(centerSource.y, "center.y"),
    z: finiteNumber(centerSource.z, "center.z")
  };
  const declaredRadiusSource = Array.isArray(packing) ? options.radius : packing.radius;
  const declaredRadius = declaredRadiusSource == null ? null : finiteNumber(declaredRadiusSource, "radius");
  const rows = sourceItems.map((item, index) => {
    const radius = finiteNumber(item?.radius, `items[${index}].radius`);
    if (!(radius > 0)) throw new RangeError(`items[${index}].radius must be greater than zero`);
    const position = {
      x: finiteNumber(item?.position?.x, `items[${index}].position.x`),
      y: finiteNumber(item?.position?.y, `items[${index}].position.y`),
      z: finiteNumber(item?.position?.z, `items[${index}].position.z`)
    };
    return { index, id: item.id ?? index, radius, position, clusterKey: sourceClusterKey(item) };
  }).sort((first, second) => second.radius - first.radius || first.index - second.index);

  const spatial = new MultiLevelSpatialHash(gap);
  let maxOverlap = 0;
  let maxGapViolation = 0;
  let worstPair = null;
  let enclosingRadius = 0;
  for (const row of rows) {
    spatial.forEachNeighbor(
      row.position,
      row.radius,
      Math.max(gap, categoryContactGap, categoryInterClusterGap),
      (other) => {
      const centerDistance = distance(row.position, other.position);
      const overlap = row.radius + other.radius - centerDistance;
      const categorizedPair = categoryClustering && row.clusterKey != null && other.clusterKey != null;
      const requiredGap = categorizedPair
        ? row.clusterKey === other.clusterKey ? categoryContactGap : categoryInterClusterGap
        : gap;
      const gapViolation = overlap + requiredGap;
      if (overlap > maxOverlap) {
        maxOverlap = overlap;
        worstPair = [row.id, other.id];
      }
      if (gapViolation > maxGapViolation) maxGapViolation = gapViolation;
      return true;
      }
    );
    spatial.add(row);
    enclosingRadius = Math.max(enclosingRadius, distance(row.position, center) + row.radius);
  }

  const scale = Math.max(1, enclosingRadius, declaredRadius || 0);
  const allowedError = tolerance * scale;
  const maxEnclosingExcess = declaredRadius == null ? 0 : Math.max(0, enclosingRadius - declaredRadius);
  return {
    valid: maxOverlap <= allowedError
      && maxGapViolation <= allowedError
      && maxEnclosingExcess <= allowedError,
    count: rows.length,
    maxOverlap: Math.max(0, maxOverlap),
    maxGapViolation: Math.max(0, maxGapViolation),
    maxEnclosingExcess,
    enclosingRadius,
    declaredRadius,
    worstPair
  };
}

/**
 * Measure colour/category contiguity using the actual tangent-contact graph.
 * A connected category has exactly one same-category component; `locality` is
 * the share of all physical contacts whose endpoints have the same key.
 */
export function analyzeCategoryPacking(packing, options = {}) {
  const sourceItems = Array.isArray(packing) ? packing : packing?.items;
  if (!Array.isArray(sourceItems)) throw new TypeError("packing must be an item array or a packSpheres result");
  const gap = finiteNumber(options.gap ?? 0, "gap");
  const categoryClustering = options.categoryClustering === true || options.categoryClustering === "strong";
  const categoryContactGap = finiteNumber(options.categoryContactGap ?? gap, "categoryContactGap");
  const categoryInterClusterGap = finiteNumber(options.categoryInterClusterGap ?? gap, "categoryInterClusterGap");
  const tolerance = finiteNumber(options.contactTolerance ?? 1e-7, "contactTolerance");
  if (gap < 0 || categoryContactGap < 0 || categoryInterClusterGap < 0 || tolerance < 0) {
    throw new RangeError("gaps and contactTolerance must be zero or positive");
  }

  const rows = sourceItems.map((item, sourceIndex) => {
    const clusterKey = sourceClusterKey(item);
    if (clusterKey == null) return null;
    const radius = finiteNumber(item?.radius, `items[${sourceIndex}].radius`);
    const position = {
      x: finiteNumber(item?.position?.x, `items[${sourceIndex}].position.x`),
      y: finiteNumber(item?.position?.y, `items[${sourceIndex}].position.y`),
      z: finiteNumber(item?.position?.z, `items[${sourceIndex}].position.z`)
    };
    return {
      sourceIndex,
      id: item.id ?? sourceIndex,
      clusterKey,
      radius,
      position,
      surfacePriority: Number(item.surfacePriority) || 0
    };
  }).filter(Boolean).sort((first, second) => second.radius - first.radius || first.sourceIndex - second.sourceIndex);
  rows.forEach((row, index) => { row.analysisIndex = index; });
  if (!rows.length) {
    return {
      itemCount: 0,
      categoryCount: 0,
      componentCount: 0,
      connectedCategoryCount: 0,
      sameCategoryContacts: 0,
      crossCategoryContacts: 0,
      locality: 0,
      contactedItemRatio: 0,
      multiContactItemRatio: 0,
      sameCategoryContactedItemRatio: 0,
      largestComponentItemRatio: 0,
      categoryAdjacencyCount: 0,
      categoryGraphComponentCount: 0,
      categoryAggregateConnected: true,
      multiItemCategoryCount: 0,
      dockedMultiItemCategoryCount: 0,
      allMultiItemCategoriesDocked: true
    };
  }

  const parent = rows.map((_, index) => index);
  const componentSize = rows.map(() => 1);
  const findRoot = (index) => {
    let root = index;
    while (parent[root] !== root) root = parent[root];
    while (parent[index] !== index) {
      const next = parent[index];
      parent[index] = root;
      index = next;
    }
    return root;
  };
  const join = (first, second) => {
    let firstRoot = findRoot(first);
    let secondRoot = findRoot(second);
    if (firstRoot === secondRoot) return;
    if (componentSize[firstRoot] < componentSize[secondRoot]) [firstRoot, secondRoot] = [secondRoot, firstRoot];
    parent[secondRoot] = firstRoot;
    componentSize[firstRoot] += componentSize[secondRoot];
  };

  const spatial = new MultiLevelSpatialHash(Math.max(gap, categoryContactGap, categoryInterClusterGap));
  const contacted = new Uint8Array(rows.length);
  const contactDegree = new Uint16Array(rows.length);
  const sameContacted = new Uint8Array(rows.length);
  let sameCategoryContacts = 0;
  let crossCategoryContacts = 0;
  const crossCategoryPairs = new Set();
  const categoryCrossContactCounts = new Map();
  for (const row of rows) {
    spatial.forEachNeighbor(
      row.position,
      row.radius,
      Math.max(gap, categoryContactGap, categoryInterClusterGap) + tolerance,
      (other) => {
        const sameCategory = row.clusterKey === other.clusterKey;
        const requiredGap = categoryClustering
          ? sameCategory ? categoryContactGap : categoryInterClusterGap
          : gap;
        const targetDistance = row.radius + other.radius + requiredGap;
        const actualDistance = distance(row.position, other.position);
        const allowedError = tolerance * Math.max(1, targetDistance);
        if (Math.abs(actualDistance - targetDistance) > allowedError) return true;
        contacted[row.analysisIndex] = 1;
        contacted[other.analysisIndex] = 1;
        contactDegree[row.analysisIndex] += 1;
        contactDegree[other.analysisIndex] += 1;
        if (sameCategory) {
          sameCategoryContacts += 1;
          sameContacted[row.analysisIndex] = 1;
          sameContacted[other.analysisIndex] = 1;
          join(row.analysisIndex, other.analysisIndex);
        } else {
          crossCategoryContacts += 1;
          categoryCrossContactCounts.set(
            row.clusterKey,
            (categoryCrossContactCounts.get(row.clusterKey) || 0) + 1
          );
          categoryCrossContactCounts.set(
            other.clusterKey,
            (categoryCrossContactCounts.get(other.clusterKey) || 0) + 1
          );
          const pair = row.clusterKey < other.clusterKey
            ? `${row.clusterKey}\u0000${other.clusterKey}`
            : `${other.clusterKey}\u0000${row.clusterKey}`;
          crossCategoryPairs.add(pair);
        }
        return true;
      }
    );
    spatial.add(row);
  }

  const categoryRoots = new Map();
  const categorySizes = new Map();
  const rootPriorityCounts = new Map();
  rows.forEach((row, index) => {
    if (!categoryRoots.has(row.clusterKey)) categoryRoots.set(row.clusterKey, new Set());
    const root = findRoot(index);
    categoryRoots.get(row.clusterKey).add(root);
    categorySizes.set(row.clusterKey, (categorySizes.get(row.clusterKey) || 0) + 1);
    if (row.surfacePriority > 0) {
      rootPriorityCounts.set(root, (rootPriorityCounts.get(root) || 0) + 1);
    }
  });
  const componentCount = [...categoryRoots.values()].reduce((sum, roots) => sum + roots.size, 0);
  const connectedCategoryCount = [...categoryRoots.values()].filter((roots) => roots.size === 1).length;
  let largestComponentItems = 0;
  const categoryComponents = [];
  for (const roots of categoryRoots.values()) {
    let largest = 0;
    roots.forEach((root) => { largest = Math.max(largest, componentSize[findRoot(root)]); });
    largestComponentItems += largest;
  }
  categoryRoots.forEach((roots, key) => {
    let largest = 0;
    roots.forEach((root) => { largest = Math.max(largest, componentSize[findRoot(root)]); });
    const components = [...roots].map((root) => {
      const normalizedRoot = findRoot(root);
      return {
        size: componentSize[normalizedRoot],
        surfacePriorityCount: rootPriorityCounts.get(normalizedRoot) || 0
      };
    }).sort((first, second) => (
      second.size - first.size || second.surfacePriorityCount - first.surfacePriorityCount
    ));
    categoryComponents.push({
      key,
      itemCount: categorySizes.get(key) || 0,
      componentCount: roots.size,
      largestComponentSize: largest,
      crossCategoryContacts: categoryCrossContactCounts.get(key) || 0,
      components
    });
  });
  categoryComponents.sort((first, second) => first.key < second.key ? -1 : first.key > second.key ? 1 : 0);
  const contactTotal = sameCategoryContacts + crossCategoryContacts;
  const sumFlags = (flags) => flags.reduce((sum, value) => sum + value, 0);
  const categoryKeys = [...categoryRoots.keys()].sort();
  const categoryIndex = new Map(categoryKeys.map((key, index) => [key, index]));
  const categoryParent = categoryKeys.map((_, index) => index);
  const findCategoryRoot = (index) => {
    while (categoryParent[index] !== index) {
      categoryParent[index] = categoryParent[categoryParent[index]];
      index = categoryParent[index];
    }
    return index;
  };
  crossCategoryPairs.forEach((pair) => {
    const [firstKey, secondKey] = pair.split("\u0000");
    const firstRoot = findCategoryRoot(categoryIndex.get(firstKey));
    const secondRoot = findCategoryRoot(categoryIndex.get(secondKey));
    if (firstRoot !== secondRoot) categoryParent[secondRoot] = firstRoot;
  });
  const categoryGraphComponentCount = new Set(categoryKeys.map((_, index) => findCategoryRoot(index))).size;
  const multiItemCategories = categoryComponents.filter((category) => category.itemCount > 1);
  const dockedMultiItemCategoryCount = multiItemCategories.filter(
    (category) => category.crossCategoryContacts > 0
  ).length;
  return {
    itemCount: rows.length,
    categoryCount: categoryRoots.size,
    componentCount,
    connectedCategoryCount,
    sameCategoryContacts,
    crossCategoryContacts,
    categoryAdjacencyCount: crossCategoryPairs.size,
    categoryGraphComponentCount,
    categoryAggregateConnected: categoryGraphComponentCount <= 1,
    multiItemCategoryCount: multiItemCategories.length,
    dockedMultiItemCategoryCount,
    allMultiItemCategoriesDocked: categoryKeys.length <= 1
      || dockedMultiItemCategoryCount === multiItemCategories.length,
    categories: categoryComponents,
    locality: contactTotal ? sameCategoryContacts / contactTotal : 0,
    contactedItemRatio: sumFlags(contacted) / rows.length,
    multiContactItemRatio: contactDegree.reduce(
      (sum, value) => sum + Number(value >= 2),
      0
    ) / rows.length,
    sameCategoryContactedItemRatio: sumFlags(sameContacted) / rows.length,
    largestComponentItemRatio: largestComponentItems / rows.length
  };
}

export default packSpheres;

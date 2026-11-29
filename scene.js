import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CONFIG } from "./config.js?v=20261129-space-provenance";
import { buildSupplyAtoms, buildSupplyPackingAtoms } from "./supply-model.js?v=20261129-space-provenance";
import { packSpheres } from "./supply-packing.js?v=20261129-space-provenance";
import { addV3Space } from "./v3-scene.js?v=20261129-space-provenance";
import { buildZkfolSupply, dockMigrationPair, selectSurfaceAnchor, cultDisplayProjection } from "./v3-model.js?v=20261129-space-provenance";

const COLORS = Object.freeze({
  cult: 0xff5252,
  poolCult: 0xff5252,
  dcult: 0x00bcd4,
  shared: 0xffff00,
  mixed: 0x00bcd4,
  mixedMarker: 0xc7d1d8,
  burn: 0xa7adb0,
  treasury: 0xffff00,
  unicrypt: 0xb87880,
  lm: 0x00ff00,
  eth: 0xa8c7ff,
  portfolio: 0x00ff66,
  neutral: 0xc7d1d8,
  universe: 0x78909c
});

const BURN_VISUAL = Object.freeze({
  solidEmissive: 0.025,
  aggregateEmissive: 0.045,
  rimOpacity: 0.58
});

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const FAST_FOCUS_GROUPS = new Set([
  "treasury",
  "unicrypt",
  "guardian",
  "preappointed",
  "devAllocation"
]);
const CURATED_HOLDER_GROUPS = Object.freeze(Object.fromEntries(
  Object.entries(CONFIG.holderFilters || {}).map(([key, definition]) => [
    key,
    new Set((definition.addresses || []).map((address) => address.toLowerCase()))
  ])
));

function curatedHolderGroups(address) {
  const normalized = String(address || "").toLowerCase();
  if (!normalized) return [];
  return Object.entries(CURATED_HOLDER_GROUPS)
    .filter(([, addresses]) => addresses.has(normalized))
    .map(([key]) => key);
}

function hashString(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function mulberry32(seed) {
  return () => {
    let value = seed += 0x6d2b79f5;
    value = Math.imul(value ^ value >>> 15, value | 1);
    value ^= value + Math.imul(value ^ value >>> 7, value | 61);
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}

function shortAddress(address) {
  if (!address) return "—";
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function nestedInactiveBreakdown(aggregate, towardPosition = null) {
  const components = Array.isArray(aggregate?.components)
    ? aggregate.components.filter((component) => Number(component?.amount || 0) > 0)
    : [];
  const directBurns = components
    .map((component, index) => ({ component, index }))
    .filter(({ component }) => component.role === "burn" || component.type === "direct-burn-address")
    .sort((first, second) => Number(second.component.amount || 0) - Number(first.component.amount || 0));
  const namedBurnOne = directBurns.find(({ component }) => /burn(?: wallet)?\s*0?1\b/i.test(component.label || ""));
  const baseIndex = namedBurnOne?.index ?? directBurns[0]?.index ?? -1;
  const children = components
    .map((component, index) => ({ component, index }))
    .filter(({ index }) => index !== baseIndex)
    .sort((first, second) => {
      const firstLock = first.component.role === "unicrypt-burn" || first.component.type === "unicrypt-unclaimable-lock";
      const secondLock = second.component.role === "unicrypt-burn" || second.component.type === "unicrypt-unclaimable-lock";
      if (firstLock !== secondLock) return firstLock ? 1 : -1;
      return Number(first.component.lockId || 0) - Number(second.component.lockId || 0);
    });
  if (!(aggregate?.radius > 0) || !children.length) {
    return { base: baseIndex >= 0 ? components[baseIndex] : null, children: [] };
  }

  const parentRadius = aggregate.radius;
  const totalAmount = Math.max(
    Number(aggregate.amount || 0),
    components.reduce((sum, component) => sum + Number(component.amount || 0), 0),
    1
  );
  const cameraFront = new THREE.Vector3(0, 0.12, 1).normalize();
  const screenRight = new THREE.Vector3(1, 0, 0);
  const screenUp = new THREE.Vector3().crossVectors(cameraFront, screenRight).normalize();
  const templates = [
    new THREE.Vector2(-0.43, 0.18),
    new THREE.Vector2(0.4, 0.2),
    new THREE.Vector2(0.08, -0.48)
  ];
  const rows = children.map(({ component }, index) => {
    const angle = index * Math.PI * (3 - Math.sqrt(5));
    const fallback = new THREE.Vector2(Math.cos(angle), Math.sin(angle)).multiplyScalar(0.48);
    const plane = (templates[index] || fallback).multiplyScalar(parentRadius);
    return {
      component,
      plane,
      radius: parentRadius * Math.cbrt(Math.max(0, Number(component.amount || 0)) / totalAmount)
    };
  });
  // Rotate the complete internal breakdown as one rigid screen-plane layout so
  // the two UNCX subdivisions face their external Unicrypt cluster. This only
  // changes the visual orientation inside Total Burn: child radii, pairwise
  // distances and every top-level packed position remain untouched.
  const aggregatePosition = aggregate?.position == null
    ? null
    : new THREE.Vector3(
      Number(aggregate.position.x),
      Number(aggregate.position.y),
      Number(aggregate.position.z)
    );
  const targetPosition = towardPosition == null
    ? null
    : new THREE.Vector3(
      Number(towardPosition.x),
      Number(towardPosition.y),
      Number(towardPosition.z)
    );
  if (aggregatePosition
    && targetPosition
    && [aggregatePosition, targetPosition].every((point) => (
      Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z)
    ))) {
    const targetDirection = targetPosition.sub(aggregatePosition);
    const targetPlane = new THREE.Vector2(
      targetDirection.dot(screenRight),
      targetDirection.dot(screenUp)
    );
    const lockRows = rows.filter(({ component }) => (
      component.role === "unicrypt-burn"
      || component.type === "unicrypt-unclaimable-lock"
    ));
    const lockDirection = lockRows.reduce(
      (sum, row) => sum.add(row.plane),
      new THREE.Vector2()
    );
    if (targetPlane.lengthSq() > 1e-10 && lockDirection.lengthSq() > 1e-10) {
      const rotation = Math.atan2(targetPlane.y, targetPlane.x)
        - Math.atan2(lockDirection.y, lockDirection.x);
      const cosine = Math.cos(rotation);
      const sine = Math.sin(rotation);
      rows.forEach((row) => {
        const { x, y } = row.plane;
        row.plane.set(x * cosine - y * sine, x * sine + y * cosine);
      });
    }
  }
  const containmentMargin = Math.max(parentRadius * 0.026, 0.008);
  const separationGap = Math.max(parentRadius * 0.022, 0.007);
  const innerLimit = Math.max(parentRadius * 0.5, parentRadius - containmentMargin);
  let radiusScale = 1;
  rows.forEach((row) => {
    if (row.radius <= 0) return;
    radiusScale = Math.min(radiusScale, (innerLimit - row.plane.length()) / row.radius);
  });
  for (let first = 0; first < rows.length; first += 1) {
    for (let second = first + 1; second < rows.length; second += 1) {
      const radiusSum = rows[first].radius + rows[second].radius;
      if (radiusSum <= 0) continue;
      radiusScale = Math.min(
        radiusScale,
        (rows[first].plane.distanceTo(rows[second].plane) - separationGap) / radiusSum
      );
    }
  }
  // Preserve exact component-derived radii whenever the three real children
  // fit; scale only if containment or separation would otherwise fail.
  radiusScale = THREE.MathUtils.clamp(radiusScale, 0.08, 1);
  return {
    base: baseIndex >= 0 ? components[baseIndex] : null,
    children: rows.map((row) => {
      const radius = Math.max(parentRadius * 0.035, row.radius * radiusScale);
      const centerLimit = Math.max(0, innerLimit - radius);
      const planeLength = Math.min(row.plane.length(), centerLimit);
      if (row.plane.length() > 0 && planeLength < row.plane.length()) row.plane.setLength(planeLength);
      const front = Math.sqrt(Math.max(0, centerLimit * centerLimit - planeLength * planeLength));
      return {
        component: row.component,
        radius,
        offset: screenRight.clone().multiplyScalar(row.plane.x)
          .addScaledVector(screenUp, row.plane.y)
          .addScaledVector(cameraFront, front),
        color: COLORS.burn
      };
    })
  };
}

function valueRadius(value, maxValue, minimum, maximum) {
  if (!(value > 0) || !(maxValue > 0)) return minimum;
  return minimum + (maximum - minimum) * Math.cbrt(Math.min(1, value / maxValue));
}

function randomPointInSphere(center, radius, random) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const x = random() * 2 - 1;
    const y = random() * 2 - 1;
    const z = random() * 2 - 1;
    if (x * x + y * y + z * z <= 1) return new THREE.Vector3(x, y, z).multiplyScalar(radius).add(center);
  }
  return center.clone();
}

function encloseSpheres(spheres, padding = 0) {
  const rows = spheres
    .filter((sphere) => sphere?.center && Number.isFinite(sphere.radius))
    .map((sphere) => ({ center: sphere.center.clone(), radius: Math.max(0, sphere.radius) }))
    .sort((a, b) => b.radius - a.radius);
  if (!rows.length) return { center: new THREE.Vector3(), radius: Math.max(1, padding) };
  const expand = (order) => {
    const result = { center: order[0].center.clone(), radius: order[0].radius };
    for (let index = 1; index < order.length; index += 1) {
      const sphere = order[index];
      const distance = result.center.distanceTo(sphere.center);
      if (distance + sphere.radius <= result.radius) continue;
      if (distance + result.radius <= sphere.radius) {
        result.center.copy(sphere.center);
        result.radius = sphere.radius;
        continue;
      }
      if (distance <= 1e-7) {
        result.radius = Math.max(result.radius, sphere.radius);
        continue;
      }
      const expandedRadius = (result.radius + distance + sphere.radius) * 0.5;
      result.center.addScaledVector(
        sphere.center.clone().sub(result.center).normalize(),
        expandedRadius - result.radius
      );
      result.radius = expandedRadius;
    }
    return result;
  };
  let best = expand(rows);
  if (rows.length <= 10 && rows.length > 2) {
    const random = mulberry32(0x51a7e);
    const orders = [rows.slice().reverse()];
    for (let start = 1; start < rows.length; start += 1) {
      orders.push([...rows.slice(start), ...rows.slice(0, start)]);
    }
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const shuffled = rows.slice();
      for (let index = shuffled.length - 1; index > 0; index -= 1) {
        const other = Math.floor(random() * (index + 1));
        [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
      }
      orders.push(shuffled);
    }
    orders.forEach((order) => {
      const candidate = expand(order);
      if (candidate.radius < best.radius) best = candidate;
    });
  }
  best.radius += padding;
  return best;
}

function makeLmPacking(wallets, targetRadius, packingAxis = null) {
  const padding = 0.17;
  if (!wallets.length) return { radius: Math.max(1.2, targetRadius), children: [] };
  if (wallets.length === 1) {
    const childRadius = Math.max(0.64, targetRadius - padding);
    return { radius: childRadius + padding, children: [{ offset: new THREE.Vector3(), radius: childRadius }] };
  }

  const gap = 0.13;
  const rows = wallets.slice(0, 2);
  const weights = rows.map((wallet) => Math.max(0.25, Math.cbrt(Math.max(wallet.valueUsd || 0, 1))));
  const weightSum = weights[0] + weights[1];
  const available = Math.max(1.3, targetRadius - padding - gap * 0.5);
  const minimumChild = Math.min(0.72, available * 0.32);
  let firstRadius = THREE.MathUtils.clamp(available * weights[0] / weightSum, minimumChild, available - minimumChild);
  let secondRadius = available - firstRadius;
  if (secondRadius < minimumChild) {
    secondRadius = minimumChild;
    firstRadius = available - secondRadius;
  }
  const distance = firstRadius + secondRadius + gap;
  const outerRadius = (distance + firstRadius + secondRadius) * 0.5 + padding;
  const centerFromFirst = (distance - firstRadius + secondRadius) * 0.5;
  const axis = packingAxis?.clone().normalize() || new THREE.Vector3(1, -0.09, -0.08).normalize();
  const children = [
    { offset: axis.clone().multiplyScalar(-centerFromFirst), radius: firstRadius },
    { offset: axis.clone().multiplyScalar(distance - centerFromFirst), radius: secondRadius }
  ];
  return { radius: outerRadius, children };
}

class SpatialHash {
  constructor(cellSize, maxRadius) {
    this.cellSize = cellSize;
    this.maxRadius = maxRadius;
    this.cells = new Map();
  }

  key(x, y, z) {
    return `${x}|${y}|${z}`;
  }

  coordinate(value) {
    return Math.floor(value / this.cellSize);
  }

  add(item) {
    const key = this.key(this.coordinate(item.position.x), this.coordinate(item.position.y), this.coordinate(item.position.z));
    const bucket = this.cells.get(key);
    if (bucket) bucket.push(item);
    else this.cells.set(key, [item]);
  }

  collides(position, radius, gap = 0.025) {
    const range = Math.ceil((radius + this.maxRadius + gap) / this.cellSize);
    const cx = this.coordinate(position.x);
    const cy = this.coordinate(position.y);
    const cz = this.coordinate(position.z);
    for (let x = cx - range; x <= cx + range; x += 1) {
      for (let y = cy - range; y <= cy + range; y += 1) {
        for (let z = cz - range; z <= cz + range; z += 1) {
          const bucket = this.cells.get(this.key(x, y, z));
          if (!bucket) continue;
          for (const other of bucket) {
            const minimum = radius + other.radius + gap;
            if (position.distanceToSquared(other.position) < minimum * minimum) return true;
          }
        }
      }
    }
    return false;
  }
}

function makeSphereGeometry(radius = 1, detail = "normal") {
  const widthSegments = detail === "high" ? 48 : detail === "instance" ? 10 : 20;
  const heightSegments = detail === "high" ? 28 : detail === "instance" ? 7 : 14;
  return new THREE.SphereGeometry(radius, widthSegments, heightSegments);
}

function makeShellMaterial(color, opacity) {
  return new THREE.ShaderMaterial({
    uniforms: {
      shellColor: { value: new THREE.Color(color) },
      shellOpacity: { value: opacity },
      shellFill: { value: 0.12 },
      shellRimPower: { value: 2.35 }
    },
    vertexShader: `
      varying vec3 vNormalView;
      varying vec3 vViewDirection;
      void main() {
        vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
        vNormalView = normalize(normalMatrix * normal);
        vViewDirection = normalize(-viewPosition.xyz);
        gl_Position = projectionMatrix * viewPosition;
      }
    `,
    fragmentShader: `
      uniform vec3 shellColor;
      uniform float shellOpacity;
      uniform float shellFill;
      uniform float shellRimPower;
      varying vec3 vNormalView;
      varying vec3 vViewDirection;
      void main() {
        float rim = pow(1.0 - abs(dot(vNormalView, vViewDirection)), shellRimPower);
        float alpha = shellOpacity * mix(shellFill, 1.0, rim);
        gl_FragColor = vec4(shellColor, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending
  });
}

function makeNodeMaterial(color, { opacity = 0.88, emissive = 0.08 } = {}) {
  const base = new THREE.Color(color);
  return new THREE.MeshStandardMaterial({
    color: base,
    emissive: base,
    emissiveIntensity: emissive,
    roughness: 0.38,
    metalness: 0.12,
    transparent: opacity < 1,
    opacity,
    depthWrite: opacity > 0.55
  });
}

function makeGlowMaterial(colorA, colorB = colorA) {
  return new THREE.ShaderMaterial({
    uniforms: {
      glowColorA: { value: new THREE.Color(colorA) },
      glowColorB: { value: new THREE.Color(colorB) }
    },
    vertexShader: `
      varying vec3 vNormalView;
      varying vec3 vViewDirection;
      varying float vColorMix;
      void main() {
        vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
        vNormalView = normalize(normalMatrix * normal);
        vViewDirection = normalize(-viewPosition.xyz);
        vColorMix = smoothstep(-0.22, 0.22, position.x);
        gl_Position = projectionMatrix * viewPosition;
      }
    `,
    fragmentShader: `
      uniform vec3 glowColorA;
      uniform vec3 glowColorB;
      varying vec3 vNormalView;
      varying vec3 vViewDirection;
      varying float vColorMix;
      void main() {
        float rim = pow(1.0 - abs(dot(vNormalView, vViewDirection)), 5.5);
        float alpha = rim * 0.92;
        if (alpha < 0.018) discard;
        vec3 glowColor = mix(glowColorA, glowColorB, vColorMix);
        gl_FragColor = vec4(glowColor, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending
  });
}

export class UniverseScene {
  constructor(canvas, { onSelect, onLabels }) {
    this.canvas = canvas;
    this.onSelect = onSelect;
    this.onLabels = onLabels;
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0x050505, 0.007);
    this.camera = new THREE.PerspectiveCamera(42, 1, 0.05, 180);
    this.camera.position.set(0, 3, 31);
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.04;

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.055;
    this.controls.enablePan = false;
    this.controls.minDistance = 4;
    this.controls.maxDistance = 68;
    this.controls.rotateSpeed = 0.42;
    this.controls.zoomSpeed = 0.72;
    this.controls.autoRotate = !reducedMotion;
    this.controls.autoRotateSpeed = 0.18;

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.root = new THREE.Group();
    this.scene.add(this.root);
    this.interactive = [];
    this.instancePickTargets = [];
    this.labels = {};
    this.layout = null;
    this.expandedObjects = [];
    this.expandedLabels = {};
    this.supplyGroup = null;
    this.supplyLabels = {};
    this.currentView = "dao";
    this.selectionHalo = null;
    this.selectionFill = null;
    this.selectionFocusMaterials = [];
    this.selectionTarget = null;
    this.xrayMode = false;
    this.focusGroup = null;
    this.groupFocusAnchors = new Map();
    this.focusGroupCounts = new Map();
    this.portfolioOrbit = null;
    this.burnNavigation = null;
    this.presentationTurn = null;
    this.autoRotateResumeAt = 0;
    this.cameraGoal = this.camera.position.clone();
    this.targetGoal = new THREE.Vector3();
    this.transitioning = false;
    this.pointerDown = null;
    this.axisDrag = null;
    this.hoverFrame = null;
    this.pendingHoverPoint = null;

    this.addEnvironment();
    this.bindEvents();
    this.resize();
    this.clock = new THREE.Clock();
    this.animate();
  }

  addEnvironment() {
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x41494d, 0.78));
    const addWhiteSpot = (position, intensity, angle, penumbra) => {
      const light = new THREE.SpotLight(0xffffff, intensity, 82, angle, penumbra, 1.45);
      light.position.set(...position);
      light.target.position.set(0, 0, 0);
      this.scene.add(light, light.target);
    };
    addWhiteSpot([-11, 10, 15], 84, 0.72, 0.76);
    addWhiteSpot([12, 5, 12], 24, 0.76, 0.82);
    addWhiteSpot([0, -12, 10], 36, 0.82, 0.86);

    const positions = [];
    const random = mulberry32(9001);
    for (let index = 0; index < 850; index += 1) {
      const radius = 28 + random() * 45;
      const theta = random() * Math.PI * 2;
      const phi = Math.acos(2 * random() - 1);
      positions.push(
        radius * Math.sin(phi) * Math.cos(theta),
        radius * Math.cos(phi),
        radius * Math.sin(phi) * Math.sin(theta)
      );
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    const material = new THREE.PointsMaterial({ color: 0xa7adb0, size: 0.05, transparent: true, opacity: 0.16, depthWrite: false });
    this.stars = new THREE.Points(geometry, material);
    this.scene.add(this.stars);
  }

  bindEvents() {
    window.addEventListener("resize", () => this.resize());
    this.canvas.addEventListener("pointerdown", (event) => {
      this.presentationTurn = null;
      this.autoRotateResumeAt = 0;
      this.controls.autoRotate = !reducedMotion;
      this.pointerDown = { x: event.clientX, y: event.clientY };
      if (!event.shiftKey) return;
      this.axisDrag = { x: event.clientX, pointerId: event.pointerId };
      this.controls.enabled = false;
      this.canvas.setPointerCapture?.(event.pointerId);
      this.canvas.style.cursor = "ew-resize";
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    this.canvas.addEventListener("pointermove", (event) => {
      if (!this.axisDrag) {
        this.handlePointerMove(event);
        return;
      }
      const deltaX = event.clientX - this.axisDrag.x;
      this.axisDrag.x = event.clientX;
      const viewAxis = this.camera.getWorldDirection(new THREE.Vector3()).normalize();
      const rotation = new THREE.Quaternion().setFromAxisAngle(viewAxis, deltaX * 0.0045);
      this.root.quaternion.premultiply(rotation);
      this.canvas.style.cursor = "ew-resize";
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    const finishPointer = (event) => {
      if (this.axisDrag) {
        this.axisDrag = null;
        this.pointerDown = null;
        this.controls.enabled = true;
        this.canvas.releasePointerCapture?.(event.pointerId);
        this.canvas.style.cursor = "grab";
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (!this.pointerDown) return;
      const distance = Math.hypot(event.clientX - this.pointerDown.x, event.clientY - this.pointerDown.y);
      this.pointerDown = null;
      if (distance < 5) this.pick(event);
    };
    this.canvas.addEventListener("pointerup", finishPointer, true);
    this.canvas.addEventListener("pointercancel", finishPointer, true);
  }

  resize() {
    const width = this.canvas.clientWidth || window.innerWidth;
    const height = this.canvas.clientHeight || window.innerHeight;
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  clearModel() {
    this.interactive = [];
    this.instancePickTargets = [];
    this.labels = {};
    this.expandedObjects = [];
    this.expandedLabels = {};
    this.supplyGroup = null;
    this.zkfolModel = null;
    this.mergedWalletHits = new Map();
    this.zkfolPacking = null;
    this.outflowVisual = null;
    this.flowPulses = [];
    this.flowRoutes = [];
    this.flowBundles = new Map();
    this.taxFlowConnection = null;
    this.supplyLabels = {};
    this.groupFocusAnchors = new Map();
    this.focusGroupCounts = new Map();
    this.portfolioOrbit = null;
    this.burnNavigation = null;
    this.presentationTurn = null;
    this.clearSelection({ reapplyMode: false });
    while (this.root.children.length) {
      const child = this.root.children.pop();
      child.traverse((object) => {
        if (object.geometry && !object.userData.sharedGeometry) object.geometry.dispose();
        if (object.material) {
          const materials = Array.isArray(object.material) ? object.material : [object.material];
          materials.forEach((material) => material.dispose());
        }
      });
    }
  }

  build(data) {
    this.data = data;
    this.clearModel();
    this.root.position.set(0, 0, 0);
    this.root.rotation.set(-0.04, 0.03, 0);

    const activeCult = data.tokens.cult.activeSupply ?? Math.max(0, (data.tokens.cult.totalSupply || 0) - (data.tokens.cult.burnedSupply || 0));
    const burnedCult = data.tokens.cult.burnedSupply || 0;
    const clusterValues = [data.tokens.cult.valueUsd, data.tokens.dcult.valueUsd, data.lm.valueUsd].filter((value) => value > 0);
    const maxValue = Math.max(...clusterValues, 1);
    const cultRadius = data.tokens.cult.valueUsd > 0 ? Math.max(5.35, 6.8 * Math.cbrt(data.tokens.cult.valueUsd / maxValue)) : 5.8;
    const dcultRadius = activeCult > 0 && data.tokens.dcult.totalSupply > 0
      ? Math.max(0.65, cultRadius * Math.cbrt(data.tokens.dcult.totalSupply / activeCult))
      : 4.4;
    const overlapDepth = Math.min(cultRadius, dcultRadius) * 1.05;
    const tokenDistance = cultRadius + dcultRadius - overlapDepth;
    const tokenAxis = new THREE.Vector3(1, 0.035, 0.055).normalize();
    const pairCenter = new THREE.Vector3(0, 1.35, 0);
    const cultCenter = pairCenter.clone().addScaledVector(tokenAxis, -tokenDistance * 0.5);
    const dcultCenter = pairCenter.clone().addScaledVector(tokenAxis, tokenDistance * 0.5);
    const sharedStart = Math.max(0, tokenDistance - dcultRadius);
    const sharedEnd = cultRadius;
    const sharedCenter = cultCenter.clone().addScaledVector(tokenAxis, (sharedStart + sharedEnd) * 0.5);
    const sharedRadius = Math.max(0.7, overlapDepth * 0.48);
    const unicryptSeedRadius = THREE.MathUtils.clamp(cultRadius * 0.2, 0.9, 1.48);
    const unicryptPerpendicular = new THREE.Vector3(-tokenAxis.y, tokenAxis.x, 0).normalize();
    const unicryptSeedCenter = cultCenter.clone()
      .addScaledVector(tokenAxis, sharedStart + overlapDepth * 0.08)
      .addScaledVector(unicryptPerpendicular, -Math.min(0.55, cultRadius * 0.075));
    const specialLayout = this.planSpecials(data, cultCenter, cultRadius, dcultCenter, dcultRadius, tokenAxis);
    const tokenBounds = encloseSpheres([
      { center: cultCenter, radius: cultRadius },
      { center: dcultCenter, radius: dcultRadius },
      ...specialLayout.envelopeSpheres
    ], 0.12);
    const tokenCenter = tokenBounds.center;
    const tokenEnvelopeRadius = tokenBounds.radius;

    const lmTargetRadius = data.lm.valueUsd > 0 && data.tokens.cult.valueUsd > 0
      ? THREE.MathUtils.clamp(cultRadius * Math.cbrt(data.lm.valueUsd / data.tokens.cult.valueUsd), 1.15, cultRadius * 0.94)
      : 1.35;
    const lmPacking = makeLmPacking(data.lm.wallets, lmTargetRadius);
    const lmRadius = lmPacking.radius;
    const lmDirection = new THREE.Vector3(-0.06, -1, 0.3).normalize();
    const lmCenter = tokenCenter.clone().addScaledVector(lmDirection, tokenEnvelopeRadius + lmRadius + 0.08);
    const daoBounds = encloseSpheres([
      { center: tokenCenter, radius: tokenEnvelopeRadius },
      { center: lmCenter, radius: lmRadius }
    ], 0.14);
    const daoCenter = daoBounds.center;
    const daoRadius = daoBounds.radius;

    this.layout = {
      cultCenter, dcultCenter, lmCenter, tokenCenter, daoCenter,
      cultRadius, dcultRadius, lmRadius, tokenEnvelopeRadius, daoRadius,
      tokenAxis, sharedCenter, sharedRadius, unicryptSeedCenter, unicryptSeedRadius,
      lmPacking, specialLayout
    };

    this.addShell({
      id: "dao", center: daoCenter, radius: daoRadius, color: COLORS.universe, opacity: 0.055,
      selection: {
        kind: "cluster", kicker: "OVERALL SYSTEM", title: "CULT DAO",
        description: "An overarching space containing the token, holder, and liquidity-manager systems.",
        // dCULT is backed by staked CULT and would otherwise be counted twice.
        valueUsd: data.tokens.cult.valueUsd
          + (data.pool?.wethAmount || 0) * (data.market.ethUsd || 0)
          + data.lm.valueUsd,
        metrics: [
          ["CULT holders", data.tokens.cult.holderCount || data.completeness.cult.total],
          ["dCULT holders", data.tokens.dcult.holderCount || data.completeness.dcult.total],
          ["External pool reserve", { amount: data.pool?.wethAmount || 0, symbol: "WETH" }],
          ["Snapshot block", data.blockTag || "—"]
        ]
      }
    });
    this.addShell({ id: "token-envelope", center: tokenCenter, radius: tokenEnvelopeRadius, color: COLORS.shared, opacity: 0.032 });
    this.addShell({
      id: "cult", center: cultCenter, radius: cultRadius, color: COLORS.cult, opacity: 0.13,
      selection: {
        kind: "cluster", kicker: "TOKEN SPACE", title: "CULT",
        description: "Active CULT holders, the treasury, and the CULT side of the pool. The separate burn lobe merges slightly with this shell but remains excluded from its size calculation.",
        address: data.tokens.cult.address,
        valueUsd: data.tokens.cult.valueUsd,
        tokenAmount: activeCult,
        tokenSymbol: "CULT",
        metrics: [
          ["Total supply", { amount: data.tokens.cult.totalSupply || 0, symbol: "CULT" }],
          ["Burn excluded", { amount: burnedCult, symbol: "CULT" }],
          ["Holders loaded", `${data.completeness.cult.loaded} / ${data.completeness.cult.total || "?"}`],
          ["Price", { valueUsd: data.market.cultUsd, valueEth: data.market.cultEth, kind: "price" }]
        ]
      }
    });
    this.addShell({
      id: "dcult", center: dcultCenter, radius: dcultRadius, color: COLORS.dcult, opacity: 0.13,
      selection: {
        kind: "cluster", kicker: "TOKEN SPACE", title: "dCULT",
        description: "Staked CULT and governance holders. Wallets holding both tokens sit in the spatial overlap with CULT.",
        address: data.tokens.dcult.address,
        valueUsd: data.tokens.dcult.valueUsd,
        tokenAmount: data.tokens.dcult.totalSupply,
        tokenSymbol: "dCULT",
        metrics: [
          ["Holders loaded", `${data.completeness.dcult.loaded} / ${data.completeness.dcult.total || "?"}`],
          ["Valuation", "1 dCULT = 1 CULT"]
        ]
      }
    });
    this.addShell({
      id: "lm", center: lmCenter, radius: lmRadius, color: COLORS.lm, opacity: 0.14,
      selection: {
        kind: "cluster", kicker: "LIQUIDITY MANAGER", title: "LM Cluster",
        description: "A separate space for the two current LM wallets and their discovered assets and positions.",
        valueUsd: data.lm.valueUsd,
        metrics: [
          ["Wallets", data.lm.wallets.length],
          ["LP position NFTs", data.lm.wallets.reduce((sum, wallet) => sum + (wallet.positionCount || 0), 0)],
          ["Active", data.lm.wallets.reduce((sum, wallet) => sum + (wallet.activePositionCount || 0), 0)]
        ]
      }
    });

    this.addHolderWallets(data.wallets, data.unicrypt);
    this.addSpecials();
    this.addLmWallets(data.lm.wallets);

    this.expandedLabels = {
      cult: cultCenter.clone().add(new THREE.Vector3(0, cultRadius * 0.78, 0)),
      dcult: dcultCenter.clone().add(new THREE.Vector3(0, dcultRadius * 0.78, 0)),
      lm: lmCenter.clone().add(new THREE.Vector3(0, lmRadius * 0.8, 0)),
      ...(specialLayout.burnCluster ? {
        burnCluster: specialLayout.burnCluster.center.clone().add(new THREE.Vector3(0, specialLayout.burnCluster.radius * 0.86, 0))
      } : {}),
      pool: specialLayout.poolPair.cultPosition.clone()
        .lerp(specialLayout.poolPair.ethPosition, 0.5)
        .add(new THREE.Vector3(0, Math.max(specialLayout.poolPair.cultRadius, specialLayout.poolPair.ethRadius) * 0.9, 0)),
    };
    this.expandedObjects = [...this.root.children];
    const supplyLayout = this.addSupplyOverview(data);
    const v3Layout = addV3Space(this, data, supplyLayout);
    this.layout.cultSupplyCenter = supplyLayout.center;
    this.layout.cultSupplyRadius = supplyLayout.shellRadius;
    this.layout.zkfol = v3Layout;
    this.layout.supplyCenter = v3Layout?.center || supplyLayout.center;
    this.layout.supplyRadius = v3Layout?.radius || supplyLayout.radius;
    this.controls.maxDistance = Math.max(68, this.layout.supplyRadius * 5);
    this.supplyLabels = {};
    this.labels = this.supplyLabels;
    this.focus("dao", true);
  }

  addShell({ id, center, radius, color, opacity, selection = null, parent = this.root }) {
    const mesh = new THREE.Mesh(makeSphereGeometry(radius, "high"), makeShellMaterial(color, opacity));
    mesh.position.copy(center);
    mesh.renderOrder = id === "dao" ? -3 : id === "token-envelope" ? -2 : -1;
    mesh.userData.shellId = id;
    if (selection) {
      mesh.userData.selection = selection;
      this.interactive.push(mesh);
    }
    parent.add(mesh);
    return mesh;
  }

  supplyVisualCategory(atom) {
    if (atom.role === "burn" || atom.category === "burn") return "burn";
    if (atom.role === "treasury" || atom.category === "treasury") return "treasury";
    if (atom.role === "pool" || atom.category === "pool") return "cult";
    if (atom.unicryptActive) return "unicrypt";
    if (atom.category === "mixed") return "mixed";
    if (atom.category === "dcult" || String(atom.role || "").startsWith("dcult")) return "dcult";
    return "cult";
  }

  supplyFocusGroup(atom) {
    const category = this.supplyVisualCategory(atom);
    return category === "mixed" ? "dcult" : category;
  }

  supplyFocusGroups(atom, governanceByAddress = new Map()) {
    const groups = ["cult-space", this.supplyFocusGroup(atom)];
    if (atom.role === "pool") groups.push("pool");
    const address = String(atom.address || "").toLowerCase();
    const governance = address ? governanceByAddress.get(address) : null;
    if (governance?.isGuardian) groups.push("guardian");
    if (governance?.eligible) groups.push("eligible");
    if (governance?.ready) groups.push("ready");
    groups.push(...curatedHolderGroups(address));
    const definition = CONFIG.v3.wallets.find((row) => row.address === address);
    if (definition) {
      groups.push("team");
      if (definition.migration || definition.migrationRecipient) groups.push("migration");
    }
    if (atom.sharedZkfol > 0) groups.push("zkfol", "shared-v3");
    return [...new Set(groups)];
  }

  supplySelection(atom, data) {
    const missingHolders = atom.role === "cult-supply-reserve" || atom.role === "dcult-holder-reserve";
    if (missingHolders) return {
      kind: "cluster", kicker: "HOLDER DATA INCOMPLETE", title: atom.label,
      description: "This is the supply not yet assigned to loaded holder addresses. It is an accounting remainder, not an individual wallet. Refresh when the holder index is available.",
      tokenAmount: atom.amount, tokenSymbol: "CULT", valueUsd: atom.amount * (data.market.cultUsd || 0),
      metrics: [["Holder index", "Incomplete"], ["Accounting", "Unassigned supply / conserved"]]
    };
    const visualCategory = this.supplyVisualCategory(atom);
    const burnAggregate = atom.role === "burn" && Array.isArray(atom.components);
    const unicryptBurn = atom.role === "unicrypt-burn";
    const unicryptClaim = atom.role === "unicrypt-claim";
    const selectionCategory = burnAggregate
      ? "burnAggregate"
      : unicryptBurn
        ? "unicryptBurn"
        : unicryptClaim
          ? "unicryptClaim"
        : atom.unicryptActive ? "unicrypt" : visualCategory;
    const copy = {
      burn: ["BURN WALLET", "Inactive CULT held by a burn address."],
      burnAggregate: ["TOTAL BURN", "One volume-accurate outer sphere containing every inactive CULT unit: both direct burn addresses and both unclaimable UNCX locks. The three inner bubbles are non-duplicating subdivisions."],
      unicryptBurn: ["UNCLAIMABLE VIA UNCX", "CULT still held by the UNCX vesting contract but assigned to an owner that cannot execute the withdrawal."],
      unicryptClaim: ["UNICRYPT / UNCX CLAIM", "One active beneficiary claim replacing its exact share of CULT held in UNCX custody. This bubble is a non-duplicating subdivision of that custody balance."],
      treasury: ["TREASURY", "Protocol treasury embedded at the exposed seam between the CULT and dCULT regions."],
      pool: ["UNISWAP POOL", "The CULT reserve of the CULT/WETH pair. Its WETH counterpart remains outside the max-supply sphere."],
      unicrypt: ["UNICRYPT / UNCX", "An active UNCX custody or allocation identity with CULT still remaining in vesting."],
      mixed: ["CULT + dCULT", "One wallet combining direct CULT and a dCULT-backed claim, shown once in the conserved supply."],
      dcult: ["dCULT CLAIM", "A holder claim replacing its proportional share of CULT locked in the dCULT contract."],
      cult: ["CULT HOLDER", "A direct CULT balance inside the conserved maximum-supply packing."]
    }[selectionCategory];
    const historicalLabels = curatedHolderGroups(atom.address)
      .map((key) => CONFIG.holderFilters?.[key]?.selectionLabel)
      .filter(Boolean);
    const governance = (data.governance?.wallets || []).find((wallet) => (
      String(wallet.address || "").toLowerCase() === String(atom.address || "").toLowerCase()
    ));
    const filterLabels = [
      ...historicalLabels,
      ...(governance?.isGuardian ? ["Guardian"] : []),
      ...(governance?.eligible ? ["Eligible voter"] : []),
      ...(governance?.ready ? ["Ready voter"] : [])
    ];
    const migrationRecipient = CONFIG.v3.wallets.find((wallet) => wallet.address === String(atom.address || "").toLowerCase())?.migrationRecipient;
    return {
      kind: "wallet",
      kicker: migrationRecipient ? "MIGRATION CULT RECIPIENT" : copy[0],
      title: burnAggregate ? "Total Burn Aggregate" : atom.label || atom.id,
      description: migrationRecipient
        ? "CULT withdrawal recipient for the migration. The full CULT balance remains visible independently of zkFOL."
        : copy[1],
      address: burnAggregate ? undefined : atom.address || undefined,
      valueUsd: atom.amount * (data.market.cultUsd || 0),
      tokenAmount: atom.amount,
      tokenSymbol: "CULT",
      metrics: [
        ...(() => {
          const definition = CONFIG.v3.wallets.find((row) => row.address === String(atom.address || "").toLowerCase());
          return definition ? [["Wallet roles", definition.roles.join(" · ")]] : [];
        })(),
        ...(burnAggregate
          ? atom.components.map((component) => [
            component.role === "unicrypt-burn" || component.type === "unicrypt-unclaimable-lock"
              ? `UNCX lock ${component.lockId || "—"} · ${shortAddress(component.ownerAddress || component.owner || component.address)}`
              : `${component.label} · ${shortAddress(component.address)}`,
            { amount: component.amount, symbol: "CULT" }
          ])
          : unicryptClaim
            ? [["CULT claim represented", { amount: atom.cult, symbol: "CULT" }]]
          : atom.cult > 0 ? [["Direct CULT", { amount: atom.cult, symbol: "CULT" }]] : []),
        ...(atom.dcultClaim > 0 ? [["dCULT-backed claim", { amount: atom.dcultClaim, symbol: "CULT" }]] : []),
        ...(atom.unicryptActive ? (() => {
          const allocation = atom.unicryptAllocation;
          const isCustody = String(atom.address || "").toLowerCase() === String(data.unicrypt?.vestingContract || "").toLowerCase();
          if (isCustody) return [
            ["UNCX status", "Active vesting custody"],
            ["Claimable allocations", { amount: atom.cult, symbol: "CULT" }],
            ["Inactive via UNCX", { amount: data.unicrypt?.unclaimableSupply || 0, symbol: "CULT" }],
            ["Allocation source", data.unicrypt?.allocationVerified ? "Live on-chain" : "Verified Hub fallback"]
          ];
          if (!allocation) return [["UNCX status", "Active allocation"]];
          return [
            ["UNCX status", allocation.withdrawable > 0 ? "Withdrawal available" : "Still vesting"],
            ["Remaining in UNCX", { amount: allocation.remaining, symbol: "CULT" }],
            ["Withdrawable now", { amount: allocation.withdrawable, symbol: "CULT" }],
            ["UNCX locks", allocation.lockCount],
            ...(unicryptClaim ? [
              ["UNCX custody", shortAddress(atom.custodyAddress)],
              ["Allocation source", data.unicrypt?.allocationVerified ? "Live on-chain" : "Verified Hub fallback"]
            ] : [])
          ];
        })() : []),
        ...(filterLabels.length ? [["Filter labels", [...new Set(filterLabels)].join(" · ")]] : []),
        ...(unicryptBurn ? [
          ["Status", "Unclaimable · effectively burned"],
          ["UNCX lock", atom.lockId || "—"],
          ["UNCX custody", shortAddress(atom.custodyAddress)],
          ["Lock owner", shortAddress(atom.ownerAddress || atom.address)]
        ] : []),
        ["Accounting", unicryptClaim
          ? data.unicrypt?.allocationVerified ? "Live / conserved" : "Hub fallback / conserved"
          : atom.verified ? "Verified / conserved" : "Indexer-weighted / conserved"]
      ]
    };
  }

  addSupplyOverview(data) {
    const ledgerModel = buildSupplyAtoms(data);
    const model = buildSupplyPackingAtoms(ledgerModel, data);
    const display = cultDisplayProjection(model, CONFIG.v3);
    this.supplyDisplayProjection = display;
    const total = Math.max(model.total, 1);
    const theoreticalRadius = 7.6;
    const minimumDisplayRadius = 0.024;
    const burnAtoms = model.atoms
      .filter((atom) => atom.role === "burn")
      .sort((first, second) => Number(second.amount || 0) - Number(first.amount || 0));
    const burnAggregateId = burnAtoms[0]?.id ?? null;
    let unicryptAnchorId = null;
    const recipientAddress = CONFIG.v3.wallets.find((wallet) => wallet.migrationRecipient)?.address;
    const recipientAtom = model.atoms.find((atom) => String(atom.address || "").toLowerCase() === recipientAddress);
    const migrationAtom = model.atoms.find((atom) => String(atom.address || "").toLowerCase() === CONFIG.v3.migration);
    const migrationPair = [recipientAtom, migrationAtom].filter(Boolean);
    const migrationPairIds = new Set(migrationPair.map((atom) => atom.id));
    const contactFirst = [...migrationPair].sort((a, b) => b.amount - a.amount || a.id.localeCompare(b.id))[0];
    const sharedZk = new Map(data.zkfol?.available ? buildZkfolSupply(data.zkfol,CONFIG.v3).atoms
      .filter(row=>row.address&&row.role==="holder"&&!CONFIG.v3.wallets.find(wallet=>wallet.address===row.address.toLowerCase())?.migrationRecipient)
      .map(row=>[row.address.toLowerCase(),row]) : []);
    const sharedAssigned = new Set();
    const input = display.atoms.map((atom) => ({
      ...atom,
      sharedZkfol: atom.address && !sharedAssigned.has(atom.address.toLowerCase()) && !["burn","pool","treasury","unicrypt-claim","unicrypt-burn"].includes(atom.role)
        ? (sharedAssigned.add(atom.address.toLowerCase()),sharedZk.get(atom.address.toLowerCase())?.amount||0) : 0,
      radius: Math.max(minimumDisplayRadius, theoreticalRadius * Math.cbrt(Math.max(0, atom.amount) / total)),
      clusterKey: migrationPairIds.has(atom.id)
        ? "migration-cult"
        : atom.unicryptActive
        ? "unicrypt"
        : atom.category === "mixed" ? "dcult" : this.supplyVisualCategory(atom),
      surfacePriority: atom.role === "pool"
        ? 100
        : migrationPairIds.has(atom.id)
          ? 60
          : 0,
      // One outer anchor makes the curated Unicrypt identities readable as a
      // boundary sub-cluster; its followers still choose the densest local
      // same-colour gaps instead of spreading into a shell-hugging band.
      outerClusterBias: 0,
      surfaceAperture: atom.role === "pool" ? 0.12 : 0,
      surfaceApertureSoft: atom.role === "pool",
      // The volume-accurate total-burn aggregate and the CULT/WETH tangent
      // point define opposite poles of the immutable quantitative shell. The
      // sole Unicrypt anchor also remains an exact outer landmark, with only a
      // soft preference for the shifted seam when that boundary is available.
      requiredShellContact: atom.id === burnAggregateId
        || migrationPairIds.has(atom.id)
        || atom.role === "pool"
        || atom.role === "treasury",
      // V3 reserves outer migration docks using the compact sizing radius.
      // The Burn/Pool axis stays antipodal; its internal gap may open rather
      // than shrinking the entire shell to their two-radius tangent sum.
      requiredContactIds: atom.role === "pool" && burnAggregateId && migrationPairIds.size === 0
        ? [burnAggregateId]
        : migrationPairIds.has(atom.id)
          ? atom.id !== contactFirst.id ? [contactFirst.id]
            : burnAggregateId && burnAggregateId !== atom.id ? [burnAggregateId] : []
          : [],
      requiredOppositeShellContactId: atom.role === "pool" && burnAggregateId
        ? burnAggregateId
        : null,
      // Treasury is chosen from the outermost red/cyan contact seam. When an
      // exact collision-free shell docking exists, it wins during packing;
      // the already packed wallets are never moved afterwards.
      outerSeamContact: atom.role === "treasury",
      // The fixed Burn -> Pool axis defines the two phase sides before any
      // sphere is placed. Its shifted seam plane passes through the inward-face
      // midpoint (`packing.gravityCenter`); explicit landmarks override the
      // cluster defaults.
      hemispherePreference: atom.id === burnAggregateId
        ? -1
        : atom.role === "pool"
          ? 1
          : atom.role === "treasury"
            ? 0
            : undefined,
      requiredContactClusters: atom.role === "treasury" ? ["cult", "dcult"] : []
    }));
    input.forEach(item=>{
      if(!(item.sharedZkfol>0))return;
      const cultValue=Number(item.cult||0)*(data.market.cultUsd||0);
      const dcultValue=Number(item.dcultClaim||0)*(data.market.cultUsd||0);
      const zkValue=item.sharedZkfol*(data.zkfol.unitUsd||0);
      item.sharedPrimary=zkValue>Math.max(cultValue,dcultValue)?"zkfol":dcultValue>cultValue?"dcult":item.unicryptActive?"unicrypt":"cult";
      if(data.market.cultUsd>0&&data.zkfol.unitUsd>0)item.radius=Math.max(minimumDisplayRadius,theoreticalRadius*Math.cbrt((item.amount+zkValue/data.market.cultUsd)/total));
      item.surfacePriority=Math.max(item.surfacePriority,35);
    });
    const unicryptAnchor = selectSurfaceAnchor(input.filter((item) => item.unicryptActive));
    if (unicryptAnchor) {
      unicryptAnchorId = unicryptAnchor.id;
      unicryptAnchor.surfacePriority = Math.max(unicryptAnchor.surfacePriority, 55);
      unicryptAnchor.outerClusterBias = 1;
      unicryptAnchor.requiredShellContact = true;
      unicryptAnchor.hemispherePreference = 0;
    }
    const packing = packSpheres(input, {
      seed: `cult-max-supply:${data.blockTag || "fallback"}`,
      gap: 0,
      candidateBudget: 80,
      interiorSamples: 14,
      categoryClustering: "strong",
      categoryCandidateBudget: 48,
      categoryAnchorCount: 10,
      categoryAnchorDirections: 4,
      categoryContactGap: 0,
      categoryInterClusterGap: 0,
      // The immutable shell keeps its own center. Soft fill gravity belongs at
      // the inner direct-burn/Pool interface so tiny wallets occupy central gaps.
      radialSizeBias: true,
      radialSizeBiasMinRatio: 0.2,
      gravityCenter: "opposite-shell-interface",
      // +1 assigns CULT to the Pool side, -1 assigns dCULT to the Total-Burn
      // side, and 0 targets the shifted red/cyan seam. Inside the assigned
      // side, this only pulls equivalent candidates softly toward that seam.
      categoryHemispherePreferences: { cult: 1, dcult: -1 },
      hemispherePreferenceBandRatio: 1,
      recenter: true,
      verify: true,
      constraintFallback: true,
      surfaceBandRatio: 0.012
    });
    // Camera-facing presentation is a rigid rotation of the completed packing,
    // never a wallet relocation. Keep the total-burn aggregate, Treasury seam
    // and Unicrypt cluster readable while Pool/WETH remains near the outline.
    const burnAggregateItem = burnAggregateId
      ? packing.items.find((item) => item.id === burnAggregateId)
      : null;
    const treasuryItem = packing.items.find((item) => item.role === "treasury");
    const poolPresentationItem = packing.items.find((item) => item.role === "pool");
    const unicryptPresentationItem = unicryptAnchorId
      ? packing.items.find((item) => item.id === unicryptAnchorId)
      : null;
    if (burnAggregateItem && treasuryItem) {
      const packingCenter = new THREE.Vector3(
        packing.center.x,
        packing.center.y,
        packing.center.z
      );
      const vectorFromCenter = (item) => new THREE.Vector3(
        item.position.x,
        item.position.y,
        item.position.z
      ).sub(packingCenter);
      const burnDirection = vectorFromCenter(burnAggregateItem);
      const treasuryDirection = vectorFromCenter(treasuryItem);
      const treasuryPosition = new THREE.Vector3(
        treasuryItem.position.x,
        treasuryItem.position.y,
        treasuryItem.position.z
      );
      const treasuryContactDirections = packing.items
        .filter((item) => item !== treasuryItem && (item.clusterKey === "cult" || item.clusterKey === "dcult"))
        .map((item) => {
          const direction = new THREE.Vector3(
            item.position.x,
            item.position.y,
            item.position.z
          ).sub(treasuryPosition);
          const targetDistance = item.radius + treasuryItem.radius;
          return Math.abs(direction.length() - targetDistance) <= Math.max(1e-7, targetDistance * 1e-7)
            ? direction.normalize()
            : null;
        })
        .filter(Boolean);
      let treasuryExposureDirection = treasuryDirection.clone().normalize();
      if (treasuryContactDirections.length >= 2) {
        // Aim the default camera through the open side of the two-colour dock,
        // not merely toward the Treasury's position relative to the global
        // shell. This keeps both tangent phases behind its visible face.
        let bestExposureScore = -Infinity;
        const exposureSamples = 512;
        for (let index = 0; index < exposureSamples; index += 1) {
          const y = 1 - 2 * (index + 0.5) / exposureSamples;
          const radial = Math.sqrt(Math.max(0, 1 - y * y));
          const angle = index * Math.PI * (3 - Math.sqrt(5));
          const candidate = new THREE.Vector3(
            Math.cos(angle) * radial,
            y,
            Math.sin(angle) * radial
          );
          const contactClearance = Math.min(...treasuryContactDirections.map((direction) => (
            -direction.dot(candidate)
          )));
          const score = contactClearance * 4 + candidate.dot(treasuryExposureDirection) * 0.65;
          if (score > bestExposureScore) {
            bestExposureScore = score;
            treasuryExposureDirection = candidate;
          }
        }
      }
      const poolDirection = poolPresentationItem
        ? vectorFromCenter(poolPresentationItem)
        : null;
      const unicryptDirection = unicryptPresentationItem
        ? vectorFromCenter(unicryptPresentationItem)
        : null;
      if (burnDirection.lengthSq() > 1e-10 && treasuryDirection.lengthSq() > 1e-10) {
        burnDirection.normalize();
        treasuryDirection.normalize();
        poolDirection?.normalize();
        unicryptDirection?.normalize();
        let bestViewDirection = burnDirection.clone();
        let bestViewScore = -Infinity;
        const viewSamples = 4096;
        for (let index = 0; index < viewSamples; index += 1) {
          const y = 1 - 2 * (index + 0.5) / viewSamples;
          const radial = Math.sqrt(Math.max(0, 1 - y * y));
          const angle = index * Math.PI * (3 - Math.sqrt(5));
          const candidate = new THREE.Vector3(
            Math.cos(angle) * radial,
            y,
            Math.sin(angle) * radial
          );
          const burnForward = burnDirection.dot(candidate);
          const treasuryForward = treasuryDirection.dot(candidate);
          const treasuryExposureForward = treasuryExposureDirection.dot(candidate);
          if (burnForward < 0.18 || treasuryForward < -0.05 || treasuryExposureForward < 0.35) continue;
          const unicryptForward = unicryptDirection
            ? unicryptDirection.dot(candidate)
            : 0.5;
          const poolSilhouette = poolDirection
            ? Math.sqrt(Math.max(0, 1 - poolDirection.dot(candidate) ** 2))
            : 1;
          const burnEdge = Math.sqrt(Math.max(0, 1 - burnForward ** 2));
          const treasuryEdge = Math.sqrt(Math.max(0, 1 - treasuryForward ** 2));
          const score = burnForward * 2.5
            + Math.max(0, treasuryForward) * 1.2
            + treasuryExposureForward * 4
            + poolSilhouette * 1.2
            + unicryptForward * 1.7
            + (burnEdge + treasuryEdge) * 0.35;
          if (score > bestViewScore) {
            bestViewScore = score;
            bestViewDirection = candidate;
          }
        }
        const cameraDirection = new THREE.Vector3(0, 0.12, 1).normalize();
        const alignment = new THREE.Quaternion().setFromUnitVectors(
          bestViewDirection,
          cameraDirection
        );
        const alignedBurn = new THREE.Vector3(
          burnAggregateItem.position.x,
          burnAggregateItem.position.y,
          burnAggregateItem.position.z
        ).sub(packingCenter).applyQuaternion(alignment);
        const alignedTreasury = new THREE.Vector3(
          treasuryItem.position.x,
          treasuryItem.position.y,
          treasuryItem.position.z
        ).sub(packingCenter).applyQuaternion(alignment);
        const alignedPool = poolPresentationItem
          ? new THREE.Vector3(
            poolPresentationItem.position.x,
            poolPresentationItem.position.y,
            poolPresentationItem.position.z
          ).sub(packingCenter).applyQuaternion(alignment)
          : null;
        const alignedUnicrypt = unicryptPresentationItem
          ? new THREE.Vector3(
            unicryptPresentationItem.position.x,
            unicryptPresentationItem.position.y,
            unicryptPresentationItem.position.z
          ).sub(packingCenter).applyQuaternion(alignment)
          : null;
        let bestRoll = 0;
        let bestRollScore = -Infinity;
        const screenRight = new THREE.Vector3(1, 0, 0);
        const screenUp = new THREE.Vector3(0, 1, 0)
          .addScaledVector(cameraDirection, -cameraDirection.y)
          .normalize();
        const rollSamples = 180;
        for (let index = 0; index < rollSamples; index += 1) {
          const angle = index / rollSamples * Math.PI * 2;
          const rolledBurn = alignedBurn.clone().applyAxisAngle(cameraDirection, angle).normalize();
          const rolledTreasury = alignedTreasury.clone().applyAxisAngle(cameraDirection, angle).normalize();
          const rolledPool = alignedPool?.clone().applyAxisAngle(cameraDirection, angle).normalize();
          const rolledUnicrypt = alignedUnicrypt?.clone().applyAxisAngle(cameraDirection, angle).normalize();
          const burnRight = rolledBurn.dot(screenRight);
          const burnUp = rolledBurn.dot(screenUp);
          const treasuryUp = rolledTreasury.dot(screenUp);
          const poolLeft = rolledPool ? -rolledPool.dot(screenRight) : 0;
          const unicryptUp = rolledUnicrypt ? rolledUnicrypt.dot(screenUp) : 0;
          const score = poolLeft * 2
            + burnRight * 0.7
            + burnUp * 0.25
            + treasuryUp * 0.1
            + unicryptUp * 0.18;
          if (score > bestRollScore) {
            bestRollScore = score;
            bestRoll = angle;
          }
        }
        const roll = new THREE.Quaternion().setFromAxisAngle(cameraDirection, bestRoll);
        const presentationRotation = roll.multiply(alignment);
        packing.items.forEach((item) => {
          const position = new THREE.Vector3(
            item.position.x,
            item.position.y,
            item.position.z
          ).sub(packingCenter).applyQuaternion(presentationRotation).add(packingCenter);
          item.position = { x: position.x, y: position.y, z: position.z };
          if (item.apertureDirection) {
            const aperture = new THREE.Vector3(
              item.apertureDirection.x,
              item.apertureDirection.y,
              item.apertureDirection.z
            ).applyQuaternion(presentationRotation).normalize();
            item.apertureDirection = { x: aperture.x, y: aperture.y, z: aperture.z };
          }
        });
        if (packing.gravityCenter) {
          const gravityCenter = new THREE.Vector3(
            packing.gravityCenter.x,
            packing.gravityCenter.y,
            packing.gravityCenter.z
          ).sub(packingCenter).applyQuaternion(presentationRotation).add(packingCenter);
          packing.gravityCenter = {
            x: gravityCenter.x,
            y: gravityCenter.y,
            z: gravityCenter.z
          };
        }
      }
    }
    if (migrationAtom && recipientAtom) {
      const dock = dockMigrationPair(packing.items,migrationAtom.id,recipientAtom.id,packing.center,Math.max(4.2,packing.radius));
      if(dock){
        packing.items.find(row=>row.id===migrationAtom.id).position=dock.migration;
        packing.items.find(row=>row.id===recipientAtom.id).position=dock.recipient;
      }
      packing.stats.migrationPairDocked=Boolean(dock);
    }
    const group = new THREE.Group();
    group.name = "cult-max-supply";
    this.root.add(group);
    const center = new THREE.Vector3(packing.center.x, packing.center.y, packing.center.z);
    const shellPadding = 0;
    const radius = Math.max(4.2, packing.radius + shellPadding);
    const directBurned = data.tokens.cult.directBurnedSupply
      ?? data.tokens.cult.burnedSupply
      ?? 0;
    const unicryptUnclaimable = data.tokens.cult.unicryptUnclaimableSupply || 0;
    const inactiveSupply = data.tokens.cult.inactiveSupply
      ?? directBurned + unicryptUnclaimable;
    const liquidSupply = Math.max(0, model.total - inactiveSupply - model.backing);
    const shellSelection = {
      kind: "cluster",
      kicker: "MAXIMUM SUPPLY",
      title: "CULT",
      description: display.excludedCultRaw === "0"
        ? "The complete maximum supply, with every unit of CULT represented exactly once."
        : "The maximum CULT supply. The deployer's test CULT balance is excluded from the map.",
      valueUsd: model.total * (data.market.cultUsd || 0),
      tokenAmount: model.total,
      tokenSymbol: "CULT",
      metrics: [
        ["Liquid CULT", { amount: liquidSupply, symbol: "CULT" }],
        ["dCULT-backed CULT", { amount: model.backing, symbol: "CULT" }],
        ["Inactive CULT", { amount: inactiveSupply, symbol: "CULT" }]
      ]
    };
    this.addShell({
      id: "max-supply",
      center,
      radius,
      color: COLORS.cult,
      opacity: 0.105,
      selection: shellSelection,
      parent: group
    });
    group.children[group.children.length - 1].userData.focusGroups = ["cult-space"];

    const styles = {
      cult: { color: COLORS.cult, opacity: 0.88, emissive: 0.075 },
      dcult: { color: COLORS.dcult, opacity: 0.9, emissive: 0.085 },
      mixed: { color: COLORS.mixed, selectionColor: COLORS.mixedMarker, opacity: 0.92, emissive: 0.11 },
      zkfol: { color: 0xa28aff, opacity: 0.9, emissive: 0.1 },
      burn: { color: COLORS.burn, opacity: 1, emissive: BURN_VISUAL.solidEmissive },
      treasury: { color: COLORS.treasury, opacity: 0.96, emissive: 0.2 },
      pool: { color: COLORS.poolCult, opacity: 0.94, emissive: 0.14 },
      unicrypt: { color: COLORS.unicrypt, opacity: 0.92, emissive: 0.04 }
    };
    const governanceByAddress = new Map((data.governance?.wallets || []).map((wallet) => (
      [String(wallet.address || "").toLowerCase(), wallet]
    )));
    const detailed = [];
    const detailedMeshes = new Map();
    const instanced = new Map();
    const supplyRows = [];
    const detailedThreshold = Math.max(0.34, radius * 0.052);
    packing.items.forEach((item) => {
      const visualCategory = item.sharedPrimary || this.supplyVisualCategory(item);
      const row = {
        item,
        visualCategory,
        focusGroups: this.supplyFocusGroups(item, governanceByAddress),
        position: new THREE.Vector3(item.position.x, item.position.y, item.position.z),
        selection: this.supplySelection(item, data)
      };
      supplyRows.push(row);
      if (item.radius >= detailedThreshold || item.surfacePriority > 0
        || item.role === "cult-supply-reserve" || item.role === "dcult-holder-reserve") detailed.push(row);
      else {
        const batchKey = `${visualCategory}:${row.focusGroups.slice().sort().join("+")}`;
        if (!instanced.has(batchKey)) {
          instanced.set(batchKey, { visualCategory, focusGroups: row.focusGroups, rows: [] });
        }
        instanced.get(batchKey).rows.push(row);
      }
    });

    detailed.forEach((row) => {
      const style = styles[row.visualCategory] || styles.cult;
      const isInactiveAggregate = row.item.id === "burn:aggregate" && Array.isArray(row.item.components);
      const mesh = new THREE.Mesh(
        makeSphereGeometry(1, "high"),
        makeNodeMaterial(style.color, {
          opacity: isInactiveAggregate ? 0.34 : style.opacity,
          emissive: isInactiveAggregate ? BURN_VISUAL.aggregateEmissive : style.emissive
        })
      );
      mesh.position.copy(row.position);
      mesh.scale.setScalar(row.item.radius);
      mesh.userData.selection = row.selection;
      mesh.userData.supplyAtomId = row.item.id;
      mesh.userData.selectionColor = row.item.sharedPrimary ? style.color : row.item.unicryptActive
        ? COLORS.unicrypt
        : style.selectionColor ?? style.color;
      mesh.userData.focusGroups = row.focusGroups;
      if (isInactiveAggregate) mesh.userData.nestedPickContainer = row.item.id;
      if (row.item.role === "cult-supply-reserve" || row.item.role === "dcult-holder-reserve") {
        mesh.material.opacity = 0.06;
        mesh.material.transparent = true;
        mesh.material.depthWrite = false;
        mesh.material.emissiveIntensity = 0.025;
        mesh.userData.keepTransparency = true;
      }
      this.interactive.push(mesh);
      group.add(mesh);
      detailedMeshes.set(row.item.id, mesh);
    });

    if (burnAggregateItem) {
      const aggregateMesh = detailedMeshes.get(burnAggregateItem.id);
      const breakdown = nestedInactiveBreakdown(
        burnAggregateItem,
        unicryptPresentationItem?.position
      );
      if (aggregateMesh && breakdown.base && breakdown.children.length) {
        aggregateMesh.renderOrder = 2;
        const aggregateSelection = aggregateMesh.userData.selection;
        aggregateMesh.userData.baseComponent = breakdown.base;
        aggregateSelection.metrics = [
          ...aggregateSelection.metrics,
          ["Browse Burn entries", "← / →"],
          ["Nested bubbles", "Breakdown only · no added packing volume"]
        ];
        const baseSelection = this.supplySelection(breakdown.base, data);
        baseSelection.metrics = [
          ...baseSelection.metrics,
          ["Browse Burn entries", "← / →"]
        ];
        aggregateMesh.userData.selection = baseSelection;
        const burnNavigationRows = [{ mesh: aggregateMesh, selection: baseSelection }];

        breakdown.children.forEach(({ component, radius: childRadius, offset, color }) => {
          const childPosition = new THREE.Vector3(
            burnAggregateItem.position.x,
            burnAggregateItem.position.y,
            burnAggregateItem.position.z
          ).add(offset);
          const childSelection = this.supplySelection(component, data);
          childSelection.description = `${childSelection.description} This visible inner bubble is already included in the Total Burn Aggregate and contributes no second packing volume.`;
          childSelection.metrics = [
            ...childSelection.metrics.filter(([label]) => label !== "Accounting"),
            ["Browse Burn entries", "← / →"],
            ["Nested accounting", "Included once in Total Burn"],
            ["Accounting", component.verified ? "Verified / conserved" : "Fallback / conserved"]
          ];
          const childMesh = new THREE.Mesh(
            makeSphereGeometry(1, "high"),
            aggregateMesh.material.clone()
          );
          childMesh.position.copy(childPosition);
          childMesh.scale.setScalar(childRadius);
          childMesh.renderOrder = 3;
          childMesh.userData.selection = childSelection;
          childMesh.userData.selectionColor = color;
          childMesh.userData.focusGroups = ["burn"];
          childMesh.userData.nestedPickParent = burnAggregateItem.id;
          this.interactive.push(childMesh);
          group.add(childMesh);
          burnNavigationRows.push({ mesh: childMesh, selection: childSelection });

          const childRim = new THREE.Mesh(
            makeSphereGeometry(1, "high"),
            makeShellMaterial(COLORS.burn, BURN_VISUAL.rimOpacity)
          );
          childRim.position.copy(childPosition);
          childRim.scale.setScalar(childRadius * 1.012);
          childRim.renderOrder = 4;
          childRim.userData.focusGroups = ["burn"];
          group.add(childRim);
        });

        const aggregateRim = new THREE.Mesh(
          makeSphereGeometry(1, "high"),
          makeShellMaterial(COLORS.burn, BURN_VISUAL.rimOpacity)
        );
        aggregateRim.position.copy(aggregateMesh.position);
        aggregateRim.scale.copy(aggregateMesh.scale).multiplyScalar(1.002);
        aggregateRim.renderOrder = 5;
        aggregateRim.userData.selection = aggregateSelection;
        aggregateRim.userData.selectionColor = COLORS.burn;
        aggregateRim.userData.nestedPickRim = burnAggregateItem.id;
        aggregateRim.userData.focusGroups = ["burn"];
        this.interactive.push(aggregateRim);
        group.add(aggregateRim);
        this.burnNavigation = {
          rows: [
            { mesh: aggregateRim, selection: aggregateSelection },
            ...burnNavigationRows
          ],
          aggregateRim
        };
      }
    }

    const transform = new THREE.Matrix4();
    const rotation = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    instanced.forEach(({ rows, visualCategory, focusGroups }) => {
      const style = styles[visualCategory] || styles.cult;
      const mesh = new THREE.InstancedMesh(
        makeSphereGeometry(1, "instance"),
        makeNodeMaterial(style.color, { opacity: style.opacity, emissive: style.emissive }),
        rows.length
      );
      rows.forEach((row, index) => {
        scale.setScalar(row.item.radius);
        transform.compose(row.position, rotation, scale);
        mesh.setMatrixAt(index, transform);
      });
      mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.userData.instanceSelections = rows.map((row) => row.selection);
      mesh.userData.instanceAtomIds = rows.map((row) => row.item.id);
      mesh.userData.instanceVisuals = rows.map((row) => ({ position: row.position.clone(), radius: row.item.radius }));
      mesh.userData.instanceColor = style.selectionColor ?? style.color;
      mesh.userData.category = `supply-${visualCategory}`;
      mesh.userData.focusGroups = focusGroups;
      this.interactive.push(mesh);
      this.instancePickTargets.push(mesh);
      group.add(mesh);
    });

    const poolItem = packing.items.find((item) => item.role === "pool");
    const poolCultMesh = poolItem ? detailedMeshes.get(poolItem.id) : null;
    let poolFocusAnchor = null;
    let poolExterior = null;
    let framingRadius = radius;
    if (poolItem && poolCultMesh && Number(data.pool?.wethAmount || 0) > 0) {
      const poolPosition = new THREE.Vector3(poolItem.position.x, poolItem.position.y, poolItem.position.z);
      const outward = poolItem.apertureDirection && !packing.stats.constraintFallbackUsed
        ? new THREE.Vector3(
          poolItem.apertureDirection.x,
          poolItem.apertureDirection.y,
          poolItem.apertureDirection.z
        )
        : poolPosition.clone().sub(center);
      if (outward.lengthSq() < 1e-10) outward.set(1, 0, 0);
      outward.normalize();
      const cultUsd = Number(data.market?.cultUsd || 0);
      const ethUsd = Number(data.market?.ethUsd || 0);
      const wethValueUsd = Number(data.pool.wethAmount || 0) * ethUsd;
      const cultEquivalent = cultUsd > 0 && wethValueUsd > 0
        ? wethValueUsd / cultUsd
        : Number(data.pool.cultAmount || poolItem.amount || 0);
      const wethRadius = Math.max(
        minimumDisplayRadius,
        theoreticalRadius * Math.cbrt(Math.max(0, cultEquivalent) / total)
      );
      const wethPosition = poolPosition.clone().addScaledVector(
        outward,
        packing.stats.constraintFallbackUsed
          ? Math.max(
            poolItem.radius + wethRadius + shellPadding,
            radius - center.distanceTo(poolPosition) + wethRadius
          )
          : poolItem.radius + wethRadius + shellPadding
      );
      poolExterior = { position:wethPosition.clone(), radius:wethRadius };
      poolFocusAnchor = poolPosition.clone().lerp(wethPosition, 0.5);
      const wethMesh = new THREE.Mesh(
        makeSphereGeometry(1, "high"),
        makeNodeMaterial(COLORS.eth, { opacity: 0.9, emissive: 0.12 })
      );
      wethMesh.position.copy(wethPosition);
      wethMesh.scale.setScalar(wethRadius);
      const poolSelection = {
        kind: "pool",
        kicker: "LIQUIDITY",
        title: data.pool.label || "CULT / WETH Uniswap V2",
        description: "The CULT reserve is counted once inside the maximum-supply sphere. Its touching WETH counterpart is value-scaled and remains outside CULT accounting.",
        address: data.pool.address,
        valueUsd: data.pool.valueUsd,
        metrics: [
          ["CULT reserve", { amount: poolItem.amount, symbol: "CULT" }],
          ["WETH reserve", { amount: data.pool.wethAmount, symbol: "WETH" }],
          ["Supply accounting", "CULT included · WETH external"]
        ]
      };
      const pairVisuals = [
        { position: poolPosition.clone(), radius: poolItem.radius, color: COLORS.poolCult },
        { position: wethPosition.clone(), radius: wethRadius, color: COLORS.eth }
      ];
      poolCultMesh.userData.selection = poolSelection;
      poolCultMesh.userData.focusGroups = ["cult", "pool"];
      poolCultMesh.userData.selectionGroupVisuals = pairVisuals;
      poolCultMesh.userData.disableFastFocus = true;
      wethMesh.userData.selection = poolSelection;
      wethMesh.userData.selectionColor = COLORS.eth;
      wethMesh.userData.focusGroups = ["cult", "pool"];
      wethMesh.userData.selectionGroupVisuals = pairVisuals;
      wethMesh.userData.disableFastFocus = true;
      this.interactive.push(wethMesh);
      group.add(wethMesh);
      framingRadius = Math.max(framingRadius, center.distanceTo(wethPosition) + wethRadius + 0.18);
    }

    const burnOrbitPosition = burnAggregateItem
      ? new THREE.Vector3(
        burnAggregateItem.position.x,
        burnAggregateItem.position.y,
        burnAggregateItem.position.z
      )
      : null;
    const poolOrbitPosition = poolItem
      ? new THREE.Vector3(poolItem.position.x, poolItem.position.y, poolItem.position.z)
      : null;
    const orbitAxis = burnOrbitPosition && poolOrbitPosition
      ? poolOrbitPosition.clone().sub(burnOrbitPosition).normalize()
      : new THREE.Vector3(1, 0, 0);
    const orbitCenter = packing.gravityCenter
      ? new THREE.Vector3(
        packing.gravityCenter.x,
        packing.gravityCenter.y,
        packing.gravityCenter.z
      )
      : center.clone();

    const portfolioLayout = this.addPortfolioReferences({
      data,
      group,
      center,
      orbitCenter,
      orbitAxis,
      shellRadius: radius,
      theoreticalRadius,
      total
    });
    framingRadius = Math.max(framingRadius, portfolioLayout.framingRadius);

    const groupAnchorSums = new Map();
    this.focusGroupCounts = new Map();
    supplyRows.forEach((row) => {
      const weight = Math.max(1e-9, row.item.radius ** 3);
      row.focusGroups.forEach((groupName) => {
        this.focusGroupCounts.set(groupName, (this.focusGroupCounts.get(groupName) || 0) + 1);
        const entry = groupAnchorSums.get(groupName) || { weighted: new THREE.Vector3(), weight: 0 };
        entry.weighted.addScaledVector(row.position, weight);
        entry.weight += weight;
        groupAnchorSums.set(groupName, entry);
      });
    });
    this.groupFocusAnchors = new Map(
      [...groupAnchorSums].map(([groupName, entry]) => [
        groupName,
        entry.weighted.multiplyScalar(1 / Math.max(entry.weight, 1e-9))
      ])
    );
    if (poolFocusAnchor) this.groupFocusAnchors.set("pool", poolFocusAnchor);
    if (portfolioLayout.focusAnchor) this.groupFocusAnchors.set("portfolio", portfolioLayout.focusAnchor);

    this.supplyGroup = group;
    this.supplyModel = model;
    this.supplyPacking = packing;
    return {
      center,
      radius: framingRadius,
      shellRadius: radius,
      poolExterior,
      label: center.clone().add(new THREE.Vector3(0, radius * 0.83, 0)),
      unicryptLabel: null
    };
  }

  addPortfolioReferences({ data, group, center, orbitCenter, orbitAxis, shellRadius, theoreticalRadius, total }) {
    const references = (data.portfolio?.references || [])
      .filter((reference) => Number(reference.valueUsd || 0) > 0)
      .slice()
      .sort((first, second) => Number(second.valueUsd || 0) - Number(first.valueUsd || 0));
    const cultUsd = Number(data.market?.cultUsd || 0);
    const supplyValueUsd = Number(total || 0) * cultUsd;
    if (!references.length || !(supplyValueUsd > 0)) {
      return { framingRadius: shellRadius, focusAnchor: null, rows: [] };
    }

    const radii = references.map((reference) => Math.max(
      0.075,
      theoreticalRadius * Math.cbrt(Number(reference.valueUsd || 0) / supplyValueUsd)
    ));
    const maxRadius = Math.max(...radii);
    const normal = orbitAxis.clone().normalize();
    const offsetToSupplyCenter = center.clone().sub(orbitCenter);
    const axialOffset = Math.abs(offsetToSupplyCenter.dot(normal));
    const perpendicularOffset = Math.sqrt(Math.max(
      0,
      offsetToSupplyCenter.lengthSq() - axialOffset * axialOffset
    ));
    const requiredSurfaceDistance = shellRadius + maxRadius + 0.42;
    const radialRequirement = axialOffset < requiredSurfaceDistance
      ? Math.sqrt(requiredSurfaceDistance ** 2 - axialOffset ** 2)
      : 0;
    const orbitClearance = Math.max(0.8, shellRadius * 0.12);
    const orbitRadius = Math.max(
      shellRadius + maxRadius * 0.72,
      perpendicularOffset + radialRequirement
    ) + orbitClearance;

    const orientationGroup = new THREE.Group();
    orientationGroup.name = "portfolio-equator";
    orientationGroup.position.copy(orbitCenter);
    orientationGroup.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal);
    const spinGroup = new THREE.Group();
    spinGroup.name = "portfolio-orbit";
    orientationGroup.add(spinGroup);
    group.add(orientationGroup);

    const rows = [];
    const startAngle = 0.36;
    references.forEach((reference, index) => {
      const radius = radii[index];
      const angle = startAngle + index / references.length * Math.PI * 2;
      const baseZ = Math.sin(index * 2.17 + 0.4) * Math.min(0.07, 0.025 + radius * 0.025);
      const position = new THREE.Vector3(
        Math.cos(angle) * orbitRadius,
        Math.sin(angle) * orbitRadius,
        baseZ
      );
      const networks = reference.networks
        .map((key) => CONFIG.portfolio?.networks?.[key]?.name || key)
        .join(" · ");
      const meaningfulAssetValue = Math.max(1, Number(reference.valueUsd || 0) * 0.001);
      const symbols = [...new Set(reference.assets
        .filter((asset) => Number(asset.valueUsd || 0) >= meaningfulAssetValue)
        .map((asset) => asset.symbol)
        .filter(Boolean))]
        .slice(0, 6)
        .join(" · ");
      const stream = reference.stream;
      const selection = {
        kind: "portfolio-reference",
        kicker: "EXTERNAL VALUE REFERENCE",
        title: reference.label,
        description: reference.kind === "treasury-safeguard"
          ? "Community multisig for safeguarding treasury assets during migration. Its current holdings form this external reference; CULT and dCULT remain counted once inside the CULT supply."
          : "One value-scaled reference bubble orbiting the Burn–Pool contact equator. It does not add assets to the conserved CULT maximum-supply packing.",
        address: reference.addresses[0],
        addresses: reference.addresses,
        explorerUrl: reference.explorerUrl,
        valueUsd: reference.valueUsd,
        metrics: [
          ["Proposal / unit", reference.proposal],
          ["Browse investments", "← / →"],
          ["Source wallets", reference.addresses.length],
          ["Networks", networks],
          ["Priced assets", symbols || reference.pricedAssets],
          ...(stream ? [
            ["Direct IDRISS", { amount: stream.directAmount, symbol: stream.symbol }],
            ["Sablier remaining", { amount: stream.remaining, symbol: stream.symbol }],
            ["Stream source", stream.verified ? "On-chain · LT3-8453-1980" : "Verified fallback · LT3-8453-1980"]
          ] : []),
          ...(reference.innerCultAmount > 0 ? [
            ["CULT reference", { amount: reference.innerCultAmount, symbol: "CULT" }],
            ["CULT accounting", "Already represented inside"]
          ] : []),
          ["Accounting", "Reference only · not added"]
        ]
      };
      const portfolioMaterial = makeNodeMaterial(COLORS.portfolio, { opacity: 0.58, emissive: 0.2 });
      portfolioMaterial.depthWrite = false;
      const mesh = new THREE.Mesh(makeSphereGeometry(1, "high"), portfolioMaterial);
      mesh.position.copy(position);
      mesh.scale.setScalar(radius);
      mesh.userData.selection = selection;
      mesh.userData.selectionColor = COLORS.portfolio;
      mesh.userData.focusGroups = ["portfolio"];
      mesh.userData.dynamicOrbit = true;
      this.interactive.push(mesh);
      spinGroup.add(mesh);

      const rim = new THREE.Mesh(
        makeSphereGeometry(1, "high"),
        makeShellMaterial(COLORS.portfolio, 0.32)
      );
      rim.position.copy(position);
      rim.scale.setScalar(radius * 1.03);
      rim.renderOrder = 2;
      rim.userData.focusGroups = ["portfolio"];
      spinGroup.add(rim);

      rows.push({
        mesh,
        rim,
        radius,
        baseZ,
        wobbleAmplitude: Math.min(0.045, 0.016 + radius * 0.018),
        wobblePhase: index * 1.73,
        reference,
        selection
      });
    });

    this.portfolioOrbit = {
      spinGroup,
      rows,
      speed: 0.016,
      initialAngle: 0
    };
    const framingRadius = Math.sqrt(
      axialOffset ** 2 + (orbitRadius + perpendicularOffset) ** 2
    ) + maxRadius + 0.24;
    return {
      framingRadius: Math.max(shellRadius, framingRadius),
      focusAnchor: orbitCenter.clone(),
      rows
    };
  }

  addHolderWallets(wallets, unicryptData = null) {
    const {
      cultCenter, dcultCenter, cultRadius, dcultRadius,
      sharedCenter, sharedRadius, unicryptSeedCenter, unicryptSeedRadius, tokenAxis
    } = this.layout;
    let maxCult = 1;
    let maxDcult = 1;
    wallets.forEach((wallet) => {
      maxCult = Math.max(maxCult, wallet.cult || 0);
      maxDcult = Math.max(maxDcult, wallet.dcult || 0);
    });
    const minimumRadius = THREE.MathUtils.clamp(0.1 * Math.cbrt(5000 / Math.max(5000, wallets.length)), 0.052, 0.1);
    const maximumRadius = 0.68;
    const nodes = wallets.map((wallet) => {
      const normalized = wallet.category === "shared"
        ? Math.max((wallet.cult || 0) / maxCult, (wallet.dcult || 0) / maxDcult)
        : wallet.category === "dcult" ? (wallet.dcult || 0) / maxDcult : (wallet.cult || 0) / maxCult;
      return { ...wallet, radius: minimumRadius + (maximumRadius - minimumRadius) * Math.cbrt(Math.max(0, normalized)) };
    }).sort((a, b) => Number(b.unicrypt) - Number(a.unicrypt) || b.radius - a.radius);

    const spatial = new SpatialHash(0.54, maximumRadius);
    const categories = { cult: [], dcult: [], shared: [] };
    const placedUnicrypt = [];
    const isCorrectRegion = (node, candidate, radius) => {
      const cultDistance = candidate.distanceTo(cultCenter);
      const dcultDistance = candidate.distanceTo(dcultCenter);
      const insideCult = cultDistance + radius <= cultRadius - 0.12;
      const insideDcult = dcultDistance + radius <= dcultRadius - 0.12;
      const outsideCult = cultDistance - radius >= cultRadius + 0.025;
      const outsideDcult = dcultDistance - radius >= dcultRadius + 0.025;
      if (node.category === "shared" && !(insideCult && insideDcult)) return false;
      if (node.category === "cult" && !(insideCult && outsideDcult)) return false;
      if (node.category === "dcult" && !(insideDcult && outsideCult)) return false;
      if ((this.layout.specialLayout.reservedHolderSpheres || []).some((sphere) => (
        candidate.distanceTo(sphere.center) < radius + sphere.radius + 0.055
      ))) return false;
      if (!node.unicrypt && candidate.distanceTo(unicryptSeedCenter) < unicryptSeedRadius + radius + 0.08) return false;
      return true;
    };

    nodes.forEach((node) => {
      const random = mulberry32(hashString(node.address));
      const primaryCenter = node.unicrypt
        ? unicryptSeedCenter
        : node.category === "shared" ? sharedCenter
          : node.category === "dcult" ? dcultCenter : cultCenter;
      const primaryRadius = node.unicrypt
        ? unicryptSeedRadius
        : node.category === "shared" ? sharedRadius
          : node.category === "dcult" ? dcultRadius : cultRadius;
      let radius = node.radius;
      let position = primaryCenter.clone();
      let accepted = false;
      for (let shrink = 0; shrink < 4 && !accepted; shrink += 1) {
        const sampleRadius = Math.max(0.05, primaryRadius - radius - (node.unicrypt ? 0.1 : 0.22));
        for (let attempt = 0; attempt < 54; attempt += 1) {
          const candidate = randomPointInSphere(primaryCenter, sampleRadius, random);
          if (!isCorrectRegion(node, candidate, radius) || spatial.collides(candidate, radius)) continue;
          position = candidate;
          accepted = true;
          break;
        }
        if (!accepted) radius *= 0.82;
      }
      if (!accepted) {
        radius = Math.min(radius, minimumRadius * 0.72);
        const sampleRadius = Math.max(0.05, primaryRadius - radius - 0.08);
        for (let attempt = 0; attempt < 90; attempt += 1) {
          const candidate = randomPointInSphere(primaryCenter, sampleRadius, random);
          if (!isCorrectRegion(node, candidate, radius) || spatial.collides(candidate, radius, 0.008)) continue;
          position = candidate;
          accepted = true;
          break;
        }
      }
      if (!accepted) {
        const sampleRadius = Math.max(0.05, primaryRadius - radius - 0.08);
        for (let attempt = 0; attempt < 180; attempt += 1) {
          const candidate = randomPointInSphere(primaryCenter, sampleRadius, random);
          if (!isCorrectRegion(node, candidate, radius)) continue;
          position = candidate;
          accepted = true;
          break;
        }
      }
      if (!accepted) {
        const fallbackDirection = node.category === "shared"
          ? new THREE.Vector3(random() - 0.5, random() - 0.5, random() - 0.5).normalize()
          : tokenAxis.clone().multiplyScalar(node.category === "dcult" ? 1 : -1)
            .add(new THREE.Vector3(0, random() - 0.5, random() - 0.5)).normalize();
        position = primaryCenter.clone().addScaledVector(fallbackDirection, Math.max(0.12, primaryRadius * 0.32));
      }

      const placed = { position, radius };
      spatial.add(placed);
      if (node.unicrypt) placedUnicrypt.push(placed);
      const selection = {
        kind: "wallet",
        kicker: node.unicrypt
          ? `UNCX VESTING · ${node.category === "shared" ? "CULT × dCULT" : "CULT"}`
          : node.category === "shared" ? "CULT × dCULT" : `${node.category.toUpperCase()} HOLDER`,
        title: node.label || shortAddress(node.address),
        description: node.unicrypt
          ? "Curated Unicrypt/UNCX vesting wallet within its own subcluster."
          : node.category === "shared"
            ? "This wallet holds both tokens and therefore appears once in the overlap."
            : `Wallet in the ${node.category === "cult" ? "CULT" : "dCULT"} space.`,
        address: node.address,
        valueUsd: node.valueUsd,
        metrics: [
          ["CULT", { amount: node.cult, symbol: "CULT" }],
          ["dCULT", { amount: node.dcult, symbol: "dCULT" }],
          ...(node.unicrypt ? [["UNCX subcluster", "Yes"]] : []),
          ["On-chain verified", node.verified ? "Yes" : "Indexer"]
        ]
      };
      categories[node.category].push({ position, radius, selection });
    });

    const categoryStyles = {
      cult: { color: COLORS.cult, opacity: 0.84, emissive: 0.08 },
      dcult: { color: COLORS.dcult, opacity: 0.84, emissive: 0.08 },
      shared: { color: COLORS.mixed, selectionColor: COLORS.mixedMarker, opacity: 0.92, emissive: 0.13 }
    };
    const transform = new THREE.Matrix4();
    const identityRotation = new THREE.Quaternion();
    const instanceScale = new THREE.Vector3();
    Object.entries(categories).forEach(([category, items]) => {
      if (!items.length) return;
      const style = categoryStyles[category];
      const mesh = new THREE.InstancedMesh(
        makeSphereGeometry(1, "instance"),
        makeNodeMaterial(style.color, { opacity: style.opacity, emissive: style.emissive }),
        items.length
      );
      items.forEach((item, index) => {
        instanceScale.setScalar(item.radius);
        transform.compose(item.position, identityRotation, instanceScale);
        mesh.setMatrixAt(index, transform);
      });
      mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.userData.instanceSelections = items.map((item) => item.selection);
      mesh.userData.instanceVisuals = items.map((item) => ({ position: item.position.clone(), radius: item.radius }));
      mesh.userData.instanceColor = style.selectionColor ?? style.color;
      mesh.userData.category = category;
      this.interactive.push(mesh);
      this.instancePickTargets.push(mesh);
      this.root.add(mesh);
    });

    if (!placedUnicrypt.length) return null;
    const unicryptBounds = encloseSpheres(placedUnicrypt.map((item) => ({ center: item.position, radius: item.radius })), 0.14);
    const unicryptWallets = unicryptData?.wallets || wallets.filter((wallet) => wallet.unicrypt);
    const cultAmount = unicryptWallets.reduce((sum, wallet) => sum + (wallet.cult || 0), 0);
    this.addShell({
      id: "unicrypt", center: unicryptBounds.center, radius: unicryptBounds.radius,
      color: COLORS.unicrypt, opacity: 0.2,
      selection: {
        kind: "cluster", kicker: "VESTING", title: "Unicrypt / UNCX",
        description: "A tightly scoped subspace of curated UNCX vesting wallets within the CULT cluster.",
        valueUsd: unicryptData?.valueUsd || 0,
        tokenAmount: cultAmount,
        tokenSymbol: "CULT",
        metrics: [
          ["Wallets loaded", unicryptWallets.length],
          ["Curated", unicryptData?.curatedCount || unicryptWallets.length],
          ["In overlap", unicryptWallets.filter((wallet) => wallet.category === "shared").length]
        ]
      }
    });
    this.layout.unicryptCenter = unicryptBounds.center;
    this.layout.unicryptRadius = unicryptBounds.radius;
    return unicryptBounds;
  }

  planSpecials(data, cultCenter, cultRadius, dcultCenter, dcultRadius, tokenAxis) {
    const pool = data.pool || { address: "", label: "CULT / WETH", cultAmount: 0, wethAmount: 0, valueUsd: 0 };
    const treasury = data.specials.find((row) => row.role === "treasury") || null;
    const burns = data.specials.filter((row) => row.role === "burn" && (row.cult || 0) > 0).slice(0, 2);
    const burnedSupply = data.tokens.cult.burnedSupply
      || burns.reduce((sum, burn) => sum + (burn.cult || 0), 0);
    const activeSupply = data.tokens.cult.activeSupply
      ?? Math.max(0, (data.tokens.cult.totalSupply || 0) - burnedSupply);
    const radiusForCultAmount = (amount, fallback = 0.2) => activeSupply > 0 && amount > 0
      ? cultRadius * Math.cbrt(amount / activeSupply)
      : fallback;
    const away = tokenAxis.clone().multiplyScalar(-1);
    const up = new THREE.Vector3(0, 1, 0);
    const depth = new THREE.Vector3().crossVectors(tokenAxis, up).normalize();

    const treasuryRadius = treasury ? radiusForCultAmount(treasury.cult, 0.24) : 0;
    const tokenDistance = cultCenter.distanceTo(dcultCenter);
    const treasurySide = up.clone().addScaledVector(tokenAxis, -up.dot(tokenAxis)).normalize();
    let treasurySideDistance = Math.min(0.72, Math.max(0.24, treasuryRadius * 0.34));
    const dcultInteriorRadius = Math.max(0, dcultRadius - treasuryRadius - 0.14);
    if (treasurySideDistance > dcultInteriorRadius * 0.7) treasurySideDistance = dcultInteriorRadius * 0.7;
    const treasuryAlongFromDcult = Math.sqrt(Math.max(0, dcultInteriorRadius * dcultInteriorRadius - treasurySideDistance * treasurySideDistance));
    const treasuryAlong = THREE.MathUtils.clamp(
      tokenDistance - treasuryAlongFromDcult,
      -cultRadius + treasuryRadius + 0.12,
      cultRadius - treasuryRadius - 0.12
    );
    const treasuryPosition = cultCenter.clone()
      .addScaledVector(tokenAxis, treasuryAlong)
      .addScaledVector(treasurySide, treasurySideDistance)
      .addScaledVector(depth, Math.min(0.12, treasuryRadius * 0.08));
    const treasuryOffset = treasuryPosition.clone().sub(cultCenter);
    const treasuryCultLimit = Math.max(0, cultRadius - treasuryRadius - 0.12);
    if (treasuryOffset.length() > treasuryCultLimit) {
      treasuryPosition.copy(cultCenter).add(treasuryOffset.normalize().multiplyScalar(treasuryCultLimit));
    }

    const poolCultRadius = radiusForCultAmount(pool.cultAmount, 0.3);
    const cultSideUsd = (pool.cultAmount || 0) * (pool.cultUsd || data.market.cultUsd || 0);
    const ethSideUsd = (pool.wethAmount || 0) * (data.market.ethUsd || 0);
    const sideRatio = cultSideUsd > 0 && ethSideUsd > 0 ? Math.cbrt(ethSideUsd / cultSideUsd) : 1;
    const poolEthRadius = THREE.MathUtils.clamp(poolCultRadius * sideRatio, poolCultRadius * 0.65, poolCultRadius * 1.35);
    // Keep the macro pair close to the main comparison plane. Its reserves are
    // still fully 3D, but perspective must not make the outer WETH half look
    // larger than the equally valued CULT half.
    const poolDirection = away.clone().setZ(0).multiplyScalar(0.72)
      .addScaledVector(depth, 0.06)
      .addScaledVector(up, -0.12)
      .normalize();
    const poolCultPosition = cultCenter.clone().addScaledVector(poolDirection, Math.max(0, cultRadius - poolCultRadius));
    const poolEthPosition = poolCultPosition.clone().addScaledVector(poolDirection, poolCultRadius + poolEthRadius);

    // Keep these macro volumes on nearly the same view plane as dCULT. Burn 01
    // has a real +3.8% radius difference; perspective must not magnify it.
    const burnDirection = away.clone().setZ(0).multiplyScalar(0.2)
      .addScaledVector(up, 0.82)
      .addScaledVector(depth, 0.025)
      .normalize();
    const burnTangent = tokenAxis.clone().addScaledVector(burnDirection, -tokenAxis.dot(burnDirection));
    if (burnTangent.lengthSq() < 1e-6) burnTangent.copy(depth);
    burnTangent.z = 0;
    burnTangent.normalize();
    const burnShellPadding = THREE.MathUtils.clamp(cultRadius * 0.012, 0.07, 0.1);
    // Solid wallet volumes only touch. Their summed geometric volume is thus
    // exactly their summed on-chain balance; only the gentle shells overlap.
    const burnGap = 0;
    // Normalize the pair from its combined 28.5% volume first, then divide that
    // volume between the wallets. This makes the visual invariant explicit:
    // sum(r_wallet³) === r_combinedBurn³.
    const combinedBurnRadius = radiusForCultAmount(burnedSupply, 0.4);
    const burnWalletRadii = burns.map((burn) => burnedSupply > 0
      ? combinedBurnRadius * Math.cbrt((burn.cult || 0) / burnedSupply)
      : 0.28);
    let burnCluster = null;
    if (burns.length) {
      const firstRadius = burnWalletRadii[0];
      const secondRadius = burnWalletRadii[1] || 0;
      const shellRadii = burnWalletRadii.map((radius) => radius + burnShellPadding);
      let offsets;
      if (burns.length === 1) {
        offsets = [new THREE.Vector3()];
      } else {
        const centerDistance = firstRadius + secondRadius + burnGap;
        const centerFromFirst = (centerDistance - shellRadii[0] + shellRadii[1]) * 0.5;
        offsets = [
          burnTangent.clone().multiplyScalar(-centerFromFirst),
          burnTangent.clone().multiplyScalar(centerDistance - centerFromFirst)
        ];
      }
      const shellOverlapIntoCult = burnShellPadding * 0.72;
      const radialDistance = offsets.reduce((required, offset, index) => {
        const targetDistance = cultRadius - shellOverlapIntoCult + shellRadii[index];
        const tangentDistance = offset.length();
        return Math.max(required, Math.sqrt(Math.max(0, targetDistance * targetDistance - tangentDistance * tangentDistance)));
      }, cultRadius);
      const pairCenter = cultCenter.clone().addScaledVector(burnDirection, radialDistance);
      const wallets = burns.map((burn, index) => ({
        burn,
        radius: burnWalletRadii[index],
        shellRadius: shellRadii[index],
        position: pairCenter.clone().add(offsets[index])
      }));
      const bounds = encloseSpheres(wallets.map((wallet) => ({ center: wallet.position, radius: wallet.shellRadius })), 0);
      burnCluster = {
        center: bounds.center,
        radius: bounds.radius,
        burnedSupply,
        activeSupply,
        burnedToActive: activeSupply > 0 ? burnedSupply / activeSupply : 0,
        shareOfSupply: activeSupply + burnedSupply > 0 ? burnedSupply / (activeSupply + burnedSupply) : 0,
        combinedRadius: combinedBurnRadius,
        wallets,
        envelopeSpheres: wallets.map((wallet) => ({ center: wallet.position, radius: wallet.radius }))
      };
    }

    return {
      pool,
      treasury: treasury ? { row: treasury, radius: treasuryRadius, position: treasuryPosition } : null,
      burnCluster,
      poolPair: {
        cultPosition: poolCultPosition,
        ethPosition: poolEthPosition,
        cultRadius: poolCultRadius,
        ethRadius: poolEthRadius,
        cultSideUsd,
        ethSideUsd
      },
      reservedHolderSpheres: [
        ...(treasury ? [{ center: treasuryPosition, radius: treasuryRadius }] : []),
        { center: poolCultPosition, radius: poolCultRadius }
      ],
      envelopeSpheres: [
        ...(burnCluster?.envelopeSpheres || []),
        { center: poolEthPosition, radius: poolEthRadius }
      ]
    };
  }

  addSpecials() {
    const { specialLayout } = this.layout;
    const treasury = specialLayout.treasury;
    if (treasury) {
      this.addSolidSpecial({
        position: treasury.position, radius: treasury.radius, color: COLORS.treasury,
        selection: {
          kind: "special", kicker: "PROTOCOL", title: "Treasury",
          description: "Within the active CULT space, directly on the governance edge of the overlap with dCULT.",
          address: treasury.row.address, valueUsd: treasury.row.valueUsd,
          metrics: [["CULT", { amount: treasury.row.cult, symbol: "CULT" }], ["Position", "In active CULT cluster"]]
        }
      });
    }
    const burnCluster = specialLayout.burnCluster;
    if (burnCluster) {
      const clusterSelection = {
        kind: "cluster", kicker: "INACTIVE TOKEN SPACE", title: "Burn subspace",
        description: "Two globally scaled burn balances form a connected lobe on the active CULT body but remain outside its holder space.",
        valueUsd: burnCluster.wallets.reduce((sum, wallet) => sum + (wallet.burn.valueUsd || 0), 0),
        tokenAmount: burnCluster.burnedSupply,
        tokenSymbol: "CULT",
        metrics: [
          ["Burn / active", `${(burnCluster.burnedToActive * 100).toLocaleString("en-CH", { maximumFractionDigits: 1 })} %`],
          ["Share of CULT supply", `${(burnCluster.shareOfSupply * 100).toLocaleString("en-CH", { maximumFractionDigits: 1 })} %`],
          ["Active size calculation", "Excluded"]
        ]
      };
      burnCluster.wallets.forEach(({ burn, position, radius, shellRadius }, index) => {
        this.addShell({
          id: `burn-cluster-${index + 1}`,
          center: position,
          radius: shellRadius,
          color: COLORS.burn,
          opacity: 0.1,
          selection: clusterSelection
        });
        this.addSolidSpecial({
          position, radius, color: COLORS.burn, opacity: 0.7, emissive: BURN_VISUAL.solidEmissive,
          selection: {
            kind: "special", kicker: "BURN WALLET", title: burn.label,
            description: "Inactive balance volumetrically scaled by CULT amount; together, both burn wallets represent the full burned share.",
            address: burn.address, valueUsd: burn.valueUsd,
            metrics: [
              ["CULT", { amount: burn.cult, symbol: "CULT" }],
              ["Share of burn", burnCluster.burnedSupply > 0
                ? `${(burn.cult / burnCluster.burnedSupply * 100).toLocaleString("en-CH", { maximumFractionDigits: 1 })} %`
                : "—"],
              ["Active size calculation", "Excluded"]
            ]
          }
        });
      });
    }
    this.addPool(specialLayout.pool, specialLayout.poolPair);
  }

  addSolidSpecial({ position, radius, color, selection, opacity = 0.94, emissive = 0.18 }) {
    const mesh = new THREE.Mesh(makeSphereGeometry(1, "high"), makeNodeMaterial(color, { opacity, emissive }));
    mesh.position.copy(position);
    mesh.scale.setScalar(radius);
    mesh.userData.selection = selection;
    mesh.userData.selectionColor = color;
    this.interactive.push(mesh);
    this.root.add(mesh);
    return mesh;
  }

  addPool(pool, pair) {
    const cultSphere = new THREE.Mesh(
      makeSphereGeometry(1, "high"),
      makeNodeMaterial(COLORS.poolCult, { opacity: 0.97, emissive: 0.28 })
    );
    cultSphere.position.copy(pair.cultPosition);
    cultSphere.scale.setScalar(pair.cultRadius);
    const ethSphere = new THREE.Mesh(
      makeSphereGeometry(1, "high"),
      makeNodeMaterial(COLORS.eth, { opacity: 0.9, emissive: 0.12 })
    );
    ethSphere.position.copy(pair.ethPosition);
    ethSphere.scale.setScalar(pair.ethRadius);
    const selection = {
      kind: "pool", kicker: "LIQUIDITY", title: pool.label || "CULT / WETH Uniswap V2",
      description: "Two separate, touching balance spheres: CULT sits inside its shell, while WETH, as a separate asset, sits outside.",
      address: pool.address,
      valueUsd: pool.valueUsd,
      metrics: [
        ["CULT Reserve", { amount: pool.cultAmount, symbol: "CULT" }],
        ["WETH Reserve", { amount: pool.wethAmount, symbol: "WETH" }]
      ]
    };
    cultSphere.userData.selection = selection;
    cultSphere.userData.selectionColor = COLORS.poolCult;
    ethSphere.userData.selection = selection;
    ethSphere.userData.selectionColor = COLORS.eth;
    const selectionGroupVisuals = [
      { position: pair.cultPosition.clone(), radius: pair.cultRadius, color: COLORS.poolCult },
      { position: pair.ethPosition.clone(), radius: pair.ethRadius, color: COLORS.eth }
    ];
    cultSphere.userData.selectionGroupVisuals = selectionGroupVisuals;
    ethSphere.userData.selectionGroupVisuals = selectionGroupVisuals;
    this.interactive.push(cultSphere, ethSphere);
    this.root.add(cultSphere, ethSphere);
  }

  addLmWallets(wallets) {
    const { lmCenter, lmRadius, lmPacking } = this.layout;
    wallets.forEach((wallet, index) => {
      const child = lmPacking.children[index] || {
        offset: new THREE.Vector3(0, (index - (wallets.length - 1) * 0.5) * lmRadius * 0.4, 0),
        radius: Math.max(0.58, lmRadius * 0.28)
      };
      const radius = child.radius;
      const position = lmCenter.clone().add(child.offset);
      const shell = new THREE.Mesh(makeSphereGeometry(1, "high"), makeShellMaterial(COLORS.lm, 0.29));
      shell.position.copy(position);
      shell.scale.setScalar(radius);
      shell.userData.selection = {
        kind: "lm-wallet", kicker: "LM WALLET", title: wallet.label,
        description: "Wallet space containing the assets and Uniswap positions discovered live.",
        address: wallet.address,
        valueUsd: wallet.valueUsd,
        metrics: [
          ["Assets", wallet.assets.length],
          ["LP position NFTs", wallet.positionCount || 0],
          ["Active", wallet.activePositionCount || 0]
        ]
      };
      shell.userData.selectionColor = COLORS.lm;
      this.interactive.push(shell);
      this.root.add(shell);
      this.addWalletAssets(wallet, position, radius, index);
    });
  }

  addWalletAssets(wallet, center, walletRadius, walletIndex) {
    const assets = wallet.assets.slice(0, 12);
    const maxValue = Math.max(...assets.map((asset) => asset.valueUsd), 1);
    const assetGeometry = makeSphereGeometry(1);
    const placed = [];
    assets.forEach((asset, index) => {
      const radius = valueRadius(asset.valueUsd, maxValue, 0.1, Math.min(0.43, walletRadius * 0.36));
      const random = mulberry32(hashString(`${wallet.address}:${asset.id}:${index}`));
      let position = center.clone();
      for (let attempt = 0; attempt < 180; attempt += 1) {
        const candidate = randomPointInSphere(center, walletRadius - radius - 0.16, random);
        if (placed.every((other) => candidate.distanceTo(other.position) > radius + other.radius + 0.025)) {
          position = candidate;
          break;
        }
      }
      placed.push({ position, radius });
      const isLp = asset.type.includes("LP");
      const assetColor = isLp ? COLORS.shared : walletIndex === 0 ? COLORS.lm : COLORS.dcult;
      const mesh = new THREE.Mesh(assetGeometry, makeNodeMaterial(assetColor, { opacity: 0.92, emissive: isLp ? 0.2 : 0.1 }));
      mesh.position.copy(position);
      mesh.scale.setScalar(radius);
      mesh.userData.sharedGeometry = true;
      mesh.userData.selection = {
        kind: "asset", kicker: asset.type.toUpperCase(), title: asset.name,
        description: isLp
          ? "A Uniswap position within this LM wallet; its value includes the detected underlying assets and fees."
          : `Asset within ${wallet.label}.`,
        address: asset.address,
        valueUsd: asset.valueUsd,
        metrics: [
          ["Balance", { amount: asset.amount, symbol: asset.symbol }],
          ...(asset.underlyings || []).slice(0, 2).map((underlying) => [underlying.symbol, { amount: underlying.amount, symbol: underlying.symbol }]),
          ...(asset.inRange === undefined ? [] : [["Position", asset.inRange ? "In range" : "Out of range"]])
        ]
      };
      this.interactive.push(mesh);
      this.root.add(mesh);
    });
  }

  isEffectivelyVisible(object) {
    let current = object;
    while (current) {
      if (!current.visible) return false;
      current = current.parent;
    }
    return true;
  }

  setView(view) {
    this.currentView = view;
    const supplyVisible = view === "dao";
    this.expandedObjects.forEach((object) => { object.visible = !supplyVisible; });
    if (this.supplyGroup) this.supplyGroup.visible = supplyVisible;
    this.labels = supplyVisible ? this.supplyLabels : this.expandedLabels;
  }

  focus(view, immediate = false) {
    if (!this.layout) return;
    this.setView(view);
    const {
      daoCenter, daoRadius, tokenCenter, tokenEnvelopeRadius, lmCenter, lmRadius,
      supplyCenter = daoCenter, supplyRadius = daoRadius
    } = this.layout;
    const localTarget = view === "lm" ? lmCenter : view === "tokens" ? tokenCenter : supplyCenter;
    this.root.updateWorldMatrix(true, false);
    const target = localTarget.clone();
    this.root.localToWorld(target);
    const distance = view === "lm" ? Math.max(9, lmRadius * 3.25)
      : view === "tokens" ? tokenEnvelopeRadius * 2.82
        : supplyRadius * 2.82;
    const position = target.clone().add(new THREE.Vector3(view === "lm" ? 0.7 : 0, view === "dao" ? 2.2 : 0.8, distance));
    this.targetGoal.copy(target);
    this.cameraGoal.copy(position);
    if (immediate) {
      this.controls.target.copy(target);
      this.camera.position.copy(position);
      this.controls.update();
      this.transitioning = false;
    } else {
      this.transitioning = true;
    }
  }

  handlePointerMove(event) {
    if (!this.interactive.length) return;
    if (this.pointerDown) {
      this.canvas.style.cursor = "grabbing";
      return;
    }
    this.pendingHoverPoint = { clientX: event.clientX, clientY: event.clientY };
    if (this.hoverFrame) return;
    this.hoverFrame = requestAnimationFrame(() => {
      this.hoverFrame = null;
      const point = this.pendingHoverPoint;
      this.pendingHoverPoint = null;
      const hit = point ? this.findPickHit(point) : null;
      this.canvas.style.cursor = hit ? "pointer" : "grab";
    });
  }

  setPointer(event) {
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  }

  pick(event) {
    const hit = this.findPickHit(event);
    if (!hit) {
      if (this.selectionTarget || this.selectionHalo || this.selectionFocusMaterials.length) {
        this.clearSelection();
        this.onSelect?.(null);
      }
      return;
    }
    this.selectHit(hit);
  }

  selectionForHit(hit) {
    if (!hit?.object) return null;
    if (Number.isInteger(hit.instanceId)) return hit.object.userData.instanceSelections?.[hit.instanceId] || null;
    return hit.object.userData.selection || null;
  }

  findPickHit(point) {
    this.setPointer(point);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const regularTargets = this.interactive.filter((object) => !object.isInstancedMesh && this.isEffectivelyVisible(object));
    const candidates = this.raycaster.intersectObjects(regularTargets, false)
      .filter((hit) => this.selectionForHit(hit));

    this.root.updateWorldMatrix(true, true);
    const inverseRoot = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const localOrigin = this.raycaster.ray.origin.clone().applyMatrix4(inverseRoot);
    const localDirection = this.raycaster.ray.direction.clone().transformDirection(inverseRoot);
    let nearestInstance = null;
    this.instancePickTargets.forEach((object) => {
      if (!this.isEffectivelyVisible(object)) return;
      const visuals = object.userData.instanceVisuals || [];
      for (let instanceId = 0; instanceId < visuals.length; instanceId += 1) {
        const visual = visuals[instanceId];
        const offsetX = visual.position.x - localOrigin.x;
        const offsetY = visual.position.y - localOrigin.y;
        const offsetZ = visual.position.z - localOrigin.z;
        const alongRay = offsetX * localDirection.x + offsetY * localDirection.y + offsetZ * localDirection.z;
        if (alongRay < -visual.radius) continue;
        const perpendicularSquared = offsetX * offsetX + offsetY * offsetY + offsetZ * offsetZ - alongRay * alongRay;
        const radiusSquared = visual.radius * visual.radius;
        if (perpendicularSquared > radiusSquared) continue;
        const halfChord = Math.sqrt(Math.max(0, radiusSquared - perpendicularSquared));
        const distance = alongRay - halfChord >= 0 ? alongRay - halfChord : alongRay + halfChord;
        if (distance < 0 || (nearestInstance && nearestInstance.distance <= distance)) continue;
        nearestInstance = { object, instanceId, distance };
      }
    });
    if (nearestInstance) candidates.push(nearestInstance);
    candidates.sort((a, b) => a.distance - b.distance);
    const isSilhouetteRimHit = (hit) => {
      if (!hit?.face || !hit.object.userData.nestedPickRim) return false;
      const normalMatrix = new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld);
      const worldNormal = hit.face.normal.clone().applyMatrix3(normalMatrix).normalize();
      return Math.abs(worldNormal.dot(this.raycaster.ray.direction)) <= 0.56;
    };
    // Only the visible core wins over an underlying wallet. The wider hit
    // tube helps outside the body without stealing nearby wallet clicks.
    const visibleConnection = candidates.find((hit) => hit.object.userData.flowPickTarget
      && hit.object.userData.flowCoreMesh
      && this.raycaster.intersectObject(hit.object.userData.flowCoreMesh, false).length > 0);
    if (visibleConnection) {
      const endpoint=candidates.find(hit=>!hit.object.userData.flowPickTarget&&hit.distance<visibleConnection.distance
        &&visibleConnection.object.userData.connectedSelections?.includes(this.selectionForHit(hit)));
      if(endpoint)return endpoint.object.userData.flowAggregateContainer
        ?candidates.find(hit=>hit.object.userData.flowRecipientContainer===endpoint.object)||endpoint:endpoint;
      return candidates.find((hit) => hit.object.userData.flowRecipientContainer
        && hit.distance < visibleConnection.distance) || visibleConnection;
    }
    const outflowContainer = candidates.find((hit) => hit.object.userData.flowAggregateContainer);
    if (outflowContainer) {
      const foreground = candidates.find((hit) => hit.distance < outflowContainer.distance
        && !hit.object.userData.nestedPickContainer && !hit.object.userData.nestedPickRim
        && this.selectionForHit(hit)?.kind !== "cluster");
      if (!foreground) return candidates.find((hit) => hit.object.userData.flowRecipientContainer === outflowContainer.object)
        || outflowContainer;
    }
    // The transparent Burn aggregate often sits in front of ordinary wallet
    // spheres. Treat it as a fallback picking surface: the nearest concrete
    // wallet or nested Burn component along the ray must win first.
    const concreteHit = candidates.find((hit) => (
      !hit.object.userData.nestedPickContainer
      && !hit.object.userData.nestedPickRim
      && this.selectionForHit(hit)?.kind !== "cluster"
    ));
    if (concreteHit) return concreteHit;
    const nestedContainerHit = candidates.find((hit) => hit.object.userData.nestedPickContainer);
    if (nestedContainerHit) {
      const containerId = nestedContainerHit.object.userData.nestedPickContainer;
      const nestedRimHit = candidates.find((hit) => (
        hit.object.userData.nestedPickRim === containerId && isSilhouetteRimHit(hit)
      ));
      return nestedRimHit || nestedContainerHit;
    }
    const standaloneRimHit = candidates.find(isSilhouetteRimHit);
    if (standaloneRimHit) return standaloneRimHit;
    return candidates.find((hit) => this.selectionForHit(hit)?.kind !== "cluster")
      || candidates.find((hit) => hit.object.userData.shellId !== "dao")
      || candidates[0]
      || null;
  }

  selectHit(hit) {
    const selection = this.selectionForHit(hit);
    if (!selection) return;
    const instanceId = Number.isInteger(hit.instanceId) ? hit.instanceId : null;
    if (this.selectionTarget?.object === hit.object
      && this.selectionTarget.instanceId === instanceId) {
      this.clearSelection();
      this.onSelect?.(null);
      return;
    }
    this.clearSelection({ reapplyMode: false });
    this.selectionTarget = { object: hit.object, instanceId };
    if (hit.object.userData.flowLine) {
      const halo = new THREE.Group();
      halo.userData.glowMeshes = [];
      for (const visual of hit.object.userData.connectedVisuals || []) {
        const rim = new THREE.Mesh(makeSphereGeometry(1, "high"), makeShellMaterial(0xffffff, .27));
        rim.material.uniforms.shellFill.value = 0;
        rim.material.uniforms.shellRimPower.value = 3.2;
        rim.material.depthTest = false;
        rim.material.side = THREE.FrontSide;
        rim.position.copy(visual.position);
        rim.userData.baseRadius = Math.max(.065, visual.radius * 1.04);
        rim.scale.setScalar(rim.userData.baseRadius);
        rim.renderOrder = 6;
        halo.userData.glowMeshes.push(rim);
        halo.add(rim);
      }
      this.selectionHalo = halo;
      this.root.add(halo);
      this.applySelectionFocus(hit, selection);
      this.onSelect?.(selection);
      return;
    }
    if (selection.kind !== "cluster") {
      const object = hit.object;
      const focusGroups = object.userData.focusGroups || [];
      const glowColor = selection.kind === "portfolio-reference" || focusGroups.includes("portfolio")
        ? COLORS.portfolio
        : focusGroups.includes("treasury")
          ? COLORS.treasury
          : focusGroups.includes("burn") || focusGroups.includes("zkfol-burn") ? COLORS.burn : 0xffffff;
      const groupedVisuals = Number.isInteger(hit.instanceId)
        ? object.userData.instanceGroupVisuals?.[hit.instanceId]
        : object.userData.selectionGroupVisuals;
      if (groupedVisuals?.length) {
        const glowGroup = new THREE.Group();
        const fillGroup = new THREE.Group();
        glowGroup.userData.glowMeshes = [];
        groupedVisuals.forEach((visual) => {
          const fill = new THREE.Mesh(makeSphereGeometry(1, "high"), makeNodeMaterial(visual.color, { opacity: 1, emissive: 0.6 }));
          fill.position.copy(visual.position);
          fill.scale.setScalar(visual.radius);
          fill.material.depthTest = false;
          fill.material.depthWrite = false;
          // Draw after the translucent scene as well as after opaque objects.
          fill.material.transparent = true;
          fill.renderOrder = 7;
          fillGroup.add(fill);
          const glow = new THREE.Mesh(makeSphereGeometry(1, "high"), makeGlowMaterial(glowColor));
          glow.position.copy(visual.position);
          glow.userData.baseRadius = Math.max(0.12, visual.radius * 1.075);
          glow.scale.setScalar(glow.userData.baseRadius);
          glow.renderOrder = 8;
          glowGroup.userData.glowMeshes.push(glow);
          glowGroup.add(glow);
        });
        this.selectionHalo = glowGroup;
        this.selectionFill = fillGroup;
        this.root.add(glowGroup);
        this.root.add(fillGroup);
      } else {
        let center;
        let radius;
        if (Number.isInteger(hit.instanceId)) {
          const visual = object.userData.instanceVisuals?.[hit.instanceId];
          center = visual?.position.clone();
          radius = visual?.radius;
        } else {
          object.updateWorldMatrix(true, false);
          object.geometry?.computeBoundingSphere();
          const sphere = object.geometry?.boundingSphere?.clone();
          if (sphere) {
            sphere.applyMatrix4(object.matrixWorld);
            center = this.root.worldToLocal(sphere.center.clone());
            const rootScale = new THREE.Vector3();
            this.root.getWorldScale(rootScale);
            radius = sphere.radius / Math.max(rootScale.x, rootScale.y, rootScale.z, 1e-7);
          }
        }
        if (center && Number.isFinite(radius)) {
          const color = object.userData.selectionColor
            ?? object.userData.instanceColor
            ?? object.material?.color?.getHex?.()
            ?? object.material?.uniforms?.shellColor?.value?.getHex?.()
            ?? 0xffffff;
          const colorPair = Number.isInteger(hit.instanceId) ? object.userData.instanceColorPair : null;
          const canShowSolidSelection = !object.userData.nestedPickContainer
            && !object.userData.nestedPickRim && !object.userData.keepTransparency;
          if (canShowSolidSelection) {
            const fillMaterial = makeNodeMaterial(colorPair?.[0] ?? color, {
              opacity: 1,
              emissive: 0.82
            });
            fillMaterial.depthTest = false;
            fillMaterial.depthWrite = false;
            fillMaterial.transparent = true;
            this.selectionFill = new THREE.Mesh(makeSphereGeometry(1, "high"), fillMaterial);
            this.selectionFill.position.copy(center);
            this.selectionFill.scale.setScalar(radius);
            this.selectionFill.renderOrder = 7;
            this.root.add(this.selectionFill);
          }
          this.selectionHalo = new THREE.Mesh(
            makeSphereGeometry(1, "high"),
            makeGlowMaterial(glowColor)
          );
          this.selectionHalo.position.copy(center);
          this.selectionHalo.userData.baseRadius = Math.max(0.12, radius * 1.075);
          this.selectionHalo.scale.setScalar(this.selectionHalo.userData.baseRadius);
          this.selectionHalo.renderOrder = 8;
          this.root.add(this.selectionHalo);
        }
      }
      this.applySelectionFocus(hit, selection);
      if (!hit.object.userData.disableFastFocus) {
        this.fastRotateTo(this.anchorForHit(hit));
      }
    }
    this.onSelect?.(selection);
  }

  selectObject(object, instanceId = null) {
    this.selectHit({ object, instanceId, distance: 0 });
  }

  navigatePortfolio(direction) {
    const rows = this.portfolioOrbit?.rows || [];
    if (!rows.length || !this.selectionTarget?.object) return null;
    const currentIndex = rows.findIndex((row) => row.mesh === this.selectionTarget.object);
    if (currentIndex < 0) return null;
    const step = Number(direction) < 0 ? -1 : 1;
    const nextIndex = (currentIndex + step + rows.length) % rows.length;
    const next = rows[nextIndex];
    this.selectObject(next.mesh);
    return next.selection;
  }

  navigateBurn(direction) {
    const rows = this.burnNavigation?.rows || [];
    const targetObject = this.selectionTarget?.object;
    if (!rows.length || !targetObject) return null;
    const step = Number(direction) < 0 ? -1 : 1;
    const currentIndex = rows.findIndex((row) => row.mesh === targetObject);
    const aggregateSelected = targetObject === this.burnNavigation.aggregateRim
      || Boolean(targetObject.userData.nestedPickRim);
    if (currentIndex < 0 && !aggregateSelected) return null;
    const nextIndex = currentIndex < 0
      ? step < 0 ? rows.length - 1 : 0
      : (currentIndex + step + rows.length) % rows.length;
    const next = rows[nextIndex];
    const previousFastFocus = next.mesh.userData.disableFastFocus;
    next.mesh.userData.disableFastFocus = true;
    this.selectObject(next.mesh);
    if (previousFastFocus === undefined) delete next.mesh.userData.disableFastFocus;
    else next.mesh.userData.disableFastFocus = previousFastFocus;
    return next.selection;
  }

  navigateSelection(direction) {
    return this.navigateBurn(direction) || this.navigatePortfolio(direction);
  }

  addressHit(address) {
    const normalized = String(address || "").trim().toLowerCase();
    if (!normalized) return null;
    const flowTarget = this.interactive.find((object) => object.userData.selection?.kind === "flow-target"
      && String(object.userData.selection.address || "").toLowerCase() === normalized && this.isEffectivelyVisible(object));
    if (flowTarget) return { object: flowTarget, instanceId: null, distance: 0 };
    const merged=this.mergedWalletHits?.get(normalized);
    if(merged&&this.isEffectivelyVisible(merged.object))return {...merged,distance:0};
    const matches = (selection) => {
      if (!selection) return false;
      if (String(selection.address || "").toLowerCase() === normalized) return true;
      return (selection.addresses || []).some((candidate) => String(candidate).toLowerCase() === normalized);
    };
    // Curated aggregate addresses intentionally resolve to their external
    // proposal bubble first; the corresponding CULT balance remains visible
    // and conserved in its original inner wallet sphere.
    for (const portfolioOnly of [true, false]) {
      for (const object of this.interactive) {
        if (!this.isEffectivelyVisible(object)) continue;
        if (object.isInstancedMesh) {
          if (portfolioOnly) continue;
          const selections = object.userData.instanceSelections || [];
          const instanceId = selections.findIndex(matches);
          if (instanceId >= 0) return { object, instanceId, distance: 0 };
          continue;
        }
        const selection = object.userData.selection;
        if (portfolioOnly !== (selection?.kind === "portfolio-reference")) continue;
        if (matches(selection)) return { object, instanceId: null, distance: 0 };
      }
    }
    return null;
  }

  selectAddress(address) {
    const hit = this.addressHit(address);
    if (!hit) return null;
    const selection = this.selectionForHit(hit);
    if (!selection) return null;
    const instanceId = Number.isInteger(hit.instanceId) ? hit.instanceId : null;
    if (this.selectionTarget?.object === hit.object
      && this.selectionTarget.instanceId === instanceId) {
      if (!hit.object.userData.disableFastFocus) this.fastRotateTo(this.anchorForHit(hit));
      this.onSelect?.(selection);
      return selection;
    }
    this.selectHit(hit);
    return selection;
  }

  applySelectionFocus(hit = null, selection = null, focusGroup = null) {
    if (!this.supplyGroup || this.currentView !== "dao") return;
    const selectedObjects = new Set(selection
      ? this.interactive.filter((object) => object.userData.selection === selection)
      : []);
    if (hit?.object) selectedObjects.add(hit.object);
    const connectedSelections = new Set(hit?.object.userData.connectedSelections || []);
    const recipientParent = hit?.object.userData.flowRecipientContainer?.userData.selection;
    if (recipientParent) connectedSelections.add(recipientParent);
    const roleGroups = ["team", "migration", "devAllocation"];
    const roleSelection = Boolean(selection && [...selectedObjects].some((object) =>
      !object.userData.independentRoleReference
      && roleGroups.some((group) => object.userData.focusGroups?.includes(group))));
    const seenMaterials = new Set();
    this.supplyGroup.traverse((object) => {
      if (!object.material) return;
      if (object.userData.flowPulse) {
        object.userData.focusAttenuation = (!selection && !focusGroup)
          || object.userData.connectionSelections?.includes(selection)
          || (focusGroup && object.userData.focusGroups?.includes(focusGroup)) ? 1 : .2;
        return;
      }
      const matchesGroup = focusGroup && object.userData.focusGroups?.includes(focusGroup);
      const secondaryRole = roleSelection && !object.userData.independentRoleReference
        && roleGroups.some((group) => object.userData.focusGroups?.includes(group));
      const connected = !object.isInstancedMesh && (connectedSelections.has(object.userData.selection)
        || (selection && object.userData.flowRecipientContainer?.userData.selection === selection)
        || connectedSelections.has(object.userData.flowRecipientContainer?.userData.selection));
      // A regular selected sphere remains fully lit. An instanced batch must
      // dim as one draw call; its selected wallet stays explicit via the halo.
      if ((selectedObjects.has(object) && !object.isInstancedMesh)
        || (selection && object.userData.connectionSelections?.includes(selection))) return;
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      materials.forEach((material) => {
        if (seenMaterials.has(material)) return;
        seenMaterials.add(material);
        const state = {
          object,
          material,
          opacity: material.opacity,
          transparent: material.transparent,
          depthWrite: material.depthWrite,
          emissiveIntensity: material.emissiveIntensity,
          color: material.color?.clone?.() || null,
          shellOpacity: material.uniforms?.shellOpacity?.value
        };
        this.selectionFocusMaterials.push(state);
        object.userData.secondaryRoleHighlight = Boolean(secondaryRole);
        object.userData.secondaryConnectionHighlight = connected;
        if (connected) {
          if (state.shellOpacity != null) material.uniforms.shellOpacity.value = state.shellOpacity;
          else {
            material.opacity = Math.min(state.opacity, .68);
            if (Number.isFinite(state.emissiveIntensity)) material.emissiveIntensity = Math.max(state.emissiveIntensity, .22);
            material.transparent = true;
            material.depthWrite = false;
          }
        } else if (secondaryRole) {
          if (state.shellOpacity != null) {
            material.uniforms.shellOpacity.value = state.shellOpacity * (object.userData.roleShimmer ? 0.72 : 0.18);
          } else {
            if (Number.isFinite(state.emissiveIntensity)) material.emissiveIntensity = Math.max(0.02,state.emissiveIntensity*0.28);
            material.opacity = Math.min(state.opacity,0.28);
            material.transparent = true;
            material.depthWrite = false;
          }
        } else if (!selection && !focusGroup && object.userData.roleShimmer && state.shellOpacity != null) {
          material.uniforms.shellOpacity.value = state.shellOpacity;
        } else if (matchesGroup && (object.userData.nestedPickContainer || object.userData.keepTransparency)) {
          // The Burn aggregate is also the transparent container for its
          // non-duplicating inner breakdown. Never turn that envelope solid
          // during Burn focus or it obscures the component bubbles.
          if (state.shellOpacity != null) {
            material.uniforms.shellOpacity.value = state.shellOpacity;
          } else {
            if (Number.isFinite(state.emissiveIntensity)) {
              material.emissiveIntensity = state.emissiveIntensity;
            }
            material.opacity = state.opacity;
            material.transparent = true;
            material.depthWrite = false;
          }
        } else if (matchesGroup) {
          if (state.shellOpacity != null) {
            material.uniforms.shellOpacity.value = state.shellOpacity;
          } else {
            if (Number.isFinite(state.emissiveIntensity)) {
              material.emissiveIntensity = Math.max(state.emissiveIntensity, 0.18);
            }
            material.opacity = Math.max(state.opacity, 0.96);
            material.transparent = material.opacity < 1;
            material.depthWrite = true;
          }
        } else if (state.shellOpacity != null) {
          material.uniforms.shellOpacity.value = state.shellOpacity * 0.1;
        } else {
          if (Number.isFinite(state.emissiveIntensity)) {
            material.emissiveIntensity = state.emissiveIntensity * 0.04;
          }
          material.opacity = Math.min(state.opacity, Math.max(0.14, state.opacity * 0.26));
          material.transparent = true;
          material.depthWrite = false;
        }
        material.needsUpdate = true;
      });
    });
  }

  restoreSelectionFocus() {
    for (const pulse of this.flowPulses || []) pulse.sprite.userData.focusAttenuation = 1;
    this.selectionFocusMaterials.forEach((state) => {
      const { material } = state;
      if(state.object)state.object.userData.secondaryRoleHighlight=false;
      if(state.object)state.object.userData.secondaryConnectionHighlight=false;
      if (state.shellOpacity != null && material.uniforms?.shellOpacity) {
        material.uniforms.shellOpacity.value = state.shellOpacity;
      }
      if (state.color && material.color) material.color.copy(state.color);
      if (Number.isFinite(state.emissiveIntensity)) {
        material.emissiveIntensity = state.emissiveIntensity;
      }
      material.opacity = state.opacity;
      material.transparent = state.transparent;
      material.depthWrite = state.depthWrite;
      material.needsUpdate = true;
    });
    this.selectionFocusMaterials = [];
  }

  setXrayMode(enabled) {
    this.xrayMode = Boolean(enabled);
    this.focusGroup = null;
    this.clearSelection({ reapplyMode: false });
    if (this.xrayMode) this.applySelectionFocus();
  }

  setGroupFocus(group) {
    this.xrayMode = false;
    this.focusGroup = group || null;
    this.clearSelection({ reapplyMode: false });
    if (this.focusGroup) this.applySelectionFocus(null, null, this.focusGroup);
    if (FAST_FOCUS_GROUPS.has(this.focusGroup)) {
      this.fastRotateTo(this.groupFocusAnchors.get(this.focusGroup));
    }
  }

  focusGroupCount(group) {
    return Number(this.focusGroupCounts.get(group) || 0);
  }

  anchorForHit(hit) {
    const object = hit?.object;
    if (!object) return null;
    const groupedVisuals = Number.isInteger(hit.instanceId)
      ? object.userData.instanceGroupVisuals?.[hit.instanceId]
      : object.userData.selectionGroupVisuals;
    if (groupedVisuals?.length) {
      return groupedVisuals
        .reduce((sum, visual) => sum.add(visual.position), new THREE.Vector3())
        .multiplyScalar(1 / groupedVisuals.length);
    }
    if (Number.isInteger(hit.instanceId)) {
      return object.userData.instanceVisuals?.[hit.instanceId]?.position?.clone?.() || null;
    }
    object.updateWorldMatrix(true, false);
    const worldPosition = object.getWorldPosition(new THREE.Vector3());
    return this.root.worldToLocal(worldPosition);
  }

  fastRotateTo(anchorLocal) {
    if (!anchorLocal || !this.layout) return;
    this.root.updateWorldMatrix(true, true);
    const pivotLocal = (this.layout.supplyCenter || new THREE.Vector3()).clone();
    const pivotWorld = this.root.localToWorld(pivotLocal.clone());
    const anchorWorld = this.root.localToWorld(anchorLocal.clone());
    const outward = anchorWorld.sub(pivotWorld);
    if (outward.lengthSq() < 1e-8) return;
    outward.normalize();
    const towardCamera = this.camera.position.clone().sub(pivotWorld).normalize();
    const turn = new THREE.Quaternion().setFromUnitVectors(outward, towardCamera);
    const targetQuaternion = turn.multiply(this.root.quaternion.clone()).normalize();
    const targetPosition = pivotWorld.clone().sub(
      pivotLocal.clone().applyQuaternion(targetQuaternion)
    );
    this.controls.autoRotate = false;
    if (reducedMotion) {
      this.root.quaternion.copy(targetQuaternion);
      this.root.position.copy(targetPosition);
      return;
    }
    const now = performance.now() * 0.001;
    this.presentationTurn = {
      startedAt: now,
      duration: 0.58,
      fromQuaternion: this.root.quaternion.clone(),
      toQuaternion: targetQuaternion,
      fromPosition: this.root.position.clone(),
      toPosition: targetPosition
    };
    this.autoRotateResumeAt = now + 3.1;
  }

  clearSelection({ reapplyMode = true } = {}) {
    this.restoreSelectionFocus();
    this.selectionTarget = null;
    if (this.selectionFill) {
      this.root.remove(this.selectionFill);
      this.selectionFill.traverse((object) => {
        object.geometry?.dispose();
        if (object.material) {
          const materials = Array.isArray(object.material) ? object.material : [object.material];
          materials.forEach((material) => material.dispose());
        }
      });
      this.selectionFill = null;
    }
    if (this.selectionHalo) {
      this.root.remove(this.selectionHalo);
      this.selectionHalo.traverse((object) => {
        object.geometry?.dispose();
        if (object.material) {
          const materials = Array.isArray(object.material) ? object.material : [object.material];
          materials.forEach((material) => material.dispose());
        }
      });
      this.selectionHalo = null;
    }
    if (reapplyMode && this.focusGroup) this.applySelectionFocus(null, null, this.focusGroup);
    else if (reapplyMode && this.xrayMode) this.applySelectionFocus();
  }

  projectLabels() {
    if (!this.labels || !Object.keys(this.labels).length) return;
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    const positions = {};
    Object.entries(this.labels).forEach(([key, point]) => {
      const world = point.clone();
      this.root.localToWorld(world);
      const projected = world.project(this.camera);
      positions[key] = {
        x: (projected.x * 0.5 + 0.5) * width,
        y: (-projected.y * 0.5 + 0.5) * height,
        visible: projected.z > -1 && projected.z < 1
      };
    });
    this.onLabels?.(positions);
  }

  updateFlowPulses(elapsed) {
    for (const pulse of this.flowPulses || []) {
      const age=elapsed-(pulse.startedAt||0)-pulse.delay;
      if(age<0||Math.floor(age/pulse.period)>=(pulse.maxCycles??Infinity)){
        pulse.sprite.visible=false;pulse.sprite.material.opacity=0;continue;
      }
      const phase = age % pulse.period;
      pulse.sprite.visible = !reducedMotion && phase < pulse.travel;
      if (!pulse.sprite.visible) continue;
      const progress = phase / pulse.travel;
      if(pulse.visibleRanges&&!pulse.visibleRanges.some(([start,end])=>progress>=start&&progress<=end)){
        pulse.sprite.visible=false;continue;
      }
      pulse.sprite.position.copy(pulse.curve.getPointAt(progress));
      const fade = Math.min(1, (1 - progress) / .06);
      pulse.sprite.material.opacity = (.1 + .85 * progress) * fade * pulse.sprite.userData.focusAttenuation;
    }
  }

  animate() {
    requestAnimationFrame(() => this.animate());
    const elapsed = this.clock.getElapsedTime();
    const now = performance.now() * 0.001;
    if (this.presentationTurn) {
      const progress = THREE.MathUtils.clamp(
        (now - this.presentationTurn.startedAt) / this.presentationTurn.duration,
        0,
        1
      );
      const eased = 1 - (1 - progress) ** 3;
      this.root.quaternion.slerpQuaternions(
        this.presentationTurn.fromQuaternion,
        this.presentationTurn.toQuaternion,
        eased
      );
      this.root.position.lerpVectors(
        this.presentationTurn.fromPosition,
        this.presentationTurn.toPosition,
        eased
      );
      if (progress >= 1) this.presentationTurn = null;
    } else if (this.autoRotateResumeAt && now >= this.autoRotateResumeAt) {
      this.autoRotateResumeAt = 0;
      this.controls.autoRotate = !reducedMotion;
    }
    if (this.transitioning) {
      const factor = reducedMotion ? 1 : 0.075;
      this.camera.position.lerp(this.cameraGoal, factor);
      this.controls.target.lerp(this.targetGoal, factor);
      if (this.camera.position.distanceTo(this.cameraGoal) < 0.035 && this.controls.target.distanceTo(this.targetGoal) < 0.035) {
        this.camera.position.copy(this.cameraGoal);
        this.controls.target.copy(this.targetGoal);
        this.transitioning = false;
      }
    }
    if (!reducedMotion) {
      this.stars.rotation.y = elapsed * 0.0018;
      if (this.portfolioOrbit) {
        this.portfolioOrbit.spinGroup.rotation.z = this.portfolioOrbit.initialAngle
          + elapsed * this.portfolioOrbit.speed;
        this.portfolioOrbit.rows.forEach((row) => {
          const z = row.baseZ + Math.sin(elapsed * 0.42 + row.wobblePhase) * row.wobbleAmplitude;
          row.mesh.position.z = z;
          row.rim.position.z = z;
        });
      }
    }
    if (this.selectionHalo && this.selectionTarget?.object?.userData.dynamicOrbit) {
      const anchor = this.anchorForHit(this.selectionTarget);
      if (anchor) this.selectionHalo.position.copy(anchor);
    }
    if (this.selectionHalo && !reducedMotion) {
      const pulse = 1 + Math.sin(elapsed * 2.2) * 0.025;
      const glows = this.selectionHalo.userData.glowMeshes || [this.selectionHalo];
      glows.forEach((glow) => glow.scale.setScalar(glow.userData.baseRadius * pulse));
    }
    this.updateFlowPulses(elapsed);
    this.controls.update();
    this.projectLabels();
    this.renderer.render(this.scene, this.camera);
  }
}

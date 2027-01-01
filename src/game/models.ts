import * as THREE from 'three';
import {
  BOATHOUSES,
  BRIDGES,
  FINISH_Z,
  RACE_LENGTH,
  ROCK_HAZARDS,
  SPEED_GATES,
  START_Z,
  TERRAIN_Z_MAX,
  TERRAIN_Z_MIN,
  getBankEdgeNoise,
  getRiverCenterX,
  getRiverHalfWidth,
  getRiverHeadingYaw,
  getTerrainHeight,
  seededRandom,
} from './course';
import { createRng, fbm2D, ridged2D, valueNoise2D } from './noise';
import type { ProceduralSurfaceMaps } from './textures';
import type { BoatLivery } from './types';

export interface BoatVisual {
  group: THREE.Group;
  body: THREE.Group;
  driver: THREE.Group;
  pennant: THREE.Mesh;
  hitFlashMeshes: THREE.Mesh[];
  originalColors: number[];
}

export interface AnimatedRipple {
  xOffsetRatio: number;
  z: number;
  speed: number;
  scaleX: number;
  scaleZ: number;
  phase: number;
}

export interface WaterReflectionUniforms {
  uReflectionMap: { value: THREE.Texture | null };
  uTextureMatrix: { value: THREE.Matrix4 };
  uReflectionStrength: { value: number };
}

export interface SunUniforms {
  uSunDir: { value: THREE.Vector3 };
  uSunColor: { value: THREE.Color };
}

export interface WaterFlowControls {
  offsetB: THREE.Vector2;
  normalA: THREE.DataTexture;
  waterY: number;
  reflectionUniforms: WaterReflectionUniforms;
  hideDuringReflection: THREE.Object3D[];
}

export interface CourseVisuals {
  group: THREE.Group;
  ripplesMesh: THREE.InstancedMesh;
  ripples: AnimatedRipple[];
  cloudsGroup: THREE.Group;
  clouds: Array<{ mesh: THREE.Group; baseX: number; z: number; speed: number; range: number }>;
  gateBars: THREE.Mesh[];
  gantryPennants: THREE.Mesh[];
  buoyFloats: THREE.Group[];
  waterFlow: WaterFlowControls;
  sunUniforms: SunUniforms;
  disposables: Array<{ dispose: () => void }>;
}

export interface BoatAoMaps {
  contactAo?: THREE.DataTexture;
  hullWaterAo?: THREE.DataTexture;
  cockpitAo?: THREE.DataTexture;
}

/**
 * Adds a gentle vertical vertex-color AO gradient (brighter on top, subtly shaded at base/underside)
 * without harsh black outlines. Safe to pair with InstancedMesh instanceColor.
 */
function applyVerticalVertexAo(
  geo: THREE.BufferGeometry,
  bottomShade: number,
  topShade = 1.0,
  exponent = 0.85,
): void {
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const pos = geo.getAttribute('position');
  if (!bb || !pos) return;
  const minY = bb.min.y;
  const spanY = Math.max(0.0001, bb.max.y - minY);
  const aoColors = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const t = Math.min(1, Math.max(0, (pos.getY(i) - minY) / spanY));
    const v = bottomShade + (topShade - bottomShade) * Math.pow(t, exponent);
    // Very slight cool shift inside shaded undersides for natural sunlit alpine look
    const cool = (1 - t) * 0.035;
    aoColors[i * 3] = Math.max(0, v - cool * 0.7);
    aoColors[i * 3 + 1] = Math.max(0, v - cool * 0.25);
    aoColors[i * 3 + 2] = Math.min(1, v + cool * 0.15);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(aoColors, 3));
}

/**
 * Smooth naval loft helper returning an outward-facing BufferGeometry for a curved
 * hull station surface, with continuous vertex normals and clean boat-length UVs.
 */
function buildSculptedBoatParts() {
  const STATIONS = 20;
  const Z_STERN = 2.15;
  const Z_BOW = -3.45;
  const Z_LEN = Z_STERN - Z_BOW;

  const hullZ = (u: number) => Z_STERN - u * Z_LEN;

  // Classic runabout / river racer planform beam curve (broad aft, sleek pointed clipper bow)
  const halfBeam = (u: number): number => {
    if (u <= 0.28) {
      return 0.94 + 0.14 * Math.sin((u / 0.28) * Math.PI * 0.5);
    }
    const t = (u - 0.28) / 0.72;
    return 1.08 * Math.pow(Math.max(0, 1 - Math.pow(t, 1.52)), 0.72);
  };

  // Deep-V keel line rising sharply at the forefoot to slice oncoming wakes
  const keelY = (u: number): number => {
    const aft = -0.25 + u * 0.16;
    const forefoot = Math.pow(Math.max(0, (u - 0.58) / 0.42), 2.15) * 0.52;
    return aft + forefoot;
  };

  const chineX = (u: number): number => halfBeam(u) * (0.91 - 0.11 * u * u);

  const chineY = (u: number): number => {
    const base = keelY(u);
    const deadrise = (0.24 + 0.08 * u) * (1 - 0.78 * Math.pow(u, 3.0));
    return base + deadrise;
  };

  // Sweeping sheerline with subtle tumblehome at the stern transom
  const sheerX = (u: number): number => {
    const b = halfBeam(u);
    return u < 0.24 ? b * (0.94 + 0.06 * (u / 0.24)) : b;
  };

  const sheerY = (u: number): number => {
    return 0.62 + 0.30 * Math.pow(u, 1.85) + 0.05 * Math.sin(u * Math.PI);
  };

  const deckCrown = (u: number): number => {
    return (0.14 - 0.06 * u) * Math.sin(Math.max(0.05, 1 - Math.pow(u, 2.2)) * Math.PI * 0.5);
  };

  // Cross-section point helper (s in [-1, +1] port -> keel -> starboard)
  const hullProfile = (u: number): Array<[number, number, number]> => {
    const z = hullZ(u);
    const sx = sheerX(u);
    const sy = sheerY(u);
    const cx = chineX(u);
    const cy = chineY(u);
    const ky = keelY(u);
    // Subtle bow flare pulls upper hull flank gently outward forward
    const flare = 1.0 + 0.045 * Math.sin(u * Math.PI);
    const mx = (cx + sx) * 0.52 * flare;
    const my = cy + (sy - cy) * 0.54;
    // Slight lifting strake flat just outside mid-V bottom
    const vx = cx * 0.5;
    const vy = ky + (cy - ky) * 0.4;
    return [
      [-sx, sy, z],
      [-mx, my, z],
      [-cx, cy, z],
      [-vx, vy, z],
      [0, ky, z],
      [vx, vy, z],
      [cx, cy, z],
      [mx, my, z],
      [sx, sy, z],
    ];
  };

  // 1. Main curved outer hull shell + closed sloped transom
  const hullPos: number[] = [];
  const hullUv: number[] = [];
  const hullIdx: number[] = [];
  const cols = 9;

  for (let i = 0; i <= STATIONS; i++) {
    const u = i / STATIONS;
    const pts = hullProfile(u);
    for (let j = 0; j < cols; j++) {
      const p = pts[j];
      hullPos.push(p[0], p[1], p[2]);
      hullUv.push(u * 2.4, (j / (cols - 1)) * 1.4);
    }
  }

  for (let i = 0; i < STATIONS; i++) {
    for (let j = 0; j < cols - 1; j++) {
      const a = i * cols + j;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      // Outward winding: (c-a) x (b-a) = (-Z) x (+X) = -Y (bottom), +X (stbd), -X (port)
      hullIdx.push(a, c, b, b, c, d);
    }
  }

  // Separate transom vertices so stern edge stays crisp & sculpted instead of mushy
  const transomBaseIdx = hullPos.length / 3;
  const sternPts = hullProfile(0);
  const sternTopCenterY = sheerY(0) + 0.04;
  hullPos.push(0, sternTopCenterY, Z_STERN);
  hullUv.push(0.5, 1.0);
  for (let j = 0; j < cols; j++) {
    const p = sternPts[j];
    hullPos.push(p[0], p[1], p[2]);
    hullUv.push(0.5 + p[0] * 0.45, 0.4 + p[1] * 0.6);
  }
  for (let j = 0; j < cols - 1; j++) {
    // Facing +Z aft
    hullIdx.push(transomBaseIdx, transomBaseIdx + 1 + j + 1, transomBaseIdx + 1 + j);
  }

  const hullGeo = new THREE.BufferGeometry();
  hullGeo.setAttribute('position', new THREE.Float32BufferAttribute(hullPos, 3));
  hullGeo.setAttribute('uv', new THREE.Float32BufferAttribute(hullUv, 2));
  hullGeo.setIndex(hullIdx);
  hullGeo.computeVertexNormals();

  // 2. Sculpted cambered wooden foredeck + rear transom deck + curved side coamings
  const deckPos: number[] = [];
  const deckUv: number[] = [];
  const deckIdx: number[] = [];

  const pushDeckStrip = (uStart: number, uEnd: number, steps: number, crossSteps: number, sideOnly?: -1 | 1, width = 0.2) => {
    const base = deckPos.length / 3;
    for (let i = 0; i <= steps; i++) {
      const u = uStart + (uEnd - uStart) * (i / steps);
      const z = hullZ(u);
      const sx = sheerX(u);
      const sy = sheerY(u);
      const crown = deckCrown(u);
      for (let j = 0; j <= crossSteps; j++) {
        const s = j / crossSteps;
        let x: number;
        let y: number;
        if (sideOnly === -1) {
          x = -sx + s * Math.min(width, sx * 0.45);
          y = sy + Math.sin((1 - (Math.abs(x) / Math.max(0.01, sx))) * Math.PI * 0.5) * crown * 0.45;
        } else if (sideOnly === 1) {
          const inner = sx - Math.min(width, sx * 0.45);
          x = inner + s * (sx - inner);
          y = sy + Math.sin((1 - (Math.abs(x) / Math.max(0.01, sx))) * Math.PI * 0.5) * crown * 0.45;
        } else {
          const t = s * 2 - 1; // -1..1
          x = t * sx;
          y = sy + (1 - t * t) * crown;
        }
        deckPos.push(x, y, z);
        deckUv.push(x * 0.9, u * 2.6);
      }
    }
    const stride = crossSteps + 1;
    for (let i = 0; i < steps; i++) {
      for (let j = 0; j < crossSteps; j++) {
        const a = base + i * stride + j;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        // Upward (+Y) winding
        deckIdx.push(a, b, c, b, d, c);
      }
    }
  };

  // Foredeck (sweeps from cockpit dash to sharp clipper bow)
  pushDeckStrip(0.55, 1.0, 12, 10);
  // Aft motorwell deck behind the cockpit seat
  pushDeckStrip(0.0, 0.14, 4, 8);
  // Port & starboard curved coaming rails framing the open cockpit
  pushDeckStrip(0.14, 0.55, 10, 2, -1, 0.22);
  pushDeckStrip(0.14, 0.55, 10, 2, 1, 0.22);

  // Inner vertical cockpit wall liners (prevents any hollow paper look inside the cockpit)
  const addCockpitWall = (side: -1 | 1) => {
    const base = deckPos.length / 3;
    const steps = 10;
    for (let i = 0; i <= steps; i++) {
      const u = 0.14 + (0.55 - 0.14) * (i / steps);
      const z = hullZ(u);
      const sx = sheerX(u);
      const innerX = side * (sx - Math.min(0.22, sx * 0.45));
      const topY = sheerY(u) + deckCrown(u) * 0.14;
      const botY = 0.18;
      deckPos.push(innerX, topY, z, innerX, botY, z);
      deckUv.push(u * 2.0, 1.0, u * 2.0, 0.0);
    }
    for (let i = 0; i < steps; i++) {
      const a = base + i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      if (side === -1) {
        deckIdx.push(a, b, c, b, d, c); // faces +X inward
      } else {
        deckIdx.push(a, c, b, b, c, d); // faces -X inward
      }
    }
  };
  addCockpitWall(-1);
  addCockpitWall(1);

  const deckGeo = new THREE.BufferGeometry();
  deckGeo.setAttribute('position', new THREE.Float32BufferAttribute(deckPos, 3));
  deckGeo.setAttribute('uv', new THREE.Float32BufferAttribute(deckUv, 2));
  deckGeo.setIndex(deckIdx);
  deckGeo.computeVertexNormals();

  // 3. Curved racing centerline deck stripe hugging the exact foredeck camber
  const stripePos: number[] = [];
  const stripeUv: number[] = [];
  const stripeIdx: number[] = [];
  const sSteps = 10;
  for (let i = 0; i <= sSteps; i++) {
    const u = 0.56 + (0.985 - 0.56) * (i / sSteps);
    const z = hullZ(u);
    const sx = sheerX(u);
    const sy = sheerY(u);
    const crown = deckCrown(u);
    const hw = Math.min(0.18 * (1 - (u - 0.56) * 1.45), sx * 0.45);
    const t = sx > 0.01 ? hw / sx : 0;
    const edgeY = sy + (1 - t * t) * crown + 0.016;
    const midY = sy + crown + 0.018;
    stripePos.push(-hw, edgeY, z, 0, midY, z, hw, edgeY, z);
    stripeUv.push(0, u * 2.0, 0.5, u * 2.0, 1, u * 2.0);
  }
  for (let i = 0; i < sSteps; i++) {
    const a = i * 3;
    stripeIdx.push(a, a + 1, a + 3, a + 1, a + 4, a + 3);
    stripeIdx.push(a + 1, a + 2, a + 4, a + 2, a + 5, a + 4);
  }
  const deckStripeGeo = new THREE.BufferGeometry();
  deckStripeGeo.setAttribute('position', new THREE.Float32BufferAttribute(stripePos, 3));
  deckStripeGeo.setAttribute('uv', new THREE.Float32BufferAttribute(stripeUv, 2));
  deckStripeGeo.setIndex(stripeIdx);
  deckStripeGeo.computeVertexNormals();

  // 4. Sculpted outer hull side racing boot-stripes following the flared hull flank
  const buildSideStripe = (side: -1 | 1) => {
    const pos: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];
    const steps = 16;
    for (let i = 0; i <= steps; i++) {
      const u = 0.02 + 0.90 * (i / steps);
      const pts = hullProfile(u);
      // Sample upper-to-mid hull flank
      const top = side === -1 ? pts[0] : pts[8];
      const mid = side === -1 ? pts[1] : pts[7];
      const offX = side * 0.014;
      const tHi = 0.42;
      const tLo = 0.80;
      const pHiX = top[0] + (mid[0] - top[0]) * tHi + offX;
      const pHiY = top[1] + (mid[1] - top[1]) * tHi;
      const pLoX = top[0] + (mid[0] - top[0]) * tLo + offX;
      const pLoY = top[1] + (mid[1] - top[1]) * tLo;
      pos.push(pHiX, pHiY, top[2], pLoX, pLoY, top[2]);
      uv.push(u * 2.0, 1, u * 2.0, 0);
    }
    for (let i = 0; i < steps; i++) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      if (side === -1) {
        idx.push(a, c, b, b, c, d);
      } else {
        idx.push(a, b, c, b, d, c);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  };

  // 5. Continuous stainless-steel / chrome rub-rail wrapping port -> bow -> starboard
  const railPts: THREE.Vector3[] = [];
  for (let i = 0; i <= 14; i++) {
    const u = i / 14;
    railPts.push(new THREE.Vector3(-sheerX(u) - 0.015, sheerY(u) + 0.01, hullZ(u)));
  }
  for (let i = 13; i >= 0; i--) {
    const u = i / 14;
    railPts.push(new THREE.Vector3(sheerX(u) + 0.015, sheerY(u) + 0.01, hullZ(u)));
  }
  const rubRailCurve = new THREE.CatmullRomCurve3(railPts, false);
  const rubRailGeo = new THREE.TubeGeometry(rubRailCurve, 44, 0.036, 7, false);

  // 6. Swept curved wraparound racing windshield + chrome top rim
  const wsPos: number[] = [];
  const wsUv: number[] = [];
  const wsIdx: number[] = [];
  const wsRimPts: THREE.Vector3[] = [];
  const wsSegs = 16;
  for (let i = 0; i <= wsSegs; i++) {
    const t = i / wsSegs;
    const ang = (t - 0.5) * Math.PI * 0.98; // sweeps smoothly port -> center -> starboard
    const bx = Math.sin(ang) * 0.80;
    const bz = -0.94 + (1 - Math.cos(ang)) * 1.02;
    const sideRatio = Math.abs(Math.sin(ang));
    const uApprox = Math.max(0.18, Math.min(0.62, (Z_STERN - bz) / Z_LEN));
    const baseY = sheerY(uApprox) + deckCrown(uApprox) * (1 - sideRatio * 0.65) - 0.025;

    // Swept backwards rake taller at the center, tapering sleekly down the sides
    const h = 0.42 * (1 - 0.46 * Math.pow(sideRatio, 1.55));
    const rakeZ = 0.34 * (1 - 0.25 * sideRatio);
    const tx = bx * 0.95;
    const ty = baseY + h;
    const tz = bz + rakeZ;

    wsPos.push(bx, baseY, bz, tx, ty, tz);
    wsUv.push(t, 0, t, 1);
    wsRimPts.push(new THREE.Vector3(tx, ty, tz));
  }
  for (let i = 0; i < wsSegs; i++) {
    const a = i * 2;
    wsIdx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
  const windshieldGeo = new THREE.BufferGeometry();
  windshieldGeo.setAttribute('position', new THREE.Float32BufferAttribute(wsPos, 3));
  windshieldGeo.setAttribute('uv', new THREE.Float32BufferAttribute(wsUv, 2));
  windshieldGeo.setIndex(wsIdx);
  windshieldGeo.computeVertexNormals();

  const windshieldRimGeo = new THREE.TubeGeometry(
    new THREE.CatmullRomCurve3(wsRimPts),
    24,
    0.022,
    6,
    false,
  );

  // 7. Aerodynamic rounded outboard motor cowling (extruded side profile with smooth bevels)
  const cowlShape = new THREE.Shape();
  cowlShape.moveTo(-0.34, 0.0);
  cowlShape.lineTo(0.32, 0.0);
  cowlShape.quadraticCurveTo(0.42, 0.02, 0.42, 0.14);
  cowlShape.lineTo(0.36, 0.56);
  cowlShape.quadraticCurveTo(0.33, 0.68, 0.18, 0.70);
  cowlShape.lineTo(-0.18, 0.72);
  cowlShape.quadraticCurveTo(-0.36, 0.70, -0.38, 0.48);
  cowlShape.lineTo(-0.38, 0.12);
  cowlShape.quadraticCurveTo(-0.38, 0.0, -0.34, 0.0);
  const motorCowlGeo = new THREE.ExtrudeGeometry(cowlShape, {
    depth: 0.40,
    bevelEnabled: true,
    bevelThickness: 0.075,
    bevelSize: 0.055,
    bevelSegments: 3,
    curveSegments: 10,
  });
  // Center width on X and orient forward (-Z) to match boat axes
  motorCowlGeo.translate(0, 0, -0.20);
  motorCowlGeo.rotateY(Math.PI * 0.5);
  motorCowlGeo.computeVertexNormals();

  // 8. Hydrodynamic torpedo gearcase (LatheGeometry aligned along Z)
  const torpedoPts = [
    new THREE.Vector2(0.0, -0.28),
    new THREE.Vector2(0.055, -0.21),
    new THREE.Vector2(0.095, -0.09),
    new THREE.Vector2(0.105, 0.06),
    new THREE.Vector2(0.09, 0.24),
    new THREE.Vector2(0.068, 0.34),
    new THREE.Vector2(0.0, 0.36),
  ];
  const torpedoGeo = new THREE.LatheGeometry(torpedoPts, 12);
  torpedoGeo.rotateX(Math.PI * 0.5);

  // 9. Waving sculpted triangular racing pennant
  const penShape = new THREE.Shape();
  penShape.moveTo(0, 0.18);
  penShape.quadraticCurveTo(0.32, 0.09, 0.68, 0.0);
  penShape.quadraticCurveTo(0.32, -0.08, 0, -0.18);
  penShape.closePath();
  const pennantGeo = new THREE.ShapeGeometry(penShape, 6);
  pennantGeo.rotateY(-Math.PI * 0.5); // points straight aft (+Z)

  return {
    hullGeo,
    deckGeo,
    deckStripeGeo,
    sideStripeLGeo: buildSideStripe(-1),
    sideStripeRGeo: buildSideStripe(1),
    rubRailGeo,
    windshieldGeo,
    windshieldRimGeo,
    motorCowlGeo,
    torpedoGeo,
    pennantGeo,
  };
}

let cachedBoatGeos: ReturnType<typeof buildSculptedBoatParts> | null = null;
function getSharedBoatGeos() {
  if (!cachedBoatGeos) {
    cachedBoatGeos = buildSculptedBoatParts();
  }
  return cachedBoatGeos;
}

/**
 * Creates a realistic sculpted river racing boat with a curved deep-V hull,
 * flared bow, cambered wood foredeck, chrome rub-rail, wraparound windshield,
 * cockpit gauges/wheel/bucket seat, rounded outboard motor with propeller, and
 * a leaning helmeted skipper. Local forward is -Z, waterline sits at y = 0.
 */
export function createBoatModel(
  livery: BoatLivery,
  woodNormal?: THREE.DataTexture,
  varnishedRoughness?: THREE.DataTexture,
  aoMaps?: BoatAoMaps,
): BoatVisual {
  const geos = getSharedBoatGeos();
  const group = new THREE.Group();
  const body = new THREE.Group();
  group.add(body);

  // Glossy clearcoated hull (smooth shading lets evening HDRI reflections curve naturally)
  const hullMat = new THREE.MeshStandardMaterial({
    color: livery.hullColor,
    roughness: varnishedRoughness ? 0.92 : 0.24,
    roughnessMap: varnishedRoughness ?? null,
    metalness: 0.14,
    envMapIntensity: 1.25,
    normalMap: woodNormal ?? null,
    normalScale: new THREE.Vector2(0.28, 0.28),
    flatShading: false,
  });
  // Varnished mahogany/teak foredeck & coaming (satin wood grain relief)
  const deckMat = new THREE.MeshStandardMaterial({
    color: livery.deckColor,
    roughness: varnishedRoughness ? 0.96 : 0.28,
    roughnessMap: varnishedRoughness ?? null,
    metalness: 0.04,
    envMapIntensity: 1.15,
    normalMap: woodNormal ?? null,
    normalScale: new THREE.Vector2(0.85, 0.85),
    flatShading: false,
  });
  // Lacquered racing stripe accent
  const stripeMat = new THREE.MeshStandardMaterial({
    color: livery.stripeColor,
    roughness: varnishedRoughness ? 0.82 : 0.2,
    roughnessMap: varnishedRoughness ?? null,
    metalness: 0.12,
    envMapIntensity: 1.25,
    normalMap: woodNormal ?? null,
    normalScale: new THREE.Vector2(0.22, 0.22),
    flatShading: false,
  });
  // Matte marine upholstery & dash trim
  const trimMat = new THREE.MeshStandardMaterial({
    color: livery.trimColor,
    roughness: 0.72,
    metalness: 0.12,
    flatShading: false,
  });
  // Polished chrome rub-rail, cleats, steering wheel spokes, windshield frame
  const chromeMat = new THREE.MeshStandardMaterial({
    color: 0xe6edf2,
    roughness: 0.14,
    metalness: 0.92,
    envMapIntensity: 1.45,
    flatShading: false,
  });
  // Curved tinted acrylic racing windshield (depthWrite false for crisp sorting)
  const glassMat = new THREE.MeshStandardMaterial({
    color: 0x7bc2dd,
    roughness: 0.06,
    metalness: 0.28,
    transparent: true,
    opacity: 0.56,
    depthWrite: false,
    side: THREE.DoubleSide,
    envMapIntensity: 1.5,
  });
  // Dark metallic outboard motor housing
  const motorMat = new THREE.MeshStandardMaterial({
    color: 0x1e2830,
    roughness: 0.26,
    metalness: 0.55,
    envMapIntensity: 1.25,
    flatShading: false,
  });
  // Bronze/brass propeller sheen
  const propMat = new THREE.MeshStandardMaterial({
    color: 0xd0a25a,
    roughness: 0.26,
    metalness: 0.86,
    envMapIntensity: 1.25,
  });
  // Cockpit floor sole (warm weathered teak)
  const soleMat = new THREE.MeshStandardMaterial({
    color: 0x3f2d22,
    roughness: 0.82,
    metalness: 0.0,
    normalMap: woodNormal ?? null,
    normalScale: new THREE.Vector2(0.9, 0.9),
  });
  // Racing suit, visor, helmet & PFD vest
  const suitMat = new THREE.MeshStandardMaterial({
    color: livery.hullColor,
    roughness: 0.76,
    metalness: 0.04,
  });
  const vestMat = new THREE.MeshStandardMaterial({
    color: 0x1c252e,
    roughness: 0.84,
    metalness: 0.02,
  });
  const helmetMat = new THREE.MeshStandardMaterial({
    color: livery.capColor,
    roughness: 0.16,
    metalness: 0.22,
    envMapIntensity: 1.35,
  });
  const visorMat = new THREE.MeshStandardMaterial({
    color: 0x101820,
    roughness: 0.06,
    metalness: 0.82,
    envMapIntensity: 1.6,
  });
  const pennantMat = new THREE.MeshStandardMaterial({
    color: livery.pennantColor,
    roughness: 0.84,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });

  // 1. Sculpted deep-V curved hull & transom
  const hullMesh = new THREE.Mesh(geos.hullGeo, hullMat);
  hullMesh.castShadow = true;
  hullMesh.receiveShadow = true;
  body.add(hullMesh);

  // 2. Cambered varnished foredeck, motorwell, curved coamings & inner cockpit walls
  const deckMesh = new THREE.Mesh(geos.deckGeo, deckMat);
  deckMesh.castShadow = true;
  deckMesh.receiveShadow = true;
  body.add(deckMesh);

  // 3. Curved racing stripes hugging the cambered foredeck and flared flanks
  const deckStripe = new THREE.Mesh(geos.deckStripeGeo, stripeMat);
  deckStripe.receiveShadow = true;
  body.add(deckStripe);

  const sideStripeL = new THREE.Mesh(geos.sideStripeLGeo, stripeMat);
  sideStripeL.receiveShadow = true;
  body.add(sideStripeL);

  const sideStripeR = new THREE.Mesh(geos.sideStripeRGeo, stripeMat);
  sideStripeR.receiveShadow = true;
  body.add(sideStripeR);

  // 4. Chrome wrap-around rub-rail & bow hardware (cleat + port/starboard nav light)
  const rubRail = new THREE.Mesh(geos.rubRailGeo, chromeMat);
  rubRail.castShadow = false;
  rubRail.receiveShadow = true;
  body.add(rubRail);

  const bowCleat = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.055, 0.28), chromeMat);
  bowCleat.position.set(0, 0.94, -2.65);
  body.add(bowCleat);

  const navPod = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.08, 0.06, 10), chromeMat);
  navPod.position.set(0, 0.96, -2.95);
  body.add(navPod);
  const navRed = new THREE.Mesh(
    new THREE.SphereGeometry(0.032, 8, 6),
    new THREE.MeshBasicMaterial({ color: 0xff4b42 }),
  );
  navRed.position.set(-0.048, 0.96, -2.96);
  body.add(navRed);
  const navGreen = new THREE.Mesh(
    new THREE.SphereGeometry(0.032, 8, 6),
    new THREE.MeshBasicMaterial({ color: 0x3ce68a }),
  );
  navGreen.position.set(0.048, 0.96, -2.96);
  body.add(navGreen);

  // Stern mooring cleats on left & right motorwell deck
  for (const side of [-1, 1] as const) {
    const sternCleat = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.045, 0.22), chromeMat);
    sternCleat.position.set(side * 0.72, 0.67, 1.88);
    body.add(sternCleat);
  }

  // 5. Recessed cockpit sole & sculpted helm dashboard with gauges & steering wheel
  const cockpitSole = new THREE.Mesh(new THREE.BoxGeometry(1.66, 0.08, 2.38), soleMat);
  cockpitSole.position.set(0, 0.22, 0.26);
  cockpitSole.receiveShadow = true;
  body.add(cockpitSole);

  const dashBody = new THREE.Mesh(new THREE.BoxGeometry(1.52, 0.44, 0.46), trimMat);
  dashBody.position.set(0, 0.56, -0.58);
  dashBody.castShadow = true;
  dashBody.receiveShadow = true;
  body.add(dashBody);

  // Three circular instrument gauges with chrome bezels
  for (const gx of [-0.3, 0, 0.3]) {
    const bezel = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.03, 12), chromeMat);
    bezel.rotation.x = Math.PI * 0.44;
    bezel.position.set(gx, 0.66, -0.34);
    body.add(bezel);
    const dial = new THREE.Mesh(
      new THREE.CylinderGeometry(0.056, 0.056, 0.034, 12),
      new THREE.MeshBasicMaterial({ color: gx === 0 ? 0xffcb78 : 0x1e2c36 }),
    );
    dial.rotation.x = Math.PI * 0.44;
    dial.position.set(gx, 0.66, -0.335);
    body.add(dial);
  }

  // Steering column & spoked marine wheel
  const wheelGroup = new THREE.Group();
  wheelGroup.position.set(0, 0.64, -0.2);
  wheelGroup.rotation.x = 0.48;
  body.add(wheelGroup);
  const wheelRim = new THREE.Mesh(new THREE.TorusGeometry(0.18, 0.022, 8, 20), vestMat);
  wheelGroup.add(wheelRim);
  const wheelHub = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.08, 10), chromeMat);
  wheelHub.rotation.x = Math.PI * 0.5;
  wheelGroup.add(wheelHub);
  for (let s = 0; s < 3; s++) {
    const spoke = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.16, 0.018), chromeMat);
    const ang = (s * Math.PI * 2) / 3;
    spoke.position.set(Math.sin(ang) * 0.08, Math.cos(ang) * 0.08, 0);
    spoke.rotation.z = -ang;
    wheelGroup.add(spoke);
  }

  // 6. Curved wraparound tinted windshield + brushed chrome top rim
  const windshield = new THREE.Mesh(geos.windshieldGeo, glassMat);
  windshield.renderOrder = 2;
  body.add(windshield);

  const wsRim = new THREE.Mesh(geos.windshieldRimGeo, chromeMat);
  wsRim.castShadow = true;
  body.add(wsRim);

  // 7. Contoured racing bucket seat (cushion, reclined back, side bolsters & headrest)
  const seatCushion = new THREE.Mesh(new THREE.BoxGeometry(0.66, 0.14, 0.56), trimMat);
  seatCushion.position.set(0, 0.34, 0.54);
  seatCushion.receiveShadow = true;
  body.add(seatCushion);

  const seatBack = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.62, 0.15), trimMat);
  seatBack.position.set(0, 0.64, 0.84);
  seatBack.rotation.x = -0.18;
  seatBack.castShadow = true;
  seatBack.receiveShadow = true;
  body.add(seatBack);

  for (const side of [-1, 1] as const) {
    const bolster = new THREE.Mesh(new THREE.CapsuleGeometry(0.075, 0.38, 4, 8), vestMat);
    bolster.position.set(side * 0.32, 0.58, 0.72);
    bolster.rotation.x = -0.18;
    body.add(bolster);
  }

  const headrest = new THREE.Mesh(new THREE.CapsuleGeometry(0.11, 0.14, 4, 8), stripeMat);
  headrest.rotation.z = Math.PI * 0.5;
  headrest.position.set(0, 0.99, 0.90);
  body.add(headrest);

  // 8. Sculpted outboard racing motor (beveled cowling, clamp bracket, leg, torpedo & 3-blade prop)
  const clampBracket = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.34, 0.34), motorMat);
  clampBracket.position.set(0, 0.56, 2.22);
  body.add(clampBracket);

  const motorCowl = new THREE.Mesh(geos.motorCowlGeo, motorMat);
  motorCowl.position.set(0, 0.62, 2.48);
  motorCowl.castShadow = true;
  motorCowl.receiveShadow = true;
  body.add(motorCowl);

  // Racing livery accent wraparound band on outboard cowling
  const cowlBand = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.11, 0.85), stripeMat);
  cowlBand.position.set(0, 1.06, 2.48);
  cowlBand.receiveShadow = true;
  body.add(cowlBand);

  const legUpper = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.085, 0.78, 10), motorMat);
  legUpper.scale.set(0.85, 1.0, 1.45);
  legUpper.position.set(0, 0.25, 2.46);
  legUpper.castShadow = true;
  body.add(legUpper);

  const cavPlate = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.032, 0.42), motorMat);
  cavPlate.position.set(0, -0.02, 2.48);
  body.add(cavPlate);

  const torpedo = new THREE.Mesh(geos.torpedoGeo, motorMat);
  torpedo.position.set(0, -0.14, 2.49);
  body.add(torpedo);

  const skeg = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.28, 0.26), motorMat);
  skeg.position.set(0, -0.31, 2.52);
  body.add(skeg);

  // Three-blade bronze propeller aft of gearcase
  const propHub = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.038, 0.14, 10), propMat);
  propHub.rotation.x = Math.PI * 0.5;
  propHub.position.set(0, -0.14, 2.86);
  body.add(propHub);
  for (let b = 0; b < 3; b++) {
    const blade = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.22, 0.09), propMat);
    const ang = (b * Math.PI * 2) / 3;
    blade.position.set(Math.sin(ang) * 0.12, -0.14 + Math.cos(ang) * 0.12, 2.86);
    blade.rotation.z = -ang;
    blade.rotation.y = 0.42;
    body.add(blade);
  }

  // 9. Realistic curved leaning skipper figure inside `driver` group
  const driver = new THREE.Group();
  driver.position.set(0, 0.46, 0.48);
  body.add(driver);

  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.22, 0.34, 6, 12), suitMat);
  torso.scale.set(1.12, 1.0, 0.78);
  torso.position.set(0, 0.34, 0.04);
  torso.rotation.x = 0.12;
  torso.castShadow = true;
  torso.receiveShadow = true;
  driver.add(torso);

  // Life jacket / PFD shoulder collar
  const vest = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.32, 0.34), vestMat);
  vest.position.set(0, 0.38, 0.04);
  vest.rotation.x = 0.12;
  driver.add(vest);

  // Both arms reaching naturally forward toward the steering wheel
  for (const side of [-1, 1] as const) {
    const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.068, 0.38, 4, 8), suitMat);
    arm.position.set(side * 0.24, 0.38, -0.26);
    arm.rotation.set(Math.PI * 0.42, 0, side * -0.18);
    arm.castShadow = true;
    driver.add(arm);
  }

  // Sculpted full-face glossy racing helmet with dark tinted shield & center racing stripe
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.22, 14, 12), helmetMat);
  helmet.scale.set(0.96, 1.04, 1.1);
  helmet.position.set(0, 0.78, -0.02);
  helmet.castShadow = true;
  helmet.receiveShadow = true;
  driver.add(helmet);

  const visor = new THREE.Mesh(
    new THREE.SphereGeometry(0.226, 12, 8, Math.PI * 0.5 - 0.85, 1.7, 1.08, 0.78),
    visorMat,
  );
  visor.rotation.y = Math.PI; // centers visor shield straight forward (-Z)
  visor.scale.set(0.96, 1.02, 1.09);
  visor.position.set(0, 0.78, -0.025);
  driver.add(visor);

  const helmetStripe = new THREE.Mesh(new THREE.TorusGeometry(0.222, 0.026, 6, 16, Math.PI * 0.9), stripeMat);
  helmetStripe.rotation.y = Math.PI * 0.5;
  helmetStripe.position.set(0, 0.78, -0.02);
  driver.add(helmetStripe);

  // 10. Sleek tapered stainless stern mast + curved waving pennant
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.028, 1.02, 8), chromeMat);
  mast.position.set(0.68, 1.15, 1.94);
  mast.castShadow = true;
  body.add(mast);

  const pennant = new THREE.Mesh(geos.pennantGeo, pennantMat);
  pennant.position.set(0.68, 1.54, 1.94);
  pennant.receiveShadow = true;
  body.add(pennant);

  // Soft interior cockpit ambient occlusion (trimmed tightly inside curved gunwales)
  if (aoMaps?.cockpitAo) {
    const cockpitAoGeo = new THREE.PlaneGeometry(1.56, 2.28);
    cockpitAoGeo.rotateX(-Math.PI * 0.5);
    const cockpitAoMat = new THREE.MeshBasicMaterial({
      color: 0x182530,
      map: aoMaps.cockpitAo,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const cockpitAoMesh = new THREE.Mesh(cockpitAoGeo, cockpitAoMat);
    cockpitAoMesh.position.set(0, 0.272, 0.26);
    body.add(cockpitAoMesh);
  }

  if (aoMaps?.contactAo) {
    const contactPlaneGeo = new THREE.PlaneGeometry(1, 1);
    contactPlaneGeo.rotateX(-Math.PI * 0.5);

    const interiorAoMat = new THREE.MeshBasicMaterial({
      color: 0x18232d,
      map: aoMaps.contactAo,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    const seatAo = new THREE.Mesh(contactPlaneGeo, interiorAoMat);
    seatAo.scale.set(0.95, 1, 0.92);
    seatAo.position.set(0, 0.278, 0.58);
    body.add(seatAo);

    const dashAo = new THREE.Mesh(contactPlaneGeo, interiorAoMat);
    dashAo.scale.set(1.48, 1, 0.62);
    dashAo.position.set(0, 0.278, -0.45);
    body.add(dashAo);

    const motorWaterAoMat = new THREE.MeshBasicMaterial({
      color: 0x0b3242,
      map: aoMaps.contactAo,
      transparent: true,
      opacity: 0.26,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const motorWaterAo = new THREE.Mesh(contactPlaneGeo, motorWaterAoMat);
    motorWaterAo.scale.set(1.0, 1, 1.25);
    motorWaterAo.position.set(0, 0.026, 2.52);
    group.add(motorWaterAo);
  }

  // Soft feathered hull-to-water ambient occlusion hugging the sculpted hull outline
  const shadowGeo = new THREE.PlaneGeometry(3.55, 6.95);
  shadowGeo.rotateX(-Math.PI * 0.5);
  const shadowMat = new THREE.MeshBasicMaterial({
    color: 0x0c3444,
    map: aoMaps?.hullWaterAo ?? null,
    transparent: true,
    opacity: aoMaps?.hullWaterAo ? 0.42 : 0.24,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const shadowSkirt = new THREE.Mesh(shadowGeo, shadowMat);
  shadowSkirt.position.set(0, 0.024, -0.62);
  group.add(shadowSkirt);

  const hitFlashMeshes = [hullMesh];
  const originalColors = [livery.hullColor];

  return { group, body, driver, pennant, hitFlashMeshes, originalColors };
}

/**
 * Builds the entire flat-shaded box/cone river valley world.
 */
export function buildCourseScene(normalMaps: ProceduralSurfaceMaps): CourseVisuals {
  const group = new THREE.Group();
  const disposables: Array<{ dispose: () => void }> = [];
  const sunUniforms: SunUniforms = {
    uSunDir: { value: new THREE.Vector3(-0.74, 0.235, -0.63).normalize() },
    uSunColor: { value: new THREE.Color(0xffb878) },
  };

  // 1. Valley Terrain Mesh (higher-res faceted hills shaped by large + small procedural noise)
  const zSegs = 180;
  const xSegs = 64;
  const halfSpan = 175;
  const totalZ = TERRAIN_Z_MAX - TERRAIN_Z_MIN;

  const positions: number[] = [];
  const colors: number[] = [];
  const uvs: number[] = [];
  const colorTmp = new THREE.Color();

  // Helper returning world vertex height/pos for grid (ix, iz)
  const gridPt = (ix: number, iz: number): [number, number, number] => {
    const tz = iz / zSegs;
    const z = TERRAIN_Z_MAX - tz * totalZ;
    const cx = getRiverCenterX(z);
    // Non-linear X spacing packs fine resolution near the rocky riverbanks
    const tx = (ix / xSegs) * 2 - 1; // -1..1
    const curvedX = Math.sign(tx) * Math.pow(Math.abs(tx), 1.44) * halfSpan;
    const x = cx + curvedX;
    const y = getTerrainHeight(x, z);
    return [x, y, z];
  };

  const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    // Planar world-scale UVs so rock normal map adds crisp micro-relief across cliffs & banks
    uvs.push(a[0] * 0.048, a[2] * 0.048, b[0] * 0.048, b[2] * 0.048, c[0] * 0.048, c[2] * 0.048);

    // Compute triangle normal Y to separate flat grassy terraces from steep rocky cliffs
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const nLen = Math.hypot(nx, ny, nz) || 1;
    const slopeUp = Math.abs(ny) / nLen; // 1 = flat, 0 = vertical cliff

    const avgY = (a[1] + b[1] + c[1]) / 3;
    const avgX = (a[0] + b[0] + c[0]) / 3;
    const avgZ = (a[2] + b[2] + c[2]) / 3;
    const patchNoise = fbm2D(avgX * 0.04, avgZ * 0.04, 2, 2.0, 0.5, 503);
    const jitter = (seededRandom(avgX * 0.13 + avgZ * 0.17) - 0.5) * 0.055;

    if (avgY < -0.35) {
      colorTmp.setHex(0x1f6e86); // river bed under water
    } else if (avgY < 0.85) {
      // Wet pebble/sand riverbank mixed with small stone patches
      colorTmp.setHex(slopeUp < 0.82 ? 0x9b988e : patchNoise > 0.18 ? 0xcfc29c : 0xe0d4b3);
    } else if (slopeUp < 0.66) {
      // Steep exposed granite cliff & rocky scarp
      colorTmp.setHex(patchNoise > 0.1 ? 0x7b858d : 0x8d938d);
    } else if (slopeUp < 0.77 && avgY < 14) {
      // Earthy rocky bank transition
      colorTmp.setHex(patchNoise > 0 ? 0x8f9268 : 0x9a8f74);
    } else if (avgY < 7.5) {
      colorTmp.setHex(patchNoise > 0.2 ? 0x78b95c : patchNoise < -0.2 ? 0x5c9b4a : 0x69ac53);
    } else if (avgY < 19.5) {
      colorTmp.setHex(patchNoise > 0.15 ? 0x528f48 : 0x457d41);
    } else if (avgY < 32) {
      colorTmp.setHex(slopeUp < 0.78 ? 0x73828d : 0x5d7d63);
    } else if (avgY < 43) {
      colorTmp.setHex(0x7c8f9e); // high alpine granite
    } else {
      colorTmp.setHex(0xedf4f7); // crisp snow cap
    }

    // Gentle baked crevice ambient occlusion where concave hollows & bank seams meet
    const aoSampleD = 4.6;
    const neighborAvg =
      (getTerrainHeight(avgX + aoSampleD, avgZ) +
        getTerrainHeight(avgX - aoSampleD, avgZ) +
        getTerrainHeight(avgX, avgZ + aoSampleD) +
        getTerrainHeight(avgX, avgZ - aoSampleD)) *
      0.25;
    const concavity = Math.max(0, Math.min(1, (neighborAvg - avgY) * 0.14));
    // Softly cool & darken concave pockets without harsh outlines (max ~15% dimming)
    const aoMul = 1.0 - concavity * 0.15;

    colorTmp.offsetHSL(patchNoise * 0.015, 0, jitter);
    colorTmp.r = Math.max(0, colorTmp.r * (aoMul - concavity * 0.025));
    colorTmp.g = Math.max(0, colorTmp.g * aoMul);
    colorTmp.b = Math.min(1, colorTmp.b * (aoMul + concavity * 0.02));
    for (let k = 0; k < 3; k++) {
      colors.push(colorTmp.r, colorTmp.g, colorTmp.b);
    }
  };

  for (let iz = 0; iz < zSegs; iz++) {
    for (let ix = 0; ix < xSegs; ix++) {
      const p00 = gridPt(ix, iz);
      const p10 = gridPt(ix + 1, iz);
      const p01 = gridPt(ix, iz + 1);
      const p11 = gridPt(ix + 1, iz + 1);
      // Alternate diagonal split subtly so facets look organic rather than striped
      if ((ix + iz) % 2 === 0) {
        pushTri(p00, p10, p11);
        pushTri(p00, p11, p01);
      } else {
        pushTri(p00, p10, p01);
        pushTri(p10, p11, p01);
      }
    }
  }

  const terrainGeo = new THREE.BufferGeometry();
  terrainGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  terrainGeo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  terrainGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  terrainGeo.computeVertexNormals();

  // Terrain: high matte mottled roughness (0.78 – 0.96 via map) so hills never look plastic
  const terrainMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 1.0,
    roughnessMap: normalMaps.terrainRoughness,
    metalness: 0.0,
    normalMap: normalMaps.rockNormal,
    normalScale: new THREE.Vector2(0.55, 0.55),
    flatShading: true,
  });
  const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
  terrainMesh.receiveShadow = true;
  group.add(terrainMesh);
  disposables.push(terrainGeo, terrainMat);

  // 2. River Water Surface with TWO sliding tangent-space normal maps & very low roughness (0.05 – 0.14)
  const waterGeo = new THREE.PlaneGeometry(420, totalZ + 120, 1, 1);
  waterGeo.rotateX(-Math.PI / 2);

  const waterY = -0.02;
  const waterOffsetB = new THREE.Vector2(0, 0);
  const reflectionUniforms: WaterReflectionUniforms = {
    uReflectionMap: { value: null },
    uTextureMatrix: { value: new THREE.Matrix4() },
    uReflectionStrength: { value: 0.0 },
  };
  const waterMat = new THREE.MeshStandardMaterial({
    color: 0x1e839e,
    roughness: 1.0,
    roughnessMap: normalMaps.waterRoughness,
    metalness: 0.14,
    envMapIntensity: 0.85,
    normalMap: normalMaps.waterNormalA,
    normalScale: new THREE.Vector2(0.95, 0.95),
  });

  waterMat.onBeforeCompile = (shader) => {
    shader.uniforms.uNormalMapB = { value: normalMaps.waterNormalB };
    shader.uniforms.uOffsetB = { value: waterOffsetB };
    shader.uniforms.uScaleB = { value: new THREE.Vector2(44.0, 148.0) };
    shader.uniforms.uNormalStrengthB = { value: 0.85 };
    shader.uniforms.uReflectionMap = reflectionUniforms.uReflectionMap;
    shader.uniforms.uTextureMatrix = reflectionUniforms.uTextureMatrix;
    shader.uniforms.uReflectionStrength = reflectionUniforms.uReflectionStrength;
    shader.uniforms.uSunDir = sunUniforms.uSunDir;
    shader.uniforms.uSunColor = sunUniforms.uSunColor;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
uniform mat4 uTextureMatrix;
varying vec2 vWaterUv;
varying vec4 vReflCoord;
varying vec3 vWaterWorldPos;`,
      )
      .replace(
        '#include <uv_vertex>',
        `#include <uv_vertex>
vWaterUv = uv;`,
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
vec4 waterWorldP = modelMatrix * vec4( transformed, 1.0 );
vWaterWorldPos = waterWorldP.xyz;
vReflCoord = uTextureMatrix * waterWorldP;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec2 vWaterUv;
varying vec4 vReflCoord;
varying vec3 vWaterWorldPos;
uniform sampler2D uNormalMapB;
uniform vec2 uOffsetB;
uniform vec2 uScaleB;
uniform float uNormalStrengthB;
uniform sampler2D uReflectionMap;
uniform float uReflectionStrength;
uniform vec3 uSunDir;
uniform vec3 uSunColor;`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `vec2 waterRippleXY = vec2( 0.0 );
#ifdef USE_NORMALMAP_TANGENTSPACE
  vec3 mapN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;
  vec3 mapNB = texture2D( uNormalMapB, vWaterUv * uScaleB + uOffsetB ).xyz * 2.0 - 1.0;
  mapN.xy *= normalScale;
  mapNB.xy *= uNormalStrengthB;
  vec3 blendedN = normalize( vec3( mapN.xy + mapNB.xy, mapN.z * mapNB.z ) );
  waterRippleXY = blendedN.xy;
  normal = normalize( tbn * blendedN );
#endif`,
      )
      .replace(
        '#include <opaque_fragment>',
        `{
  vec3 viewDirW = normalize( cameraPosition - vWaterWorldPos );
  // Perturbed water normal tilts reflection, Fresnel, and crest scatter across every sliding wave facet
  vec3 rippleNormalW = normalize( vec3( waterRippleXY.x * 0.58, 1.0, waterRippleXY.y * 0.58 ) );
  float NdotV = clamp( dot( rippleNormalW, viewDirW ), 0.0, 1.0 );

  if ( uReflectionStrength > 0.001 ) {
    vec2 projUv = vReflCoord.xy / max( vReflCoord.w, 0.0001 );

    // Schlick-style Fresnel: weak looking straight down (0.04), strong at low grazing angles (~0.90)
    float fresnel = mix( 0.04, 0.90, pow( 1.0 - NdotV, 2.45 ) );

    // Break the mirrored mountains, trees, and boats organically with the dual sliding ripples
    float camDist = length( cameraPosition - vWaterWorldPos );
    float rippleDistort = ( 0.017 + 0.032 * clamp( camDist / 72.0, 0.0, 1.0 ) ) * ( 0.42 + 0.58 * ( 1.0 - NdotV ) );
    vec2 distortA = vec2( waterRippleXY.x * 1.18, waterRippleXY.y * 1.95 ) * rippleDistort;
    vec2 distortB = vec2( -waterRippleXY.y * 0.55, waterRippleXY.x * 0.72 ) * rippleDistort * 0.45;
    vec2 reflUvA = clamp( projUv + distortA, vec2( 0.002 ), vec2( 0.998 ) );
    vec2 reflUvB = clamp( projUv + distortA + distortB, vec2( 0.002 ), vec2( 0.998 ) );
    vec3 planarRefl = mix( texture2D( uReflectionMap, reflUvA ).rgb, texture2D( uReflectionMap, reflUvB ).rgb, 0.35 );

    // Preserve clear teal river tint & soft tree shadows at steep angles, crisp mirror at low angles
    float reflBlend = fresnel * uReflectionStrength;
    outgoingLight = mix( outgoingLight, planarRefl * vec3( 0.93, 0.96, 1.0 ), reflBlend * 0.86 );

    // Subtle HDR boost so the reflected low evening sun shimmers across broken wave crests
    float reflLum = dot( planarRefl, vec3( 0.2126, 0.7152, 0.0722 ) );
    outgoingLight += planarRefl * smoothstep( 0.75, 2.4, reflLum ) * reflBlend * 0.14;
  }

  // Very light backlit subsurface scatter along the thin raised tops of flowing waves
  float crestMask = smoothstep( 0.06, 0.135, roughnessFactor ) * smoothstep( 0.14, 0.58, length( waterRippleXY ) );
  vec3 waveBackDir = normalize( -uSunDir + rippleNormalW * 0.36 );
  float waveSss = pow( clamp( dot( viewDirW, waveBackDir ), 0.0, 1.0 ), 4.0 );
  float crestGrazing = pow( 1.0 - NdotV, 1.6 );
  vec3 waveSssTint = mix( vec3( 0.22, 0.78, 0.66 ), vec3( 1.0, 0.76, 0.30 ), pow( waveSss, 1.4 ) );
  outgoingLight += waveSssTint * uSunColor * waveSss * crestMask * crestGrazing * 0.26;
}
#include <opaque_fragment>`,
      );
  };
  waterMat.customProgramCacheKey = () => 'river-dash-dual-water-normals-planar-sss-v4';

  const waterMesh = new THREE.Mesh(waterGeo, waterMat);
  waterMesh.position.set(0, waterY, (TERRAIN_Z_MAX + TERRAIN_Z_MIN) * 0.5);
  waterMesh.receiveShadow = true;
  group.add(waterMesh);
  disposables.push(waterGeo, waterMat);

  // Subtle translucent lighter center-current tint so planar reflections & dual normal maps shine right through
  const ribbonPos: number[] = [];
  const ribbonSegs = 120;
  for (let i = 0; i < ribbonSegs; i++) {
    const z0 = START_Z + 50 - (i / ribbonSegs) * (RACE_LENGTH + 180);
    const z1 = START_Z + 50 - ((i + 1) / ribbonSegs) * (RACE_LENGTH + 180);
    const cx0 = getRiverCenterX(z0);
    const cx1 = getRiverCenterX(z1);
    const hw0 = getRiverHalfWidth(z0) * 0.44;
    const hw1 = getRiverHalfWidth(z1) * 0.44;
    ribbonPos.push(
      cx0 - hw0, 0.008, z0,
      cx0 + hw0, 0.008, z0,
      cx1 + hw1, 0.008, z1,
      cx0 - hw0, 0.008, z0,
      cx1 + hw1, 0.008, z1,
      cx1 - hw1, 0.008, z1,
    );
  }
  const ribbonGeo = new THREE.BufferGeometry();
  ribbonGeo.setAttribute('position', new THREE.Float32BufferAttribute(ribbonPos, 3));
  ribbonGeo.computeVertexNormals();
  const ribbonMat = new THREE.MeshStandardMaterial({
    color: 0x52d4e8,
    roughness: 0.25,
    metalness: 0.1,
    transparent: true,
    opacity: 0.14,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const ribbonMesh = new THREE.Mesh(ribbonGeo, ribbonMat);
  ribbonMesh.receiveShadow = true;
  group.add(ribbonMesh);
  disposables.push(ribbonGeo, ribbonMat);

  // Animated flat white ripple boxes moving downstream
  const rippleCount = 110;
  const rippleGeo = new THREE.BoxGeometry(1, 0.04, 1);
  const rippleMat = new THREE.MeshBasicMaterial({
    color: 0xdff6fa,
    transparent: true,
    opacity: 0.58,
  });
  const ripplesMesh = new THREE.InstancedMesh(rippleGeo, rippleMat, rippleCount);
  ripplesMesh.frustumCulled = false;
  const ripples: AnimatedRipple[] = [];
  for (let i = 0; i < rippleCount; i++) {
    ripples.push({
      xOffsetRatio: (seededRandom(i * 3.1 + 1) * 2 - 1) * 0.78,
      z: START_Z + 40 - seededRandom(i * 7.3 + 2) * (RACE_LENGTH + 140),
      speed: 5.5 + seededRandom(i * 11.7) * 5.0,
      scaleX: 0.22 + seededRandom(i * 5.3) * 0.26,
      scaleZ: 1.6 + seededRandom(i * 2.9) * 2.8,
      phase: seededRandom(i * 13.1) * Math.PI * 2,
    });
  }
  group.add(ripplesMesh);
  disposables.push(rippleGeo, rippleMat);

  // 3. Organically Scattered Trees (noise-driven groves, irregular spacing, random size/turn/lean/tint)
  // Helper keeping trees and stones clear of course landmarks
  const isClearOfLandmarks = (x: number, z: number, pad = 0): boolean => {
    for (const bh of BOATHOUSES) {
      if (Math.hypot(x - bh.x, z - bh.z) < 9.5 + pad) return false;
    }
    for (const br of BRIDGES) {
      if (Math.abs(z - br.z) < 7.5 + pad && Math.abs(x - br.x) < br.halfWidth + 8 + pad) return false;
    }
    for (const gz of [START_Z, FINISH_Z]) {
      const gcx = getRiverCenterX(gz);
      const ghw = getRiverHalfWidth(gz);
      if (Math.abs(z - gz) < 5.5 + pad && Math.abs(Math.abs(x - gcx) - (ghw + 1.8)) < 5.2 + pad) {
        return false;
      }
    }
    return true;
  };

  interface TreePlacement {
    x: number;
    y: number;
    z: number;
    scaleX: number;
    scaleY: number;
    scaleZ: number;
    rotY: number;
    leanX: number;
    leanZ: number;
    tierTwist: number;
    variant: 'pine' | 'spire';
    palette: 'deep' | 'bright' | 'sage' | 'autumn' | 'russet';
  }

  const treeRng = createRng(90421);
  const pineTrees: TreePlacement[] = [];
  const spireTrees: TreePlacement[] = [];
  const placedTreeCoords: Array<[number, number, number]> = []; // [x, z, minRadius]

  const isTreeTooClose = (x: number, z: number, r: number): boolean => {
    for (let i = placedTreeCoords.length - 1; i >= Math.max(0, placedTreeCoords.length - 120); i--) {
      const pt = placedTreeCoords[i];
      const minD = pt[2] + r;
      const dx = x - pt[0];
      const dz = z - pt[1];
      if (dx * dx + dz * dz < minD * minD) return true;
    }
    return false;
  };

  // Scenic tall riverbank pines along the sun-side (west/-X) shore so alternating
  // sunbeams and soft contact-hardening tree shadows stretch right across the river & boats.
  for (let z = START_Z + 38; z > FINISH_Z - 40; z -= 13 + treeRng() * 11) {
    const cx = getRiverCenterX(z);
    const hw = getRiverHalfWidth(z);
    const dist = 3.6 + treeRng() * 6.2;
    const x = cx - (hw + dist);
    if (!isClearOfLandmarks(x, z, 0.8)) continue;
    const y = getTerrainHeight(x, z);
    if (y < 0.72 || y > 18) continue;

    const baseScale = 1.08 + treeRng() * 0.62;
    const minSpacing = 1.9 + baseScale * 1.9;
    if (isTreeTooClose(x, z, minSpacing)) continue;

    const widthJitter = 0.86 + treeRng() * 0.34;
    const heightJitter = 1.02 + treeRng() * 0.42;
    const variant: 'pine' | 'spire' = treeRng() < 0.44 ? 'spire' : 'pine';
    const pRoll = treeRng();
    const palette: TreePlacement['palette'] =
      pRoll < 0.38 ? 'deep' : pRoll < 0.66 ? 'bright' : pRoll < 0.84 ? 'sage' : pRoll < 0.94 ? 'autumn' : 'russet';

    const bankTree: TreePlacement = {
      x,
      y,
      z,
      scaleX: baseScale * widthJitter,
      scaleY: baseScale * heightJitter,
      scaleZ: baseScale * widthJitter * (0.92 + treeRng() * 0.16),
      rotY: treeRng() * Math.PI * 2,
      leanX: (treeRng() - 0.5) * 0.1,
      leanZ: (treeRng() - 0.5) * 0.1,
      tierTwist: (treeRng() - 0.5) * 1.3,
      variant,
      palette,
    };
    placedTreeCoords.push([x, z, minSpacing * 0.62]);
    if (variant === 'spire') spireTrees.push(bankTree);
    else pineTrees.push(bankTree);
  }

  const treeTargetAttempts = 2100;
  for (let a = 0; a < treeTargetAttempts && pineTrees.length + spireTrees.length < 810; a++) {
    const side = treeRng() < 0.5 ? -1 : 1;
    const z = START_Z + 82 - treeRng() * (RACE_LENGTH + 245);
    const cx = getRiverCenterX(z);
    const hw = getRiverHalfWidth(z);

    // Biased random distance from shoreline for rich riverbank framing + deep forested hills
    const distBias = Math.pow(treeRng(), 1.18);
    const dist = 5.4 + distBias * 86;
    const x = cx + side * (hw + dist);

    // Noise-modulated grove density creates natural sunny meadows and thick woods
    const groveNoise = fbm2D(x * 0.032, z * 0.032, 3, 2.0, 0.5, 613);
    if (groveNoise < -0.26 && treeRng() < 0.82) continue;

    if (!isClearOfLandmarks(x, z, 0.6)) continue;

    const y = getTerrainHeight(x, z);
    if (y < 0.95 || y > 31) continue;

    // Approximate slope via small offset check so trees skip sheer rock cliffs
    const sDx = Math.abs(getTerrainHeight(x + 1.4, z) - y);
    const sDz = Math.abs(getTerrainHeight(x, z + 1.4) - y);
    if (Math.hypot(sDx, sDz) > 1.75) continue;

    const baseScale = 0.62 + Math.pow(treeRng(), 1.15) * 1.08; // wide variety from saplings to towering firs
    const minSpacing = 1.65 + baseScale * 1.85;
    if (isTreeTooClose(x, z, minSpacing)) continue;

    const widthJitter = 0.82 + treeRng() * 0.42;
    const heightJitter = 0.78 + treeRng() * 0.56;
    const variant: 'pine' | 'spire' = treeRng() < 0.36 ? 'spire' : 'pine';

    const pRoll = treeRng();
    const palette: TreePlacement['palette'] =
      pRoll < 0.34 ? 'deep' : pRoll < 0.62 ? 'bright' : pRoll < 0.8 ? 'sage' : pRoll < 0.93 ? 'autumn' : 'russet';

    const placement: TreePlacement = {
      x,
      y,
      z,
      scaleX: baseScale * widthJitter,
      scaleY: baseScale * heightJitter,
      scaleZ: baseScale * (widthJitter * (0.9 + treeRng() * 0.2)),
      rotY: treeRng() * Math.PI * 2,
      leanX: (treeRng() - 0.5) * 0.14,
      leanZ: (treeRng() - 0.5) * 0.14,
      tierTwist: (treeRng() - 0.5) * 1.4,
      variant,
      palette,
    };

    placedTreeCoords.push([x, z, minSpacing * 0.62]);
    if (variant === 'spire') spireTrees.push(placement);
    else pineTrees.push(placement);
  }

  // Tree bark: very high dry furrowed roughness (0.84 – 0.97 via map) + gentle root AO
  const trunkMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 1.0,
    roughnessMap: normalMaps.barkRoughness,
    normalMap: normalMaps.barkNormal,
    normalScale: new THREE.Vector2(1.45, 1.45),
    flatShading: true,
  });
  // Leaves/needles: high matte dappled roughness + cheap backlit warm yellow-orange subsurface glow
  const foliageMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 1.0,
    roughnessMap: normalMaps.foliageRoughness,
    metalness: 0.0,
    flatShading: true,
  });
  foliageMat.onBeforeCompile = (shader) => {
    shader.uniforms.uSunDir = sunUniforms.uSunDir;
    shader.uniforms.uSunColor = sunUniforms.uSunColor;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vFoliageWorldPos;
varying float vFoliageTip;`,
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
vec4 folWorldP = vec4( transformed, 1.0 );
#ifdef USE_INSTANCING
  folWorldP = instanceMatrix * folWorldP;
#endif
folWorldP = modelMatrix * folWorldP;
vFoliageWorldPos = folWorldP.xyz;
#ifdef USE_COLOR
  vFoliageTip = clamp( ( color.r - 0.76 ) / 0.24, 0.0, 1.0 );
#else
  vFoliageTip = 0.65;
#endif`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vFoliageWorldPos;
varying float vFoliageTip;
uniform vec3 uSunDir;
uniform vec3 uSunColor;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `{
  vec3 toSunDir = normalize( uSunDir );
  vec3 camToLeaf = normalize( vFoliageWorldPos - cameraPosition );
  // Strongest when foliage sits directly between the camera and the low evening sun
  float backDot = clamp( dot( camToLeaf, toSunDir ), 0.0, 1.0 );
  float scatter = pow( backDot, 2.8 ) * 0.62 + pow( backDot, 7.0 ) * 0.58;
  float tipMask = 0.42 + 0.58 * vFoliageTip;
  // Warm orange-amber halo shifting toward glowing yellow right toward the sun
  vec3 sssTint = mix( vec3( 1.0, 0.42, 0.08 ), vec3( 1.0, 0.86, 0.26 ), pow( backDot, 2.0 ) );
  // Blend with foliage albedo so autumn/green needles both glow warmly without looking neon
  vec3 leafBase = mix( vec3( 0.55, 0.62, 0.35 ), diffuseColor.rgb * 1.45, 0.45 );
  outgoingLight += sssTint * leafBase * uSunColor * scatter * tipMask * 0.92;
}
#include <opaque_fragment>`,
      );
  };
  foliageMat.customProgramCacheKey = () => 'river-dash-foliage-sss-v1';

  const dummy = new THREE.Object3D();
  const cTrunk = new THREE.Color();
  const cBot = new THREE.Color();
  const cMid = new THREE.Color();
  const cTop = new THREE.Color();

  const applyTreePalette = (p: TreePlacement, rngVal: number) => {
    const lShift = (rngVal - 0.5) * 0.11;
    const hShift = (rngVal - 0.5) * 0.03;
    cTrunk.setHex(p.palette === 'russet' ? 0x5c3e2b : 0x6f4e37).offsetHSL(0, 0, (rngVal - 0.5) * 0.08);

    if (p.palette === 'autumn') {
      cBot.setHex(0xc46b28).offsetHSL(hShift, 0, lShift);
      cMid.setHex(0xd99030).offsetHSL(hShift, 0, lShift);
      cTop.setHex(0xe8b746).offsetHSL(hShift, 0, lShift);
    } else if (p.palette === 'russet') {
      cBot.setHex(0xa34329).offsetHSL(hShift, 0, lShift);
      cMid.setHex(0xc45e31).offsetHSL(hShift, 0, lShift);
      cTop.setHex(0xde823c).offsetHSL(hShift, 0, lShift);
    } else if (p.palette === 'sage') {
      cBot.setHex(0x3a6953).offsetHSL(hShift, 0, lShift);
      cMid.setHex(0x4c8064).offsetHSL(hShift, 0, lShift);
      cTop.setHex(0x639978).offsetHSL(hShift, 0, lShift);
    } else if (p.palette === 'bright') {
      cBot.setHex(0x35753d).offsetHSL(hShift, 0, lShift);
      cMid.setHex(0x478f4b).offsetHSL(hShift, 0, lShift);
      cTop.setHex(0x5fa858).offsetHSL(hShift, 0, lShift);
    } else {
      cBot.setHex(0x285c3a).offsetHSL(hShift, 0, lShift);
      cMid.setHex(0x347347).offsetHSL(hShift, 0, lShift);
      cTop.setHex(0x468a52).offsetHSL(hShift, 0, lShift);
    }
  };

  // Helper: tapered, root-flared organic trunk with subtle natural curve bend
  const buildTaperedTrunkGeo = (
    baseR: number,
    topR: number,
    height: number,
    yBase: number,
    bendX: number,
    bendZ: number,
  ): THREE.BufferGeometry => {
    const segs = 7;
    const rings = 4;
    const pos: number[] = [];
    const col: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];

    for (let r = 0; r <= rings; r++) {
      const t = r / rings;
      const y = yBase + t * height;
      // Root buttress flare near ground tapering gracefully up into the crown
      const flare = Math.pow(1 - t, 3.0) * 0.42;
      const rad = baseR * (1 - t) + topR * t + baseR * flare;
      const ox = Math.sin(t * Math.PI * 0.85) * bendX;
      const oz = Math.sin(t * Math.PI * 0.85) * bendZ;
      // Gentle root AO shading near the soil transitioning brighter inside the crown
      const shade = 0.68 + 0.30 * Math.pow(t, 0.8);
      for (let s = 0; s <= segs; s++) {
        const a = (s / segs) * Math.PI * 2;
        const lobe = r === 0 ? 1 + 0.14 * Math.sin(a * 4) : 1;
        pos.push(ox + Math.cos(a) * rad * lobe, y, oz - Math.sin(a) * rad * lobe);
        col.push(shade - (1 - t) * 0.03, shade - (1 - t) * 0.015, shade);
        uv.push((s / segs) * 2.0, t * 2.2);
      }
    }

    const stride = segs + 1;
    for (let r = 0; r < rings; r++) {
      for (let s = 0; s < segs; s++) {
        const a = r * stride + s;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        idx.push(a, b, c, b, d, c);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    return geo;
  };

  interface BoughTierSpec {
    yTop: number;
    yRim: number;
    radius: number;
    lobes: number;
    scallopDepth: number;
    droop: number;
    twist: number;
    shadeBase: number;
    shadeTip: number;
  }

  // Helper: merges stacked drooping, scalloped evergreen bough whorls into one BufferGeometry
  // preserving per-vertex AO/tip brightness so `foliageMat` backlit SSS glows along outer tips.
  const buildEvergreenFoliageGeo = (tiers: BoughTierSpec[], seed: number): THREE.BufferGeometry => {
    const pos: number[] = [];
    const col: number[] = [];
    const uv: number[] = [];
    const rng = createRng(seed);

    const pushVert = (
      x: number,
      y: number,
      z: number,
      shade: number,
      coolTint: number,
      u: number,
      v: number,
    ) => {
      pos.push(x, y, z);
      col.push(
        Math.min(1, Math.max(0, shade - coolTint * 0.65)),
        Math.min(1, Math.max(0, shade - coolTint * 0.25)),
        Math.min(1, Math.max(0, shade + coolTint * 0.2)),
      );
      uv.push(u, v);
    };

    for (let ti = 0; ti < tiers.length; ti++) {
      const tr = tiers[ti];
      const segs = tr.lobes * 2;
      const apexX = (rng() - 0.5) * 0.08 * tr.radius;
      const apexZ = (rng() - 0.5) * 0.08 * tr.radius;
      const innerY = tr.yRim + (tr.yTop - tr.yRim) * 0.14;

      const ringPts: Array<{ x: number; y: number; z: number; tipFactor: number; u: number }> = [];
      for (let s = 0; s < segs; s++) {
        const a = (s / segs) * Math.PI * 2 + tr.twist;
        const isLobeTip = s % 2 === 0;
        const jitterR = 0.88 + rng() * 0.24;
        const rFactor = (isLobeTip ? 1.0 : 1.0 - tr.scallopDepth) * jitterR;
        const r = tr.radius * rFactor;
        // Branch tips droop downward naturally; recessed bays tuck slightly higher
        const y = tr.yRim - (isLobeTip ? tr.droop * (0.85 + rng() * 0.35) : -tr.droop * 0.18);
        ringPts.push({
          x: Math.cos(a) * r,
          y,
          z: -Math.sin(a) * r,
          tipFactor: isLobeTip ? 1.0 : 0.35,
          u: (s / segs) * 2.5,
        });
      }

      // Upper sloped bough skirts (mid-shoulder ring creates authentic sweeping conifer sag)
      for (let s = 0; s < segs; s++) {
        const p1 = ringPts[s];
        const p2 = ringPts[(s + 1) % segs];
        const midX1 = apexX + (p1.x - apexX) * 0.52;
        const midZ1 = apexZ + (p1.z - apexZ) * 0.52;
        const midY1 = tr.yTop + (p1.y - tr.yTop) * 0.44 + tr.droop * 0.22;
        const midX2 = apexX + (p2.x - apexX) * 0.52;
        const midZ2 = apexZ + (p2.z - apexZ) * 0.52;
        const midY2 = tr.yTop + (p2.y - tr.yTop) * 0.44 + tr.droop * 0.22;

        const topShade = Math.min(1, tr.shadeTip + 0.04);
        const midShade1 = tr.shadeBase + (tr.shadeTip - tr.shadeBase) * (0.55 + p1.tipFactor * 0.18);
        const midShade2 = tr.shadeBase + (tr.shadeTip - tr.shadeBase) * (0.55 + p2.tipFactor * 0.18);
        const rimShade1 = tr.shadeBase + (tr.shadeTip - tr.shadeBase) * (0.35 + p1.tipFactor * 0.55);
        const rimShade2 = tr.shadeBase + (tr.shadeTip - tr.shadeBase) * (0.35 + p2.tipFactor * 0.55);

        // Upper cone facet (apex -> mid1 -> mid2)
        pushVert(apexX, tr.yTop, apexZ, topShade, 0.0, 0.5, 1.0);
        pushVert(midX1, midY1, midZ1, midShade1, 0.015, p1.u, 0.52);
        pushVert(midX2, midY2, midZ2, midShade2, 0.015, p2.u, 0.52);

        // Swept lower drooping bough fringe (mid1 -> p1 -> p2, mid1 -> p2 -> mid2)
        pushVert(midX1, midY1, midZ1, midShade1, 0.015, p1.u, 0.52);
        pushVert(p1.x, p1.y, p1.z, rimShade1, 0.025 * (1 - p1.tipFactor), p1.u, 0.0);
        pushVert(p2.x, p2.y, p2.z, rimShade2, 0.025 * (1 - p2.tipFactor), p2.u, 0.0);

        pushVert(midX1, midY1, midZ1, midShade1, 0.015, p1.u, 0.52);
        pushVert(p2.x, p2.y, p2.z, rimShade2, 0.025 * (1 - p2.tipFactor), p2.u, 0.0);
        pushVert(midX2, midY2, midZ2, midShade2, 0.015, p2.u, 0.52);

        // Shaded underside closing smoothly back into the trunk so trees read solid from low angles
        const underShade = Math.max(0.56, tr.shadeBase - 0.14);
        pushVert(0, innerY, 0, underShade, 0.045, 0.5, 0.25);
        pushVert(p2.x, p2.y, p2.z, rimShade2 - 0.08, 0.03, p2.u, 0.0);
        pushVert(p1.x, p1.y, p1.z, rimShade1 - 0.08, 0.03, p1.u, 0.0);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.computeVertexNormals();
    return geo;
  };

  // Family A: Broad Alpine Pine / Fir (flared curved trunk + 5 layered scalloped drooping whorls)
  const pineTrunkGeo = buildTaperedTrunkGeo(0.42, 0.14, 6.2, -0.25, 0.16, -0.09);
  const pineFoliageGeo = buildEvergreenFoliageGeo(
    [
      { yTop: 4.55, yRim: 1.95, radius: 2.75, lobes: 7, scallopDepth: 0.28, droop: 0.42, twist: 0.0, shadeBase: 0.72, shadeTip: 0.90 },
      { yTop: 5.85, yRim: 3.15, radius: 2.38, lobes: 7, scallopDepth: 0.27, droop: 0.36, twist: 0.46, shadeBase: 0.77, shadeTip: 0.93 },
      { yTop: 7.05, yRim: 4.35, radius: 1.95, lobes: 6, scallopDepth: 0.26, droop: 0.30, twist: 0.95, shadeBase: 0.81, shadeTip: 0.96 },
      { yTop: 8.15, yRim: 5.55, radius: 1.48, lobes: 6, scallopDepth: 0.25, droop: 0.24, twist: 0.28, shadeBase: 0.85, shadeTip: 0.98 },
      { yTop: 9.25, yRim: 6.75, radius: 0.92, lobes: 5, scallopDepth: 0.24, droop: 0.18, twist: 0.72, shadeBase: 0.89, shadeTip: 1.0 },
    ],
    4409,
  );

  const pCount = pineTrees.length;
  const pineTrunks = new THREE.InstancedMesh(pineTrunkGeo, trunkMat, pCount);
  const pineFoliage = new THREE.InstancedMesh(pineFoliageGeo, foliageMat, pCount);
  pineTrunks.castShadow = true;
  pineTrunks.receiveShadow = true;
  pineFoliage.castShadow = true;
  pineFoliage.receiveShadow = true;

  for (let i = 0; i < pCount; i++) {
    const p = pineTrees[i];
    // Sink base deeper on steep hillsides so flared roots sit grounded with zero floating
    dummy.position.set(p.x, p.y - 0.65, p.z);
    dummy.rotation.set(p.leanX, p.rotY, p.leanZ);
    dummy.scale.set(p.scaleX, p.scaleY, p.scaleZ);
    dummy.updateMatrix();
    pineTrunks.setMatrixAt(i, dummy.matrix);
    pineFoliage.setMatrixAt(i, dummy.matrix);

    applyTreePalette(p, treeRng());
    pineTrunks.setColorAt(i, cTrunk);
    pineFoliage.setColorAt(i, cMid);
  }
  [pineTrunks, pineFoliage].forEach((m) => {
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
    m.computeBoundingSphere();
  });
  group.add(pineTrunks, pineFoliage);
  disposables.push(pineTrunkGeo, pineFoliageGeo);

  // Family B: Tall Slender Alpine Spruce (tapered trunk + 6 tight tiered drooping branch whorls)
  const spireTrunkGeo = buildTaperedTrunkGeo(0.32, 0.09, 7.6, -0.25, -0.11, 0.14);
  const spireFoliageGeo = buildEvergreenFoliageGeo(
    [
      { yTop: 4.5, yRim: 1.9, radius: 1.95, lobes: 6, scallopDepth: 0.31, droop: 0.52, twist: 0.1, shadeBase: 0.72, shadeTip: 0.90 },
      { yTop: 5.75, yRim: 3.15, radius: 1.72, lobes: 6, scallopDepth: 0.30, droop: 0.46, twist: 0.58, shadeBase: 0.76, shadeTip: 0.92 },
      { yTop: 6.95, yRim: 4.45, radius: 1.46, lobes: 6, scallopDepth: 0.29, droop: 0.38, twist: 1.05, shadeBase: 0.80, shadeTip: 0.95 },
      { yTop: 8.1, yRim: 5.7, radius: 1.18, lobes: 5, scallopDepth: 0.28, droop: 0.31, twist: 0.34, shadeBase: 0.84, shadeTip: 0.97 },
      { yTop: 9.2, yRim: 6.95, radius: 0.88, lobes: 5, scallopDepth: 0.26, droop: 0.24, twist: 0.88, shadeBase: 0.87, shadeTip: 0.99 },
      { yTop: 10.35, yRim: 8.15, radius: 0.56, lobes: 5, scallopDepth: 0.22, droop: 0.16, twist: 0.22, shadeBase: 0.91, shadeTip: 1.0 },
    ],
    8123,
  );

  const sCount = spireTrees.length;
  const spireTrunks = new THREE.InstancedMesh(spireTrunkGeo, trunkMat, sCount);
  const spireFoliage = new THREE.InstancedMesh(spireFoliageGeo, foliageMat, sCount);
  spireTrunks.castShadow = true;
  spireTrunks.receiveShadow = true;
  spireFoliage.castShadow = true;
  spireFoliage.receiveShadow = true;

  for (let i = 0; i < sCount; i++) {
    const p = spireTrees[i];
    dummy.position.set(p.x, p.y - 0.65, p.z);
    dummy.rotation.set(p.leanX, p.rotY, p.leanZ);
    dummy.scale.set(p.scaleX, p.scaleY, p.scaleZ);
    dummy.updateMatrix();
    spireTrunks.setMatrixAt(i, dummy.matrix);
    spireFoliage.setMatrixAt(i, dummy.matrix);

    applyTreePalette(p, treeRng());
    spireTrunks.setColorAt(i, cTrunk);
    spireFoliage.setColorAt(i, cMid);
  }
  [spireTrunks, spireFoliage].forEach((m) => {
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
    m.computeBoundingSphere();
  });
  group.add(spireTrunks, spireFoliage);
  disposables.push(spireTrunkGeo, spireFoliageGeo, trunkMat, foliageMat);

  // Helper aligning soft AO contact discs smoothly to the local hillside normal
  const aoDiscGeo = new THREE.PlaneGeometry(1, 1);
  aoDiscGeo.rotateX(-Math.PI * 0.5);
  const _aoUp = new THREE.Vector3(0, 1, 0);
  const _aoNormal = new THREE.Vector3();
  const alignAoToSlope = (x: number, z: number, yCenter: number) => {
    const hL = getTerrainHeight(x - 1.1, z);
    const hR = getTerrainHeight(x + 1.1, z);
    const hB = getTerrainHeight(x, z - 1.1);
    const hF = getTerrainHeight(x, z + 1.1);
    _aoNormal.set(hL - hR, 2.2, hB - hF).normalize();
    dummy.quaternion.setFromUnitVectors(_aoUp, _aoNormal);
    dummy.position.set(x + _aoNormal.x * 0.08, Math.max(yCenter, 0.02) + _aoNormal.y * 0.09, z + _aoNormal.z * 0.08);
  };

  // Soft mossy contact AO pads under every pine and spire tree
  const treeAoMat = new THREE.MeshBasicMaterial({
    color: 0x1b3824,
    map: normalMaps.contactAo,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const totalTrees = pCount + sCount;
  const treeAoMesh = new THREE.InstancedMesh(aoDiscGeo, treeAoMat, totalTrees);
  let tAoIdx = 0;
  for (let i = 0; i < pCount; i++) {
    const p = pineTrees[i];
    alignAoToSlope(p.x, p.z, p.y);
    const rx = p.scaleX * 6.4;
    const rz = p.scaleZ * 6.4;
    dummy.scale.set(rx, 1, rz);
    dummy.updateMatrix();
    treeAoMesh.setMatrixAt(tAoIdx++, dummy.matrix);
  }
  for (let i = 0; i < sCount; i++) {
    const p = spireTrees[i];
    alignAoToSlope(p.x, p.z, p.y);
    const rx = p.scaleX * 4.55;
    const rz = p.scaleZ * 4.55;
    dummy.scale.set(rx, 1, rz);
    dummy.updateMatrix();
    treeAoMesh.setMatrixAt(tAoIdx++, dummy.matrix);
  }
  treeAoMesh.instanceMatrix.needsUpdate = true;
  treeAoMesh.computeBoundingSphere();
  group.add(treeAoMesh);
  disposables.push(aoDiscGeo, treeAoMat);

  // 3b. Scattered Stones & Boulders along riverbanks, rocky ledges, and hill slopes
  //     (mixed angular granite blocks + sharp 5-sided cone crags, random size/turn/spacing)
  const stoneRng = createRng(54107);
  const blockStoneGeo = new THREE.BoxGeometry(1, 0.78, 1);
  applyVerticalVertexAo(blockStoneGeo, 0.76, 1.0, 0.85);
  const cragStoneGeo = new THREE.ConeGeometry(0.85, 1.35, 5);
  applyVerticalVertexAo(cragStoneGeo, 0.75, 1.0, 0.82);
  // Wet shoreline stones (medium roughness: 0.36 – 0.56 via map) + gentle ground/crevice AO
  const wetStoneMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 1.0,
    roughnessMap: normalMaps.wetStoneRoughness,
    metalness: 0.04,
    envMapIntensity: 1.05,
    normalMap: normalMaps.rockNormal,
    normalScale: new THREE.Vector2(1.35, 1.35),
    flatShading: true,
  });
  // Dry hillside boulders (high matte roughness: 0.82 – 0.96 via map) + gentle ground/crevice AO
  const dryStoneMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 1.0,
    roughnessMap: normalMaps.dryStoneRoughness,
    metalness: 0.0,
    normalMap: normalMaps.rockNormal,
    normalScale: new THREE.Vector2(1.35, 1.35),
    flatShading: true,
  });

  interface StonePlacement {
    x: number;
    y: number;
    z: number;
    sx: number;
    sy: number;
    sz: number;
    rx: number;
    ry: number;
    rz: number;
    colorHex: number;
    tint: number;
  }

  const wetBlockStones: StonePlacement[] = [];
  const wetCragStones: StonePlacement[] = [];
  const dryBlockStones: StonePlacement[] = [];
  const dryCragStones: StonePlacement[] = [];
  const stonePalette = [0x78848c, 0x8f9799, 0xa2a096, 0x6c7780, 0x9c927d, 0x848f85];

  const stoneAttempts = 1250;
  for (
    let a = 0;
    a < stoneAttempts &&
    wetBlockStones.length + wetCragStones.length + dryBlockStones.length + dryCragStones.length < 430;
    a++
  ) {
    const side = stoneRng() < 0.5 ? -1 : 1;
    const z = START_Z + 72 - stoneRng() * (RACE_LENGTH + 220);
    const cx = getRiverCenterX(z);
    const hw = getRiverHalfWidth(z);

    // Heavily favor the water's edge & gravel shoreline, with scatter up the hills
    const zoneRoll = stoneRng();
    const dist =
      zoneRoll < 0.58
        ? -0.8 + stoneRng() * 7.8 // shoreline pebbles & river-edge boulders
        : zoneRoll < 0.85
          ? 7.0 + stoneRng() * 26 // lower meadow boulders & outcrops
          : 30 + stoneRng() * 52; // high rocky slope scree

    const x = cx + side * (hw + dist);
    if (!isClearOfLandmarks(x, z, 0.2)) continue;

    // Small-scale noise clusters stones naturally into gravel bars and scree patches
    const cluster = valueNoise2D(x * 0.09, z * 0.09, 881);
    if (cluster < -0.25 && stoneRng() < 0.72) continue;

    const y = getTerrainHeight(x, z);
    if (y < -0.75 || y > 34) continue;

    const isWet = y < 1.35;
    const sizeBase =
      zoneRoll < 0.58
        ? 0.42 + Math.pow(stoneRng(), 1.65) * 2.15 // wide range: pebbles -> shoreline boulders
        : 0.72 + Math.pow(stoneRng(), 1.4) * 2.85; // hillside rocks & outcrops

    const sp: StonePlacement = {
      x,
      y,
      z,
      sx: sizeBase * (0.75 + stoneRng() * 0.72),
      sy: sizeBase * (0.52 + stoneRng() * 0.85),
      sz: sizeBase * (0.72 + stoneRng() * 0.74),
      rx: (stoneRng() - 0.5) * 0.65,
      ry: stoneRng() * Math.PI * 2,
      rz: (stoneRng() - 0.5) * 0.65,
      colorHex: stonePalette[Math.floor(stoneRng() * stonePalette.length)],
      // Wet shoreline stone reads subtly darker than dry sunlit granite
      tint: (stoneRng() - 0.5) * 0.1 + (isWet ? -0.09 : 0),
    };

    const isBlock = stoneRng() < 0.55;
    if (isWet) {
      if (isBlock) wetBlockStones.push(sp);
      else wetCragStones.push(sp);
    } else {
      if (isBlock) dryBlockStones.push(sp);
      else dryCragStones.push(sp);
    }
  }

  const buildStoneInstanced = (
    geo: THREE.BufferGeometry,
    mat: THREE.MeshStandardMaterial,
    list: StonePlacement[],
  ) => {
    if (list.length === 0) return;
    const mesh = new THREE.InstancedMesh(geo, mat, list.length);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const cTmp = new THREE.Color();
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      // Embed bottom partially into the ground so rocks sit solidly on slopes & shorelines
      dummy.position.set(s.x, s.y - s.sy * 0.16, s.z);
      dummy.rotation.set(s.rx, s.ry, s.rz);
      dummy.scale.set(s.sx, s.sy, s.sz);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      cTmp.setHex(s.colorHex).offsetHSL(0, 0, s.tint);
      mesh.setColorAt(i, cTmp);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
    group.add(mesh);
  };

  buildStoneInstanced(blockStoneGeo, wetStoneMat, wetBlockStones);
  buildStoneInstanced(cragStoneGeo, wetStoneMat, wetCragStones);
  buildStoneInstanced(blockStoneGeo, dryStoneMat, dryBlockStones);
  buildStoneInstanced(cragStoneGeo, dryStoneMat, dryCragStones);
  disposables.push(blockStoneGeo, cragStoneGeo, wetStoneMat, dryStoneMat);

  // Soft ambient occlusion between & under stones (widens slightly when rocks sit close together)
  const allStones = [...wetBlockStones, ...wetCragStones, ...dryBlockStones, ...dryCragStones];
  const buildStoneAo = (stones: StonePlacement[], tintHex: number, baseOpacity: number) => {
    if (stones.length === 0) return;
    const mat = new THREE.MeshBasicMaterial({
      color: tintHex,
      map: normalMaps.contactAo,
      transparent: true,
      opacity: baseOpacity,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const aoMesh = new THREE.InstancedMesh(aoDiscGeo, mat, stones.length);
    for (let i = 0; i < stones.length; i++) {
      const s = stones[i];
      const baseR = Math.max(s.sx, s.sz);
      // Detect neighboring stones to gently deepen/spread contact AO inside stone clusters
      let crowdBoost = 0;
      for (let j = 0; j < allStones.length; j++) {
        const other = allStones[j];
        if (other === s) continue;
        const dx = other.x - s.x;
        const dz = other.z - s.z;
        const distSq = dx * dx + dz * dz;
        const reach = baseR + Math.max(other.sx, other.sz) + 1.65;
        if (distSq < reach * reach) {
          crowdBoost += (1 - Math.sqrt(distSq) / reach) * 0.22;
          if (crowdBoost >= 0.42) break;
        }
      }
      alignAoToSlope(s.x, s.z, s.y);
      const spread = 2.05 + crowdBoost;
      dummy.scale.set(s.sx * spread, 1, s.sz * spread);
      dummy.updateMatrix();
      aoMesh.setMatrixAt(i, dummy.matrix);
    }
    aoMesh.instanceMatrix.needsUpdate = true;
    aoMesh.computeBoundingSphere();
    group.add(aoMesh);
    disposables.push(mat);
  };
  buildStoneAo([...wetBlockStones, ...wetCragStones], 0x113644, 0.33);
  buildStoneAo([...dryBlockStones, ...dryCragStones], 0x2a363d, 0.26);

  // 4. Distant Sculpted Alpine Mountain Massifs (multi-ridge eroded peaks + natural snowline)
  const buildAlpinePeakGeo = (seed: number): THREE.BufferGeometry => {
    const radialSegs = 28;
    const ringSegs = 12;
    const rng = createRng(seed);
    const numRidges = 3 + Math.floor(rng() * 2);
    const ridgePhase = rng() * Math.PI * 2;
    const offX = (rng() - 0.5) * 0.24;
    const offZ = (rng() - 0.5) * 0.22;
    const shoulderAng = rng() * Math.PI * 2;
    const shoulderDist = 0.34 + rng() * 0.14;
    const shoulderH = 0.42 + rng() * 0.20;
    const stretchX = 1.0 + rng() * 0.42;
    const stretchZ = 0.85 + rng() * 0.32;

    const ringVerts: Array<[number, number, number]> = [];
    const evalMountain = (ang: number, t: number): [number, number, number] => {
      // Ridged arêtes radiating asymmetrically down from the jagged summit
      const warpedAng = ang + fbm2D(Math.cos(ang) * 1.4, Math.sin(ang) * 1.4, 2, 2.0, 0.5, seed + 17) * 0.42;
      const ridgeWave = Math.pow(Math.abs(Math.cos((warpedAng + ridgePhase) * numRidges * 0.5)), 1.55);
      const radiusFactor = 1.0 + (ridgeWave - 0.35) * 0.42 * t;
      const rx = Math.cos(ang) * t * radiusFactor * stretchX;
      const rz = -Math.sin(ang) * t * radiusFactor * stretchZ;

      // Concave eroded mountain slope transitioning into broader talus apron near the base
      const mainSlope = Math.pow(Math.max(0, 1 - t), 1.38);
      const crag = ridged2D(rx * 2.15 + 3.1, rz * 2.15 - 2.4, 3, 2.1, 0.52, seed + 53) * 0.24 * Math.sin(t * Math.PI);
      const fine = fbm2D(rx * 4.2 - 1.7, rz * 4.2 + 5.2, 2, 2.0, 0.5, seed + 91) * 0.08 * t;

      // Secondary rocky shoulder / sub-peak spur on one flank for authentic alpine silhouettes
      const sx = Math.cos(shoulderAng) * shoulderDist * stretchX;
      const sz = -Math.sin(shoulderAng) * shoulderDist * stretchZ;
      const dShoulder = Math.hypot((rx - sx) / 0.44, (rz - sz) / 0.44);
      const shoulder = Math.max(0, 1 - dShoulder * dShoulder) * shoulderH * (1 - Math.pow(t, 4.0));

      let y = Math.max(mainSlope * (0.86 + ridgeWave * 0.24), shoulder) + crag + fine;
      if (t >= 0.999) y = -0.05;
      return [rx + offX * (1 - t), y, rz + offZ * (1 - t)];
    };

    const indexedPos: number[] = [];
    const indexedUv: number[] = [];
    const indices: number[] = [];

    const apex = evalMountain(0, 0);
    ringVerts.push(apex);
    indexedPos.push(apex[0], apex[1], apex[2]);
    indexedUv.push(0.5, 0.5);

    for (let ri = 1; ri <= ringSegs; ri++) {
      const t = Math.pow(ri / ringSegs, 1.05);
      for (let si = 0; si < radialSegs; si++) {
        const ang = (si / radialSegs) * Math.PI * 2;
        const p = evalMountain(ang, t);
        indexedPos.push(p[0], p[1], p[2]);
        indexedUv.push(0.5 + p[0] * 1.4, 0.5 + p[2] * 1.4);
      }
    }

    // Summit fan
    for (let si = 0; si < radialSegs; si++) {
      const next = (si + 1) % radialSegs;
      indices.push(0, 1 + si, 1 + next);
    }
    // Lower skirt rings
    for (let ri = 1; ri < ringSegs; ri++) {
      const curBase = 1 + (ri - 1) * radialSegs;
      const nextBase = 1 + ri * radialSegs;
      for (let si = 0; si < radialSegs; si++) {
        const sn = (si + 1) % radialSegs;
        indices.push(curBase + si, nextBase + si, nextBase + sn);
        indices.push(curBase + si, nextBase + sn, curBase + sn);
      }
    }

    const baseGeo = new THREE.BufferGeometry();
    baseGeo.setAttribute('position', new THREE.Float32BufferAttribute(indexedPos, 3));
    baseGeo.setAttribute('uv', new THREE.Float32BufferAttribute(indexedUv, 2));
    baseGeo.setIndex(indices);
    const geo = baseGeo.toNonIndexed();
    baseGeo.dispose();
    geo.computeVertexNormals();

    // Slope- & elevation-aware vertex coloring: snow hugs upper ridges and gentler bowls,
    // while dark steep granite arêtes and shadowed gullies break organically through!
    const posAttr = geo.getAttribute('position');
    const nrmAttr = geo.getAttribute('normal');
    const colors = new Float32Array(posAttr.count * 3);
    const cRockLow = new THREE.Color(0x4b5c69);
    const cRockMid = new THREE.Color(0x637887);
    const cRockHigh = new THREE.Color(0x7c8f9e);
    const cCliff = new THREE.Color(0x455362);
    const cSnow = new THREE.Color(0xf0f4f8);
    const cWork = new THREE.Color();

    for (let t = 0; t < posAttr.count; t += 3) {
      const cx = (posAttr.getX(t) + posAttr.getX(t + 1) + posAttr.getX(t + 2)) / 3;
      const cy = (posAttr.getY(t) + posAttr.getY(t + 1) + posAttr.getY(t + 2)) / 3;
      const cz = (posAttr.getZ(t) + posAttr.getZ(t + 1) + posAttr.getZ(t + 2)) / 3;
      const ny = (nrmAttr.getY(t) + nrmAttr.getY(t + 1) + nrmAttr.getY(t + 2)) / 3;

      const patchNoise = fbm2D(cx * 3.2 + 4.5, cz * 3.2 - 1.9, 2, 2.0, 0.5, seed + 131);
      const steepness = 1 - Math.max(0, Math.min(1, ny));
      const snowScore = cy + patchNoise * 0.14 - steepness * 0.52;

      if (snowScore > 0.52) {
        const snowMix = Math.min(1, (snowScore - 0.52) / 0.14);
        cWork.copy(cRockHigh).lerp(cSnow, snowMix);
      } else if (steepness > 0.34) {
        cWork.copy(cCliff).lerp(cRockMid, Math.max(0, (0.58 - steepness) * 2.0));
      } else if (cy < 0.28) {
        cWork.copy(cRockLow).lerp(cRockMid, Math.max(0, cy / 0.28));
      } else {
        cWork.copy(cRockMid).lerp(cRockHigh, Math.min(1, (cy - 0.28) / 0.42));
      }

      // Gentle height-based valley AO keeps bases grounded into the horizon mist
      const ao = 0.80 + 0.20 * Math.min(1, Math.max(0, cy / 0.45));
      cWork.multiplyScalar(ao);

      for (let k = 0; k < 3; k++) {
        colors[(t + k) * 3] = cWork.r;
        colors[(t + k) * 3 + 1] = cWork.g;
        colors[(t + k) * 3 + 2] = cWork.b;
      }
    }

    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    return geo;
  };

  const peakMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 1.0,
    roughnessMap: normalMaps.dryStoneRoughness,
    normalMap: normalMaps.rockNormal,
    normalScale: new THREE.Vector2(1.05, 1.05),
    flatShading: true,
  });

  // Four distinct sculpted alpine peak archetypes reused across the 18-peak range
  const peakGeos = [
    buildAlpinePeakGeo(1103),
    buildAlpinePeakGeo(2749),
    buildAlpinePeakGeo(4817),
    buildAlpinePeakGeo(6521),
  ];
  disposables.push(peakMat, ...peakGeos);

  for (let i = 0; i < 18; i++) {
    const z = FINISH_Z - 90 - seededRandom(i * 19.3) * 165;
    const x = (i - 8.5) * 44 + (seededRandom(i * 5.7) - 0.5) * 24;
    const h = 50 + seededRandom(i * 7.1) * 62;
    const r = 36 + seededRandom(i * 3.3) * 32;
    const peak = new THREE.Mesh(peakGeos[i % peakGeos.length], peakMat);
    peak.position.set(x, -4, z);
    peak.scale.set(r, h, r);
    peak.rotation.y = seededRandom(i * 2.9) * Math.PI * 2;
    group.add(peak);
  }

  // 5. Start & Finish Gantry Arches
  const gantryPennants: THREE.Mesh[] = [];
  const buildGantry = (z: number, isFinish: boolean) => {
    const cx = getRiverCenterX(z);
    const hw = getRiverHalfWidth(z);
    const span = hw * 2 + 4;
    const arch = new THREE.Group();
    arch.position.set(cx, 0, z);
    arch.rotation.y = getRiverHeadingYaw(z);

    const woodMat = new THREE.MeshStandardMaterial({
      color: 0x6f4f37,
      roughness: 1.0,
      roughnessMap: normalMaps.weatheredWoodRoughness,
      normalMap: normalMaps.woodNormal,
      normalScale: new THREE.Vector2(1.05, 1.05),
      flatShading: true,
    });
    const stoneMat = new THREE.MeshStandardMaterial({
      color: 0x9aa09f,
      roughness: 1.0,
      roughnessMap: normalMaps.dryStoneRoughness,
      normalMap: normalMaps.rockNormal,
      normalScale: new THREE.Vector2(1.15, 1.15),
      flatShading: true,
    });
    const whiteMat = new THREE.MeshStandardMaterial({ color: 0xf7f2e7, roughness: 0.65, flatShading: true });
    const accentMat = new THREE.MeshStandardMaterial({
      color: isFinish ? 0x1f2e3d : 0xe04836,
      roughness: 0.55,
      flatShading: true,
    });
    const goldMat = new THREE.MeshStandardMaterial({ color: 0xf5b82e, roughness: 0.45, flatShading: true });
    disposables.push(woodMat, stoneMat, whiteMat, accentMat, goldMat);

    const structureAoMat = new THREE.MeshBasicMaterial({
      color: 0x23333b,
      map: normalMaps.contactAo,
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    disposables.push(structureAoMat);

    for (const side of [-1, 1] as const) {
      const base = new THREE.Mesh(new THREE.BoxGeometry(3.2, 2.2, 3.2), stoneMat);
      base.position.set(side * (hw + 1.8), 0.7, 0);
      base.castShadow = true;
      base.receiveShadow = true;
      arch.add(base);

      const baseAo = new THREE.Mesh(aoDiscGeo, structureAoMat);
      baseAo.scale.set(6.4, 1, 6.4);
      baseAo.position.set(side * (hw + 1.8), 0.04, 0);
      arch.add(baseAo);

      const post = new THREE.Mesh(new THREE.BoxGeometry(1.15, 11.2, 1.15), woodMat);
      post.position.set(side * (hw + 1.8), 6.2, 0);
      post.castShadow = true;
      arch.add(post);

      const spire = new THREE.Mesh(new THREE.ConeGeometry(0.95, 2.2, 4), goldMat);
      spire.position.set(side * (hw + 1.8), 12.8, 0);
      spire.rotation.y = Math.PI * 0.25;
      arch.add(spire);
    }

    // Overhead crossbeam
    const beam = new THREE.Mesh(new THREE.BoxGeometry(span, 1.0, 1.1), woodMat);
    beam.position.set(0, 10.6, 0);
    beam.castShadow = true;
    arch.add(beam);

    // Checkered / striped banner boxes across the arch
    const tileCount = 16;
    const tileW = (span - 3.6) / tileCount;
    for (let t = 0; t < tileCount; t++) {
      const tx = -((span - 3.6) * 0.5) + (t + 0.5) * tileW;
      const topTile = new THREE.Mesh(
        new THREE.BoxGeometry(tileW, 0.92, 1.28),
        t % 2 === 0 ? accentMat : whiteMat,
      );
      topTile.position.set(tx, 9.65, 0);
      arch.add(topTile);

      if (isFinish) {
        const botTile = new THREE.Mesh(
          new THREE.BoxGeometry(tileW, 0.92, 1.28),
          t % 2 === 0 ? whiteMat : accentMat,
        );
        botTile.position.set(tx, 8.75, 0);
        arch.add(botTile);
      }

      // Cone pennants fluttering beneath the beam
      if (t % 2 === 0) {
        const flag = new THREE.Mesh(
          new THREE.ConeGeometry(0.45, 1.25, 3),
          isFinish ? (t % 4 === 0 ? goldMat : accentMat) : t % 4 === 0 ? accentMat : goldMat,
        );
        flag.rotation.x = Math.PI;
        flag.position.set(tx, isFinish ? 7.65 : 8.55, 0);
        arch.add(flag);
        gantryPennants.push(flag);
      }
    }

    // Floating start/finish buoy line markers
    const buoyLineMat = new THREE.MeshBasicMaterial({
      color: isFinish ? 0xf5f5f5 : 0xf5b82e,
      transparent: true,
      opacity: 0.72,
    });
    const lineCount = 14;
    for (let b = 0; b < lineCount; b++) {
      const bx = -(hw - 1.2) + (b / (lineCount - 1)) * (hw * 2 - 2.4);
      const marker = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.08, 0.55), buoyLineMat);
      marker.position.set(bx, 0.05, 0);
      arch.add(marker);
    }

    group.add(arch);
  };
  buildGantry(START_Z, false);
  buildGantry(FINISH_Z, true);

  // 6. Floating Course Buoys lining both banks for crisp bend anticipation
  const buoyFloats: THREE.Group[] = [];
  const buoyBaseMat = new THREE.MeshStandardMaterial({ color: 0xf7f2e7, roughness: 0.5, flatShading: true });
  const buoyRedMat = new THREE.MeshStandardMaterial({ color: 0xe04836, roughness: 0.48, flatShading: true });
  const buoyAmberMat = new THREE.MeshStandardMaterial({ color: 0xf2a922, roughness: 0.48, flatShading: true });
  const buoyBoxGeo = new THREE.BoxGeometry(0.95, 0.65, 0.95);
  const buoyConeGeo = new THREE.ConeGeometry(0.45, 0.9, 4);
  disposables.push(buoyBaseMat, buoyRedMat, buoyAmberMat, buoyBoxGeo, buoyConeGeo);

  for (let z = -35; z > FINISH_Z + 30; z -= 42) {
    const cx = getRiverCenterX(z);
    const hw = getRiverHalfWidth(z);
    for (const side of [-1, 1] as const) {
      const buoy = new THREE.Group();
      const base = new THREE.Mesh(buoyBoxGeo, buoyBaseMat);
      base.position.y = 0.25;
      base.castShadow = true;
      buoy.add(base);

      const cone = new THREE.Mesh(buoyConeGeo, side === -1 ? buoyRedMat : buoyAmberMat);
      cone.position.y = 0.98;
      cone.rotation.y = Math.PI * 0.25;
      cone.castShadow = true;
      buoy.add(cone);

      const bx = cx + side * (hw - 2.55);
      const edgeOffset = getBankEdgeNoise(bx, z) * 0.72;
      buoy.position.set(cx + side * (hw + edgeOffset - 2.55), 0, z);
      group.add(buoy);
      buoyFloats.push(buoy);
    }
  }

  // 7. Unique Rock Hazards in the river (varied box & cone clusters + white foam collars)
  const foamMat = new THREE.MeshBasicMaterial({ color: 0xe6f8fb, transparent: true, opacity: 0.78 });
  disposables.push(foamMat);
  const hazardTones = [0x6c7780, 0x7b878f, 0x8f9799, 0x9b9588];

  for (const rock of ROCK_HAZARDS) {
    const rRng = createRng(rock.seed * 7919 + 13);
    const cluster = new THREE.Group();
    cluster.position.set(rock.x, 0, rock.z);

    // Splashed river hazard rocks: medium wet stone roughness (0.36 – 0.56 via map)
    const matA = new THREE.MeshStandardMaterial({
      color: hazardTones[Math.floor(rRng() * hazardTones.length)],
      roughness: 1.0,
      roughnessMap: normalMaps.wetStoneRoughness,
      metalness: 0.04,
      envMapIntensity: 1.08,
      normalMap: normalMaps.rockNormal,
      normalScale: new THREE.Vector2(1.35, 1.35),
      flatShading: true,
    });
    const matB = new THREE.MeshStandardMaterial({
      color: hazardTones[Math.floor(rRng() * hazardTones.length)],
      roughness: 1.0,
      roughnessMap: normalMaps.wetStoneRoughness,
      metalness: 0.04,
      envMapIntensity: 1.08,
      normalMap: normalMaps.rockNormal,
      normalScale: new THREE.Vector2(1.35, 1.35),
      flatShading: true,
    });
    disposables.push(matA, matB);

    // Main asymmetrical spire rock cone
    const mainSides = 4 + Math.floor(rRng() * 3);
    const main = new THREE.Mesh(
      new THREE.ConeGeometry(rock.radius * (0.82 + rRng() * 0.24), rock.height * (1.25 + rRng() * 0.45), mainSides),
      matA,
    );
    main.position.set((rRng() - 0.5) * 0.35, rock.height * 0.52, (rRng() - 0.5) * 0.35);
    main.rotation.set((rRng() - 0.5) * 0.24, rRng() * Math.PI * 2, (rRng() - 0.5) * 0.24);
    main.scale.set(0.85 + rRng() * 0.35, 1, 0.85 + rRng() * 0.35);
    main.castShadow = true;
    main.receiveShadow = true;
    cluster.add(main);

    // 2 to 4 unique satellite boulders & jagged cones
    const subCount = 2 + Math.floor(rRng() * 3);
    for (let k = 0; k < subCount; k++) {
      const ang = (k / subCount) * Math.PI * 2 + rRng() * 0.9;
      const dist = rock.radius * (0.35 + rRng() * 0.38);
      const useCone = rRng() < 0.45;
      const subMesh = useCone
        ? new THREE.Mesh(
            new THREE.ConeGeometry(rock.radius * (0.36 + rRng() * 0.3), rock.height * (0.55 + rRng() * 0.6), 4 + Math.floor(rRng() * 2)),
            k % 2 === 0 ? matB : matA,
          )
        : new THREE.Mesh(
            new THREE.BoxGeometry(
              rock.radius * (0.55 + rRng() * 0.65),
              rock.height * (0.38 + rRng() * 0.45),
              rock.radius * (0.55 + rRng() * 0.6),
            ),
            k % 2 === 0 ? matB : matA,
          );
      subMesh.position.set(Math.cos(ang) * dist, rock.height * (0.14 + rRng() * 0.16), Math.sin(ang) * dist);
      subMesh.rotation.set((rRng() - 0.5) * 0.4, rRng() * Math.PI * 2, (rRng() - 0.5) * 0.4);
      subMesh.castShadow = true;
      subMesh.receiveShadow = true;
      cluster.add(subMesh);
    }

    // Soft cool waterline AO halo beneath river rock hazards where stone meets water
    const hazardAoMat = new THREE.MeshBasicMaterial({
      color: 0x0c3445,
      map: normalMaps.contactAo,
      transparent: true,
      opacity: 0.4,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    disposables.push(hazardAoMat);
    const hazardAo = new THREE.Mesh(aoDiscGeo, hazardAoMat);
    hazardAo.scale.set(rock.radius * 4.4, 1, rock.radius * 4.4);
    hazardAo.position.set(0, 0.025, 0);
    cluster.add(hazardAo);

    // Irregular foam collar beneath waterline
    const collar = new THREE.Mesh(
      new THREE.BoxGeometry(rock.radius * (2.2 + rRng() * 0.45), 0.08, rock.radius * (2.15 + rRng() * 0.45)),
      foamMat,
    );
    collar.position.set(0, 0.04, 0);
    collar.rotation.y = rRng() * Math.PI;
    cluster.add(collar);

    group.add(cluster);
  }

  // 8. Floating Speed Gates (high-visibility emerald & gold chevron arches)
  const gateBars: THREE.Mesh[] = [];
  const gatePostMat = new THREE.MeshStandardMaterial({ color: 0x1e8f71, roughness: 0.38, flatShading: true });
  const gateGoldMat = new THREE.MeshStandardMaterial({
    color: 0xffc83b,
    emissive: 0x6b4700,
    emissiveIntensity: 0.28,
    roughness: 0.35,
    flatShading: true,
  });
  const gateDeckMat = new THREE.MeshBasicMaterial({
    color: 0x3bf0c1,
    transparent: true,
    opacity: 0.48,
  });
  disposables.push(gatePostMat, gateGoldMat, gateDeckMat);

  for (const gate of SPEED_GATES) {
    const gGroup = new THREE.Group();
    gGroup.position.set(gate.x, 0, gate.z);
    gGroup.rotation.y = gate.rotationY;

    for (const side of [-1, 1] as const) {
      const floatBase = new THREE.Mesh(new THREE.BoxGeometry(1.05, 0.75, 1.05), gatePostMat);
      floatBase.position.set(side * gate.halfWidth, 0.3, 0);
      floatBase.castShadow = true;
      gGroup.add(floatBase);

      const post = new THREE.Mesh(new THREE.BoxGeometry(0.45, 3.6, 0.45), gateGoldMat);
      post.position.set(side * gate.halfWidth, 2.2, 0);
      gGroup.add(post);

      const tip = new THREE.Mesh(new THREE.ConeGeometry(0.48, 0.95, 4), gatePostMat);
      tip.position.set(side * gate.halfWidth, 4.4, 0);
      tip.rotation.y = Math.PI * 0.25;
      gGroup.add(tip);
    }

    // Animated floating top bar
    const topBar = new THREE.Mesh(new THREE.BoxGeometry(gate.halfWidth * 1.9, 0.48, 0.48), gateGoldMat);
    topBar.position.set(0, 3.85, 0);
    gGroup.add(topBar);
    gateBars.push(topBar);

    // Translucent water boost strip inside gate
    const strip = new THREE.Mesh(new THREE.BoxGeometry(gate.halfWidth * 1.78, 0.06, 2.4), gateDeckMat);
    strip.position.set(0, 0.05, 0);
    gGroup.add(strip);

    group.add(gGroup);
  }

  // 9. Overhead Timber Footbridges
  for (const br of BRIDGES) {
    const bGroup = new THREE.Group();
    bGroup.position.set(br.x, 0, br.z);
    bGroup.rotation.y = br.rotationY;

    const timber = new THREE.MeshStandardMaterial({
      color: 0x805b3f,
      roughness: 1.0,
      roughnessMap: normalMaps.weatheredWoodRoughness,
      normalMap: normalMaps.woodNormal,
      normalScale: new THREE.Vector2(1.05, 1.05),
      flatShading: true,
    });
    const darkTimber = new THREE.MeshStandardMaterial({
      color: 0x5c3e28,
      roughness: 1.0,
      roughnessMap: normalMaps.weatheredWoodRoughness,
      normalMap: normalMaps.woodNormal,
      normalScale: new THREE.Vector2(1.0, 1.0),
      flatShading: true,
    });
    const stone = new THREE.MeshStandardMaterial({
      color: 0x9aa09f,
      roughness: 1.0,
      roughnessMap: normalMaps.dryStoneRoughness,
      normalMap: normalMaps.rockNormal,
      normalScale: new THREE.Vector2(1.15, 1.15),
      flatShading: true,
    });
    disposables.push(timber, darkTimber, stone);

    const span = br.halfWidth * 2;
    const deck = new THREE.Mesh(new THREE.BoxGeometry(span, 0.85, 4.2), timber);
    deck.position.set(0, 8.2, 0);
    deck.castShadow = true;
    deck.receiveShadow = true;
    bGroup.add(deck);

    // Railings
    for (const rz of [-1.85, 1.85]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(span, 0.35, 0.32), darkTimber);
      rail.position.set(0, 9.6, rz);
      bGroup.add(rail);
    }

    const pierAoMat = new THREE.MeshBasicMaterial({
      color: 0x1e3038,
      map: normalMaps.contactAo,
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    disposables.push(pierAoMat);

    // Bank stone piers & angled wooden braces
    for (const side of [-1, 1] as const) {
      const pier = new THREE.Mesh(new THREE.BoxGeometry(4.2, 9.2, 5.2), stone);
      pier.position.set(side * (br.halfWidth - 0.6), 4.0, 0);
      pier.castShadow = true;
      pier.receiveShadow = true;
      bGroup.add(pier);

      const pierAo = new THREE.Mesh(aoDiscGeo, pierAoMat);
      pierAo.scale.set(8.2, 1, 9.4);
      pierAo.position.set(side * (br.halfWidth - 0.6), 0.04, 0);
      bGroup.add(pierAo);

      const post = new THREE.Mesh(new THREE.BoxGeometry(0.9, 2.2, 0.9), darkTimber);
      post.position.set(side * (br.halfWidth - 2.6), 9.4, -1.8);
      bGroup.add(post);
      const post2 = post.clone();
      post2.position.z = 1.8;
      bGroup.add(post2);
    }

    group.add(bGroup);
  }

  // 10. Riverside Boathouses & Timber Piers (boxes + cone/wedge roofs)
  for (const bh of BOATHOUSES) {
    const hGroup = new THREE.Group();
    const y = Math.max(0.65, getTerrainHeight(bh.x, bh.z) - 0.15);
    hGroup.position.set(bh.x, y, bh.z);
    hGroup.rotation.y = bh.rotationY;

    const wallMat = new THREE.MeshStandardMaterial({ color: bh.wallColor, roughness: 0.92, flatShading: true });
    const roofMat = new THREE.MeshStandardMaterial({ color: bh.roofColor, roughness: 0.78, flatShading: true });
    const dockMat = new THREE.MeshStandardMaterial({
      color: 0x7b583c,
      roughness: 1.0,
      roughnessMap: normalMaps.weatheredWoodRoughness,
      normalMap: normalMaps.woodNormal,
      normalScale: new THREE.Vector2(1.1, 1.1),
      flatShading: true,
    });
    const winMat = new THREE.MeshStandardMaterial({ color: 0x2c485e, roughness: 0.14, metalness: 0.25, flatShading: true });
    disposables.push(wallMat, roofMat, dockMat, winMat);

    const walls = new THREE.Mesh(new THREE.BoxGeometry(5.6, 3.8, 4.8), wallMat);
    walls.position.set(0, 1.9, 0);
    walls.castShadow = true;
    walls.receiveShadow = true;
    hGroup.add(walls);

    // Solid stone plinth extends down into craggy noise slopes so boathouses never float
    const plinthMat = new THREE.MeshStandardMaterial({
      color: 0x8a9194,
      roughness: 1.0,
      roughnessMap: normalMaps.dryStoneRoughness,
      normalMap: normalMaps.rockNormal,
      normalScale: new THREE.Vector2(1.1, 1.1),
      flatShading: true,
    });
    disposables.push(plinthMat);
    const plinth = new THREE.Mesh(new THREE.BoxGeometry(6.0, 4.2, 5.2), plinthMat);
    plinth.position.set(0, -2.05, 0);
    plinth.receiveShadow = true;
    hGroup.add(plinth);

    const roof = new THREE.Mesh(new THREE.ConeGeometry(4.7, 2.8, 4), roofMat);
    roof.position.set(0, 5.15, 0);
    roof.rotation.y = Math.PI * 0.25;
    roof.scale.set(1.06, 1.0, 0.92);
    roof.castShadow = true;
    hGroup.add(roof);

    const door = new THREE.Mesh(new THREE.BoxGeometry(1.4, 2.1, 0.15), winMat);
    door.position.set(0, 1.05, 2.42);
    hGroup.add(door);

    const dock = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.35, 5.2), dockMat);
    dock.position.set(0, -y + 0.55, 4.8);
    dock.castShadow = true;
    dock.receiveShadow = true;
    hGroup.add(dock);

    const dockAoMat = new THREE.MeshBasicMaterial({
      color: 0x103543,
      map: normalMaps.contactAo,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    disposables.push(dockAoMat);

    // Corner dock piles with soft waterline contact AO
    for (const px of [-1.2, 1.2]) {
      const pile = new THREE.Mesh(new THREE.BoxGeometry(0.4, 1.6, 0.4), dockMat);
      pile.position.set(px, -y + 0.4, 7.0);
      hGroup.add(pile);

      const pileAo = new THREE.Mesh(aoDiscGeo, dockAoMat);
      pileAo.scale.set(1.9, 1, 1.9);
      pileAo.position.set(px, -y + 0.03, 7.0);
      hGroup.add(pileAo);
    }

    // Soft grounding AO under the boathouse plinth
    const plinthAo = new THREE.Mesh(aoDiscGeo, dockAoMat);
    plinthAo.scale.set(10.5, 1, 9.2);
    plinthAo.position.set(0, 0.06, 0);
    hGroup.add(plinthAo);

    group.add(hGroup);
  }

  // 11. Boxy Low-Poly Clouds Drifting Above the Valley
  const cloudsGroup = new THREE.Group();
  const cloudMat = new THREE.MeshStandardMaterial({
    color: 0xf7fbfe,
    roughness: 0.96,
    metalness: 0.0,
    flatShading: true,
  });
  const cloudBoxGeo = new THREE.BoxGeometry(1, 1, 1);
  disposables.push(cloudMat, cloudBoxGeo);

  const clouds: CourseVisuals['clouds'] = [];
  for (let i = 0; i < 24; i++) {
    const cg = new THREE.Group();
    const z = START_Z + 60 - seededRandom(i * 11.3) * (RACE_LENGTH + 260);
    const baseX = getRiverCenterX(z) + (seededRandom(i * 5.1) * 2 - 1) * 145;
    const y = 44 + seededRandom(i * 7.9) * 26;

    const puffs = 3 + Math.floor(seededRandom(i * 2.7) * 2);
    for (let p = 0; p < puffs; p++) {
      const puff = new THREE.Mesh(cloudBoxGeo, cloudMat);
      const pw = 6.5 + seededRandom(i * 13 + p * 3) * 8.5;
      const ph = 2.6 + seededRandom(i * 17 + p * 5) * 3.0;
      const pd = 5.5 + seededRandom(i * 19 + p * 7) * 6.0;
      puff.scale.set(pw, ph, pd);
      puff.position.set((p - (puffs - 1) * 0.5) * 5.2, (seededRandom(i + p) - 0.5) * 1.4, (seededRandom(i * 2 + p) - 0.5) * 2.5);
      cg.add(puff);
    }

    cg.position.set(baseX, y, z);
    cloudsGroup.add(cg);
    clouds.push({
      mesh: cg,
      baseX,
      z,
      speed: 0.6 + seededRandom(i * 4.9) * 1.2,
      range: 140,
    });
  }
  group.add(cloudsGroup);

  return {
    group,
    ripplesMesh,
    ripples,
    cloudsGroup,
    clouds,
    gateBars,
    gantryPennants,
    buoyFloats,
    waterFlow: {
      offsetB: waterOffsetB,
      normalA: normalMaps.waterNormalA,
      waterY,
      reflectionUniforms,
      hideDuringReflection: [waterMesh, ribbonMesh, ripplesMesh],
    },
    sunUniforms,
    disposables,
  };
}

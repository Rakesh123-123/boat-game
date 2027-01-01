import { fbm2D, ridged2D, valueNoise2D } from './noise';

export const START_Z = 0;
export const RACE_LENGTH = 1080; // Downstream distance along -Z
export const FINISH_Z = -RACE_LENGTH;
export const TERRAIN_Z_MIN = FINISH_Z - 260;
export const TERRAIN_Z_MAX = START_Z + 120;

export interface RockHazard {
  x: number;
  z: number;
  radius: number;
  height: number;
  seed: number;
}

export interface SpeedGate {
  x: number;
  z: number;
  halfWidth: number;
  rotationY: number;
}

export interface BridgePlacement {
  z: number;
  x: number;
  halfWidth: number;
  rotationY: number;
}

export interface BoathousePlacement {
  x: number;
  z: number;
  side: -1 | 1;
  rotationY: number;
  roofColor: number;
  wallColor: number;
}

/**
 * Deterministic pseudo-random helper so course layout is reproducible.
 */
export function seededRandom(seed: number): number {
  const s = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

/**
 * Smooth S-curve centerline for the winding alpine river.
 * Racing proceeds downstream toward negative Z (z goes from 0 to -RACE_LENGTH).
 */
export function getRiverCenterX(z: number): number {
  // Smooth start ramp so the starting grid sits on a wide straight stretch
  const ramp = Math.min(1, Math.max(0, (-z - 30) / 140));
  const ease = ramp * ramp * (3 - 2 * ramp);
  const finishRamp = Math.min(1, Math.max(0, (z - (FINISH_Z + 10)) / 130));
  const finishEase = finishRamp * finishRamp * (3 - 2 * finishRamp);
  const envelope = z < -30 ? (z > FINISH_Z + 10 ? ease * finishEase : 0) : 0;

  const wave1 = Math.sin(z * 0.0085) * 34;
  const wave2 = Math.sin(z * 0.019 + 1.1) * 14;
  const wave3 = Math.cos(z * 0.0042 - 0.6) * 20;
  return (wave1 + wave2 + wave3 - 20 * Math.cos(-0.6)) * envelope;
}

/**
 * Analytical-ish tangent derivative dx/dz along the river centerline.
 */
export function getRiverSlope(z: number): number {
  const eps = 1.0;
  return (getRiverCenterX(z - eps) - getRiverCenterX(z + eps)) / (2 * eps);
}

/**
 * River yaw angle facing downstream (-Z).
 * In Three.js rotation.y, forward vector (-sin(yaw), 0, -cos(yaw)).
 */
export function getRiverHeadingYaw(z: number): number {
  const dx = getRiverCenterX(z - 4) - getRiverCenterX(z + 4);
  const dz = -8;
  return Math.atan2(-dx, -dz);
}

/**
 * River half-width varies organically with multi-scale noise for coves and narrows.
 */
export function getRiverHalfWidth(z: number): number {
  const startWide = Math.max(0, 1 - Math.abs(z - START_Z) / 95) * 5.2;
  const finishWide = Math.max(0, 1 - Math.abs(z - FINISH_Z) / 95) * 5.2;
  const macro = fbm2D(z * 0.011, 3.7, 2, 2.0, 0.5, 41) * 3.1;
  const coveDetail = valueNoise2D(z * 0.048, 9.2, 83) * 1.15;
  return Math.max(13.8, 16.0 + macro + coveDetail + startWide + finishWide);
}

/**
 * Small-scale bank irregularity offset so the water edge wiggles organically
 * rather than forming a smooth tube.
 */
export function getBankEdgeNoise(x: number, z: number): number {
  return (
    valueNoise2D(x * 0.085, z * 0.085, 193) * 1.35 +
    valueNoise2D(x * 0.21, z * 0.21, 257) * 0.55
  );
}

/**
 * Multi-scale procedural terrain height:
 *  - Large noise (fBM + ridged) sculpts sweeping alpine hills, valleys, and ridges
 *  - Medium noise adds rolling knolls, spurs, and rocky cliff faces
 *  - Small noise breaks up riverbanks, gravel shores, and rocky outcrops
 */
export function getTerrainHeight(x: number, z: number): number {
  const cx = getRiverCenterX(z);
  const hw = getRiverHalfWidth(z);
  const side = x >= cx ? 1 : -1;
  const d = Math.abs(x - cx);

  // Subtle craggy edge shift along the shoreline
  const edgeShift = getBankEdgeNoise(x, z);
  const bankStart = hw - 0.9 + edgeShift * 0.72;

  // Inside river channel bed (slightly bumpy with small noise)
  if (d < bankStart) {
    const bedDetail = valueNoise2D(x * 0.14, z * 0.14, 311) * 0.35;
    return -1.85 + bedDetail;
  }

  const bankDist = d - bankStart;

  // Small-scale rocky/gravel shoreline roughness (strong near banks & cliffs)
  const smallBankNoise = fbm2D(x * 0.11, z * 0.11, 3, 2.15, 0.48, 151);
  const microRockNoise = valueNoise2D(x * 0.24, z * 0.24, 229);

  // Organic sandy/pebble shore berm rising irregularly from the water
  if (bankDist < 5.4) {
    const t = bankDist / 5.4;
    const smoothT = t * t * (3 - 2 * t);
    // Some stretches stay low sandy beaches; others rise into steep rocky ledges
    const steepMask = Math.max(0, fbm2D(z * 0.017, side * 12.4, 2, 2.0, 0.5, 67) * 0.5 + 0.5);
    const bankHeight = 0.8 + steepMask * 2.1;
    return (
      -1.85 +
      smoothT * (1.85 + bankHeight) +
      (0.22 + 0.58 * t) * (smallBankNoise * 0.85 + microRockNoise * 0.32)
    );
  }

  const hillDist = bankDist - 5.4;

  // LARGE noise: rolling alpine hills & sweeping ridged mountains
  const largeHills = fbm2D(x * 0.0085, z * 0.0085, 4, 2.04, 0.52, 23);
  const largeRidges = ridged2D(x * 0.0072 + 11.3, z * 0.0072 - 4.7, 3, 2.12, 0.5, 97);

  // MEDIUM noise: secondary spurs, hollows, and cliff shelves
  const medKnolls = fbm2D(x * 0.028, z * 0.028, 3, 2.05, 0.5, 173);
  const medRidges = ridged2D(x * 0.022 - 7.1, z * 0.022 + 5.3, 2, 2.1, 0.48, 211);

  // Progressive rise away from the river valley floor
  const valleyCurve = Math.pow(Math.min(hillDist / 72, 1.55), 1.24);
  const hillBase = valleyCurve * (16 + 22 * (largeHills * 0.5 + 0.5) + 26 * largeRidges);

  // Blend in medium spurs near slopes and dramatic outcrops
  const medBlend = Math.min(1, hillDist / 16);
  const knollHeight = medBlend * (medKnolls * 5.8 + (medRidges - 0.35) * 7.2);

  // Small-scale craggy rock noise concentrated on slopes, cliffs, and rocky banks
  const slopeMask = Math.min(1, 0.25 + hillDist / 28);
  const rockDetail = slopeMask * (smallBankNoise * 2.1 + microRockNoise * 0.9);

  // Outer towering alpine ridge wall so no flat horizon edge ever shows
  const outerPeak =
    hillDist > 40
      ? Math.pow((hillDist - 40) / 56, 1.32) * (18 + 30 * largeRidges)
      : 0;

  // Match the shoreline height seamlessly at hillDist = 0
  const steepMask = Math.max(0, fbm2D(z * 0.017, side * 12.4, 2, 2.0, 0.5, 67) * 0.5 + 0.5);
  const startElev = 0.8 + steepMask * 2.1;

  return Math.max(-0.2, startElev + hillBase + knollHeight + rockDetail + outerPeak);
}

/**
 * Water surface ripple height at (x, z, time) for lively bobbing boats.
 */
export function getWaterHeight(x: number, z: number, time: number): number {
  return (
    Math.sin(z * 0.14 + time * 2.9 + x * 0.05) * 0.12 +
    Math.cos(x * 0.21 - time * 2.1 + z * 0.07) * 0.07
  );
}

/**
 * Hand-curated rock hazards placed with plenty of clearance along wider stretches.
 */
export const ROCK_HAZARDS: RockHazard[] = (() => {
  const specs: Array<{ z: number; offsetRatio: number; radius: number; height: number; seed: number }> = [
    { z: -155, offsetRatio: 0.42, radius: 2.3, height: 2.6, seed: 1 },
    { z: -235, offsetRatio: -0.44, radius: 2.5, height: 2.9, seed: 2 },
    { z: -345, offsetRatio: 0.06, radius: 2.7, height: 3.3, seed: 3 }, // center island splitter
    { z: -445, offsetRatio: -0.38, radius: 2.2, height: 2.5, seed: 4 },
    { z: -515, offsetRatio: 0.45, radius: 2.4, height: 2.8, seed: 5 },
    { z: -610, offsetRatio: -0.18, radius: 2.6, height: 3.1, seed: 6 },
    { z: -690, offsetRatio: 0.34, radius: 2.3, height: 2.6, seed: 7 },
    { z: -780, offsetRatio: -0.41, radius: 2.6, height: 3.2, seed: 8 },
    { z: -865, offsetRatio: 0.12, radius: 2.8, height: 3.4, seed: 9 },
    { z: -955, offsetRatio: -0.32, radius: 2.2, height: 2.5, seed: 10 },
  ];

  return specs.map((s) => {
    const cx = getRiverCenterX(s.z);
    const hw = getRiverHalfWidth(s.z);
    return {
      x: cx + s.offsetRatio * hw,
      z: s.z,
      radius: s.radius,
      height: s.height,
      seed: s.seed,
    };
  });
})();

/**
 * Floating chevron speed gates reward bold racing lines.
 */
export const SPEED_GATES: SpeedGate[] = (() => {
  const specs: Array<{ z: number; offsetRatio: number }> = [
    { z: -115, offsetRatio: -0.25 },
    { z: -285, offsetRatio: 0.32 },
    { z: -400, offsetRatio: -0.36 },
    { z: -555, offsetRatio: -0.15 },
    { z: -650, offsetRatio: 0.28 },
    { z: -735, offsetRatio: -0.22 },
    { z: -825, offsetRatio: 0.35 },
    { z: -920, offsetRatio: -0.18 },
    { z: -1010, offsetRatio: 0.05 },
  ];

  return specs.map((s) => {
    const cx = getRiverCenterX(s.z);
    const hw = getRiverHalfWidth(s.z);
    return {
      x: cx + s.offsetRatio * hw,
      z: s.z,
      halfWidth: 4.1,
      rotationY: getRiverHeadingYaw(s.z),
    };
  });
})();

export const BRIDGES: BridgePlacement[] = [
  {
    z: -310,
    x: getRiverCenterX(-310),
    halfWidth: getRiverHalfWidth(-310) + 4.5,
    rotationY: getRiverHeadingYaw(-310),
  },
  {
    z: -715,
    x: getRiverCenterX(-715),
    halfWidth: getRiverHalfWidth(-715) + 4.5,
    rotationY: getRiverHeadingYaw(-715),
  },
];

export const BOATHOUSES: BoathousePlacement[] = (() => {
  const specs: Array<{ z: number; side: -1 | 1; roofColor: number; wallColor: number }> = [
    { z: 12, side: 1, roofColor: 0xc95a3e, wallColor: 0xf0e6d2 },
    { z: -18, side: -1, roofColor: 0x3b6e8c, wallColor: 0xf2ecdf },
    { z: -195, side: 1, roofColor: 0xc95a3e, wallColor: 0xefe2c6 },
    { z: -480, side: -1, roofColor: 0x4b7a52, wallColor: 0xf2ead7 },
    { z: -640, side: 1, roofColor: 0xc46d33, wallColor: 0xf4eee0 },
    { z: -890, side: -1, roofColor: 0xc95a3e, wallColor: 0xf0e6d2 },
    { z: -1068, side: 1, roofColor: 0x3b6e8c, wallColor: 0xf4efe2 },
    { z: -1095, side: -1, roofColor: 0xc95a3e, wallColor: 0xf0e6d2 },
  ];

  return specs.map((s) => {
    const cx = getRiverCenterX(s.z);
    const hw = getRiverHalfWidth(s.z);
    return {
      x: cx + s.side * (hw + 6.8),
      z: s.z,
      side: s.side,
      rotationY: getRiverHeadingYaw(s.z) + (s.side === 1 ? -Math.PI * 0.5 : Math.PI * 0.5),
      roofColor: s.roofColor,
      wallColor: s.wallColor,
    };
  });
})();

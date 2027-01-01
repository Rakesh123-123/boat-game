import * as THREE from 'three';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { fbm2D, ridged2D } from './noise';

// ============================================================================
// CUSTOM HDRI FILE SLOT
// ----------------------------------------------------------------------------
// Drop your own equirectangular `.hdr` file into `public/env/evening_mountain.hdr`
// and set `CUSTOM_HDRI_URL` to `'/env/evening_mountain.hdr'` (or any `.hdr` URL).
// The loader automatically uses it as the sky backdrop and IBL environment map,
// and analyzes the brightest sky peak to match the directional sun, color,
// horizon fog, and hemisphere fill light.
//
// Leave as `null` to use the built-in procedural evening mountain HDRI.
// ============================================================================
export const CUSTOM_HDRI_URL: string | null = null;

/** Rotation (radians around Y) applied when aligning a custom .hdr skybox. */
export const CUSTOM_HDRI_ROTATION_Y = 0;

export interface EnvironmentRig {
  /** Equirectangular HDR sky texture used for `scene.background`. */
  background: THREE.Texture;
  /** Prefiltered PMREM environment map used for `scene.environment`. */
  environment: THREE.Texture;
  /** Unit vector pointing FROM the scene TOWARD the sun. */
  sunDirection: THREE.Vector3;
  /** Linear-derived sun color matched to the HDRI solar glow. */
  sunColor: THREE.Color;
  /** Tuned directional key intensity for ACES Filmic tone mapping. */
  sunIntensity: number;
  /** Zenith / upper-sky hemisphere fill color. */
  hemiSkyColor: THREE.Color;
  /** Ground / dusk valley bounce fill color. */
  hemiGroundColor: THREE.Color;
  hemiIntensity: number;
  /** Horizon fog color matched smoothly to the lower evening sky. */
  fogColor: THREE.Color;
  /** Subtle opposite-side twilight rim light color. */
  fillColor: THREE.Color;
  fillIntensity: number;
  /** Renderer exposure tuned for this HDRI. */
  exposure: number;
  /** `scene.environmentIntensity` multiplier. */
  environmentIntensity: number;
  /** True when loaded from a user-supplied .hdr file. */
  isCustomHdri: boolean;
  dispose: () => void;
}

// Low cross-valley evening sun ahead-left so tall riverside pines cast long,
// contact-hardening shadows right across the river and across the passing boats.
const PROCEDURAL_SUN_DIR = new THREE.Vector3(-0.74, 0.235, -0.63).normalize();

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Generates a true high-dynamic-range equirectangular evening mountain sky texture
 * (`HalfFloatType`, linear radiance). Uses Three.js `equirectUv` convention directly
 * so the drawn sun disk matches `PROCEDURAL_SUN_DIR` exactly.
 */
function buildEveningMountainHdriTexture(width = 512, height = 256): THREE.DataTexture {
  const data = new Uint16Array(width * height * 4);
  const toHalf = THREE.DataUtils.toHalfFloat;

  const sdx = PROCEDURAL_SUN_DIR.x;
  const sdy = PROCEDURAL_SUN_DIR.y;
  const sdz = PROCEDURAL_SUN_DIR.z;

  const sunAzimuth = Math.atan2(sdz, sdx);

  for (let y = 0; y < height; y++) {
    // Three.js equirectUv: v = 0 -> nadir (-Y), v = 0.5 -> horizon, v = 1 -> zenith (+Y)
    const v = (y + 0.5) / height;
    const theta = (v - 0.5) * Math.PI;
    const cosTheta = Math.cos(theta);
    const dy = Math.sin(theta);

    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const phi = (u - 0.5) * Math.PI * 2;
      const dx = cosTheta * Math.cos(phi);
      const dz = cosTheta * Math.sin(phi);

      const dotSun = dx * sdx + dy * sdy + dz * sdz;
      const sunClamped = Math.max(0, dotSun);
      // Horizontal alignment with sunset azimuth (0 opposite sun, 1 facing sunset)
      const azDiff = Math.cos(phi - sunAzimuth) * 0.5 + 0.5;
      const horizonFactor = Math.exp(-Math.abs(dy) * 5.2);
      const upperFactor = smoothstep(-0.04, 0.72, dy);

      // 1. Base evening sky dome gradient (deep alpine indigo zenith -> dusty violet mid -> warm dusk horizon)
      let r = lerp(0.28, 0.045, upperFactor);
      let g = lerp(0.24, 0.085, upperFactor);
      let b = lerp(0.39, 0.245, upperFactor);

      // Warm apricot-amber sunset belt sweeping outward around the solar azimuth
      const sunsetAz = Math.pow(azDiff, 2.2);
      const sunsetBand = Math.exp(-Math.pow((dy - 0.04) / 0.165, 2));
      r += sunsetBand * sunsetAz * 1.45;
      g += sunsetBand * sunsetAz * 0.56;
      b += sunsetBand * sunsetAz * 0.18;

      // Soft magenta/rose belt-of-Venus alpenglow hugging the entire horizon softly
      const roseBand = Math.exp(-Math.pow((dy - 0.055) / 0.11, 2));
      r += roseBand * (0.38 + sunsetAz * 0.26);
      g += roseBand * (0.14 + sunsetAz * 0.08);
      b += roseBand * (0.24 + (1 - sunsetAz) * 0.16);

      // Broad warm atmospheric scatter around the low evening sun (Mie glow)
      const mieWide = Math.pow(sunClamped, 5.0) * (0.62 + 0.55 * horizonFactor);
      const mieTight = Math.pow(sunClamped, 28.0);
      r += mieWide * 0.92 + mieTight * 2.2;
      g += mieWide * 0.44 + mieTight * 1.18;
      b += mieWide * 0.14 + mieTight * 0.42;

      // 2. Crisp HDR Sun Disk (>10 linear radiance drives realistic golden water & hull glints)
      const sunCore = smoothstep(0.9985, 0.99965, dotSun);
      const sunCorona = Math.pow(sunClamped, 260.0);
      r += sunCore * 13.5 + sunCorona * 3.8;
      g += sunCore * 8.4 + sunCorona * 2.15;
      b += sunCore * 3.9 + sunCorona * 0.85;

      // 3. Wispy high evening cirrus clouds lit golden-peach from below
      if (dy > 0.03) {
        const invY = 1.0 / (dy + 0.18);
        const cu = dx * invY * 0.95;
        const cv = dz * invY * 0.95;
        const cloudBase = fbm2D(cu + 3.1, cv - 1.7, 4, 2.05, 0.52, 733);
        const cloudStreak = fbm2D(cu * 2.1 - 4.2, cv * 0.95 + 2.4, 3, 2.0, 0.5, 911);
        const cloudMask = smoothstep(0.08, 0.55, cloudBase * 0.72 + cloudStreak * 0.44);
        const cloudFade = smoothstep(0.03, 0.16, dy) * (1 - smoothstep(0.55, 0.96, dy));
        const cWeight = cloudMask * cloudFade * 0.62;

        // Cloud undersides glow bright apricot-amber near the sun and dusky plum farther away
        const lit = 0.28 + Math.pow(sunClamped, 2.2) * 1.55 + sunsetAz * 0.35;
        const cr = lerp(0.24, 1.55, clamp01(lit * 0.62));
        const cg = lerp(0.18, 0.72, clamp01(lit * 0.56));
        const cb = lerp(0.32, 0.44, clamp01(lit * 0.42));
        r = lerp(r, cr, cWeight);
        g = lerp(g, cg, cWeight);
        b = lerp(b, cb, cWeight);
      }

      // 4. Seamless 360-degree distant evening mountain ridge silhouettes
      //    Sample circularly on (cos(phi), sin(phi)) so u=0 and u=1 wrap with zero seam!
      const nx = Math.cos(phi);
      const nz = Math.sin(phi);
      const farRidgeNoise = ridged2D(nx * 2.25 + 5.3, nz * 2.25 - 3.7, 4, 2.1, 0.5, 311);
      const farDetail = fbm2D(nx * 6.4 - 2.1, nz * 6.4 + 4.8, 3, 2.0, 0.5, 419) * 0.04;
      const farRidgeH = 0.025 + Math.max(0, farRidgeNoise) * 0.145 + farDetail;

      const nearRidgeNoise = ridged2D(nx * 3.1 - 7.4, nz * 3.1 + 1.9, 4, 2.08, 0.52, 607);
      const nearRidgeH = -0.008 + Math.max(0, nearRidgeNoise) * 0.092;

      if (dy < farRidgeH) {
        const ridgeDepth = clamp01((farRidgeH - dy) / 0.06);
        const crestGlow = Math.exp(-Math.pow((farRidgeH - dy) / 0.016, 2)) * (0.25 + 0.75 * sunsetAz);
        // Far twilight mountain ridge in misty violet-blue with warm alpenglow crest
        let mr = lerp(0.16, 0.09, ridgeDepth) + crestGlow * 0.42 + sunsetAz * 0.12;
        let mg = lerp(0.15, 0.095, ridgeDepth) + crestGlow * 0.18 + sunsetAz * 0.045;
        let mb = lerp(0.28, 0.19, ridgeDepth) + crestGlow * 0.12;

        if (dy < nearRidgeH) {
          const nearDepth = clamp01((nearRidgeH - dy) / 0.05);
          // Closer shadowed forested range reads slightly deeper indigo-pine
          mr = lerp(0.085, 0.048, nearDepth) + sunsetAz * 0.05;
          mg = lerp(0.092, 0.058, nearDepth) + sunsetAz * 0.024;
          mb = lerp(0.165, 0.11, nearDepth);
        }

        // Smooth anti-aliased silhouette blend against sky glow
        const mMask = smoothstep(farRidgeH, farRidgeH - 0.009, dy);
        r = lerp(r, mr, mMask);
        g = lerp(g, mg, mMask);
        b = lerp(b, mb, mMask);
      }

      // 5. Lower hemisphere ground & dusk water bounce (important for reflections beneath boat rails)
      if (dy < 0) {
        const groundT = smoothstep(0, -0.45, dy);
        const gr = lerp(0.11 + sunsetAz * 0.16, 0.045, groundT);
        const gg = lerp(0.1 + sunsetAz * 0.08, 0.052, groundT);
        const gb = lerp(0.16 + sunsetAz * 0.03, 0.085, groundT);
        r = lerp(r, gr, groundT * 0.85);
        g = lerp(g, gg, groundT * 0.85);
        b = lerp(b, gb, groundT * 0.85);
      }

      const idx = (y * width + x) * 4;
      data[idx] = toHalf(Math.min(60000, Math.max(0, r)));
      data[idx + 1] = toHalf(Math.min(60000, Math.max(0, g)));
      data[idx + 2] = toHalf(Math.min(60000, Math.max(0, b)));
      data[idx + 3] = toHalf(1.0);
    }
  }

  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Samples the brightest solar region and horizon/zenith/ground averages from any
 * equirectangular `.hdr` DataTexture so scene lights and fog match the HDRI automatically.
 */
function analyzeEquirectangularHdri(tex: THREE.DataTexture): {
  sunDirection: THREE.Vector3;
  sunColor: THREE.Color;
  hemiSkyColor: THREE.Color;
  hemiGroundColor: THREE.Color;
  fogColor: THREE.Color;
} {
  const img = tex.image as { data: Uint16Array | Float32Array; width: number; height: number };
  const raw = img?.data;
  const w = img?.width ?? 0;
  const h = img?.height ?? 0;
  if (!raw || w <= 0 || h <= 0) {
    return {
      sunDirection: PROCEDURAL_SUN_DIR.clone(),
      sunColor: new THREE.Color(0xffb470),
      hemiSkyColor: new THREE.Color(0x6d7aa8),
      hemiGroundColor: new THREE.Color(0x3a3242),
      fogColor: new THREE.Color(0x886f82),
    };
  }

  const isHalf = raw instanceof Uint16Array;
  const read = (idx: number) => (isHalf ? THREE.DataUtils.fromHalfFloat(raw[idx]) : raw[idx]);

  const stepX = Math.max(1, Math.floor(w / 128));
  const stepY = Math.max(1, Math.floor(h / 64));

  let bestLum = -1;
  let bestDx = PROCEDURAL_SUN_DIR.x;
  let bestDy = PROCEDURAL_SUN_DIR.y;
  let bestDz = PROCEDURAL_SUN_DIR.z;
  let sunSumR = 0;
  let sunSumG = 0;
  let sunSumB = 0;
  let sunWeight = 0;

  let skyR = 0;
  let skyG = 0;
  let skyB = 0;
  let skyW = 0;

  let horR = 0;
  let horG = 0;
  let horB = 0;
  let horW = 0;

  let gndR = 0;
  let gndG = 0;
  let gndB = 0;
  let gndW = 0;

  for (let y = 0; y < h; y += stepY) {
    const v = tex.flipY ? 1 - (y + 0.5) / h : (y + 0.5) / h;
    const theta = (v - 0.5) * Math.PI;
    const cosTheta = Math.cos(theta);
    const dy = Math.sin(theta);

    for (let x = 0; x < w; x += stepX) {
      const u = (x + 0.5) / w;
      const phi = (u - 0.5) * Math.PI * 2 + CUSTOM_HDRI_ROTATION_Y;
      const dx = cosTheta * Math.cos(phi);
      const dz = cosTheta * Math.sin(phi);

      const i = (y * w + x) * 4;
      const r = Math.max(0, Math.min(200, read(i)));
      const g = Math.max(0, Math.min(200, read(i + 1)));
      const b = Math.max(0, Math.min(200, read(i + 2)));
      const lum = r * 0.2126 + g * 0.7152 + b * 0.0722;

      if (dy > 0.06 && lum * cosTheta > bestLum) {
        bestLum = lum * cosTheta;
        bestDx = dx;
        bestDy = dy;
        bestDz = dz;
      }

      if (dy > 0.2) {
        skyR += r * cosTheta;
        skyG += g * cosTheta;
        skyB += b * cosTheta;
        skyW += cosTheta;
      } else if (dy > -0.02) {
        horR += r;
        horG += g;
        horB += b;
        horW += 1;
      } else {
        gndR += r * cosTheta;
        gndG += g * cosTheta;
        gndB += b * cosTheta;
        gndW += cosTheta;
      }
    }
  }

  // Average the chromaticity of pixels near the detected sun peak
  const sunDir = new THREE.Vector3(bestDx, Math.max(0.14, bestDy), bestDz).normalize();
  for (let y = 0; y < h; y += stepY) {
    const v = tex.flipY ? 1 - (y + 0.5) / h : (y + 0.5) / h;
    const theta = (v - 0.5) * Math.PI;
    const cosTheta = Math.cos(theta);
    const dy = Math.sin(theta);
    if (dy < 0.02) continue;

    for (let x = 0; x < w; x += stepX) {
      const u = (x + 0.5) / w;
      const phi = (u - 0.5) * Math.PI * 2 + CUSTOM_HDRI_ROTATION_Y;
      const dot = cosTheta * Math.cos(phi) * sunDir.x + dy * sunDir.y + cosTheta * Math.sin(phi) * sunDir.z;
      if (dot > 0.96) {
        const i = (y * w + x) * 4;
        const r = Math.max(0, Math.min(200, read(i)));
        const g = Math.max(0, Math.min(200, read(i + 1)));
        const b = Math.max(0, Math.min(200, read(i + 2)));
        const wgt = Math.pow(dot, 8);
        sunSumR += r * wgt;
        sunSumG += g * wgt;
        sunSumB += b * wgt;
        sunWeight += wgt;
      }
    }
  }

  const normalizeColor = (r: number, g: number, b: number, fallbackHex: number) => {
    const maxC = Math.max(r, g, b);
    if (maxC <= 1e-4) return new THREE.Color(fallbackHex);
    return new THREE.Color(r / maxC, g / maxC, b / maxC);
  };

  const sunColor =
    sunWeight > 0
      ? normalizeColor(sunSumR / sunWeight, sunSumG / sunWeight, sunSumB / sunWeight, 0xffb470)
      : new THREE.Color(0xffb470);
  // Keep sunlight slightly warm-readable rather than overly saturated orange
  sunColor.lerp(new THREE.Color(0xfff1dc), 0.25);

  const hemiSkyColor =
    skyW > 0
      ? normalizeColor(skyR / skyW, skyG / skyW, skyB / skyW, 0x7b89bd).lerp(new THREE.Color(0x9fb4e8), 0.22)
      : new THREE.Color(0x7b89bd);
  const hemiGroundColor =
    gndW > 0
      ? normalizeColor(gndR / gndW, gndG / gndW, gndB / gndW, 0x453b4a).multiplyScalar(0.75)
      : new THREE.Color(0x3a3242);

  // Softly blend linear horizon average into fog color (gentle dusk tone)
  const fogColor = new THREE.Color(0x886f82);
  if (horW > 0) {
    const fr = horR / horW;
    const fg = horG / horW;
    const fb = horB / horW;
    // Soft tone-compress average horizon HDR radiance for crisp linear fog blending
    fogColor.setRGB(fr / (1 + fr), fg / (1 + fg), fb / (1 + fb));
    fogColor.lerp(new THREE.Color(0x9a7582), 0.25);
  }

  return { sunDirection: sunDir, sunColor, hemiSkyColor, hemiGroundColor, fogColor };
}

/**
 * Creates the built-in procedural evening mountain HDRI rig synchronously so the
 * very first frame renders with full sky, reflections, fog, and sun matching.
 */
export function createEveningMountainEnvironment(renderer: THREE.WebGLRenderer): EnvironmentRig {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const background = buildEveningMountainHdriTexture(512, 256);
  const envRT = pmrem.fromEquirectangular(background);
  pmrem.dispose();

  return {
    background,
    environment: envRT.texture,
    sunDirection: PROCEDURAL_SUN_DIR.clone(),
    sunColor: new THREE.Color(0xffb878),
    sunIntensity: 2.55,
    hemiSkyColor: new THREE.Color(0x7c86bd),
    hemiGroundColor: new THREE.Color(0x4c3f4a),
    hemiIntensity: 0.64,
    fogColor: new THREE.Color(0x8b6f84),
    fillColor: new THREE.Color(0x6d7fbf),
    fillIntensity: 0.34,
    exposure: 1.05,
    environmentIntensity: 0.88,
    isCustomHdri: false,
    dispose: () => {
      background.dispose();
      envRT.dispose();
    },
  };
}

/**
 * Loads a user-provided `.hdr` file via `HDRLoader`, builds its PMREM map, and
 * auto-extracts matched sun direction, sun color, fog, and hemisphere fill light.
 */
export async function loadCustomHdriEnvironment(
  renderer: THREE.WebGLRenderer,
  url: string,
): Promise<EnvironmentRig> {
  const loader = new HDRLoader();
  const hdrTexture = await loader.loadAsync(url);
  hdrTexture.mapping = THREE.EquirectangularReflectionMapping;
  hdrTexture.needsUpdate = true;

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const envRT = pmrem.fromEquirectangular(hdrTexture);
  pmrem.dispose();

  const analyzed = analyzeEquirectangularHdri(hdrTexture);

  return {
    background: hdrTexture,
    environment: envRT.texture,
    sunDirection: analyzed.sunDirection,
    sunColor: analyzed.sunColor,
    sunIntensity: 2.25,
    hemiSkyColor: analyzed.hemiSkyColor,
    hemiGroundColor: analyzed.hemiGroundColor,
    hemiIntensity: 0.68,
    fogColor: analyzed.fogColor,
    fillColor: analyzed.hemiSkyColor.clone().lerp(new THREE.Color(0x6d7fbf), 0.35),
    fillIntensity: 0.36,
    exposure: 1.0,
    environmentIntensity: 0.95,
    isCustomHdri: true,
    dispose: () => {
      hdrTexture.dispose();
      envRT.dispose();
    },
  };
}

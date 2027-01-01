import * as THREE from 'three';

export interface ProceduralSurfaceMaps {
  waterNormalA: THREE.DataTexture;
  waterNormalB: THREE.DataTexture;
  barkNormal: THREE.DataTexture;
  rockNormal: THREE.DataTexture;
  woodNormal: THREE.DataTexture;
  // Linear roughness maps (paired with roughness: 1.0 unless noted)
  waterRoughness: THREE.DataTexture;
  varnishedWoodRoughness: THREE.DataTexture;
  weatheredWoodRoughness: THREE.DataTexture;
  wetStoneRoughness: THREE.DataTexture;
  dryStoneRoughness: THREE.DataTexture;
  barkRoughness: THREE.DataTexture;
  foliageRoughness: THREE.DataTexture;
  terrainRoughness: THREE.DataTexture;
  // Soft ambient occlusion textures (smooth feathered alpha, zero harsh edges)
  contactAo: THREE.DataTexture;
  hullWaterAo: THREE.DataTexture;
  cockpitAo: THREE.DataTexture;
  dispose: () => void;
}

/** Backwards-compatible alias if referenced elsewhere */
export type ProceduralNormalMaps = ProceduralSurfaceMaps;

function hashPeriodic(ix: number, iy: number, periodX: number, periodY: number, seed: number): number {
  const x = ((ix % periodX) + periodX) % periodX;
  const y = ((iy % periodY) + periodY) % periodY;
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function fade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Tileable periodic 2D value noise in [0, 1] so generated maps wrap seamlessly.
 */
function periodicNoise(u: number, v: number, periodX: number, periodY: number, seed: number): number {
  const x = u * periodX;
  const y = v * periodY;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = fade(x - ix);
  const fy = fade(y - iy);

  const v00 = hashPeriodic(ix, iy, periodX, periodY, seed);
  const v10 = hashPeriodic(ix + 1, iy, periodX, periodY, seed);
  const v01 = hashPeriodic(ix, iy + 1, periodX, periodY, seed);
  const v11 = hashPeriodic(ix + 1, iy + 1, periodX, periodY, seed);

  return lerp(lerp(v00, v10, fx), lerp(v01, v11, fx), fy);
}

function periodicFbm(
  u: number,
  v: number,
  basePeriodX: number,
  basePeriodY: number,
  octaves: number,
  seed: number,
): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let px = basePeriodX;
  let py = basePeriodY;
  for (let i = 0; i < octaves; i++) {
    sum += periodicNoise(u, v, px, py, seed + i * 97) * amp;
    norm += amp;
    amp *= 0.5;
    px *= 2;
    py *= 2;
  }
  return norm > 0 ? sum / norm : 0;
}

function buildNormalTexture(
  heights: Float32Array,
  size: number,
  strength: number,
  maxAnisotropy: number,
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  const sample = (x: number, y: number) => {
    const wx = ((x % size) + size) % size;
    const wy = ((y % size) + size) % size;
    return heights[wy * size + wx];
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (sample(x + 1, y) - sample(x - 1, y)) * strength;
      const dy = (sample(x, y + 1) - sample(x, y - 1)) * strength;

      let nx = -dx;
      let ny = -dy;
      let nz = 1.0;
      const invLen = 1.0 / (Math.hypot(nx, ny, nz) || 1);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;

      const idx = (y * size + x) * 4;
      data[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.min(8, Math.max(1, maxAnisotropy));
  tex.needsUpdate = true;
  return tex;
}

/**
 * Converts a scalar array of roughness values [0..1] into a linear RGBA DataTexture
 * (Three.js reads the green channel of roughnessMap in linear space).
 */
function buildRoughnessTexture(
  values: Float32Array,
  size: number,
  maxAnisotropy: number,
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const byte = Math.round(clamp01(values[i]) * 255);
    const idx = i * 4;
    data[idx] = byte;
    data[idx + 1] = byte;
    data[idx + 2] = byte;
    data[idx + 3] = 255;
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.min(8, Math.max(1, maxAnisotropy));
  tex.needsUpdate = true;
  return tex;
}

/**
 * Converts a scalar alpha array [0..1] into a smooth white-RGB linear RGBA DataTexture.
 * Materials tint the white RGB with cool natural shadow hues for gentle non-black AO.
 */
function buildSoftAoTexture(alphaValues: Float32Array, size: number): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const idx = i * 4;
    data[idx] = 255;
    data[idx + 1] = 255;
    data[idx + 2] = 255;
    data[idx + 3] = Math.round(clamp01(alphaValues[i]) * 255);
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates seamless procedural normal maps and paired linear roughness maps
 * spanning glassy flowing water (very low) -> varnished boat wood (low) ->
 * wet river stones (medium) -> dry rock, bark, timber, and foliage (high).
 */
export function createProceduralNormalMaps(maxAnisotropy = 4): ProceduralSurfaceMaps {
  const size = 256;
  const count = size * size;

  // 1. Water Normal A & Roughness (very low: 0.05 – 0.14)
  const waterAHeights = new Float32Array(count);
  const waterRoughArr = new Float32Array(count);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const swell =
        Math.sin((u * 2 + v * 3) * Math.PI * 2) * 0.22 +
        Math.sin((u * 3 - v * 2) * Math.PI * 2) * 0.14 +
        Math.cos((v * 5 + Math.sin(u * Math.PI * 4) * 0.25) * Math.PI * 2) * 0.12;
      const fbm = periodicFbm(u, v, 6, 4, 4, 101);
      const h = fbm * 0.72 + swell * 0.45;
      waterAHeights[y * size + x] = h;
      // Glassy calm troughs (0.05) with slightly choppy sunlit crests (0.14)
      const shimmer = periodicNoise(u, v, 16, 16, 149);
      waterRoughArr[y * size + x] = 0.05 + clamp01(h * 0.65 + shimmer * 0.25) * 0.09;
    }
  }
  const waterNormalA = buildNormalTexture(waterAHeights, size, 10.5, maxAnisotropy);
  waterNormalA.repeat.set(30, 96);
  const waterRoughness = buildRoughnessTexture(waterRoughArr, size, maxAnisotropy);
  waterRoughness.repeat.set(30, 96);

  // 2. Water Normal B: finer diagonal ripples sliding across layer A
  const waterBHeights = new Float32Array(count);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const chop =
        Math.sin((u * 5 - v * 4) * Math.PI * 2) * 0.16 +
        Math.cos((u * 4 + v * 6) * Math.PI * 2) * 0.14;
      const fbm = periodicFbm(u, v, 8, 8, 4, 307);
      const ridge = 1.0 - Math.abs(periodicNoise(u, v, 12, 6, 419) * 2 - 1);
      waterBHeights[y * size + x] = fbm * 0.56 + ridge * 0.26 + chop * 0.34;
    }
  }
  const waterNormalB = buildNormalTexture(waterBHeights, size, 11.5, maxAnisotropy);

  // 3. Tree Bark Normal & Roughness (high: 0.84 – 0.97)
  const barkHeights = new Float32Array(count);
  const barkRoughArr = new Float32Array(count);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const warp = periodicNoise(u, v, 4, 4, 521) * 0.08;
      const furrows = Math.sin((u + warp) * Math.PI * 2 * 14) * 0.35;
      const streaks = periodicFbm(u + warp * 0.5, v, 18, 4, 4, 601);
      const cracks = 1.0 - Math.abs(periodicNoise(u + warp, v, 24, 3, 709) * 2 - 1);
      const h = streaks * 0.65 + furrows * 0.25 - (1 - cracks) * 0.32;
      barkHeights[y * size + x] = h;
      // Deeper crevices are ultra-matte (0.97), rubbed bark plates slightly smoother (0.84)
      barkRoughArr[y * size + x] = 0.84 + clamp01(1 - (h * 0.8 + 0.35)) * 0.13;
    }
  }
  const barkNormal = buildNormalTexture(barkHeights, size, 12.0, maxAnisotropy);
  barkNormal.repeat.set(2, 2);
  const barkRoughness = buildRoughnessTexture(barkRoughArr, size, maxAnisotropy);
  barkRoughness.repeat.set(2, 2);

  // 4. Rock & Stone Normal + Wet (medium: 0.36 – 0.56) & Dry (high: 0.82 – 0.96) Roughness
  const rockHeights = new Float32Array(count);
  const wetStoneArr = new Float32Array(count);
  const dryStoneArr = new Float32Array(count);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const base = periodicFbm(u, v, 5, 5, 4, 809);
      const ridge = 1.0 - Math.abs(periodicNoise(u, v, 8, 8, 911) * 2 - 1);
      const grit = periodicNoise(u, v, 32, 32, 1013);
      const strata = Math.sin((v * 5 + base * 1.4) * Math.PI * 2) * 0.14;
      const h = base * 0.52 + ridge * 0.34 + grit * 0.16 + strata;
      rockHeights[y * size + x] = h;

      const dampPatch = periodicFbm(u, v, 4, 4, 3, 1409);
      // Wet shoreline & river stones: medium satin sheen with glossy damp pockets
      wetStoneArr[y * size + x] = 0.36 + clamp01(1 - dampPatch * 0.85) * 0.14 + grit * 0.06;
      // Dry cliff & hillside boulders: gritty high matte variation
      dryStoneArr[y * size + x] = 0.82 + clamp01(1 - h * 0.55) * 0.09 + grit * 0.05;
    }
  }
  const rockNormal = buildNormalTexture(rockHeights, size, 11.0, maxAnisotropy);
  rockNormal.repeat.set(2, 2);
  const wetStoneRoughness = buildRoughnessTexture(wetStoneArr, size, maxAnisotropy);
  wetStoneRoughness.repeat.set(2, 2);
  const dryStoneRoughness = buildRoughnessTexture(dryStoneArr, size, maxAnisotropy);
  dryStoneRoughness.repeat.set(2, 2);

  // 5. Wood Grain Normal + Varnished Boat Wood (low: 0.20 – 0.38) & Weathered Timber (high: 0.68 – 0.88)
  const woodHeights = new Float32Array(count);
  const varnishedArr = new Float32Array(count);
  const weatheredArr = new Float32Array(count);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const ringWarp = periodicFbm(u, v, 3, 2, 3, 1103) * 1.85;
      const rings = Math.sin((u * 10 + ringWarp) * Math.PI * 2) * 0.5 + 0.5;
      const fibers = periodicFbm(u, v, 28, 3, 3, 1217);
      const plankPos = (u * 4) % 1;
      const seamMask = plankPos < 0.04 || plankPos > 0.96 ? 1 : 0;
      const h = rings * 0.42 + fibers * 0.42 - seamMask * 0.45;
      woodHeights[y * size + x] = h;

      // Varnished boat wood: low glossy finish along grain, slightly softer inside pores & seams
      varnishedArr[y * size + x] = 0.2 + (1 - rings) * 0.08 + fibers * 0.06 + seamMask * 0.14;
      // Outdoor bridges/docks/gantries: dry sun-weathered timber
      weatheredArr[y * size + x] = 0.68 + (1 - rings) * 0.08 + fibers * 0.08 + seamMask * 0.08;
    }
  }
  const woodNormal = buildNormalTexture(woodHeights, size, 8.5, maxAnisotropy);
  woodNormal.repeat.set(2, 2);
  const varnishedWoodRoughness = buildRoughnessTexture(varnishedArr, size, maxAnisotropy);
  varnishedWoodRoughness.repeat.set(2, 2);
  const weatheredWoodRoughness = buildRoughnessTexture(weatheredArr, size, maxAnisotropy);
  weatheredWoodRoughness.repeat.set(2, 2);

  // 6. Foliage & Leaves Roughness (high: 0.78 – 0.95)
  const foliageArr = new Float32Array(count);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const clumps = periodicFbm(u, v, 6, 6, 3, 1601);
      const needles = periodicNoise(u, v, 28, 28, 1709);
      foliageArr[y * size + x] = 0.78 + clumps * 0.11 + needles * 0.06;
    }
  }
  const foliageRoughness = buildRoughnessTexture(foliageArr, size, maxAnisotropy);
  foliageRoughness.repeat.set(2, 2);

  // 7. Valley Terrain Roughness (matte mottled variation: 0.78 – 0.96)
  const terrainArr = new Float32Array(count);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const patches = periodicFbm(u, v, 5, 5, 4, 1811);
      const grit = periodicNoise(u, v, 24, 24, 1907);
      terrainArr[y * size + x] = 0.78 + patches * 0.12 + grit * 0.06;
    }
  }
  const terrainRoughness = buildRoughnessTexture(terrainArr, size, maxAnisotropy);
  terrainRoughness.repeat.set(2, 2);

  // 8. Soft Ambient Occlusion Textures (128x128, feathered alpha, zero harsh edges)
  const aoSize = 128;
  const aoCount = aoSize * aoSize;

  // 8a. Radial contact AO disc for trees, stones, piers, and interior boat contacts
  const contactArr = new Float32Array(aoCount);
  for (let y = 0; y < aoSize; y++) {
    const dy = ((y + 0.5) / aoSize) * 2 - 1;
    for (let x = 0; x < aoSize; x++) {
      const dx = ((x + 0.5) / aoSize) * 2 - 1;
      const r = Math.hypot(dx, dy);
      if (r >= 0.98) {
        contactArr[y * aoSize + x] = 0;
      } else {
        // Combine gentle Gaussian core with smoothstep edge taper so alpha hits zero seamlessly
        const gauss = Math.exp(-r * r * 3.1);
        const edge = 1 - clamp01((r - 0.52) / 0.46);
        const smoothEdge = edge * edge * (3 - 2 * edge);
        contactArr[y * aoSize + x] = gauss * smoothEdge * 0.88;
      }
    }
  }
  const contactAo = buildSoftAoTexture(contactArr, aoSize);

  // 8b. Feathered hull waterline AO matching pointed bow (v -> 1 / -Z) & broad stern (v -> 0 / +Z)
  const hullArr = new Float32Array(aoCount);
  for (let y = 0; y < aoSize; y++) {
    const v = (y + 0.5) / aoSize; // 0 = stern (+Z), 1 = bow (-Z)
    for (let x = 0; x < aoSize; x++) {
      const dx = Math.abs(((x + 0.5) / aoSize) * 2 - 1);

      // Compute normalized half-width of the boat hull silhouette along its length
      let hullHalfW = 0.54;
      let lengthFade = 1.0;
      if (v > 0.58) {
        // Taper smoothly toward the pointed racing bow tip around v = 0.92
        const t = clamp01((v - 0.58) / 0.34);
        hullHalfW = 0.54 * (1 - t * 0.86);
        lengthFade = 1 - Math.pow(t, 2.2) * 0.35;
      } else if (v < 0.17) {
        // Soft round-off just behind the stern transom & motor pod
        const t = clamp01((0.17 - v) / 0.15);
        hullHalfW = 0.54 * (1 - t * 0.32);
        lengthFade = 1 - t * t;
      }

      const dSide = Math.max(0, dx - hullHalfW * 0.52);
      const sideFalloff = Math.exp(-Math.pow(dSide / (0.28 + hullHalfW * 0.16), 2.0));
      const dFront = v > 0.9 ? (v - 0.9) / 0.095 : 0;
      const frontFade = 1 - clamp01(dFront);
      const dBack = v < 0.08 ? (0.08 - v) / 0.075 : 0;
      const backFade = 1 - clamp01(dBack);
      const softFrame =
        Math.min(1, frontFade * frontFade * (3 - 2 * frontFade)) *
        Math.min(1, backFade * backFade * (3 - 2 * backFade)) *
        Math.pow(1 - clamp01((dx - 0.72) / 0.26), 2);

      // Slightly richer shadow band right along the submerged chine/edge of the hull
      const chineBoost = 1.0 + 0.16 * Math.exp(-Math.pow((dx - hullHalfW * 0.82) / 0.16, 2));
      hullArr[y * aoSize + x] = clamp01(sideFalloff * lengthFade * softFrame * chineBoost * 0.85);
    }
  }
  const hullWaterAo = buildSoftAoTexture(hullArr, aoSize);

  // 8c. Soft cockpit interior perimeter AO (gunwales, cowl front, stern corner darkening)
  const cockpitArr = new Float32Array(aoCount);
  for (let y = 0; y < aoSize; y++) {
    const v = (y + 0.5) / aoSize; // 0 = stern, 1 = bow
    const dv = Math.abs(v * 2 - 1);
    for (let x = 0; x < aoSize; x++) {
      const dx = Math.abs(((x + 0.5) / aoSize) * 2 - 1);
      // Soft inward vignette strongest close to the inner gunwale walls and bow/stern ends
      const wallX = Math.pow(clamp01((dx - 0.28) / 0.72), 1.85);
      const wallZ = Math.pow(clamp01((dv - 0.42) / 0.58), 1.95);
      // Extra gentle shade tucked behind the front windshield cowl (around v = 0.62..0.82)
      const cowlShade = Math.exp(-Math.pow((v - 0.69) / 0.14, 2)) * (1 - dx * dx * 0.25) * 0.42;
      const edgeMask = Math.max(wallX * 0.86, wallZ * 0.72, wallX * wallZ * 0.95);
      cockpitArr[y * aoSize + x] = clamp01(edgeMask + cowlShade);
    }
  }
  const cockpitAo = buildSoftAoTexture(cockpitArr, aoSize);

  return {
    waterNormalA,
    waterNormalB,
    barkNormal,
    rockNormal,
    woodNormal,
    waterRoughness,
    varnishedWoodRoughness,
    weatheredWoodRoughness,
    wetStoneRoughness,
    dryStoneRoughness,
    barkRoughness,
    foliageRoughness,
    terrainRoughness,
    contactAo,
    hullWaterAo,
    cockpitAo,
    dispose: () => {
      waterNormalA.dispose();
      waterNormalB.dispose();
      barkNormal.dispose();
      rockNormal.dispose();
      woodNormal.dispose();
      waterRoughness.dispose();
      varnishedWoodRoughness.dispose();
      weatheredWoodRoughness.dispose();
      wetStoneRoughness.dispose();
      dryStoneRoughness.dispose();
      barkRoughness.dispose();
      foliageRoughness.dispose();
      terrainRoughness.dispose();
      contactAo.dispose();
      hullWaterAo.dispose();
      cockpitAo.dispose();
    },
  };
}

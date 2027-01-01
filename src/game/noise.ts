/**
 * Deterministic 2D gradient-style value noise and fractal Brownian motion (fBM)
 * for shaping alpine hills, craggy riverbanks, forest clearings, and stone clusters.
 */

function hash2D(ix: number, iz: number, seed: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function fade(t: number): number {
  // Quintic smoothstep for C2-continuous hills with zero grid seams
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Smooth 2D value noise returning values in [-1, 1].
 */
export function valueNoise2D(x: number, z: number, seed = 17): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = fade(x - ix);
  const fz = fade(z - iz);

  const v00 = hash2D(ix, iz, seed) * 2 - 1;
  const v10 = hash2D(ix + 1, iz, seed) * 2 - 1;
  const v01 = hash2D(ix, iz + 1, seed) * 2 - 1;
  const v11 = hash2D(ix + 1, iz + 1, seed) * 2 - 1;

  return lerp(lerp(v00, v10, fx), lerp(v01, v11, fx), fz);
}

/**
 * Multi-octave fractal Brownian motion returning approximately [-1, 1].
 */
export function fbm2D(
  x: number,
  z: number,
  octaves = 4,
  lacunarity = 2.03,
  gain = 0.5,
  seed = 17,
): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1.0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise2D(x * freq, z * freq, seed + i * 101) * amp;
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? sum / norm : 0;
}

/**
 * Ridged multifractal noise returning [0, 1] for crisp alpine ridges and rocky outcrops.
 */
export function ridged2D(
  x: number,
  z: number,
  octaves = 3,
  lacunarity = 2.1,
  gain = 0.5,
  seed = 73,
): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1.0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    const n = 1.0 - Math.abs(valueNoise2D(x * freq, z * freq, seed + i * 131));
    const ridge = n * n;
    sum += ridge * amp;
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? sum / norm : 0;
}

/**
 * Fast seeded PRNG (mulberry32) for natural jittered scattering.
 */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

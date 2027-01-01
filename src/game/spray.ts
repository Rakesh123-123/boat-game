import * as THREE from 'three';

const DROPLET_POOL = 960;
const MIST_POOL = 240;
const FOAM_POOL = 360;
const GRAVITY = 21.5;

interface Droplet {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  life: number;
  size: number;
  r: number;
  g: number;
  b: number;
}

interface MistPuff {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  life: number;
  startSize: number;
  endSize: number;
  maxAlpha: number;
  seed: number;
  r: number;
  g: number;
  b: number;
}

interface FoamStamp {
  active: boolean;
  x: number;
  z: number;
  yaw: number;
  driftX: number;
  driftZ: number;
  age: number;
  life: number;
  startW: number;
  endW: number;
  startL: number;
  endL: number;
  maxAlpha: number;
}

function hash2D(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function smoothNoise(u: number, v: number, freq: number, seed: number): number {
  const x = u * freq;
  const y = v * freq;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = hash2D(ix, iy, seed);
  const b = hash2D(ix + 1, iy, seed);
  const c = hash2D(ix, iy + 1, seed);
  const d = hash2D(ix + 1, iy + 1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

/**
 * Generates a lacy, feathered froth DataTexture for the persistent river foam trail
 * so wakes look like organic churning bubbles rather than flat rectangles or dots.
 */
function buildFoamTrailTexture(size = 128): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    const dy = v * 2 - 1;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const dx = u * 2 - 1;
      const r = Math.hypot(dx * 1.05, dy * 0.92);
      const radial = Math.max(0, 1 - r);
      const falloff = radial * radial * (3 - 2 * radial);

      // Multi-scale bubbly lace noise breaks up the foam naturally
      const n1 = smoothNoise(u, v, 6.0, 211);
      const n2 = smoothNoise(u, v, 14.0, 419);
      const n3 = smoothNoise(u, v, 26.0, 733);
      const bubbles = Math.max(0, Math.min(1, n1 * 0.45 + n2 * 0.35 + n3 * 0.2));
      const lace = Math.max(0, (bubbles - 0.24) / 0.76);
      const alpha = Math.max(0, Math.min(1, falloff * (0.38 + lace * 0.88)));

      const idx = (y * size + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = Math.round(alpha * 255);
    }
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

const _dummy = new THREE.Object3D();
const _tmpColor = new THREE.Color();

/**
 * Zero-GC three-layer boat spray & wake system:
 * 1. Tiny gravity-driven water droplets (Points sprite shader) arcing up and fading.
 * 2. Soft feathered translucent mist puffs expanding gently behind each boat.
 * 3. Persistent frothy foam trail stamped onto the water surface (drifts & fades).
 */
export class WaterSpraySystem {
  private readonly scene: THREE.Scene;
  private readonly sunTint = new THREE.Color(0xfff0dc);

  // Layer 1: Tiny flying water droplets
  private readonly droplets: Droplet[] = [];
  private dropletCursor = 0;
  private readonly dropletPos = new Float32Array(DROPLET_POOL * 3);
  private readonly dropletSize = new Float32Array(DROPLET_POOL);
  private readonly dropletAlpha = new Float32Array(DROPLET_POOL);
  private readonly dropletColor = new Float32Array(DROPLET_POOL * 3);
  private readonly dropletGeo: THREE.BufferGeometry;
  private readonly dropletMat: THREE.ShaderMaterial;
  private readonly dropletPoints: THREE.Points;

  // Layer 2: Soft feathered mist clouds behind each boat
  private readonly mist: MistPuff[] = [];
  private mistCursor = 0;
  private readonly mistPos = new Float32Array(MIST_POOL * 3);
  private readonly mistSize = new Float32Array(MIST_POOL);
  private readonly mistAlpha = new Float32Array(MIST_POOL);
  private readonly mistSeed = new Float32Array(MIST_POOL);
  private readonly mistColor = new Float32Array(MIST_POOL * 3);
  private readonly mistGeo: THREE.BufferGeometry;
  private readonly mistMat: THREE.ShaderMaterial;
  private readonly mistPoints: THREE.Points;

  // Layer 3: Persistent lacy foam trail on the water surface
  private readonly foams: FoamStamp[] = [];
  private foamCursor = 0;
  private readonly foamAlpha = new Float32Array(FOAM_POOL);
  private readonly foamTex: THREE.DataTexture;
  private readonly foamGeo: THREE.PlaneGeometry;
  private readonly foamMat: THREE.ShaderMaterial;
  private readonly foamMesh: THREE.InstancedMesh;

  // Per-boat emission accumulators (indexed by boat slot)
  private readonly dropletAcc: number[] = [];
  private readonly mistAcc: number[] = [];
  private readonly foamAcc: number[] = [];

  constructor(scene: THREE.Scene, viewportHeight: number, pixelRatio: number) {
    this.scene = scene;
    const initialScale = Math.max(100, viewportHeight * pixelRatio * 0.902);

    // 1. Droplets setup
    for (let i = 0; i < DROPLET_POOL; i++) {
      this.droplets.push({
        active: false,
        x: 0,
        y: -100,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        age: 0,
        life: 0.5,
        size: 0.14,
        r: 1,
        g: 1,
        b: 1,
      });
      this.dropletPos[i * 3 + 1] = -100;
    }
    this.dropletGeo = new THREE.BufferGeometry();
    this.dropletGeo.setAttribute('position', new THREE.BufferAttribute(this.dropletPos, 3));
    this.dropletGeo.setAttribute('aSize', new THREE.BufferAttribute(this.dropletSize, 1));
    this.dropletGeo.setAttribute('aAlpha', new THREE.BufferAttribute(this.dropletAlpha, 1));
    this.dropletGeo.setAttribute('aColor', new THREE.BufferAttribute(this.dropletColor, 3));

    this.dropletMat = new THREE.ShaderMaterial({
      uniforms: {
        uScale: { value: initialScale },
        uSunTint: { value: this.sunTint },
      },
      vertexShader: /* glsl */ `
        attribute float aSize;
        attribute float aAlpha;
        attribute vec3 aColor;
        uniform float uScale;
        varying float vAlpha;
        varying vec3 vColor;
        void main() {
          vAlpha = aAlpha;
          vColor = aColor;
          vec4 mvPosition = modelViewMatrix * vec4( position, 1.0 );
          gl_Position = projectionMatrix * mvPosition;
          gl_PointSize = aAlpha > 0.002 ? clamp( aSize * uScale / max( -mvPosition.z, 1.0 ), 1.4, 14.0 ) : 0.0;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uSunTint;
        varying float vAlpha;
        varying vec3 vColor;
        void main() {
          if ( vAlpha <= 0.002 ) discard;
          vec2 p = gl_PointCoord * 2.0 - 1.0;
          float r = length( p );
          if ( r > 1.0 ) discard;
          // Crisp sparkling water bead with soft antialiased edge (never boxy or chalky)
          float core = smoothstep( 1.0, 0.25, r );
          float spec = smoothstep( 0.55, 0.0, length( p - vec2( -0.22, -0.25 ) ) ) * 0.45;
          vec3 col = mix( vColor, uSunTint, 0.24 ) + vec3( spec );
          gl_FragColor = vec4( col, core * vAlpha );
        }
      `,
      transparent: true,
      depthWrite: false,
    });
    this.dropletPoints = new THREE.Points(this.dropletGeo, this.dropletMat);
    this.dropletPoints.frustumCulled = false;
    this.dropletPoints.renderOrder = 3;
    this.scene.add(this.dropletPoints);

    // 2. Soft Mist setup
    for (let i = 0; i < MIST_POOL; i++) {
      this.mist.push({
        active: false,
        x: 0,
        y: -100,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        age: 0,
        life: 0.9,
        startSize: 0.9,
        endSize: 2.6,
        maxAlpha: 0.24,
        seed: i * 1.618,
        r: 1,
        g: 1,
        b: 1,
      });
      this.mistPos[i * 3 + 1] = -100;
    }
    this.mistGeo = new THREE.BufferGeometry();
    this.mistGeo.setAttribute('position', new THREE.BufferAttribute(this.mistPos, 3));
    this.mistGeo.setAttribute('aSize', new THREE.BufferAttribute(this.mistSize, 1));
    this.mistGeo.setAttribute('aAlpha', new THREE.BufferAttribute(this.mistAlpha, 1));
    this.mistGeo.setAttribute('aSeed', new THREE.BufferAttribute(this.mistSeed, 1));
    this.mistGeo.setAttribute('aColor', new THREE.BufferAttribute(this.mistColor, 3));

    this.mistMat = new THREE.ShaderMaterial({
      uniforms: {
        uScale: { value: initialScale },
        uSunTint: { value: this.sunTint },
      },
      vertexShader: /* glsl */ `
        attribute float aSize;
        attribute float aAlpha;
        attribute float aSeed;
        attribute vec3 aColor;
        uniform float uScale;
        varying float vAlpha;
        varying float vSeed;
        varying vec3 vColor;
        void main() {
          vAlpha = aAlpha;
          vSeed = aSeed;
          vColor = aColor;
          vec4 mvPosition = modelViewMatrix * vec4( position, 1.0 );
          gl_Position = projectionMatrix * mvPosition;
          gl_PointSize = aAlpha > 0.002 ? clamp( aSize * uScale / max( -mvPosition.z, 1.0 ), 4.0, 140.0 ) : 0.0;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uSunTint;
        varying float vAlpha;
        varying float vSeed;
        varying vec3 vColor;
        void main() {
          if ( vAlpha <= 0.002 ) discard;
          vec2 p = gl_PointCoord * 2.0 - 1.0;
          float cs = cos( vSeed );
          float sn = sin( vSeed );
          p = vec2( p.x * cs - p.y * sn, p.x * sn + p.y * cs );
          float r = length( p );
          if ( r >= 1.0 ) discard;
          // Wispy multi-lobe feathered cloud puff with zero hard edge
          float base = exp( -r * r * 3.1 ) * smoothstep( 1.0, 0.35, r );
          float wisp = 0.72 + 0.28 * sin( p.x * 5.2 + vSeed ) * cos( p.y * 4.6 - vSeed * 0.7 );
          vec3 col = mix( vColor * 0.92, uSunTint, 0.28 );
          gl_FragColor = vec4( col, base * wisp * vAlpha );
        }
      `,
      transparent: true,
      depthWrite: false,
    });
    this.mistPoints = new THREE.Points(this.mistGeo, this.mistMat);
    this.mistPoints.frustumCulled = false;
    this.mistPoints.renderOrder = 2;
    this.scene.add(this.mistPoints);

    // 3. Persistent Foam Trail on the Water
    this.foamTex = buildFoamTrailTexture(128);
    this.foamGeo = new THREE.PlaneGeometry(1, 1);
    this.foamGeo.rotateX(-Math.PI * 0.5);
    this.foamGeo.setAttribute('aAlpha', new THREE.InstancedBufferAttribute(this.foamAlpha, 1));

    this.foamMat = new THREE.ShaderMaterial({
      uniforms: {
        uFoamMap: { value: this.foamTex },
        uSunTint: { value: this.sunTint },
      },
      vertexShader: /* glsl */ `
        attribute float aAlpha;
        varying vec2 vUv;
        varying float vAlpha;
        void main() {
          vUv = uv;
          vAlpha = aAlpha;
          vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4( position, 1.0 );
          gl_Position = projectionMatrix * mvPosition;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uFoamMap;
        uniform vec3 uSunTint;
        varying vec2 vUv;
        varying float vAlpha;
        void main() {
          if ( vAlpha <= 0.002 ) discard;
          vec4 tex = texture2D( uFoamMap, vUv );
          float a = tex.a * vAlpha;
          if ( a <= 0.004 ) discard;
          vec3 col = mix( vec3( 0.84, 0.94, 0.97 ), uSunTint, 0.22 );
          gl_FragColor = vec4( col, a );
        }
      `,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.foamMesh = new THREE.InstancedMesh(this.foamGeo, this.foamMat, FOAM_POOL);
    this.foamMesh.frustumCulled = false;
    this.foamMesh.renderOrder = 1;

    for (let i = 0; i < FOAM_POOL; i++) {
      this.foams.push({
        active: false,
        x: 0,
        z: 0,
        yaw: 0,
        driftX: 0,
        driftZ: 0,
        age: 0,
        life: 2.5,
        startW: 1,
        endW: 2.5,
        startL: 1.5,
        endL: 3,
        maxAlpha: 0.5,
      });
      _dummy.position.set(0, -100, 0);
      _dummy.scale.setScalar(0.001);
      _dummy.updateMatrix();
      this.foamMesh.setMatrixAt(i, _dummy.matrix);
      this.foamAlpha[i] = 0;
    }
    this.foamMesh.instanceMatrix.needsUpdate = true;
    this.scene.add(this.foamMesh);
  }

  public setSunColor(sunColor: THREE.Color): void {
    // Keep spray/foam mostly bright white-cyan with a subtle warm evening tint
    this.sunTint.setRGB(0.95, 0.98, 1.0).lerp(sunColor, 0.32);
  }

  public resize(viewportHeight: number, pixelRatio: number): void {
    const scale = Math.max(100, viewportHeight * pixelRatio * 0.902);
    this.dropletMat.uniforms.uScale.value = scale;
    this.mistMat.uniforms.uScale.value = scale;
  }

  public clear(): void {
    for (let i = 0; i < DROPLET_POOL; i++) {
      this.droplets[i].active = false;
      this.dropletAlpha[i] = 0;
      this.dropletPos[i * 3 + 1] = -100;
    }
    for (let i = 0; i < MIST_POOL; i++) {
      this.mist[i].active = false;
      this.mistAlpha[i] = 0;
      this.mistPos[i * 3 + 1] = -100;
    }
    for (let i = 0; i < FOAM_POOL; i++) {
      this.foams[i].active = false;
      this.foamAlpha[i] = 0;
      _dummy.position.set(0, -100, 0);
      _dummy.scale.setScalar(0.001);
      _dummy.updateMatrix();
      this.foamMesh.setMatrixAt(i, _dummy.matrix);
    }
    this.dropletAcc.fill(0);
    this.mistAcc.fill(0);
    this.foamAcc.fill(0);
    this.flushAttributes();
  }

  private spawnDroplet(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    size: number,
    life: number,
    colorHex = 0xf4fcff,
  ): void {
    const d = this.droplets[this.dropletCursor];
    this.dropletCursor = (this.dropletCursor + 1) % DROPLET_POOL;
    _tmpColor.setHex(colorHex);
    d.active = true;
    d.x = x;
    d.y = y;
    d.z = z;
    d.vx = vx;
    d.vy = vy;
    d.vz = vz;
    d.age = 0;
    d.life = life;
    d.size = size;
    d.r = _tmpColor.r;
    d.g = _tmpColor.g;
    d.b = _tmpColor.b;
  }

  private spawnMist(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    startSize: number,
    endSize: number,
    life: number,
    maxAlpha: number,
    colorHex = 0xeaf6fa,
  ): void {
    const m = this.mist[this.mistCursor];
    this.mistCursor = (this.mistCursor + 1) % MIST_POOL;
    _tmpColor.setHex(colorHex);
    m.active = true;
    m.x = x;
    m.y = y;
    m.z = z;
    m.vx = vx;
    m.vy = vy;
    m.vz = vz;
    m.age = 0;
    m.life = life;
    m.startSize = startSize;
    m.endSize = endSize;
    m.maxAlpha = maxAlpha;
    m.seed = Math.random() * Math.PI * 2;
    m.r = _tmpColor.r;
    m.g = _tmpColor.g;
    m.b = _tmpColor.b;
  }

  private spawnFoamStamp(
    x: number,
    z: number,
    yaw: number,
    driftX: number,
    driftZ: number,
    startW: number,
    endW: number,
    startL: number,
    endL: number,
    life: number,
    maxAlpha: number,
  ): void {
    const f = this.foams[this.foamCursor];
    this.foamCursor = (this.foamCursor + 1) % FOAM_POOL;
    f.active = true;
    f.x = x;
    f.z = z;
    f.yaw = yaw + (Math.random() - 0.5) * 0.45;
    f.driftX = driftX;
    f.driftZ = driftZ;
    f.age = 0;
    f.life = life;
    f.startW = startW;
    f.endW = endW;
    f.startL = startL;
    f.endL = endL;
    f.maxAlpha = maxAlpha;
  }

  /**
   * Emits speed-scaled droplets (bow sheets + stern rooster-tail), soft billowing
   * mist behind the boat, and persistent fanning foam wake trails on the river.
   */
  public emitBoatWake(
    slot: number,
    x: number,
    z: number,
    yaw: number,
    speed: number,
    steerAmount: number,
    isBoost: boolean,
    dt: number,
    densityScale = 1.0,
  ): void {
    if (speed < 3.5) return;
    while (this.dropletAcc.length <= slot) {
      this.dropletAcc.push(0);
      this.mistAcc.push(0);
      this.foamAcc.push(0);
    }

    const speedRatio = Math.min(1.35, speed / 32.0);
    const boostMul = isBoost ? 1.55 : 1.0;
    const sinY = Math.sin(yaw);
    const cosY = Math.cos(yaw);
    const rightX = cosY;
    const rightZ = -sinY;

    // 1. Tiny gravity-arcing water droplets (much denser & higher at high speed!)
    const dropletRate = (14 + speedRatio * speedRatio * 105) * boostMul * densityScale;
    this.dropletAcc[slot] += dt * dropletRate;
    while (this.dropletAcc[slot] >= 1) {
      this.dropletAcc[slot] -= 1;

      const isRoosterTail = Math.random() < 0.48;
      const dropColor = isBoost && Math.random() < 0.25 ? 0xffe9a6 : 0xf4fcff;

      if (isRoosterTail) {
        // High sparkling rooster-tail plume spraying straight up behind the outboard motor
        const px = x + sinY * (2.55 + Math.random() * 0.4) + rightX * (Math.random() - 0.5) * 0.5;
        const pz = z + cosY * (2.55 + Math.random() * 0.4) + rightZ * (Math.random() - 0.5) * 0.5;
        const sideKick = (Math.random() - 0.5) * (2.6 + speedRatio * 2.8);
        const backKick = 1.6 + speedRatio * 4.5 + Math.random() * 2.4;
        const upKick = (2.8 + speedRatio * 5.6 + Math.random() * 2.8) * (isBoost ? 1.25 : 1.0);
        this.spawnDroplet(
          px,
          0.18 + Math.random() * 0.16,
          pz,
          rightX * sideKick + sinY * backKick,
          upKick,
          rightZ * sideKick + cosY * backKick,
          0.075 + Math.random() * 0.115,
          0.34 + Math.random() * 0.34,
          dropColor,
        );
      } else {
        // Fanning bow-chine spray sheets kicked out from both sides of the hull (stronger on outside of turns)
        const outsideTurn = Math.abs(steerAmount) > 0.15 ? -Math.sign(steerAmount) : 0;
        const side = Math.random() < (outsideTurn === 1 ? 0.68 : outsideTurn === -1 ? 0.32 : 0.5) ? 1 : -1;
        const turnBoost = side === outsideTurn ? 1.38 : 0.92;
        const along = -1.25 + Math.random() * 2.4;
        const px = x + sinY * along + rightX * side * (0.98 + Math.random() * 0.25);
        const pz = z + cosY * along + rightZ * side * (0.98 + Math.random() * 0.25);
        const outKick = (2.8 + speedRatio * 4.8 + Math.random() * 2.4) * turnBoost;
        const backKick = (0.6 + speedRatio * 2.4 + Math.random() * 1.4);
        const upKick = (1.6 + speedRatio * 3.8 + Math.random() * 2.1) * turnBoost;
        this.spawnDroplet(
          px,
          0.1 + Math.random() * 0.12,
          pz,
          rightX * side * outKick + sinY * backKick,
          upKick,
          rightZ * side * outKick + cosY * backKick,
          0.065 + Math.random() * 0.1,
          0.28 + Math.random() * 0.32,
          dropColor,
        );
      }
    }

    // 2. Soft feathered mist billowing behind the stern & bow wake
    const mistRate = (4 + speedRatio * 18) * boostMul * densityScale;
    this.mistAcc[slot] += dt * mistRate;
    while (this.mistAcc[slot] >= 1) {
      this.mistAcc[slot] -= 1;
      const side = (Math.random() - 0.5) * 1.65;
      const px = x + sinY * (2.6 + Math.random() * 1.1) + rightX * side;
      const pz = z + cosY * (2.6 + Math.random() * 1.1) + rightZ * side;
      this.spawnMist(
        px,
        0.35 + Math.random() * 0.45,
        pz,
        rightX * side * (1.2 + speedRatio * 1.4) + sinY * (1.4 + speedRatio * 2.2),
        0.55 + Math.random() * (0.85 + speedRatio * 0.75),
        rightZ * side * (1.2 + speedRatio * 1.4) + cosY * (1.4 + speedRatio * 2.2),
        (0.75 + speedRatio * 0.55) * (isBoost ? 1.2 : 1.0),
        (2.4 + speedRatio * 2.2) * (isBoost ? 1.3 : 1.0),
        0.65 + Math.random() * 0.5,
        Math.min(0.3, (0.1 + speedRatio * 0.14) * (isBoost ? 1.25 : 1.0)),
        isBoost && Math.random() < 0.22 ? 0xffe9b5 : 0xebf6fa,
      );
    }

    // 3. Persistent foam trail on the river surface (center churn + fanning V-wake edges)
    const foamRate = (7 + speedRatio * 14) * Math.max(0.65, densityScale);
    this.foamAcc[slot] += dt * foamRate;
    while (this.foamAcc[slot] >= 1) {
      this.foamAcc[slot] -= 1;
      const sternX = x + sinY * 2.1;
      const sternZ = z + cosY * 2.1;

      // Center prop-wash frothy trail
      this.spawnFoamStamp(
        sternX + (Math.random() - 0.5) * 0.35,
        sternZ + (Math.random() - 0.5) * 0.35,
        yaw,
        sinY * 0.35,
        cosY * 0.35 - 1.8, // gently drifts downstream with river current
        1.15 + speedRatio * 0.45,
        2.9 + speedRatio * 1.5,
        1.8 + speedRatio * 0.9,
        4.2 + speedRatio * 2.0,
        2.1 + speedRatio * 1.1,
        Math.min(0.56, 0.28 + speedRatio * 0.24),
      );

      // Left & right fanning V-wake foam rails
      for (const side of [-1, 1] as const) {
        const fx = sternX + rightX * side * (1.05 + Math.random() * 0.18);
        const fz = sternZ + rightZ * side * (1.05 + Math.random() * 0.18);
        this.spawnFoamStamp(
          fx,
          fz,
          yaw + side * 0.28,
          rightX * side * (1.15 + speedRatio * 1.35),
          rightZ * side * (1.15 + speedRatio * 1.35) - 1.8,
          0.72 + speedRatio * 0.26,
          2.25 + speedRatio * 1.05,
          1.45 + speedRatio * 0.75,
          3.4 + speedRatio * 1.45,
          2.3 + speedRatio * 1.15,
          Math.min(0.5, 0.24 + speedRatio * 0.2),
        );
      }
    }
  }

  /**
   * High-energy splash burst of droplets, soft mist, and a foam ring on impacts & gates.
   */
  public spawnSplashBurst(x: number, z: number, count: number, power = 1, colorHex = 0xf4fcff): void {
    const dropCount = Math.round(count * 2.4);
    for (let i = 0; i < dropCount; i++) {
      const ang = (i / Math.max(1, dropCount)) * Math.PI * 2 + (Math.random() - 0.5) * 0.65;
      const spd = (2.6 + Math.random() * 6.0) * power;
      this.spawnDroplet(
        x + Math.cos(ang) * (0.35 + Math.random() * 0.45),
        0.2 + Math.random() * 0.25,
        z + Math.sin(ang) * (0.35 + Math.random() * 0.45),
        Math.cos(ang) * spd,
        (3.4 + Math.random() * 5.8) * power,
        Math.sin(ang) * spd,
        0.09 + Math.random() * 0.13,
        0.38 + Math.random() * 0.4,
        colorHex,
      );
    }

    const mistCount = Math.max(3, Math.round(count * 0.45));
    for (let i = 0; i < mistCount; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = (1.2 + Math.random() * 2.8) * power;
      this.spawnMist(
        x + Math.cos(ang) * 0.4,
        0.35 + Math.random() * 0.35,
        z + Math.sin(ang) * 0.4,
        Math.cos(ang) * spd,
        1.1 + Math.random() * 1.4 * power,
        Math.sin(ang) * spd,
        0.95 * power,
        3.2 * power,
        0.75 + Math.random() * 0.45,
        0.24,
        colorHex,
      );
    }

    this.spawnFoamStamp(x, z, Math.random() * Math.PI, 0, -1.5, 1.8 * power, 4.6 * power, 1.8 * power, 4.6 * power, 2.2, 0.48);
  }

  public update(dt: number): void {
    // 1. Update water droplets (gravity + subtle air drag + smooth fade)
    for (let i = 0; i < DROPLET_POOL; i++) {
      const d = this.droplets[i];
      if (!d.active) continue;
      d.age += dt;
      if (d.age >= d.life) {
        d.active = false;
        this.dropletAlpha[i] = 0;
        this.dropletPos[i * 3 + 1] = -100;
        continue;
      }

      d.vy -= GRAVITY * dt;
      const drag = Math.exp(-0.75 * dt);
      d.vx *= drag;
      d.vz *= drag;
      d.x += d.vx * dt;
      d.y += d.vy * dt;
      d.z += d.vz * dt;

      if (d.y <= 0.02 && d.vy < 0) {
        d.active = false;
        this.dropletAlpha[i] = 0;
        this.dropletPos[i * 3 + 1] = -100;
        continue;
      }

      const t = d.age / d.life;
      const fadeIn = Math.min(1, t / 0.07);
      const fadeOut = Math.pow(1 - t, 1.65);

      this.dropletPos[i * 3] = d.x;
      this.dropletPos[i * 3 + 1] = d.y;
      this.dropletPos[i * 3 + 2] = d.z;
      this.dropletSize[i] = d.size * (1.0 - t * 0.35);
      this.dropletAlpha[i] = fadeIn * fadeOut * 0.88;
      this.dropletColor[i * 3] = d.r;
      this.dropletColor[i * 3 + 1] = d.g;
      this.dropletColor[i * 3 + 2] = d.b;
    }

    // 2. Update soft mist puffs (air drag + gentle rise + expand & fade)
    for (let i = 0; i < MIST_POOL; i++) {
      const m = this.mist[i];
      if (!m.active) continue;
      m.age += dt;
      if (m.age >= m.life) {
        m.active = false;
        this.mistAlpha[i] = 0;
        this.mistPos[i * 3 + 1] = -100;
        continue;
      }

      const drag = Math.exp(-1.9 * dt);
      m.vx *= drag;
      m.vz *= drag;
      m.vy = m.vy * Math.exp(-1.1 * dt) + 0.18 * dt;
      m.x += m.vx * dt;
      m.y += m.vy * dt;
      m.z += m.vz * dt;

      const t = m.age / m.life;
      const fadeIn = Math.min(1, t / 0.16);
      const fadeOut = Math.pow(1 - t, 1.85);
      this.mistPos[i * 3] = m.x;
      this.mistPos[i * 3 + 1] = m.y;
      this.mistPos[i * 3 + 2] = m.z;
      this.mistSize[i] = m.startSize + (m.endSize - m.startSize) * Math.pow(t, 0.72);
      this.mistAlpha[i] = fadeIn * fadeOut * m.maxAlpha;
      this.mistSeed[i] = m.seed + t * 0.55;
      this.mistColor[i * 3] = m.r;
      this.mistColor[i * 3 + 1] = m.g;
      this.mistColor[i * 3 + 2] = m.b;
    }

    // 3. Update persistent water foam trail (spread wider, drift with river, fade gently)
    for (let i = 0; i < FOAM_POOL; i++) {
      const f = this.foams[i];
      if (!f.active) continue;
      f.age += dt;
      if (f.age >= f.life) {
        f.active = false;
        this.foamAlpha[i] = 0;
        _dummy.position.set(0, -100, 0);
        _dummy.scale.setScalar(0.001);
        _dummy.updateMatrix();
        this.foamMesh.setMatrixAt(i, _dummy.matrix);
        continue;
      }

      const t = f.age / f.life;
      const driftDecay = Math.exp(-1.1 * dt);
      f.driftX *= driftDecay;
      f.x += f.driftX * dt;
      f.z += f.driftZ * dt;

      const w = f.startW + (f.endW - f.startW) * Math.pow(t, 0.65);
      const l = f.startL + (f.endL - f.startL) * Math.pow(t, 0.65);
      const fadeIn = Math.min(1, t / 0.08);
      const fadeOut = Math.pow(1 - t, 1.55);

      _dummy.position.set(f.x, 0.022, f.z);
      _dummy.rotation.set(0, f.yaw, 0);
      _dummy.scale.set(w, 1, l);
      _dummy.updateMatrix();
      this.foamMesh.setMatrixAt(i, _dummy.matrix);
      this.foamAlpha[i] = fadeIn * fadeOut * f.maxAlpha;
    }

    this.flushAttributes();
  }

  private flushAttributes(): void {
    (this.dropletGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (this.dropletGeo.getAttribute('aSize') as THREE.BufferAttribute).needsUpdate = true;
    (this.dropletGeo.getAttribute('aAlpha') as THREE.BufferAttribute).needsUpdate = true;
    (this.dropletGeo.getAttribute('aColor') as THREE.BufferAttribute).needsUpdate = true;

    (this.mistGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (this.mistGeo.getAttribute('aSize') as THREE.BufferAttribute).needsUpdate = true;
    (this.mistGeo.getAttribute('aAlpha') as THREE.BufferAttribute).needsUpdate = true;
    (this.mistGeo.getAttribute('aSeed') as THREE.BufferAttribute).needsUpdate = true;
    (this.mistGeo.getAttribute('aColor') as THREE.BufferAttribute).needsUpdate = true;

    this.foamMesh.instanceMatrix.needsUpdate = true;
    (this.foamGeo.getAttribute('aAlpha') as THREE.InstancedBufferAttribute).needsUpdate = true;
  }

  public dispose(): void {
    this.scene.remove(this.dropletPoints, this.mistPoints, this.foamMesh);
    this.dropletGeo.dispose();
    this.dropletMat.dispose();
    this.mistGeo.dispose();
    this.mistMat.dispose();
    this.foamTex.dispose();
    this.foamGeo.dispose();
    this.foamMat.dispose();
  }
}

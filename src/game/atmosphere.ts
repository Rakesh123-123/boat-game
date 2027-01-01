import * as THREE from 'three';
import {
  FINISH_Z,
  START_Z,
  getRiverCenterX,
  getRiverHalfWidth,
} from './course';
import { createRng } from './noise';

export interface RiverFogUniforms {
  uFogSunDir: { value: THREE.Vector3 };
  uFogWarmColor: { value: THREE.Color };
  uFogCoolColor: { value: THREE.Color };
  uFogTime: { value: number };
}

interface RayAnchor {
  mesh: THREE.Mesh;
  origin: THREE.Vector3;
  length: number;
}

/**
 * Installs low-lying, distance-thickening directional fog onto every opaque scene
 * material (terrain, water, trees, stones, boats, bridges, boathouses, peaks).
 *
 * - Thin & wispy close to the boat so racing visibility stays crisp.
 * - Pools softly low over the river water and thickens with distance.
 * - Scatters warm golden-peach toward the sun and cool dusk blue away from it.
 */
export function attachDirectionalRiverFog(
  root: THREE.Object3D,
  uniforms: RiverFogUniforms,
): void {
  const visited = new Set<THREE.Material>();

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];

    for (const mat of mats) {
      if (visited.has(mat)) continue;
      visited.add(mat);

      // Only enhance standard/basic opaque-depth materials; skip additive/AO/spray overlays
      if (!(mat instanceof THREE.MeshStandardMaterial || mat instanceof THREE.MeshBasicMaterial)) {
        continue;
      }
      if (!mat.fog || !mat.depthWrite) continue;

      const prevCompile = mat.onBeforeCompile;
      const prevCacheKey = mat.customProgramCacheKey?.bind(mat);

      mat.onBeforeCompile = (shader, renderer) => {
        prevCompile?.call(mat, shader, renderer);

        shader.uniforms.uFogSunDir = uniforms.uFogSunDir;
        shader.uniforms.uFogWarmColor = uniforms.uFogWarmColor;
        shader.uniforms.uFogCoolColor = uniforms.uFogCoolColor;
        shader.uniforms.uFogTime = uniforms.uFogTime;

        shader.vertexShader = shader.vertexShader
          .replace(
            '#include <common>',
            `#include <common>
varying vec3 vRiverFogWorldPos;`,
          )
          .replace(
            '#include <project_vertex>',
            `#include <project_vertex>
vec4 rfWorldP = vec4( transformed, 1.0 );
#ifdef USE_INSTANCING
  rfWorldP = instanceMatrix * rfWorldP;
#endif
rfWorldP = modelMatrix * rfWorldP;
vRiverFogWorldPos = rfWorldP.xyz;`,
          );

        shader.fragmentShader = shader.fragmentShader
          .replace(
            '#include <common>',
            `#include <common>
varying vec3 vRiverFogWorldPos;
uniform vec3 uFogSunDir;
uniform vec3 uFogWarmColor;
uniform vec3 uFogCoolColor;
uniform float uFogTime;`,
          )
          .replace(
            '#include <tonemapping_fragment>',
            `#ifdef USE_FOG
{
  vec3 toFrag = vRiverFogWorldPos - cameraPosition;
  float camDist = length( toFrag );
  vec3 rayDir = toFrag / max( camDist, 0.0001 );

  // Smooth distance haze that stays crystal clear right near the player boat
  float distFog = pow( smoothstep( 58.0, 360.0, camDist ), 1.15 );

  // Low river mist clinging to the water surface and thickening gently with distance
  float h = max( 0.0, vRiverFogWorldPos.y );
  float lowBand = exp( -h * 0.165 );
  float mistDrift = 0.80 + 0.20 * sin( vRiverFogWorldPos.x * 0.052 + uFogTime * 0.24 ) * cos( vRiverFogWorldPos.z * 0.038 - uFogTime * 0.18 );
  float lowMist = ( 1.0 - exp( -camDist * 0.0098 ) ) * smoothstep( 12.0, 56.0, camDist ) * lowBand * mistDrift * 0.74;

  float totalFog = clamp( max( distFog * 0.88, lowMist ) + min( distFog, lowMist ) * 0.2, 0.0, 0.94 );

  // Warm golden-amber scattering looking toward the sun, cool twilight blue away from it
  float sunAlign = clamp( dot( rayDir, normalize( uFogSunDir ) ), 0.0, 1.0 );
  float warmMix = clamp( pow( sunAlign, 2.2 ) * 0.78 + pow( sunAlign, 7.5 ) * 0.48, 0.0, 1.0 );
  vec3 dirFogColor = mix( uFogCoolColor, uFogWarmColor, warmMix );

  gl_FragColor.rgb = mix( gl_FragColor.rgb, dirFogColor, totalFog );
}
#endif
#include <tonemapping_fragment>`,
          )
          .replace('#include <fog_fragment>', '');
      };
      mat.customProgramCacheKey = () => `${prevCacheKey ? prevCacheKey() : 'default'}|river-dir-fog-v2`;
      mat.needsUpdate = true;
    }
  });
}

const _upAxis = new THREE.Vector3(0, 1, 0);
const _rayAxis = new THREE.Vector3();
const _rayQuat = new THREE.Quaternion();

/**
 * Manages the directional low river fog uniforms AND soft volumetric sun rays
 * streaming through the gaps between the tall sun-side riverside pine trees.
 */
export class RiverAtmosphere {
  public readonly fogUniforms: RiverFogUniforms;
  public readonly raysGroup: THREE.Group;

  private readonly rayAnchors: RayAnchor[] = [];
  private readonly rayMat: THREE.ShaderMaterial;
  private readonly rayGeos: THREE.BufferGeometry[] = [];
  private readonly sunColorUniform = { value: new THREE.Color(0xffbe7d) };
  private readonly timeUniform = { value: 0 };

  constructor(scene: THREE.Scene, initialSunDir: THREE.Vector3, initialSunColor: THREE.Color) {
    this.fogUniforms = {
      uFogSunDir: { value: initialSunDir.clone().normalize() },
      uFogWarmColor: { value: new THREE.Color(0xf2aa72) },
      uFogCoolColor: { value: new THREE.Color(0x5e6fa3) },
      uFogTime: this.timeUniform,
    };

    this.raysGroup = new THREE.Group();
    this.sunColorUniform.value.copy(initialSunColor).lerp(new THREE.Color(0xffe1a8), 0.35);

    this.rayMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: this.sunColorUniform,
        uTime: this.timeUniform,
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying vec3 vWorldNormal;
        void main() {
          vUv = uv;
          vec4 wp = modelMatrix * vec4( position, 1.0 );
          vWorldPos = wp.xyz;
          vWorldNormal = normalize( mat3( modelMatrix ) * normal );
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uTime;
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying vec3 vWorldNormal;
        void main() {
          vec3 viewDir = normalize( cameraPosition - vWorldPos );
          // Soft silhouette Fresnel eliminates hard cylinder edges from every camera angle
          float edgeFade = pow( abs( dot( normalize( vWorldNormal ), viewDir ) ), 2.25 );

          // Smooth axial fade from the canopy gap (vUv.y = 1) down into the river mist (vUv.y = 0)
          float topFade = smoothstep( 1.0, 0.72, vUv.y );
          float botFade = smoothstep( 0.0, 0.32, vUv.y );
          float axialFade = topFade * botFade;

          // Fade softly if the player boat passes right inside a beam
          float camDist = length( cameraPosition - vWorldPos );
          float nearFade = smoothstep( 4.0, 18.0, camDist );

          // Subtle shimmering atmospheric streaks drifting gently across the shaft
          float streak = 0.76 + 0.24 * sin( vUv.x * 18.8495 + uTime * 0.38 ) * cos( vUv.y * 5.0 - uTime * 0.22 );

          // Stronger closer to the sunlit canopy gap, whisper-soft over the water
          float strength = edgeFade * axialFade * nearFade * streak * ( 0.085 + 0.055 * vUv.y );
          if ( strength <= 0.002 ) discard;

          gl_FragColor = vec4( uColor * strength, strength );
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });

    // Place gentle tapered sun shafts streaming between the tall sun-side riverbank pines
    const rng = createRng(71209);
    for (let z = START_Z + 18; z > FINISH_Z + 10; z -= 17 + rng() * 14) {
      const cx = getRiverCenterX(z);
      const hw = getRiverHalfWidth(z);
      const topR = 1.45 + rng() * 1.15;
      const botR = 3.2 + rng() * 2.1;
      const length = 36 + rng() * 18;

      const geo = new THREE.CylinderGeometry(topR, botR, length, 10, 1, true);
      this.rayGeos.push(geo);

      const mesh = new THREE.Mesh(geo, this.rayMat);
      mesh.renderOrder = 4;
      mesh.frustumCulled = false;

      // Origin high inside the gaps along the sunward (west / -X) bank canopy
      const origin = new THREE.Vector3(
        cx - (hw + 4.8 + rng() * 4.5),
        10.5 + rng() * 5.5,
        z + (rng() - 0.5) * 6.0,
      );
      this.rayAnchors.push({ mesh, origin, length });
      this.raysGroup.add(mesh);
    }

    this.alignToSun(initialSunDir, initialSunColor);
    scene.add(this.raysGroup);
  }

  /**
   * Aligns sun ray shafts, warm/cool fog colors, and scattering vector directly
   * with the active HDRI sun (works automatically for both built-in and custom .hdr).
   */
  public alignToSun(sunDir: THREE.Vector3, sunColor: THREE.Color): void {
    const dir = this.fogUniforms.uFogSunDir.value.copy(sunDir).normalize();
    // Warm golden-amber haze looking toward the sun; cool dusk alpine blue looking away
    this.fogUniforms.uFogWarmColor.value
      .copy(sunColor)
      .lerp(new THREE.Color(0xffcfa0), 0.28);
    this.fogUniforms.uFogCoolColor.value.setHex(0x5d6fa0);

    // Sun ray cylinder axis points from bottom (+Y rotated to sunDir) toward canopy origin
    this.sunColorUniform.value.copy(sunColor).lerp(new THREE.Color(0xffe4ad), 0.42);
    _rayAxis.copy(dir);
    _rayQuat.setFromUnitVectors(_upAxis, _rayAxis);

    for (let i = 0; i < this.rayAnchors.length; i++) {
      const a = this.rayAnchors[i];
      a.mesh.quaternion.copy(_rayQuat);
      // Position cylinder center halfway downriver/across along -sunDir from the canopy gap
      a.mesh.position.copy(a.origin).addScaledVector(_rayAxis, -a.length * 0.48);
    }
  }

  public update(simTime: number): void {
    this.timeUniform.value = simTime;
  }

  public dispose(): void {
    this.raysGroup.parent?.remove(this.raysGroup);
    for (const g of this.rayGeos) {
      g.dispose();
    }
    this.rayMat.dispose();
  }
}

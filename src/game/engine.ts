import * as THREE from 'three';
import {
  CUSTOM_HDRI_ROTATION_Y,
  CUSTOM_HDRI_URL,
  type EnvironmentRig,
  createEveningMountainEnvironment,
  loadCustomHdriEnvironment,
} from './environment';
import { installContactHardeningSunShadows } from './shadows';
import { PlanarWaterReflection } from './waterReflection';
import { WaterSpraySystem } from './spray';
import { RiverAtmosphere, attachDirectionalRiverFog } from './atmosphere';
import { FilmPostPipeline } from './filmPost';
import { BoatAudio } from './audio';
import {
  FINISH_Z,
  RACE_LENGTH,
  ROCK_HAZARDS,
  SPEED_GATES,
  START_Z,
  getBankEdgeNoise,
  getRiverCenterX,
  getRiverHalfWidth,
  getRiverHeadingYaw,
  getWaterHeight,
} from './course';
import { type BoatVisual, type CourseVisuals, buildCourseScene, createBoatModel } from './models';
import { type ProceduralNormalMaps, createProceduralNormalMaps } from './textures';
import {
  BOAT_LIVERIES,
  type BoatLivery,
  type GamePhase,
  type HudSnapshot,
  type InputState,
  type StandingEntry,
} from './types';

const BEST_TIME_STORAGE_KEY = 'river-dash-best-time-v1';
const HEAVY_FX_STORAGE_KEY = 'river-dash-heavy-fx-v1';
const BASE_FOV = 58;
const MAX_SPEED_MS = 33.5; // ~65 knots at full throttle
const CRUISE_SPEED_RATIO = 0.78; // brisk forward drive even when only steering
const BOOST_SPEED_BONUS = 1.27;
const MS_TO_KNOTS = 1.94384;

interface RacerState {
  livery: BoatLivery;
  visual: BoatVisual;
  x: number;
  z: number;
  vx: number;
  vz: number;
  yaw: number;
  angularVel: number;
  speed: number;
  bankAngle: number;
  pitchAngle: number;
  steerVisual: number;
  finished: boolean;
  finishTime: number | null;
  hitFlashTimer: number;
  gateCooldowns: number[];
  // AI params
  aiLaneTarget: number;
  aiLaneTimer: number;
  aiBaseSkill: number;
  aiBoostTimer: number;
}

// Module-scope reusable scratch objects (zero GC in loop)
const _dummy = new THREE.Object3D();
const _camGoalPos = new THREE.Vector3();
const _camGoalLook = new THREE.Vector3();
const _camCurLook = new THREE.Vector3();
const _vanishPos = new THREE.Vector3();
const _shadowRight = new THREE.Vector3();
const _shadowUp = new THREE.Vector3();
const _shadowTarget = new THREE.Vector3();
const _worldUp = new THREE.Vector3(0, 1, 0);
const SHADOW_HALF_EXTENT = 78;
const SHADOW_MAP_SIZE = 2048;

function detectSoftwareWebGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

function loadBestTime(): number | null {
  try {
    const raw = window.localStorage.getItem(BEST_TIME_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 5 ? parsed : null;
  } catch {
    return null;
  }
}

function saveBestTime(time: number): void {
  try {
    window.localStorage.setItem(BEST_TIME_STORAGE_KEY, time.toFixed(3));
  } catch {
    // ignore storage errors
  }
}

function loadHeavyEffects(): boolean {
  try {
    const raw = window.localStorage.getItem(HEAVY_FX_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function saveHeavyEffects(enabled: boolean): void {
  try {
    window.localStorage.setItem(HEAVY_FX_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

export class RiverDashEngine {
  private container: HTMLDivElement;
  private onHudUpdate: (snapshot: HudSnapshot) => void;
  private isSoftwareGl: boolean;
  private isTouchDevice: boolean;

  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private hemiLight: THREE.HemisphereLight;
  private sunLight: THREE.DirectionalLight;
  private fillLight: THREE.DirectionalLight;
  private envRig: EnvironmentRig;
  private sunDir = new THREE.Vector3(-0.34, 0.255, -0.905).normalize();
  private courseVisuals: CourseVisuals;
  private waterReflection: PlanarWaterReflection;
  private normalMaps: ProceduralNormalMaps;
  private racers: RacerState[] = [];
  private audio = new BoatAudio(false);

  // Multi-layer water spray (droplets, soft mist, persistent foam trail)
  private spray: WaterSpraySystem;
  // Low directional warm/cool river fog + soft volumetric sun rays
  private atmosphere: RiverAtmosphere;
  // Unified filmic HDR post pipeline (bloom, split-tone grade, vignette, grain, selective motion blur)
  private filmPost: FilmPostPipeline;
  // Single quality switch to turn heavy effects off on slow phones
  private heavyEffects: boolean = loadHeavyEffects();

  // Game state
  private phase: GamePhase = 'title';
  private simTime = 0;
  private raceTime = 0;
  private countdownTimer = 0;
  private lastCountdownStep = -1;
  private topSpeedKnots = 0;
  private bestTime: number | null = loadBestTime();
  private newBest = false;
  private boostCharge = 0.55;
  private boostTimer = 0;
  private gateFlash = 0;
  private bumpFlash = 0;
  private hitstopTimer = 0;
  private shakeIntensity = 0;
  private camFov = BASE_FOV;
  private finishOrbitAngle = 0;
  private hudEmitAccum = 0;

  // Input state
  private input: InputState = {
    left: false,
    right: false,
    throttle: false,
    brake: false,
    boost: false,
  };
  private boostJustPressed = false;

  // Loop & lifecycle
  private frameId = 0;
  private disposed = false;
  private lastTimestamp = 0;
  private contextLost = false;

  // Bound event listeners
  private handleResizeBound: () => void;
  private handleKeyDownBound: (e: KeyboardEvent) => void;
  private handleKeyUpBound: (e: KeyboardEvent) => void;
  private handleBlurBound: () => void;
  private handleContextLostBound: (e: Event) => void;
  private handleContextRestoredBound: () => void;

  constructor(container: HTMLDivElement, onHudUpdate: (snapshot: HudSnapshot) => void) {
    this.container = container;
    this.onHudUpdate = onHudUpdate;
    this.isSoftwareGl = detectSoftwareWebGL();
    this.isTouchDevice =
      typeof window !== 'undefined' &&
      (window.matchMedia('(pointer: coarse)').matches ||
        'ontouchstart' in window ||
        navigator.maxTouchPoints > 0);

    // Install contact-hardening soft sun shadows (PCSS) before creating materials
    installContactHardeningSunShadows();

    // 1. Renderer setup
    this.renderer = new THREE.WebGLRenderer({
      antialias: !this.isSoftwareGl,
      powerPreference: 'high-performance',
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    const targetPixelRatio =
      this.isSoftwareGl || !this.heavyEffects ? 1 : Math.min(window.devicePixelRatio, 2);
    this.renderer.setPixelRatio(targetPixelRatio);
    this.renderer.shadowMap.enabled = !this.isSoftwareGl && this.heavyEffects;
    // BasicShadowMap provides raw linear depth texture for our PCSS contact-hardening shader
    this.renderer.shadowMap.type = THREE.BasicShadowMap;
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.container.appendChild(this.renderer.domElement);

    // 2. Scene & evening mountain HDRI (sky backdrop + IBL environment + matched fog)
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(0x8b6f84, 130, 385);

    // 3. Camera
    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;
    this.camera = new THREE.PerspectiveCamera(BASE_FOV, width / Math.max(1, height), 0.2, 560);
    this.renderer.setSize(width, height);

    // 4. Lighting rig matched directly to the active HDRI
    this.hemiLight = new THREE.HemisphereLight(0x7c86bd, 0x4c3f4a, 0.72);
    this.hemiLight.position.set(0, 80, 0);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xffb878, 2.55);
    this.sunLight.castShadow = !this.isSoftwareGl && this.heavyEffects;
    this.sunLight.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    this.sunLight.shadow.camera.near = 10;
    this.sunLight.shadow.camera.far = 320;
    this.sunLight.shadow.camera.left = -SHADOW_HALF_EXTENT;
    this.sunLight.shadow.camera.right = SHADOW_HALF_EXTENT;
    this.sunLight.shadow.camera.top = SHADOW_HALF_EXTENT;
    this.sunLight.shadow.camera.bottom = -SHADOW_HALF_EXTENT;
    this.sunLight.shadow.bias = -0.00045;
    this.sunLight.shadow.normalBias = 0.06;
    this.sunLight.shadow.radius = 3.2;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    // Cool opposite-side twilight rim/fill so shaded hillsides and boat interiors remain crisp
    this.fillLight = new THREE.DirectionalLight(0x6d7fbf, 0.42);
    this.scene.add(this.fillLight);

    // Apply procedural evening mountain HDRI immediately so frame 1 is fully lit
    this.envRig = createEveningMountainEnvironment(this.renderer);
    this.applyEnvironmentRig(this.envRig);

    // If a user supplies their own .hdr file in `environment.ts`, load and match it automatically
    if (CUSTOM_HDRI_URL) {
      loadCustomHdriEnvironment(this.renderer, CUSTOM_HDRI_URL)
        .then((customRig) => {
          if (this.disposed) {
            customRig.dispose();
            return;
          }
          const prev = this.envRig;
          this.envRig = customRig;
          this.applyEnvironmentRig(customRig);
          prev.dispose();
        })
        .catch((err) => {
          console.warn(`Failed to load custom HDRI from "${CUSTOM_HDRI_URL}". Keeping built-in evening sky.`, err);
        });
    }

    // 5. Generate seamless procedural normal maps & build course world
    this.normalMaps = createProceduralNormalMaps(this.renderer.capabilities.getMaxAnisotropy());
    this.courseVisuals = buildCourseScene(this.normalMaps);
    this.scene.add(this.courseVisuals.group);

    // 5b. Real-time planar river reflection (mountains, trees, sky, bridges & boats)
    this.waterReflection = new PlanarWaterReflection(this.renderer, {
      waterY: this.courseVisuals.waterFlow.waterY,
      width,
      height,
      isSoftwareGl: this.isSoftwareGl,
    });
    this.courseVisuals.waterFlow.reflectionUniforms.uReflectionMap.value =
      this.waterReflection.renderTarget.texture;
    this.courseVisuals.waterFlow.reflectionUniforms.uTextureMatrix.value =
      this.waterReflection.textureMatrix;

    // 6. Build three-layer water spray, soft mist & persistent foam trail system
    this.spray = new WaterSpraySystem(this.scene, height, this.renderer.getPixelRatio());
    this.spray.setSunColor(this.envRig.sunColor);

    // 7. Create the four racing boats
    const aiSkills = [1.0, 0.96, 1.03, 0.92];
    for (let i = 0; i < BOAT_LIVERIES.length; i++) {
      const livery = BOAT_LIVERIES[i];
      const visual = createBoatModel(
        livery,
        this.normalMaps.woodNormal,
        this.normalMaps.varnishedWoodRoughness,
        {
          contactAo: this.normalMaps.contactAo,
          hullWaterAo: this.normalMaps.hullWaterAo,
          cockpitAo: this.normalMaps.cockpitAo,
        },
      );
      this.scene.add(visual.group);
      this.racers.push({
        livery,
        visual,
        x: 0,
        z: 0,
        vx: 0,
        vz: 0,
        yaw: 0,
        angularVel: 0,
        speed: 0,
        bankAngle: 0,
        pitchAngle: 0,
        steerVisual: 0,
        finished: false,
        finishTime: null,
        hitFlashTimer: 0,
        gateCooldowns: new Array(SPEED_GATES.length).fill(0),
        aiLaneTarget: (i - 1.5) * 4.2,
        aiLaneTimer: 1.5 + i * 0.7,
        aiBaseSkill: aiSkills[i] ?? 0.96,
        aiBoostTimer: 0,
      });
    }

    // 7b. Low directional river fog (warm near sun, cool away) + soft volumetric sun rays
    this.atmosphere = new RiverAtmosphere(this.scene, this.sunDir, this.envRig.sunColor);
    attachDirectionalRiverFog(this.courseVisuals.group, this.atmosphere.fogUniforms);
    for (const r of this.racers) {
      attachDirectionalRiverFog(r.visual.group, this.atmosphere.fogUniforms);
    }
    this.courseVisuals.waterFlow.hideDuringReflection.push(this.atmosphere.raysGroup);

    this.atmosphere.raysGroup.visible = this.heavyEffects;

    // 7c. Selective speed motion blur: tag solid player boat body meshes on layer 1 so it stays crisp
    this.racers[0].visual.body.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.material) return;
      const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
      if (mat && mat.depthWrite !== false) {
        mesh.layers.enable(1);
      }
    });
    this.filmPost = new FilmPostPipeline(this.renderer, {
      width,
      height,
      pixelRatio: this.renderer.getPixelRatio(),
      isSoftwareGl: this.isSoftwareGl,
    });

    this.resetBoatsToGrid();
    this.updateCameraInstantTitle();

    if (!this.isSoftwareGl) {
      this.renderer.compile(this.scene, this.camera);
    }

    // 8. Listeners
    this.handleResizeBound = () => this.onResize();
    this.handleKeyDownBound = (e) => this.onKeyDown(e);
    this.handleKeyUpBound = (e) => this.onKeyUp(e);
    this.handleBlurBound = () => this.clearInputs();
    this.handleContextLostBound = (e) => {
      e.preventDefault();
      this.contextLost = true;
    };
    this.handleContextRestoredBound = () => {
      this.contextLost = false;
    };

    window.addEventListener('resize', this.handleResizeBound);
    window.addEventListener('keydown', this.handleKeyDownBound);
    window.addEventListener('keyup', this.handleKeyUpBound);
    window.addEventListener('blur', this.handleBlurBound);
    this.renderer.domElement.addEventListener('webglcontextlost', this.handleContextLostBound);
    this.renderer.domElement.addEventListener('webglcontextrestored', this.handleContextRestoredBound);

    this.emitHud();
    this.lastTimestamp = performance.now();
    this.scheduleNextFrame();
  }

  private resetBoatsToGrid(): void {
    const startZ = START_Z + 12;
    const cx = getRiverCenterX(startZ);
    const laneOffsets = [-2.2, 2.2, -6.6, 6.6];
    const rowOffsets = [0, 0, -2.5, -2.5];

    this.racers.forEach((r, idx) => {
      r.x = cx + laneOffsets[idx];
      r.z = startZ + rowOffsets[idx];
      r.vx = 0;
      r.vz = 0;
      r.yaw = getRiverHeadingYaw(r.z);
      r.angularVel = 0;
      r.speed = 0;
      r.bankAngle = 0;
      r.pitchAngle = 0;
      r.steerVisual = 0;
      r.finished = false;
      r.finishTime = null;
      r.hitFlashTimer = 0;
      r.gateCooldowns.fill(0);
      r.aiLaneTarget = laneOffsets[idx] * 0.7;
      r.aiLaneTimer = 1.2 + idx * 0.6;
      r.aiBoostTimer = 0;
      r.visual.group.position.set(r.x, 0, r.z);
      r.visual.group.rotation.set(0, r.yaw, 0);
      r.visual.body.rotation.set(0, 0, 0);
      r.visual.driver.rotation.set(0, 0, 0);
      r.visual.hitFlashMeshes.forEach((m, mi) => {
        (m.material as THREE.MeshStandardMaterial).color.setHex(r.visual.originalColors[mi]);
      });
    });

    // Clear droplets, mist, and foam trail
    this.spray.clear();

    this.raceTime = 0;
    this.topSpeedKnots = 0;
    this.newBest = false;
    this.boostCharge = 0.55;
    this.boostTimer = 0;
    this.gateFlash = 0;
    this.bumpFlash = 0;
    this.hitstopTimer = 0;
    this.shakeIntensity = 0;
    this.finishOrbitAngle = 0;
  }

  private updateCameraInstantTitle(): void {
    const cx = getRiverCenterX(START_Z + 4);
    this.camera.position.set(cx + 12, 9.5, START_Z - 14);
    _camCurLook.set(cx, 1.5, START_Z + 12);
    this.camera.lookAt(_camCurLook);
  }

  public startRace(): void {
    this.audio.unlock();
    this.resetBoatsToGrid();
    this.phase = 'countdown';
    this.countdownTimer = 3.2;
    this.lastCountdownStep = 4;
    this.emitHud();
  }

  public returnToTitle(): void {
    this.clearInputs();
    this.resetBoatsToGrid();
    this.phase = 'title';
    this.audio.updateEngine(0, false, false);
    this.emitHud();
  }

  public togglePause(): void {
    if (this.phase === 'racing') {
      this.phase = 'paused';
      this.clearInputs();
      this.audio.updateEngine(0, false, false);
      this.emitHud();
    } else if (this.phase === 'paused') {
      this.phase = 'racing';
      this.lastTimestamp = performance.now();
      this.emitHud();
    }
  }

  public toggleMute(): boolean {
    this.audio.unlock();
    const muted = this.audio.toggleMute();
    this.emitHud();
    return muted;
  }

  public toggleHeavyEffects(): boolean {
    this.heavyEffects = !this.heavyEffects;
    saveHeavyEffects(this.heavyEffects);
    this.applyQualityMode();
    this.emitHud();
    return this.heavyEffects;
  }

  private applyQualityMode(): void {
    const width = this.container.clientWidth || window.innerWidth;
    const height = this.container.clientHeight || window.innerHeight;
    const targetPixelRatio =
      this.isSoftwareGl || !this.heavyEffects ? 1 : Math.min(window.devicePixelRatio, 2);

    this.renderer.setPixelRatio(targetPixelRatio);
    this.renderer.setSize(width, height);

    const shadowsOn = !this.isSoftwareGl && this.heavyEffects;
    this.renderer.shadowMap.enabled = shadowsOn;
    this.sunLight.castShadow = shadowsOn;
    this.renderer.shadowMap.needsUpdate = true;

    this.atmosphere.raysGroup.visible = this.heavyEffects;
    this.spray.resize(height, this.renderer.getPixelRatio());
    this.filmPost.resize(width, height, this.renderer.getPixelRatio());

    if (!this.heavyEffects) {
      this.courseVisuals.waterFlow.reflectionUniforms.uReflectionStrength.value = 0.0;
    }
  }

  public setTouchControl(control: keyof InputState, active: boolean): void {
    this.audio.unlock();
    if (control === 'boost' && active && !this.input.boost) {
      this.boostJustPressed = true;
    }
    this.input[control] = active;
  }

  public triggerBoost(): void {
    this.audio.unlock();
    this.boostJustPressed = true;
  }

  private clearInputs(): void {
    this.input.left = false;
    this.input.right = false;
    this.input.throttle = false;
    this.input.brake = false;
    this.input.boost = false;
    this.boostJustPressed = false;
  }

  private onKeyDown(e: KeyboardEvent): void {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Space'].includes(e.code)) {
      e.preventDefault();
    }

    if (e.code === 'ArrowLeft' || e.code === 'KeyA') this.input.left = true;
    if (e.code === 'ArrowRight' || e.code === 'KeyD') this.input.right = true;
    if (e.code === 'ArrowUp' || e.code === 'KeyW') this.input.throttle = true;
    if (e.code === 'ArrowDown' || e.code === 'KeyS') this.input.brake = true;
    if (e.code === 'Space') {
      if (!e.repeat) {
        if (this.phase === 'title' || this.phase === 'finished') {
          this.startRace();
          return;
        }
        this.boostJustPressed = true;
      }
      this.input.boost = true;
    }
    if (e.code === 'Enter' && !e.repeat) {
      if (this.phase === 'title' || this.phase === 'finished') {
        this.startRace();
      } else if (this.phase === 'paused') {
        this.togglePause();
      }
    }
    if ((e.code === 'Escape' || e.code === 'KeyP') && !e.repeat) {
      if (this.phase === 'racing' || this.phase === 'paused') {
        this.togglePause();
      }
    }
    if (e.code === 'KeyM' && !e.repeat) {
      this.toggleMute();
    }
  }

  private onKeyUp(e: KeyboardEvent): void {
    if (e.code === 'ArrowLeft' || e.code === 'KeyA') this.input.left = false;
    if (e.code === 'ArrowRight' || e.code === 'KeyD') this.input.right = false;
    if (e.code === 'ArrowUp' || e.code === 'KeyW') this.input.throttle = false;
    if (e.code === 'ArrowDown' || e.code === 'KeyS') this.input.brake = false;
    if (e.code === 'Space') this.input.boost = false;
  }

  private onResize(): void {
    const width = this.container.clientWidth || window.innerWidth;
    const height = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.waterReflection.resize(width, height, this.isSoftwareGl);
    this.spray.resize(height, this.renderer.getPixelRatio());
    this.filmPost.resize(width, height, this.renderer.getPixelRatio());
    this.isTouchDevice =
      window.matchMedia('(pointer: coarse)').matches ||
      'ontouchstart' in window ||
      navigator.maxTouchPoints > 0;
    this.emitHud();
  }

  private spawnSplashBurst(x: number, z: number, count: number, power = 1, colorHex = 0xf4fcff): void {
    this.spray.spawnSplashBurst(x, z, count, power, colorHex);
  }

  private updateWorldAnimations(dt: number): void {
    const t = this.simTime;

    // Slide the two river water normal maps (and paired water roughness) downstream
    const nA = this.courseVisuals.waterFlow.normalA;
    nA.offset.x = (nA.offset.x + 0.022 * dt) % 1;
    nA.offset.y = (nA.offset.y - 0.165 * dt) % 1;
    this.normalMaps.waterRoughness.offset.copy(nA.offset);
    const oB = this.courseVisuals.waterFlow.offsetB;
    oB.x = (oB.x - 0.058 * dt) % 1;
    oB.y = (oB.y - 0.115 * dt) % 1;

    // Animated flowing white water ripple strips
    for (let i = 0; i < this.courseVisuals.ripples.length; i++) {
      const rp = this.courseVisuals.ripples[i];
      rp.z -= rp.speed * dt;
      if (rp.z < FINISH_Z - 70) {
        rp.z = START_Z + 45;
      }
      const cx = getRiverCenterX(rp.z);
      const hw = getRiverHalfWidth(rp.z);
      const x = cx + rp.xOffsetRatio * hw;
      const pulse = 0.72 + Math.sin(t * 2.5 + rp.phase) * 0.28;
      _dummy.position.set(x, 0.025, rp.z);
      _dummy.rotation.set(0, getRiverHeadingYaw(rp.z), 0);
      _dummy.scale.set(rp.scaleX * pulse, 1, rp.scaleZ * pulse);
      _dummy.updateMatrix();
      this.courseVisuals.ripplesMesh.setMatrixAt(i, _dummy.matrix);
    }
    this.courseVisuals.ripplesMesh.instanceMatrix.needsUpdate = true;

    // Drifting low-poly clouds
    for (let i = 0; i < this.courseVisuals.clouds.length; i++) {
      const c = this.courseVisuals.clouds[i];
      c.mesh.position.x = c.baseX + Math.sin(t * 0.05 * c.speed + i) * 18;
    }

    // Bobbing floating speed gate top bars
    for (let i = 0; i < this.courseVisuals.gateBars.length; i++) {
      this.courseVisuals.gateBars[i].position.y = 3.85 + Math.sin(t * 3.1 + i * 0.9) * 0.22;
    }

    // Gentle breeze on start/finish gantry pennants
    for (let i = 0; i < this.courseVisuals.gantryPennants.length; i++) {
      this.courseVisuals.gantryPennants[i].rotation.z = Math.sin(t * 4.2 + i * 0.7) * 0.14;
    }

    // Bobbing course buoys
    for (let i = 0; i < this.courseVisuals.buoyFloats.length; i++) {
      const b = this.courseVisuals.buoyFloats[i];
      b.position.y = getWaterHeight(b.position.x, b.position.z, t) * 0.9;
      b.rotation.z = Math.sin(t * 2.4 + i) * 0.08;
    }

    // Update flying water droplets, soft mist plume, and persistent river foam trail
    this.spray.update(dt);
    // Drift low river mist and shimmer soft sun rays
    this.atmosphere.update(t);
  }

  private getPlayerProgress(r: RacerState): number {
    return THREE.MathUtils.clamp((START_Z + 12 - r.z) / (START_Z + 12 - FINISH_Z), 0, 1);
  }

  private updateRacers(dt: number): void {
    const player = this.racers[0];
    const playerZ = player.z;

    // Trigger manual boost if pressed and charged
    if (this.phase === 'racing' && this.boostJustPressed) {
      this.boostJustPressed = false;
      if (this.boostCharge >= 0.35 && this.boostTimer <= 0.1) {
        this.boostTimer = 1.65;
        this.boostCharge = Math.max(0, this.boostCharge - 0.48);
        this.audio.playGateBoost();
        this.spawnSplashBurst(player.x, player.z, 10, 0.9, 0xffdd66);
      }
    }

    if (this.phase === 'racing') {
      if (this.boostTimer > 0) {
        this.boostTimer = Math.max(0, this.boostTimer - dt);
      } else {
        this.boostCharge = Math.min(1, this.boostCharge + dt * 0.085);
      }
    }

    for (let i = 0; i < this.racers.length; i++) {
      const r = this.racers[i];

      // Cooldown ticks
      for (let g = 0; g < r.gateCooldowns.length; g++) {
        if (r.gateCooldowns[g] > 0) r.gateCooldowns[g] -= dt;
      }
      if (r.hitFlashTimer > 0) {
        r.hitFlashTimer -= dt;
        const flashOn = r.hitFlashTimer > 0;
        r.visual.hitFlashMeshes.forEach((m, mi) => {
          (m.material as THREE.MeshStandardMaterial).color.setHex(
            flashOn ? 0xffffff : r.visual.originalColors[mi],
          );
        });
      }

      if (this.phase === 'racing' && !r.finished) {
        let steerInput = 0;
        let targetSpeedRatio = CRUISE_SPEED_RATIO;
        let isBoosting = false;

        if (r.livery.isPlayer) {
          if (this.input.left) steerInput += 1;
          if (this.input.right) steerInput -= 1;
          if (this.input.throttle) targetSpeedRatio = 1.0;
          else if (this.input.brake) targetSpeedRatio = 0.38;
          if (this.boostTimer > 0) {
            isBoosting = true;
            targetSpeedRatio = BOOST_SPEED_BONUS;
          }
        } else {
          // Smart river-following AI with rock avoidance & gentle rubber-banding
          r.aiLaneTimer -= dt;
          if (r.aiLaneTimer <= 0) {
            r.aiLaneTimer = 1.8 + Math.random() * 2.4;
            const hw = getRiverHalfWidth(r.z - 25);
            r.aiLaneTarget = (Math.random() * 2 - 1) * (hw * 0.56);
          }

          const lookZ = r.z - 26;
          let targetX = getRiverCenterX(lookZ) + r.aiLaneTarget;

          // Steer subtly toward nearby speed gate if safe
          for (const gate of SPEED_GATES) {
            const dz = r.z - gate.z;
            if (dz > 8 && dz < 42 && Math.abs(gate.x - targetX) < 11) {
              targetX = THREE.MathUtils.lerp(targetX, gate.x, 0.45);
              break;
            }
          }

          // Dodge rocks ahead
          for (const rock of ROCK_HAZARDS) {
            const dz = r.z - rock.z;
            if (dz > 2 && dz < 34) {
              const dx = targetX - rock.x;
              if (Math.abs(dx) < rock.radius + 4.8) {
                const riverCx = getRiverCenterX(rock.z);
                const pushSign = rock.x >= riverCx ? -1 : 1;
                targetX = rock.x + pushSign * (rock.radius + 6.5);
              }
            }
          }

          const desiredYaw = Math.atan2(-(targetX - r.x), -(lookZ - r.z));
          let angleDiff = desiredYaw - r.yaw;
          while (angleDiff > Math.PI) angleDiff -= Math.PI * 2;
          while (angleDiff < -Math.PI) angleDiff += Math.PI * 2;
          steerInput = THREE.MathUtils.clamp(angleDiff * 2.35, -1, 1);

          // Fair rubber-banding keeps all four boats thrillingly competitive
          const deltaZ = r.z - playerZ; // positive if AI is behind player
          const rubber = THREE.MathUtils.clamp(deltaZ * 0.0022, -0.09, 0.14);
          targetSpeedRatio = THREE.MathUtils.clamp(r.aiBaseSkill * 0.9 + rubber, 0.72, 1.04);

          if (r.aiBoostTimer > 0) {
            r.aiBoostTimer -= dt;
            isBoosting = true;
            targetSpeedRatio *= 1.18;
          }
        }

        // Steering yaw response & lean
        const turnAuthority = r.livery.isPlayer ? 2.15 : 2.35;
        r.angularVel = THREE.MathUtils.damp(r.angularVel, steerInput * turnAuthority, 8.5, dt);
        r.yaw += r.angularVel * dt;

        // Clamp max heading so boats don't spin completely backwards upstream
        const riverYaw = getRiverHeadingYaw(r.z);
        let relYaw = r.yaw - riverYaw;
        while (relYaw > Math.PI) relYaw -= Math.PI * 2;
        while (relYaw < -Math.PI) relYaw += Math.PI * 2;
        const maxRel = r.livery.isPlayer ? 1.15 : 0.95;
        if (relYaw > maxRel) {
          r.yaw = riverYaw + maxRel;
          r.angularVel *= 0.4;
        } else if (relYaw < -maxRel) {
          r.yaw = riverYaw - maxRel;
          r.angularVel *= 0.4;
        }

        // Smooth acceleration & subtle turn scrub
        const turnDrag = 1 - Math.abs(steerInput) * 0.08;
        const desiredSpeed = MAX_SPEED_MS * targetSpeedRatio * turnDrag;
        const accelLambda = desiredSpeed > r.speed ? (isBoosting ? 5.2 : 2.9) : 2.3;
        r.speed = THREE.MathUtils.damp(r.speed, desiredSpeed, accelLambda, dt);

        // Velocity glides slightly into turns like a speedboat on water
        const fwdX = -Math.sin(r.yaw);
        const fwdZ = -Math.cos(r.yaw);
        const grip = r.livery.isPlayer ? 5.8 : 6.5;
        r.vx = THREE.MathUtils.damp(r.vx, fwdX * r.speed, grip, dt);
        r.vz = THREE.MathUtils.damp(r.vz, fwdZ * r.speed, grip, dt);

        r.x += r.vx * dt;
        r.z += r.vz * dt;

        // Visual bank & bow pitch
        r.bankAngle = THREE.MathUtils.damp(r.bankAngle, steerInput * 0.24 * Math.min(1, r.speed / 14), 7.5, dt);
        r.pitchAngle = THREE.MathUtils.damp(r.pitchAngle, 0.06 + (r.speed / MAX_SPEED_MS) * 0.09 + (isBoosting ? 0.07 : 0), 6.0, dt);
        r.steerVisual = THREE.MathUtils.damp(r.steerVisual, steerInput, 8, dt);

        // Riverbank soft elastic bounce matched to noise-sculpted bank edge (never get stuck!)
        const cx = getRiverCenterX(r.z);
        const hw = getRiverHalfWidth(r.z) + getBankEdgeNoise(r.x, r.z) * 0.72 - 2.35;
        const dxBank = r.x - cx;
        if (Math.abs(dxBank) > hw) {
          const sign = Math.sign(dxBank);
          r.x = cx + sign * hw;
          r.vx = -sign * Math.max(4.5, Math.abs(r.vx) * 0.45);
          r.speed *= 0.8;
          // Nudge nose subtly back toward the center channel
          r.yaw = THREE.MathUtils.lerp(r.yaw, riverYaw, 0.35);
          if (r.livery.isPlayer) {
            this.audio.playBump(0.55);
            this.shakeIntensity = Math.max(this.shakeIntensity, 0.32);
            this.bumpFlash = 0.45;
          }
          this.spawnSplashBurst(r.x + sign * 1.1, r.z, 7, 0.7);
        }

        // Rock hazard collisions
        for (const rock of ROCK_HAZARDS) {
          const dx = r.x - rock.x;
          const dz = r.z - rock.z;
          const dist = Math.hypot(dx, dz);
          const minDist = rock.radius + 1.55;
          if (dist < minDist && dist > 0.001) {
            const nx = dx / dist;
            const nz = dz / dist;
            r.x = rock.x + nx * minDist;
            r.z = rock.z + nz * minDist;
            r.vx = nx * 9.5;
            r.vz = Math.min(r.vz, -4) + nz * 4.5;
            r.speed *= 0.56;
            r.hitFlashTimer = 0.14;
            this.spawnSplashBurst(r.x - nx * 0.8, r.z - nz * 0.8, 12, 1.0);
            if (r.livery.isPlayer) {
              this.audio.playBump(0.95);
              this.shakeIntensity = Math.max(this.shakeIntensity, 0.72);
              this.hitstopTimer = 0.042;
              this.bumpFlash = 0.85;
            }
          }
        }

        // Speed gate pickups
        for (let g = 0; g < SPEED_GATES.length; g++) {
          if (r.gateCooldowns[g] > 0) continue;
          const gate = SPEED_GATES[g];
          if (Math.abs(r.z - gate.z) < 2.2 && Math.abs(r.x - gate.x) < gate.halfWidth - 0.15) {
            r.gateCooldowns[g] = 4.0;
            if (r.livery.isPlayer) {
              this.boostTimer = Math.max(this.boostTimer, 1.75);
              this.boostCharge = Math.min(1, this.boostCharge + 0.45);
              this.gateFlash = 1.0;
              this.audio.playGateBoost();
              this.spawnSplashBurst(r.x, r.z, 14, 1.05, 0xffe066);
            } else {
              r.aiBoostTimer = 1.4;
              this.spawnSplashBurst(r.x, r.z, 6, 0.7, 0x62f5d2);
            }
          }
        }

        // Check finish line crossing
        if (r.z <= FINISH_Z && !r.finished) {
          r.finished = true;
          r.finishTime = this.raceTime;
          if (r.livery.isPlayer) {
            const pos = this.computeStandings().find((s) => s.isPlayer)?.position ?? 4;
            if (this.bestTime === null || this.raceTime < this.bestTime) {
              this.bestTime = this.raceTime;
              this.newBest = true;
              saveBestTime(this.raceTime);
            }
            this.phase = 'finished';
            this.audio.playFinish(pos === 1);
            this.audio.updateEngine(0.2, false, false);
            this.spawnSplashBurst(r.x, r.z, 22, 1.25, 0xffd54f);
            this.emitHud();
          }
        }

        // Track player top speed
        if (r.livery.isPlayer) {
          const knots = Math.round(r.speed * MS_TO_KNOTS);
          if (knots > this.topSpeedKnots) this.topSpeedKnots = knots;
        }
      } else if (r.finished || this.phase === 'finished') {
        // Gentle celebratory coast downstream past the Finish Arch
        r.speed = THREE.MathUtils.damp(r.speed, 6.5, 1.4, dt);
        const fwdX = -Math.sin(r.yaw);
        const fwdZ = -Math.cos(r.yaw);
        const riverYaw = getRiverHeadingYaw(r.z);
        r.yaw = THREE.MathUtils.damp(r.yaw, riverYaw, 1.8, dt);
        r.x += fwdX * r.speed * dt;
        r.z += fwdZ * r.speed * dt;
        r.bankAngle = THREE.MathUtils.damp(r.bankAngle, 0, 4, dt);
        r.pitchAngle = THREE.MathUtils.damp(r.pitchAngle, 0.02, 4, dt);
      } else {
        // Idle bobbing on start grid (title / countdown)
        r.bankAngle = Math.sin(this.simTime * 1.9 + i * 1.4) * 0.03;
        r.pitchAngle = Math.cos(this.simTime * 1.6 + i * 1.1) * 0.02;
      }

      // Emit real gravity-arcing water droplets, soft mist, and persistent foam trails behind boats
      const isBoostBoat = (r.livery.isPlayer && this.boostTimer > 0) || r.aiBoostTimer > 0;
      this.spray.emitBoatWake(
        i,
        r.x,
        r.z,
        r.yaw,
        r.speed,
        r.steerVisual,
        isBoostBoat,
        dt,
        this.heavyEffects ? 1.0 : 0.55,
      );

      // Sync 3D boat transform with lively river wave bobbing
      const bobY = getWaterHeight(r.x, r.z, this.simTime + i * 0.85);
      r.visual.group.position.set(r.x, bobY, r.z);
      r.visual.group.rotation.set(0, r.yaw, 0);
      r.visual.body.rotation.set(r.pitchAngle, 0, r.bankAngle);
      r.visual.driver.rotation.z = r.steerVisual * 0.18;
      r.visual.pennant.rotation.z = Math.sin(this.simTime * (8 + r.speed * 0.45) + i) * 0.28;
    }

    // Soft elastic boat-to-boat collisions
    if (this.phase === 'racing') {
      for (let i = 0; i < this.racers.length; i++) {
        for (let j = i + 1; j < this.racers.length; j++) {
          const a = this.racers[i];
          const b = this.racers[j];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const dist = Math.hypot(dx, dz);
          const minDist = 2.95;
          if (dist < minDist && dist > 0.001) {
            const nx = dx / dist;
            const nz = dz / dist;
            const overlap = (minDist - dist) * 0.5;
            a.x -= nx * overlap;
            a.z -= nz * overlap;
            b.x += nx * overlap;
            b.z += nz * overlap;

            const kick = 3.2;
            a.vx -= nx * kick;
            b.vx += nx * kick;

            if (a.livery.isPlayer || b.livery.isPlayer) {
              this.audio.playBump(0.45);
              this.shakeIntensity = Math.max(this.shakeIntensity, 0.26);
              this.bumpFlash = Math.max(this.bumpFlash, 0.35);
              this.spawnSplashBurst((a.x + b.x) * 0.5, (a.z + b.z) * 0.5, 5, 0.6);
            }
          }
        }
      }
    }
  }

  private updateCamera(dt: number): void {
    const player = this.racers[0];

    if (this.phase === 'title') {
      const cx = getRiverCenterX(START_Z + 8);
      const angle = Math.sin(this.simTime * 0.22) * 0.65;
      _camGoalPos.set(cx + Math.sin(angle) * 18.5, 8.6 + Math.sin(this.simTime * 0.35) * 0.8, START_Z - 14.5 + Math.cos(angle) * 2.5);
      _camGoalLook.set(cx, 1.35, START_Z + 12.5);
      this.camera.position.lerp(_camGoalPos, 1 - Math.exp(-3.2 * dt));
      _camCurLook.lerp(_camGoalLook, 1 - Math.exp(-3.5 * dt));
      this.camera.lookAt(_camCurLook);
      this.camFov = THREE.MathUtils.damp(this.camFov, 54, 3, dt);
      this.camera.fov = this.camFov;
      this.camera.updateProjectionMatrix();
      return;
    }

    if (this.phase === 'finished') {
      this.finishOrbitAngle += dt * 0.52;
      _camGoalPos.set(
        player.x + Math.sin(this.finishOrbitAngle) * 14.5,
        6.8,
        player.z + Math.cos(this.finishOrbitAngle) * 14.5,
      );
      _camGoalLook.set(player.x, 1.2, player.z - 2.0);
      this.camera.position.lerp(_camGoalPos, 1 - Math.exp(-2.8 * dt));
      _camCurLook.lerp(_camGoalLook, 1 - Math.exp(-3.8 * dt));
      this.camera.lookAt(_camCurLook);
      this.camFov = THREE.MathUtils.damp(this.camFov, 56, 3, dt);
      this.camera.fov = this.camFov;
      this.camera.updateProjectionMatrix();
      return;
    }

    // Smooth third-person chase camera trailing directly behind Boat #01
    const sinY = Math.sin(player.yaw);
    const cosY = Math.cos(player.yaw);
    const speedRatio = player.speed / MAX_SPEED_MS;
    const trailDist = 11.4 + speedRatio * 2.4 + (this.boostTimer > 0 ? 1.4 : 0);
    const camHeight = 5.45 + speedRatio * 0.55;

    _camGoalPos.set(player.x + sinY * trailDist, camHeight, player.z + cosY * trailDist);
    _camGoalLook.set(player.x - sinY * 14, 1.15, player.z - cosY * 14);

    const posLambda = this.phase === 'countdown' ? 3.5 : 6.8;
    const lookLambda = this.phase === 'countdown' ? 4.5 : 9.5;
    this.camera.position.lerp(_camGoalPos, 1 - Math.exp(-posLambda * dt));
    _camCurLook.lerp(_camGoalLook, 1 - Math.exp(-lookLambda * dt));

    // Apply decaying bump/rock shake plus a very small continuous high-speed chop/engine vibration
    let shakeX = 0;
    let shakeY = 0;
    if (this.shakeIntensity > 0.005) {
      shakeX += (Math.random() * 2 - 1) * this.shakeIntensity;
      shakeY += (Math.random() * 2 - 1) * this.shakeIntensity * 0.7;
      this.shakeIntensity = Math.max(0, this.shakeIntensity - dt * 2.8);
    }
    if (this.phase === 'racing' && speedRatio > 0.25) {
      const microAmp =
        Math.pow(Math.min(1.25, (speedRatio - 0.25) / 0.85), 1.6) *
        (this.boostTimer > 0 ? 0.068 : 0.044);
      shakeX +=
        (Math.sin(this.simTime * 27.3) * 0.55 + Math.sin(this.simTime * 43.1) * 0.45) * microAmp;
      shakeY +=
        (Math.cos(this.simTime * 31.7) * 0.6 + Math.sin(this.simTime * 51.9) * 0.4) * microAmp * 0.8;
    }

    this.camera.position.x += shakeX;
    this.camera.position.y += shakeY;
    this.camera.lookAt(_camCurLook);

    // Widen camera FOV slightly as speed climbs for crisp sensation of velocity
    const speedFovBoost = Math.pow(Math.max(0, speedRatio - 0.1), 1.2) * 14.5;
    const targetFov = BASE_FOV + speedFovBoost + (this.boostTimer > 0 ? 7.5 : 0);
    this.camFov = THREE.MathUtils.damp(this.camFov, targetFov, 5.0, dt);
    if (Math.abs(this.camera.fov - this.camFov) > 0.05) {
      this.camera.fov = this.camFov;
      this.camera.updateProjectionMatrix();
    }

    // Texel-snapped shadow frustum centered around the player along the HDRI sun direction
    // so crisp contact-hardening shadows never shimmer as the boat races downriver.
    _shadowRight.crossVectors(_worldUp, this.sunDir).normalize();
    _shadowUp.crossVectors(this.sunDir, _shadowRight).normalize();
    _shadowTarget.set(player.x, 0, player.z - 20);
    const texelWorld = (SHADOW_HALF_EXTENT * 2) / SHADOW_MAP_SIZE;
    const projRight = Math.round(_shadowTarget.dot(_shadowRight) / texelWorld) * texelWorld;
    const projUp = Math.round(_shadowTarget.dot(_shadowUp) / texelWorld) * texelWorld;
    const projFwd = _shadowTarget.dot(this.sunDir);
    this.sunLight.target.position
      .set(0, 0, 0)
      .addScaledVector(_shadowRight, projRight)
      .addScaledVector(_shadowUp, projUp)
      .addScaledVector(this.sunDir, projFwd);
    this.sunLight.position
      .copy(this.sunLight.target.position)
      .addScaledVector(this.sunDir, 135);
    this.sunLight.target.updateMatrixWorld();
  }

  private applyEnvironmentRig(rig: EnvironmentRig): void {
    this.scene.background = rig.background;
    this.scene.environment = rig.environment;
    this.scene.environmentIntensity = rig.environmentIntensity;
    if (rig.isCustomHdri && CUSTOM_HDRI_ROTATION_Y !== 0) {
      this.scene.backgroundRotation.set(0, CUSTOM_HDRI_ROTATION_Y, 0);
      this.scene.environmentRotation.set(0, CUSTOM_HDRI_ROTATION_Y, 0);
    } else {
      this.scene.backgroundRotation.set(0, 0, 0);
      this.scene.environmentRotation.set(0, 0, 0);
    }

    this.renderer.toneMappingExposure = rig.exposure;

    if (this.scene.fog instanceof THREE.Fog) {
      this.scene.fog.color.copy(rig.fogColor);
    }

    this.sunDir.copy(rig.sunDirection).normalize();
    this.sunLight.color.copy(rig.sunColor);
    this.sunLight.intensity = rig.sunIntensity;
    this.sunLight.position.set(
      this.sunDir.x * 95,
      Math.max(18, this.sunDir.y * 95),
      this.sunDir.z * 95,
    );

    this.hemiLight.color.copy(rig.hemiSkyColor);
    this.hemiLight.groundColor.copy(rig.hemiGroundColor);
    this.hemiLight.intensity = rig.hemiIntensity;

    this.fillLight.color.copy(rig.fillColor);
    this.fillLight.intensity = rig.fillIntensity;
    this.fillLight.position.set(-this.sunDir.x * 60, 26, -this.sunDir.z * 60);

    if (this.courseVisuals?.sunUniforms) {
      this.courseVisuals.sunUniforms.uSunDir.value.copy(this.sunDir);
      this.courseVisuals.sunUniforms.uSunColor.value.copy(rig.sunColor);
    }
    this.spray?.setSunColor(rig.sunColor);
    this.atmosphere?.alignToSun(this.sunDir, rig.sunColor);
  }

  private computeStandings(): StandingEntry[] {
    const sorted = [...this.racers].sort((a, b) => {
      if (a.finished && b.finished) {
        return (a.finishTime ?? 0) - (b.finishTime ?? 0);
      }
      if (a.finished) return -1;
      if (b.finished) return 1;
      return a.z - b.z; // smaller z = further downstream toward FINISH_Z
    });

    return sorted.map((r, idx) => ({
      id: r.livery.id,
      name: r.livery.name,
      number: r.livery.number,
      colorHex: r.livery.hullHex,
      stripeHex: r.livery.stripeHex,
      isPlayer: r.livery.isPlayer,
      position: idx + 1,
      progress: this.getPlayerProgress(r),
      finished: r.finished,
      finishTime: r.finishTime,
    }));
  }

  private emitHud(): void {
    const player = this.racers[0];
    const standings = this.computeStandings();
    const playerStanding = standings.find((s) => s.isPlayer);
    const speedKnots = Math.round(player.speed * MS_TO_KNOTS);
    const speedRatio = player.speed / MAX_SPEED_MS;

    this.onHudUpdate({
      phase: this.phase,
      countdownValue: Math.max(0, Math.ceil(this.countdownTimer - 0.15)),
      position: playerStanding?.position ?? 1,
      speedKnots,
      speedRatio,
      boostCharge: this.boostCharge,
      boostActive: this.boostTimer > 0,
      raceTime: this.raceTime,
      topSpeedKnots: this.topSpeedKnots,
      bestTime: this.bestTime,
      newBest: this.newBest,
      muted: this.audio.isMuted(),
      playerProgress: this.getPlayerProgress(player),
      standings,
      gateFlash: this.gateFlash,
      bumpFlash: this.bumpFlash,
      isTouchDevice: this.isTouchDevice,
      heavyEffects: this.heavyEffects,
    });
  }

  private tick(now: number): void {
    if (this.disposed) return;

    const rawDt = (now - this.lastTimestamp) / 1000;
    this.lastTimestamp = now;
    const dt = Math.min(Math.max(rawDt, 0.001), 0.05);

    if (!this.contextLost) {
      if (this.phase !== 'paused') {
        if (this.hitstopTimer > 0) {
          this.hitstopTimer -= dt;
        } else {
          this.simTime += dt;

          if (this.phase === 'countdown') {
            this.countdownTimer -= dt;
            const step = Math.ceil(this.countdownTimer - 0.15);
            if (step !== this.lastCountdownStep && step >= 0 && step <= 3) {
              this.lastCountdownStep = step;
              this.audio.playCountdown(step === 0);
              this.emitHud();
            }
            if (this.countdownTimer <= 0.15) {
              this.phase = 'racing';
              this.emitHud();
            }
          } else if (this.phase === 'racing') {
            this.raceTime += dt;
          }

          if (this.gateFlash > 0) this.gateFlash = Math.max(0, this.gateFlash - dt * 2.8);
          if (this.bumpFlash > 0) this.bumpFlash = Math.max(0, this.bumpFlash - dt * 3.0);

          this.updateWorldAnimations(dt);
          this.updateRacers(dt);
          this.updateCamera(dt);

          const player = this.racers[0];
          this.audio.updateEngine(
            player.speed / MAX_SPEED_MS,
            this.phase === 'racing',
            this.boostTimer > 0,
          );
        }
      }

      // Update planar river reflection right before the main pass (skipped in Lite mode for slow phones)
      if (this.heavyEffects) {
        const reflUpdated = this.waterReflection.render(
          this.renderer,
          this.scene,
          this.camera,
          this.courseVisuals.waterFlow.hideDuringReflection,
        );
        this.courseVisuals.waterFlow.reflectionUniforms.uReflectionStrength.value = reflUpdated ? 1.0 : 0.0;
      } else {
        this.courseVisuals.waterFlow.reflectionUniforms.uReflectionStrength.value = 0.0;
      }

      // Selective speed motion blur (blurs banks, water & trees while keeping player boat sharp)
      const playerForBlur = this.racers[0];
      let blurStrength = 0;
      let vanishU = 0.5;
      let vanishV = 0.56;
      if (this.heavyEffects && this.phase === 'racing' && playerForBlur.speed > 7) {
        const sr = playerForBlur.speed / MAX_SPEED_MS;
        blurStrength =
          Math.pow(Math.max(0, (sr - 0.22) / 0.85), 1.35) * (this.boostTimer > 0 ? 1.15 : 0.78);
        _vanishPos
          .set(
            playerForBlur.x - Math.sin(playerForBlur.yaw) * 42,
            2.2,
            playerForBlur.z - Math.cos(playerForBlur.yaw) * 42,
          )
          .project(this.camera);
        vanishU = THREE.MathUtils.clamp(_vanishPos.x * 0.5 + 0.5, 0.2, 0.8);
        vanishV = THREE.MathUtils.clamp(_vanishPos.y * 0.5 + 0.5, 0.25, 0.78);
      }

      this.filmPost.render(
        this.renderer,
        this.scene,
        this.camera,
        this.heavyEffects,
        blurStrength,
        vanishU,
        vanishV,
        this.simTime,
      );

      // Throttled HUD emission (~18Hz) keeps React completely off the hot 60fps loop
      this.hudEmitAccum += dt;
      if (this.hudEmitAccum >= 0.055) {
        this.hudEmitAccum = 0;
        this.emitHud();
      }
    }

    this.scheduleNextFrame();
  }

  private scheduleNextFrame(): void {
    if (this.disposed) return;
    if (this.isSoftwareGl) {
      const gl = this.renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync ? gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) : null;
      gl.flush();
      const poll = () => {
        if (this.disposed) {
          if (sync) gl.deleteSync(sync);
          return;
        }
        const state = sync ? gl.getSyncParameter(sync, gl.SYNC_STATUS) : gl.SIGNALED;
        if (state === gl.UNSIGNALED) {
          this.frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          this.frameId = window.setTimeout(() => this.tick(performance.now()), 80);
        }
      };
      this.frameId = window.setTimeout(poll, 5);
    } else {
      this.frameId = window.requestAnimationFrame((ts) => this.tick(ts));
    }
  }

  public dispose(): void {
    this.disposed = true;
    window.cancelAnimationFrame(this.frameId);
    window.clearTimeout(this.frameId);

    window.removeEventListener('resize', this.handleResizeBound);
    window.removeEventListener('keydown', this.handleKeyDownBound);
    window.removeEventListener('keyup', this.handleKeyUpBound);
    window.removeEventListener('blur', this.handleBlurBound);
    this.renderer.domElement.removeEventListener('webglcontextlost', this.handleContextLostBound);
    this.renderer.domElement.removeEventListener('webglcontextrestored', this.handleContextRestoredBound);

    this.audio.dispose();
    this.spray.dispose();
    this.atmosphere.dispose();
    this.filmPost.dispose();
    this.courseVisuals.disposables.forEach((d) => d.dispose());
    this.normalMaps.dispose();
    this.waterReflection.dispose();
    this.envRig.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}

export { RACE_LENGTH };

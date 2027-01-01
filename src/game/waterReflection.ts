import * as THREE from 'three';

export interface PlanarWaterReflectionOptions {
  waterY: number;
  width: number;
  height: number;
  clipBias?: number;
  isSoftwareGl?: boolean;
}

/**
 * Renders a real mirrored planar reflection of the scene (mountains, trees, sky,
 * bridges, and boats) onto the horizontal river plane using a reflected virtual
 * camera with a Lengyel oblique near-plane clip.
 *
 * Keeps `waterMat` as a full `MeshStandardMaterial` so dual sliding normal maps,
 * linear roughness, contact-hardening soft tree shadows, and evening HDRI sun
 * glints all work together seamlessly in one main pass.
 */
export class PlanarWaterReflection {
  public readonly renderTarget: THREE.WebGLRenderTarget;
  public readonly textureMatrix = new THREE.Matrix4();
  public readonly waterY: number;
  private readonly clipBias: number;
  private readonly reflectionCamera = new THREE.PerspectiveCamera();

  // Reusable scratch objects (zero GC per frame)
  private readonly reflectorPlane = new THREE.Plane();
  private readonly normal = new THREE.Vector3(0, 1, 0);
  private readonly reflectorWorldPosition = new THREE.Vector3();
  private readonly cameraWorldPosition = new THREE.Vector3();
  private readonly rotationMatrix = new THREE.Matrix4();
  private readonly lookAtPosition = new THREE.Vector3();
  private readonly clipPlane = new THREE.Vector4();
  private readonly view = new THREE.Vector3();
  private readonly target = new THREE.Vector3();
  private readonly q = new THREE.Vector4();

  constructor(renderer: THREE.WebGLRenderer, options: PlanarWaterReflectionOptions) {
    this.waterY = options.waterY;
    this.clipBias = options.clipBias ?? 0.004;
    this.reflectorWorldPosition.set(0, this.waterY, 0);

    const isWebGL2 = renderer.capabilities.isWebGL2;
    const supportsHalfFloatRT =
      !options.isSoftwareGl &&
      isWebGL2 &&
      (renderer.extensions.has('EXT_color_buffer_float') ||
        renderer.extensions.has('EXT_color_buffer_half_float'));

    const rtWidth = this.computeScaledDim(options.width, 256, 960, options.isSoftwareGl ? 0.35 : 0.55);
    const rtHeight = this.computeScaledDim(options.height, 160, 540, options.isSoftwareGl ? 0.35 : 0.55);

    this.renderTarget = new THREE.WebGLRenderTarget(rtWidth, rtHeight, {
      type: supportsHalfFloatRT ? THREE.HalfFloatType : THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    this.renderTarget.texture.colorSpace = THREE.LinearSRGBColorSpace;
    this.renderTarget.texture.wrapS = THREE.ClampToEdgeWrapping;
    this.renderTarget.texture.wrapT = THREE.ClampToEdgeWrapping;
  }

  private computeScaledDim(size: number, minSize: number, maxSize: number, scale: number): number {
    return Math.max(minSize, Math.min(maxSize, Math.round(size * scale)));
  }

  public resize(width: number, height: number, isSoftwareGl = false): void {
    const scale = isSoftwareGl ? 0.35 : 0.55;
    const rtW = this.computeScaledDim(width, 256, 960, scale);
    const rtH = this.computeScaledDim(height, 160, 540, scale);
    if (this.renderTarget.width !== rtW || this.renderTarget.height !== rtH) {
      this.renderTarget.setSize(rtW, rtH);
    }
  }

  /**
   * Renders the mirrored scene into `this.renderTarget` and updates `this.textureMatrix`
   * (world-space -> reflection texture UV matrix). Returns true when updated.
   */
  public render(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    hideDuringRender: THREE.Object3D[],
  ): boolean {
    camera.updateMatrixWorld();
    this.cameraWorldPosition.setFromMatrixPosition(camera.matrixWorld);

    // Skip if camera is below or skimming right inside the water plane
    if (this.cameraWorldPosition.y <= this.waterY + 0.05) {
      return false;
    }

    this.reflectorWorldPosition.set(0, this.waterY, 0);
    this.normal.set(0, 1, 0);

    // Mirror camera position across horizontal plane y = waterY
    this.view.subVectors(this.reflectorWorldPosition, this.cameraWorldPosition);
    this.view.reflect(this.normal).negate();
    this.view.add(this.reflectorWorldPosition);

    // Mirror camera look-at target across y = waterY
    this.rotationMatrix.extractRotation(camera.matrixWorld);
    this.lookAtPosition.set(0, 0, -1).applyMatrix4(this.rotationMatrix).add(this.cameraWorldPosition);
    this.target.subVectors(this.reflectorWorldPosition, this.lookAtPosition);
    this.target.reflect(this.normal).negate();
    this.target.add(this.reflectorWorldPosition);

    // Mirror camera up vector across y = waterY (matches Three.js Reflector convention)
    const rc = this.reflectionCamera;
    rc.fov = camera.fov;
    rc.aspect = camera.aspect;
    rc.near = camera.near;
    rc.far = camera.far;
    rc.position.copy(this.view);
    rc.up.set(0, 1, 0).applyMatrix4(this.rotationMatrix).reflect(this.normal);
    rc.lookAt(this.target);
    rc.updateMatrixWorld();
    rc.projectionMatrix.copy(camera.projectionMatrix);

    // Compute world-to-reflection UV projection matrix BEFORE oblique near-plane clipping
    this.textureMatrix.set(
      0.5, 0.0, 0.0, 0.5,
      0.0, 0.5, 0.0, 0.5,
      0.0, 0.0, 0.5, 0.5,
      0.0, 0.0, 0.0, 1.0,
    );
    this.textureMatrix.multiply(rc.projectionMatrix);
    this.textureMatrix.multiply(rc.matrixWorldInverse);

    // Lengyel oblique near-plane clipping so underwater geometry never leaks into reflections
    this.reflectorPlane.setFromNormalAndCoplanarPoint(this.normal, this.reflectorWorldPosition);
    this.reflectorPlane.applyMatrix4(rc.matrixWorldInverse);
    this.clipPlane.set(
      this.reflectorPlane.normal.x,
      this.reflectorPlane.normal.y,
      this.reflectorPlane.normal.z,
      this.reflectorPlane.constant,
    );

    const pm = rc.projectionMatrix;
    this.q.x = (Math.sign(this.clipPlane.x) + pm.elements[8]) / pm.elements[0];
    this.q.y = (Math.sign(this.clipPlane.y) + pm.elements[9]) / pm.elements[5];
    this.q.z = -1.0;
    this.q.w = (1.0 + pm.elements[10]) / pm.elements[14];

    const denom = this.clipPlane.dot(this.q);
    if (Math.abs(denom) > 1e-5) {
      this.clipPlane.multiplyScalar(2.0 / denom);
      pm.elements[2] = this.clipPlane.x;
      pm.elements[6] = this.clipPlane.y;
      pm.elements[10] = this.clipPlane.z + 1.0 - this.clipBias;
      pm.elements[14] = this.clipPlane.w;
    }

    // Hide water surface meshes so the reflection never renders itself
    const prevVisibility = hideDuringRender.map((obj) => obj.visible);
    for (let i = 0; i < hideDuringRender.length; i++) {
      hideDuringRender[i].visible = false;
    }

    const prevRT = renderer.getRenderTarget();
    const prevXr = renderer.xr.enabled;
    const prevShadowAuto = renderer.shadowMap.autoUpdate;
    const prevToneMapping = renderer.toneMapping;

    renderer.xr.enabled = false;
    renderer.shadowMap.autoUpdate = false; // reuse main pass's contact-hardening sun shadows
    renderer.toneMapping = THREE.NoToneMapping; // keep linear HDR inside render target

    renderer.setRenderTarget(this.renderTarget);
    renderer.state.buffers.depth.setMask(true);
    renderer.clear();
    renderer.render(scene, rc);

    // Restore renderer state & hidden water meshes
    renderer.toneMapping = prevToneMapping;
    renderer.shadowMap.autoUpdate = prevShadowAuto;
    renderer.xr.enabled = prevXr;
    renderer.setRenderTarget(prevRT);

    for (let i = 0; i < hideDuringRender.length; i++) {
      hideDuringRender[i].visible = prevVisibility[i];
    }

    return true;
  }

  public dispose(): void {
    this.renderTarget.dispose();
  }
}

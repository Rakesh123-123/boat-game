import * as THREE from 'three';

export interface FilmPostOptions {
  width: number;
  height: number;
  pixelRatio: number;
  isSoftwareGl?: boolean;
}

/**
 * Unified linear HDR post-processing pipeline combining:
 * 1. Optional half-res layer-1 silhouette mask for selective speed motion blur
 *    (river banks, water, and trees blur while the player boat stays sharp).
 * 2. Soft 2-octave separable Gaussian HDR bloom targeting the brightest water
 *    reflections and sun glints (gentle peak clamp keeps sky natural).
 * 3. Filmic ACES tone mapping (via renderer.toneMapping).
 * 4. Subtle cinema split-toning: warm golden highlights & slightly cool shadows.
 * 5. Light radial framing vignette and very fine animated 35mm film grain.
 */
export class FilmPostPipeline {
  private readonly sceneRT: THREE.WebGLRenderTarget;
  private readonly maskRT: THREE.WebGLRenderTarget;
  private readonly bloomA1: THREE.WebGLRenderTarget;
  private readonly bloomB1: THREE.WebGLRenderTarget;
  private readonly bloomA2: THREE.WebGLRenderTarget;
  private readonly bloomB2: THREE.WebGLRenderTarget;

  private readonly maskMat: THREE.MeshBasicMaterial;
  private readonly extractMat: THREE.ShaderMaterial;
  private readonly blurMat: THREE.ShaderMaterial;
  private readonly compositeMat: THREE.ShaderMaterial;

  private readonly quadScene: THREE.Scene;
  private readonly quadCamera: THREE.OrthographicCamera;
  private readonly quadGeo: THREE.PlaneGeometry;
  private readonly quadMesh: THREE.Mesh;

  private readonly prevClearColor = new THREE.Color();
  private readonly isSoftwareGl: boolean;
  private readonly supportsHalfFloat: boolean;

  constructor(renderer: THREE.WebGLRenderer, options: FilmPostOptions) {
    this.isSoftwareGl = Boolean(options.isSoftwareGl);
    this.supportsHalfFloat =
      !this.isSoftwareGl &&
      renderer.capabilities.isWebGL2 &&
      (renderer.extensions.has('EXT_color_buffer_float') ||
        renderer.extensions.has('EXT_color_buffer_half_float'));

    const rtType = this.supportsHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType;
    const drawW = Math.max(1, Math.round(options.width * options.pixelRatio));
    const drawH = Math.max(1, Math.round(options.height * options.pixelRatio));

    const makeColorRT = (w: number, h: number, withDepth: boolean) => {
      const rt = new THREE.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
        type: rtType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: withDepth,
        stencilBuffer: false,
        generateMipmaps: false,
      });
      rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
      rt.texture.wrapS = THREE.ClampToEdgeWrapping;
      rt.texture.wrapT = THREE.ClampToEdgeWrapping;
      return rt;
    };

    this.sceneRT = makeColorRT(drawW, drawH, true);

    this.maskRT = new THREE.WebGLRenderTarget(
      Math.max(128, Math.round(drawW * 0.5)),
      Math.max(128, Math.round(drawH * 0.5)),
      {
        type: THREE.UnsignedByteType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: true,
        stencilBuffer: false,
        generateMipmaps: false,
      },
    );

    const b1W = Math.max(64, Math.min(480, Math.round(drawW * 0.25)));
    const b1H = Math.max(48, Math.min(270, Math.round(drawH * 0.25)));
    const b2W = Math.max(32, Math.min(240, Math.round(b1W * 0.5)));
    const b2H = Math.max(24, Math.min(135, Math.round(b1H * 0.5)));

    this.bloomA1 = makeColorRT(b1W, b1H, false);
    this.bloomB1 = makeColorRT(b1W, b1H, false);
    this.bloomA2 = makeColorRT(b2W, b2H, false);
    this.bloomB2 = makeColorRT(b2W, b2H, false);

    this.maskMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      fog: false,
      toneMapped: false,
    });

    const fullscreenVert = /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4( position.xy, 0.0, 1.0 );
      }
    `;

    // Bright-pass extract: soft knee focuses glow on shimmering sunlit water highlights
    // and clamps extreme raw sun disk energy so the sky keeps natural velvety roll-off.
    this.extractMat = new THREE.ShaderMaterial({
      toneMapped: false,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tInput: { value: this.sceneRT.texture },
        uThreshold: { value: this.supportsHalfFloat ? 0.94 : 0.78 },
        uKnee: { value: this.supportsHalfFloat ? 0.48 : 0.28 },
      },
      vertexShader: fullscreenVert,
      fragmentShader: /* glsl */ `
        uniform sampler2D tInput;
        uniform float uThreshold;
        uniform float uKnee;
        varying vec2 vUv;

        void main() {
          vec3 col = max( vec3( 0.0 ), texture2D( tInput, vUv ).rgb );
          float lum = dot( col, vec3( 0.2126, 0.7152, 0.0722 ) );
          float soft = clamp( lum - uThreshold + uKnee, 0.0, 2.0 * uKnee );
          soft = soft * soft / ( 4.0 * uKnee + 0.00001 );
          float contrib = max( soft, lum - uThreshold ) / max( lum, 0.0001 );
          vec3 bloom = min( col * contrib, vec3( 3.8 ) );
          gl_FragColor = vec4( bloom, 1.0 );
        }
      `,
    });

    // Separable 9-tap Gaussian blur (smooth wide halo without boxy stepping)
    this.blurMat = new THREE.ShaderMaterial({
      toneMapped: false,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tInput: { value: null },
        uDirection: { value: new THREE.Vector2(1, 0) },
      },
      vertexShader: fullscreenVert,
      fragmentShader: /* glsl */ `
        uniform sampler2D tInput;
        uniform vec2 uDirection;
        varying vec2 vUv;

        void main() {
          vec3 sum = texture2D( tInput, vUv ).rgb * 0.22702703;
          vec2 off1 = uDirection * 1.38461538;
          vec2 off2 = uDirection * 3.23076923;
          sum += texture2D( tInput, clamp( vUv + off1, vec2( 0.001 ), vec2( 0.999 ) ) ).rgb * 0.31621622;
          sum += texture2D( tInput, clamp( vUv - off1, vec2( 0.001 ), vec2( 0.999 ) ) ).rgb * 0.31621622;
          sum += texture2D( tInput, clamp( vUv + off2, vec2( 0.001 ), vec2( 0.999 ) ) ).rgb * 0.07027027;
          sum += texture2D( tInput, clamp( vUv - off2, vec2( 0.001 ), vec2( 0.999 ) ) ).rgb * 0.07027027;
          gl_FragColor = vec4( sum, 1.0 );
        }
      `,
    });

    // Final cinema composite: selective radial blur + soft water bloom + ACES filmic
    // tone mapping + warm highlights / cool shadows + light vignette + very fine grain.
    this.compositeMat = new THREE.ShaderMaterial({
      toneMapped: true,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tDiffuse: { value: this.sceneRT.texture },
        tBoatMask: { value: this.maskRT.texture },
        tBloomTight: { value: this.bloomA1.texture },
        tBloomWide: { value: this.bloomA2.texture },
        uCenter: { value: new THREE.Vector2(0.5, 0.56) },
        uBlurStrength: { value: 0.0 },
        uBloomStrength: { value: 0.30 },
        uTime: { value: 0.0 },
      },
      vertexShader: fullscreenVert,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform sampler2D tBoatMask;
        uniform sampler2D tBloomTight;
        uniform sampler2D tBloomWide;
        uniform vec2 uCenter;
        uniform float uBlurStrength;
        uniform float uBloomStrength;
        uniform float uTime;
        varying vec2 vUv;

        float filmIGN( vec2 pos ) {
          return fract( 52.9829189 * fract( dot( pos, vec2( 0.06711056, 0.00583715 ) ) ) );
        }

        void main() {
          vec4 base = texture2D( tDiffuse, vUv );
          vec3 col = base.rgb;

          // 1. Selective radial speed motion blur (keeps player boat 100% razor sharp)
          if ( uBlurStrength > 0.004 ) {
            float centerMask = texture2D( tBoatMask, vUv ).r;
            float keepSharp = smoothstep( 0.15, 0.65, centerMask );
            float blurFactor = ( 1.0 - keepSharp ) * uBlurStrength;

            if ( blurFactor > 0.0005 ) {
              vec2 toEdge = vUv - uCenter;
              float dist = length( toEdge );

              // Keep upcoming river straight ahead crisp while flanking banks, water & trees streak past
              float edgeRamp = smoothstep( 0.08, 0.62, dist );
              float peripheralBoost = 0.72 + 0.55 * smoothstep( 0.52, 0.0, vUv.y );
              vec2 blurVec = toEdge * blurFactor * edgeRamp * peripheralBoost * 0.095;

              float jitter = ( filmIGN( gl_FragCoord.xy ) - 0.5 ) * 0.18;
              vec3 acc = col;
              float wSum = 1.0;

              for ( int i = 1; i <= 10; i ++ ) {
                float t = float( i ) / 10.0 + jitter * 0.18;
                vec2 sUv = clamp( vUv - blurVec * t, vec2( 0.001 ), vec2( 0.999 ) );
                float sMask = texture2D( tBoatMask, sUv ).r;
                // Avoid smearing ghost copies of the sharp player boat across the water
                float w = ( 1.0 - float( i ) / 12.0 ) * ( 1.0 - smoothstep( 0.25, 0.75, sMask ) * 0.96 );
                acc += texture2D( tDiffuse, sUv ).rgb * w;
                wSum += w;
              }
              col = acc / max( wSum, 0.0001 );
            }
          }

          // 2. Soft warm-tinted HDR bloom on the brightest water glints & evening sun edge
          vec3 bloomTight = texture2D( tBloomTight, vUv ).rgb;
          vec3 bloomWide = texture2D( tBloomWide, vUv ).rgb;
          vec3 bloom = ( bloomTight * 0.62 + bloomWide * 0.38 ) * vec3( 1.07, 0.99, 0.86 );
          col += bloom * uBloomStrength;

          // 3. Filmic tone mapping (ACES Filmic via renderer.toneMapping)
          gl_FragColor = vec4( max( vec3( 0.0 ), col ), base.a );
          #include <tonemapping_fragment>

          // 4. Subtle cinema color grade: slightly cool shadows, warm golden highlights
          vec3 graded = clamp( gl_FragColor.rgb, 0.0, 1.0 );
          float luma = dot( graded, vec3( 0.2126, 0.7152, 0.0722 ) );

          float shadowW = pow( clamp( 1.0 - luma, 0.0, 1.0 ), 2.1 );
          float hiW = pow( smoothstep( 0.26, 0.98, luma ), 1.35 );

          vec3 coolShadows = graded * vec3( 0.935, 0.975, 1.065 ) + vec3( -0.003, 0.001, 0.011 );
          vec3 warmHighlights = graded * vec3( 1.065, 1.014, 0.915 );
          graded = mix( graded, coolShadows, shadowW * 0.68 );
          graded = mix( graded, warmHighlights, hiW * 0.62 );

          // Gentle filmic toe/shoulder S-curve polish (keeps shadows open, never crushed)
          vec3 scurve = graded * graded * ( 3.0 - 2.0 * graded );
          graded = mix( graded, scurve, 0.16 );

          gl_FragColor.rgb = clamp( graded, 0.0, 1.0 );
          #include <colorspace_fragment>

          // 5. Light elliptical framing vignette (applied smoothly in final sRGB)
          vec2 vigUv = ( vUv - 0.5 ) * vec2( 1.08, 0.98 );
          float vig = smoothstep( 1.08, 0.28, length( vigUv ) );
          vec3 srgb = gl_FragColor.rgb * mix( 0.84, 1.0, vig );

          // 6. Very fine animated 35mm film grain (triangular PDF, softest in bright peaks)
          float sLuma = dot( srgb, vec3( 0.2126, 0.7152, 0.0722 ) );
          float seedA = fract( uTime * 17.31 ) * 19.19;
          float seedB = fract( uTime * 29.73 + 0.37 ) * 23.47;
          float g1 = filmIGN( gl_FragCoord.xy + vec2( seedA, seedB ) );
          float g2 = filmIGN( gl_FragCoord.xy * 1.13 + vec2( seedB + 4.1, seedA + 7.7 ) );
          float grain = ( g1 + g2 - 1.0 ); // centered triangular distribution in [-1, 1]
          float grainMask = 0.36 + 0.64 * ( 1.0 - abs( sLuma * 2.0 - 1.0 ) );
          srgb += grain * 0.0155 * grainMask;

          gl_FragColor.rgb = clamp( srgb, 0.0, 1.0 );
        }
      `,
    });

    this.quadScene = new THREE.Scene();
    this.quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.quadGeo = new THREE.PlaneGeometry(2, 2);
    this.quadMesh = new THREE.Mesh(this.quadGeo, this.compositeMat);
    this.quadScene.add(this.quadMesh);
  }

  public resize(width: number, height: number, pixelRatio: number): void {
    const drawW = Math.max(1, Math.round(width * pixelRatio));
    const drawH = Math.max(1, Math.round(height * pixelRatio));
    if (this.sceneRT.width === drawW && this.sceneRT.height === drawH) return;

    this.sceneRT.setSize(drawW, drawH);
    this.maskRT.setSize(
      Math.max(128, Math.round(drawW * 0.5)),
      Math.max(128, Math.round(drawH * 0.5)),
    );

    const b1W = Math.max(64, Math.min(480, Math.round(drawW * 0.25)));
    const b1H = Math.max(48, Math.min(270, Math.round(drawH * 0.25)));
    const b2W = Math.max(32, Math.min(240, Math.round(b1W * 0.5)));
    const b2H = Math.max(24, Math.min(135, Math.round(b1H * 0.5)));

    this.bloomA1.setSize(b1W, b1H);
    this.bloomB1.setSize(b1W, b1H);
    this.bloomA2.setSize(b2W, b2H);
    this.bloomB2.setSize(b2W, b2H);
  }

  /**
   * Renders the full filmic HDR post pipeline. Falls back directly to `renderer.render`
   * when `enabled === false` (slow phones) or under software WebGL.
   */
  public render(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    enabled: boolean,
    blurStrength: number,
    vanishingU: number,
    vanishingV: number,
    simTime: number,
  ): void {
    if (!enabled || this.isSoftwareGl) {
      renderer.render(scene, camera);
      return;
    }

    const prevRT = renderer.getRenderTarget();
    const prevShadowAuto = renderer.shadowMap.autoUpdate;
    const prevToneMapping = renderer.toneMapping;
    const prevClearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this.prevClearColor);

    // 1. Render main scene into linear HDR sceneRT (skip tone mapping until composite)
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.setRenderTarget(this.sceneRT);
    renderer.clear();
    renderer.render(scene, camera);

    // Keep shadow map frozen for all remaining fullscreen/mask passes
    renderer.shadowMap.autoUpdate = false;

    // 2. Render crisp player boat silhouette mask ONLY when motion blur is active
    const clampedBlur = blurStrength > 0.004 ? Math.min(1.5, blurStrength) : 0.0;
    if (clampedBlur > 0) {
      const prevBg = scene.background;
      const prevFog = scene.fog;
      const prevOverride = scene.overrideMaterial;
      const prevLayerMask = camera.layers.mask;

      camera.layers.set(1);
      scene.background = null;
      scene.fog = null;
      scene.overrideMaterial = this.maskMat;
      renderer.setClearColor(0x000000, 1);
      renderer.setRenderTarget(this.maskRT);
      renderer.clear();
      renderer.render(scene, camera);

      camera.layers.mask = prevLayerMask;
      scene.background = prevBg;
      scene.fog = prevFog;
      scene.overrideMaterial = prevOverride;
    }

    // 3. Soft 2-octave separable HDR bloom on brightest water highlights
    this.quadMesh.material = this.extractMat;
    renderer.setRenderTarget(this.bloomA1);
    renderer.render(this.quadScene, this.quadCamera);

    // Octave 1 (1/4 res) horizontal + vertical Gaussian blur
    this.quadMesh.material = this.blurMat;
    this.blurMat.uniforms.tInput.value = this.bloomA1.texture;
    this.blurMat.uniforms.uDirection.value.set(1.0 / this.bloomA1.width, 0);
    renderer.setRenderTarget(this.bloomB1);
    renderer.render(this.quadScene, this.quadCamera);

    this.blurMat.uniforms.tInput.value = this.bloomB1.texture;
    this.blurMat.uniforms.uDirection.value.set(0, 1.0 / this.bloomA1.height);
    renderer.setRenderTarget(this.bloomA1);
    renderer.render(this.quadScene, this.quadCamera);

    // Octave 2 (1/8 res) wider velvety halo
    this.blurMat.uniforms.tInput.value = this.bloomA1.texture;
    this.blurMat.uniforms.uDirection.value.set(1.35 / this.bloomA2.width, 0);
    renderer.setRenderTarget(this.bloomB2);
    renderer.render(this.quadScene, this.quadCamera);

    this.blurMat.uniforms.tInput.value = this.bloomB2.texture;
    this.blurMat.uniforms.uDirection.value.set(0, 1.35 / this.bloomA2.height);
    renderer.setRenderTarget(this.bloomA2);
    renderer.render(this.quadScene, this.quadCamera);

    // 4. Composite final film look straight to screen with ACES Filmic tone mapping
    renderer.toneMapping = prevToneMapping;
    renderer.shadowMap.autoUpdate = prevShadowAuto;
    renderer.setClearColor(this.prevClearColor, prevClearAlpha);

    this.compositeMat.uniforms.uCenter.value.set(vanishingU, vanishingV);
    this.compositeMat.uniforms.uBlurStrength.value = clampedBlur;
    this.compositeMat.uniforms.uBloomStrength.value = this.supportsHalfFloat ? 0.30 : 0.22;
    this.compositeMat.uniforms.uTime.value = simTime;

    this.quadMesh.material = this.compositeMat;
    renderer.setRenderTarget(prevRT);
    renderer.clear();
    renderer.render(this.quadScene, this.quadCamera);
  }

  public dispose(): void {
    this.sceneRT.dispose();
    this.maskRT.dispose();
    this.bloomA1.dispose();
    this.bloomB1.dispose();
    this.bloomA2.dispose();
    this.bloomB2.dispose();
    this.maskMat.dispose();
    this.extractMat.dispose();
    this.blurMat.dispose();
    this.compositeMat.dispose();
    this.quadGeo.dispose();
  }
}

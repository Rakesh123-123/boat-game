import * as THREE from 'three';

let pcssPatchInstalled = false;

/**
 * Installs genuine contact-hardening Percentage-Closer Soft Shadows (PCSS) into
 * Three.js's `shadowmap_pars_fragment` shader chunk for `BasicShadowMap` raw-depth maps.
 *
 * - Sharp right where objects touch the ground or water (blocker distance ≈ 0).
 * - Progressively softer and wider as distance from the caster increases
 *   (e.g., treetop shadows stretching across the river and sliding over boats).
 * - Rotated Vogel-disk taps driven by Interleaved Gradient Noise eliminate banding
 *   and keep the penumbra smooth and silky with zero blocky edges.
 */
export function installContactHardeningSunShadows(): void {
  if (pcssPatchInstalled) return;
  pcssPatchInstalled = true;

  const original = THREE.ShaderChunk.shadowmap_pars_fragment;
  const startMarker = '#else // SHADOWMAP_TYPE_BASIC';
  const endMarker = '\t#endif\n\n\t#if NUM_SUN_LIGHT_SHADOWS > 0';

  const startIdx = original.indexOf(startMarker);
  const endIdx = original.indexOf(endMarker);

  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    console.warn('Could not patch shadowmap_pars_fragment for PCSS contact-hardening shadows.');
    return;
  }

  const pcssBlock = `#else // SHADOWMAP_TYPE_BASIC (Patched: Contact-Hardening Soft Sun Shadows / PCSS)

		float pcssIGN( vec2 position ) {
			return fract( 52.9829189 * fract( dot( position, vec2( 0.06711056, 0.00583715 ) ) ) );
		}

		vec2 pcssVogelSample( int index, int count, float phi ) {
			const float goldenAngle = 2.399963229728653;
			float r = sqrt( ( float( index ) + 0.5 ) / float( count ) );
			float theta = float( index ) * goldenAngle + phi;
			return vec2( cos( theta ), sin( theta ) ) * r;
		}

		float getShadow( sampler2D shadowMap, vec2 shadowMapSize, float shadowIntensity, float shadowBias, float shadowRadius, vec4 shadowCoord ) {

			float shadow = 1.0;

			shadowCoord.xyz /= shadowCoord.w;

			#ifdef USE_REVERSED_DEPTH_BUFFER
				float receiverDepth = shadowCoord.z - shadowBias;
			#else
				float receiverDepth = shadowCoord.z + shadowBias;
			#endif

			bool inFrustum = shadowCoord.x >= 0.0 && shadowCoord.x <= 1.0 && shadowCoord.y >= 0.0 && shadowCoord.y <= 1.0;
			bool frustumTest = inFrustum && shadowCoord.z >= 0.0 && shadowCoord.z <= 1.0;

			if ( frustumTest ) {

				vec2 texelSize = vec2( 1.0 ) / shadowMapSize;
				float phi = pcssIGN( gl_FragCoord.xy ) * 6.28318530718;

				// 1. Blocker Search: find average distance of occluders closer to the sun
				float searchRadius = max( 10.0, shadowRadius * 3.8 );
				vec2 searchStep = texelSize * searchRadius;

				float blockerSum = 0.0;
				float blockerCount = 0.0;

				for ( int i = 0; i < 8; i ++ ) {
					vec2 offset = pcssVogelSample( i, 8, phi ) * searchStep;
					vec2 uv = clamp( shadowCoord.xy + offset, vec2( 0.0015 ), vec2( 0.9985 ) );
					float sampleDepth = textureLod( shadowMap, uv, 0.0 ).r;

					#ifdef USE_REVERSED_DEPTH_BUFFER
						if ( sampleDepth > receiverDepth ) {
							blockerSum += sampleDepth;
							blockerCount += 1.0;
						}
					#else
						if ( sampleDepth < receiverDepth ) {
							blockerSum += sampleDepth;
							blockerCount += 1.0;
						}
					#endif
				}

				if ( blockerCount > 0.0 ) {

					// 2. Penumbra Width: tight & crisp near contacts, wide & soft far from caster
					float avgBlockerDepth = blockerSum / blockerCount;
					float blockerDist = abs( receiverDepth - avgBlockerDepth );

					// Scale linear orthographic depth difference into smooth texel penumbra radius
					float penumbraTexels = clamp( 0.55 + blockerDist * 165.0, 0.55, 16.5 );
					vec2 filterStep = texelSize * penumbraTexels;

					// Slight slope-safe bias lift toward the sun for wide distant penumbras avoids faint banding
					float softBias = penumbraTexels * 0.000018;
					#ifdef USE_REVERSED_DEPTH_BUFFER
						float compareDepth = receiverDepth + softBias;
					#else
						float compareDepth = receiverDepth - softBias;
					#endif

					// 3. Variable-Radius Vogel-Disk PCF (16 rotated samples)
					float lit = 0.0;
					for ( int i = 0; i < 16; i ++ ) {
						vec2 offset = pcssVogelSample( i, 16, phi + 1.13 ) * filterStep;
						vec2 uv = clamp( shadowCoord.xy + offset, vec2( 0.0015 ), vec2( 0.9985 ) );
						float sampleDepth = textureLod( shadowMap, uv, 0.0 ).r;

						#ifdef USE_REVERSED_DEPTH_BUFFER
							lit += step( sampleDepth, compareDepth );
						#else
							lit += step( compareDepth, sampleDepth );
						#endif
					}

					shadow = lit * 0.0625;

					// Soft fade near the outer border of the shadow frustum so shadows never pop
					float edgeX = min( shadowCoord.x, 1.0 - shadowCoord.x );
					float edgeY = min( shadowCoord.y, 1.0 - shadowCoord.y );
					float edgeFade = smoothstep( 0.0, 0.06, min( edgeX, edgeY ) );
					shadow = mix( 1.0, shadow, edgeFade );

				}

			}

			return mix( 1.0, shadow, shadowIntensity );

		}

`;

  THREE.ShaderChunk.shadowmap_pars_fragment =
    original.slice(0, startIdx) + pcssBlock + original.slice(endIdx);
}

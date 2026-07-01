import * as React from 'react';

/* ─────────────────────────────────────────────────────────────────────────
   WaveStage — the Three.js scene for the Depth Wave Field hero.
   Lazy-loaded via React.lazy so the rest of the gallery isn't penalised with
   the three.js bundle. 'import * as THREE' happens inside this module.

   Physics statement
     • Surface  — a planar grid of points in the XZ plane, displaced in Y by
                  a superposition of traveling sine waves:
                      y(x,z,t) = SUM_i  A_i * sin(x*kx_i + z*kz_i + t*w_i)
                  over three octaves (decreasing amplitude, increasing
                  frequency, different directions) plus a low-frequency smooth
                  value-noise term for organic, non-tiling variation. This is
                  the analytic stacked-sine height field — the same family as
                  Gerstner waves but vertical-displacement-only, because we
                  render a POINT CLOUD (a depth sample per dot), not a rolling
                  water surface. All of it is evaluated in the VERTEX shader so
                  the CPU never touches the wave; the grid geometry is static.
                  Ref: classic three.js Points + ShaderMaterial wave terrain;
                  Tessendorf 2001 (simplified) for the stacked-wave idea.
     • Camera   — a PerspectiveCamera placed low and behind the near edge of
                  the grid, looking ACROSS it and tilting down by `cameraTilt`.
                  Near rows project large; far rows shrink. gl_PointSize is
                  attenuated by 1/viewDistance (perspective point attenuation),
                  so the dots also shrink with depth — exactly like a real
                  depth-camera point cloud receding to the horizon.
     • Depth    — a Beer-Lambert distance fog, f = exp(-sigma * d), fades far
                  points to the background colour so the grid dissolves into
                  black instead of hard-clipping at the far plane. The same
                  factor dims alpha, so distant dots go dark AND transparent.
     • Colour   — each point is tinted along a purple ramp by its normalised
                  height (crest -> bright violet, trough -> deep indigo) with
                  an extra crest boost so the high, near points glow.
     • Pointer  — input.x/input.y (0..1, top-left origin) are projected onto
                  the grid plane (smoothed) and added as a Gaussian bulge:
                      ripple = strength * exp(-(r/width)^2)
                  so a soft swell chases the cursor. In static / reducedMotion
                  the time is frozen at a flattering pose and the pointer
                  bulge is parked at grid centre.

   Coordinate spaces
     • gridXZ   — the flat grid's local plane, x,z in [-extent/2, +extent/2].
     • world    — three.js world; the grid sits at y=0, camera on +Z above it.
     • screen   — final pixels after camera projection + DPR.
     • u_pointer — runtime pointer in 0..1 (top-left origin); we convert to a
                   grid-plane target on the CPU before passing it in, so the
                   shader only ever sees a gridXZ point (u_rippleCenter).
   ───────────────────────────────────────────────────────────────────────── */

export type WaveStageProps = {
	gridResolution: number;
	gridSize: number;       // world extent of the grid
	pointSize: number;
	waveHeight: number;
	waveSpeed: number;
	waveScale: number;      // wavelength control (inverse frequency)
	crestColor: string;
	troughColor: string;
	backgroundColor: string;
	cameraTilt: number;     // degrees
	fogDensity: number;
	pointerRipple: number;
	transparent: boolean;
	pointerX: number;       // 0..1, top-left origin
	pointerY: number;       // 0..1, top-left origin
	pointerActive: boolean;
	isStatic: boolean;
	reducedMotion: boolean;
	rootRef: React.RefObject<HTMLElement>;
};

function parseHex(hex: string): [number, number, number] {
	const h = String(hex || '').replace('#', '');
	const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
	const n = parseInt(full || '000000', 16);
	return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// Frame-rate-independent exponential approach.
function approach(cur: number, target: number, dt: number, response = 0.18) {
	const k = 1 - Math.exp(-dt / Math.max(1e-3, response));
	return cur + (target - cur) * k;
}

const VERT = /* glsl */ `
	precision highp float;

	// Coordinate spaces (see module header):
	//   position.xz  — gridXZ, the flat grid plane (y is 0 in the buffer)
	//   world        — three.js world after the wave displaces y
	uniform float u_time;
	uniform float u_waveHeight;
	uniform float u_waveScale;     // higher = shorter wavelength (choppier)
	uniform float u_pointSize;     // base dot radius in px (before depth atten)
	uniform float u_pixelRatio;
	uniform vec2  u_rippleCenter;  // gridXZ point under the cursor
	uniform float u_rippleStrength;
	uniform float u_extent;        // half-extent of the grid (for normalising)

	varying float v_height;        // normalised height -1..1 (for colour ramp)
	varying float v_viewDist;      // distance from camera (for fog + size)

	// Smooth value noise — a hashed-lattice gradient interpolation. We do NOT
	// use fract(sin(...)) (it bands at large angles); this is a small integer
	// hash with a non-linear coupling, bilinearly interpolated with a smooth
	// fade. Cheap, stable, no visible moire.
	float hash21(vec2 p) {
		p = fract(p * vec2(123.34, 345.45));
		p += dot(p, p + 34.345);
		return fract(p.x * p.y);
	}
	float valueNoise(vec2 p) {
		vec2 i = floor(p);
		vec2 f = fract(p);
		vec2 u = f * f * (3.0 - 2.0 * f);       // smoothstep fade
		float a = hash21(i + vec2(0.0, 0.0));
		float b = hash21(i + vec2(1.0, 0.0));
		float c = hash21(i + vec2(0.0, 1.0));
		float d = hash21(i + vec2(1.0, 1.0));
		return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 2.0 - 1.0;
	}

	// Stacked traveling waves -> height at a gridXZ point. Three octaves with
	// different directions + a slow value-noise swell on top.
	float waveHeight(vec2 p, float t) {
		float k = u_waveScale * 0.28;           // base spatial frequency
		float h = 0.0;
		// Octave 1 — broad dominant roller travelling along +x/+z.
		h += sin(p.x * k * 1.0 + p.y * k * 0.35 + t * 1.00) * 0.60;
		// Octave 2 — crossing roller, faster, smaller.
		h += sin(p.x * k * 0.55 - p.y * k * 1.30 + t * 1.35) * 0.34;
		// Octave 3 — tight chop for surface detail.
		h += sin(p.x * k * 2.10 + p.y * k * 1.80 + t * 1.80) * 0.18;
		// Organic low-frequency swell so the field never looks perfectly
		// periodic / tiled.
		h += valueNoise(p * k * 0.45 + vec2(t * 0.06, -t * 0.05)) * 0.40;
		return h;
	}

	void main() {
		vec2 gp = position.xz;                  // gridXZ

		float t = u_time;
		float h = waveHeight(gp, t);

		// Pointer ripple — a soft Gaussian bulge centred under the cursor.
		float rd = distance(gp, u_rippleCenter);
		float rippleWidth = u_extent * 0.22;
		float bulge = u_rippleStrength * exp(-(rd * rd) / (rippleWidth * rippleWidth));
		h += bulge;

		v_height = clamp(h * 0.85, -1.0, 1.0);

		vec3 displaced = vec3(gp.x, h * u_waveHeight, gp.y);

		vec4 mv = modelViewMatrix * vec4(displaced, 1.0);
		v_viewDist = -mv.z;                      // camera looks down -z -> positive depth

		gl_Position = projectionMatrix * mv;

		// Perspective point attenuation: dots shrink with distance like real
		// projected geometry, so near (front) rows read clearly larger than the
		// far rows. Guard the divide so the near plane can't blow up.
		float atten = 110.0 / max(2.0, v_viewDist);
		gl_PointSize = clamp(u_pointSize * u_pixelRatio * atten, 0.5, 9.0);
	}
`;

const FRAG = /* glsl */ `
	precision highp float;

	// Coordinate spaces:
	//   gl_PointCoord — 0..1 within the rendered point sprite, origin top-left
	uniform vec3  u_crest;          // bright violet, lights the crests
	uniform vec3  u_trough;         // deep indigo, troughs + mid distance
	uniform vec3  u_bg;             // background the field fades into
	uniform float u_fogDensity;     // Beer-Lambert sigma scale
	uniform float u_transparent;    // 1 -> output premultiplied alpha, no bg add

	varying float v_height;
	varying float v_viewDist;

	void main() {
		// Round soft dot — radial falloff from the sprite centre. A small hot
		// core + a soft halo reads as a glowing depth sample, not a flat disc.
		vec2 pc = gl_PointCoord - 0.5;
		float r = length(pc) * 2.0;             // 0 at centre, 1 at edge
		if (r > 1.0) discard;
		float core = smoothstep(1.0, 0.0, r);   // soft body
		float glow = pow(core, 2.2);            // tighter hot centre

		// Colour ramp by normalised height: trough -> crest.
		float hn = v_height * 0.5 + 0.5;         // 0..1
		vec3 col = mix(u_trough, u_crest, smoothstep(0.0, 1.0, hn));
		// Extra crest punch so the high points glow electric-bright, well above
		// the flat ramp — this is what makes the ridges pop in the reference.
		float crestT = max(0.0, hn - 0.45) * 1.8;
		col += u_crest * pow(crestT, 1.6) * 1.1;
		// The very highest crests get a tiny white-violet hot core, so the top
		// of each ridge reads near-magenta-white like the reference peaks.
		float peak = smoothstep(0.82, 1.0, hn);
		col += vec3(1.0, 0.78, 1.0) * peak * 0.55;
		// Lift overall intensity so dots read as glowing samples, not dim specks.
		col *= 1.35;

		// Beer-Lambert distance fog: far points fade to the background colour
		// AND lose alpha, so the grid dissolves into the void.
		float fog = exp(-v_viewDist * 0.011 * u_fogDensity);
		fog = clamp(fog, 0.0, 1.0);
		col = mix(u_bg, col, fog);

		// Alpha: crest dots are more opaque (brighter) than troughs, and the
		// hot core stays punchy. fog dissolves the far field.
		float alpha = glow * fog * (0.55 + 0.45 * smoothstep(0.2, 0.9, hn));

		if (u_transparent > 0.5) {
			// Premultiplied-by-glow output over a transparent canvas. The
			// additive blend below sums these, so brightness above black IS
			// the visible alpha — distant/faint dots stay see-through.
			gl_FragColor = vec4(col * alpha, alpha);
		} else {
			// Additive over the black backdrop — the dots add their light.
			gl_FragColor = vec4(col * alpha, alpha);
		}
	}
`;

export default function WaveStage(props: WaveStageProps) {
	const canvasRef = React.useRef<HTMLCanvasElement | null>(null);

	// Live props read inside the rAF loop without re-subscribing the loop.
	const propsRef = React.useRef(props);
	propsRef.current = props;

	const stateRef = React.useRef<any>({
		ready: false,
		THREE: null,
		renderer: null,
		scene: null,
		camera: null,
		points: null,
		geometry: null,
		material: null,
		uniforms: null,
		geomKey: '',
		// Smoothed grid-plane ripple centre (gridXZ).
		rippleX: 0,
		rippleZ: 0,
		rippleStrength: 0,
		// Smoothed wave time so reducedMotion / pause is seamless.
		waveT: 0,
		lastT: 0,
		resizeObserver: null as ResizeObserver | null,
		rafHandle: 0,
		raycaster: null,
		plane: null,
		_ndc: null,
		_hit: null,
	});

	const [ready, setReady] = React.useState(false);

	/* ── Three.js init ───────────────────────────────────────────────── */
	React.useEffect(() => {
		let cancelled = false;
		const canvas = canvasRef.current;
		if (!canvas) return;

		(async () => {
			let THREE: any;
			try {
				THREE = await import('three');
			} catch (err) {
				console.error('[depth-wave-field] three import failed:', err);
				return;
			}
			if (cancelled) return;

			const state = stateRef.current;
			state.THREE = THREE;

			const renderer = new THREE.WebGLRenderer({
				canvas,
				antialias: true,
				alpha: true,
				premultipliedAlpha: true,
				powerPreference: 'high-performance',
			});
			renderer.outputColorSpace = THREE.SRGBColorSpace;
			renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
			state.renderer = renderer;

			const scene = new THREE.Scene();
			scene.background = null;
			state.scene = scene;

			// FOV 52 gives a natural perspective recession without fish-eye.
			// Position + lookAt are recomputed every frame from cameraTilt.
			const camera = new THREE.PerspectiveCamera(52, 16 / 9, 0.1, 400);
			state.camera = camera;

			// Shared uniforms — allocated once, mutated in place each frame.
			const cr = parseHex(props.crestColor);
			const tr = parseHex(props.troughColor);
			const bg = parseHex(props.backgroundColor);
			const uniforms = {
				u_time: { value: 0 },
				u_waveHeight: { value: props.waveHeight },
				u_waveScale: { value: props.waveScale },
				u_pointSize: { value: props.pointSize },
				u_pixelRatio: { value: renderer.getPixelRatio() },
				u_rippleCenter: { value: new THREE.Vector2(0, 0) },
				u_rippleStrength: { value: 0 },
				u_extent: { value: props.gridSize * 0.5 },
				u_crest: { value: new THREE.Color(cr[0], cr[1], cr[2]) },
				u_trough: { value: new THREE.Color(tr[0], tr[1], tr[2]) },
				u_bg: { value: new THREE.Color(bg[0], bg[1], bg[2]) },
				u_fogDensity: { value: props.fogDensity },
				u_transparent: { value: props.transparent ? 1 : 0 },
			};
			state.uniforms = uniforms;

			const material = new THREE.ShaderMaterial({
				uniforms,
				vertexShader: VERT,
				fragmentShader: FRAG,
				transparent: true,
				depthWrite: false,
				depthTest: false,
				blending: THREE.AdditiveBlending,
			});
			state.material = material;

			// Raycast helpers for projecting the pointer onto the grid plane.
			state.raycaster = new THREE.Raycaster();
			state.plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
			state._ndc = new THREE.Vector2();
			state._hit = new THREE.Vector3();

			buildGeometry(state, props);

			state.ready = true;
			state.lastT = performance.now();
			setReady(true);
		})();

		return () => {
			cancelled = true;
			const state = stateRef.current;
			if (state.rafHandle) cancelAnimationFrame(state.rafHandle);
			if (state.points && state.scene) state.scene.remove(state.points);
			if (state.geometry?.dispose) state.geometry.dispose();
			if (state.material?.dispose) state.material.dispose();
			if (state.renderer?.dispose) state.renderer.dispose();
			state.ready = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	/* ── Geometry rebuild (topology only: resolution / extent) ───────── */
	React.useEffect(() => {
		const state = stateRef.current;
		if (!state.ready) return;
		buildGeometry(state, propsRef.current);
	}, [props.gridResolution, props.gridSize, ready]);

	/* ── Resize observer ─────────────────────────────────────────────── */
	React.useEffect(() => {
		const state = stateRef.current;
		const root = props.rootRef?.current;
		if (!state.ready || !root) return;
		const resize = () => {
			const w = root.clientWidth || 1;
			const h = root.clientHeight || 1;
			state.renderer.setSize(w, h, false);
			state.camera.aspect = w / h;
			state.camera.updateProjectionMatrix();
			state.uniforms.u_pixelRatio.value = state.renderer.getPixelRatio();
		};
		const ro = new ResizeObserver(resize);
		ro.observe(root);
		state.resizeObserver = ro;
		resize();
		return () => { ro.disconnect(); state.resizeObserver = null; };
	}, [props.rootRef, ready]);

	/* ── Animation frame loop ────────────────────────────────────────── */
	React.useEffect(() => {
		const state = stateRef.current;
		if (!state.ready) return;
		const THREE = state.THREE;

		const tick = (now: number) => {
			state.rafHandle = requestAnimationFrame(tick);
			const dt = Math.min(0.05, Math.max(0, (now - state.lastT) / 1000));
			state.lastT = now;
			const p = propsRef.current;
			const u = state.uniforms;

			// ── Wave time. Freeze under reducedMotion / static at a flattering
			// pose so the still capture looks "mid-swell". We still advance a
			// fixed amount once so the frozen frame isn't the t=0 flat seam.
			if (p.reducedMotion) {
				state.waveT = 6.2;                 // a pleasant non-flat pose
			} else {
				state.waveT += dt * p.waveSpeed;
			}
			u.u_time.value = state.waveT;

			// ── Style uniforms (cheap; update every frame so sliders feel live).
			u.u_waveHeight.value = p.waveHeight;
			u.u_waveScale.value = p.waveScale;
			u.u_pointSize.value = p.pointSize;
			u.u_fogDensity.value = p.fogDensity;
			u.u_extent.value = p.gridSize * 0.5;
			u.u_transparent.value = p.transparent ? 1 : 0;
			const cr = parseHex(p.crestColor);
			const tr = parseHex(p.troughColor);
			const bg = parseHex(p.backgroundColor);
			u.u_crest.value.setRGB(cr[0], cr[1], cr[2]);
			u.u_trough.value.setRGB(tr[0], tr[1], tr[2]);
			u.u_bg.value.setRGB(bg[0], bg[1], bg[2]);

			// ── Camera. Place it low, just behind the near (+z) edge of the grid,
			// looking across the field toward the far (-z) edge so the terrain
			// FILLS the frame top-to-bottom and recedes to a horizon. cameraTilt
			// rotates the look-direction down onto the terrain: low tilt skims
			// the surface (long horizon high in frame), high tilt looks more
			// down at it. Height + back-set scale with the grid so the framing
			// holds as the user resizes the field.
			const extent = p.gridSize * 0.5;
			const tiltRad = (p.cameraTilt * Math.PI) / 180;
			// Camera height: kept low (just above the wave crests) so the field
			// sweeps up the screen and the receding horizon sits HIGH in frame,
			// filling most of the canvas. Higher tilt lifts the camera to look
			// further down onto the surface.
			const camH = extent * (0.07 + Math.sin(tiltRad) * 0.34) + p.waveHeight * 0.45;
			// Sit close behind the near edge so the front rows are large.
			const camBack = extent * (0.94 + Math.cos(tiltRad) * 0.08);
			state.camera.position.set(0, camH, camBack);
			// Look out toward the far field with the target lifted slightly above
			// the plane so the horizon climbs into the upper-middle of the frame
			// and the whole terrain fills upward. Higher tilt aims it lower/closer.
			const lookZ = -extent * (0.62 - Math.sin(tiltRad) * 0.34);
			const lookY = extent * (0.14 - Math.sin(tiltRad) * 0.16);
			state.camera.lookAt(0, lookY, lookZ);

			// ── Pointer ripple. Project the cursor onto the grid plane via a
			// raycast through the camera, then smooth toward it. Park at centre
			// when static / inactive so the frozen frame is symmetric.
			let targetX = 0, targetZ = 0, targetStr = 0;
			if (!p.isStatic && p.pointerActive && p.pointerRipple > 0) {
				// pointer is 0..1 top-left origin -> NDC (-1..1, y up).
				state._ndc.set(p.pointerX * 2 - 1, -(p.pointerY * 2 - 1));
				state.raycaster.setFromCamera(state._ndc, state.camera);
				const hitOk = state.raycaster.ray.intersectPlane(state.plane, state._hit);
				if (hitOk) {
					// Clamp to the grid so the bulge never flies off the field.
					targetX = Math.max(-extent, Math.min(extent, state._hit.x));
					targetZ = Math.max(-extent, Math.min(extent, state._hit.z));
					targetStr = p.pointerRipple;
				}
			}
			state.rippleX = approach(state.rippleX, targetX, dt, 0.18);
			state.rippleZ = approach(state.rippleZ, targetZ, dt, 0.18);
			state.rippleStrength = approach(state.rippleStrength, targetStr, dt, 0.22);
			u.u_rippleCenter.value.set(state.rippleX, state.rippleZ);
			u.u_rippleStrength.value = state.rippleStrength;

			// ── Clear + render. Opaque black backdrop unless transparent.
			if (p.transparent) {
				state.renderer.setClearColor(0x000000, 0);
			} else {
				const c = u.u_bg.value;
				state.renderer.setClearColor(
					(Math.round(c.r * 255) << 16) | (Math.round(c.g * 255) << 8) | Math.round(c.b * 255),
					1,
				);
			}
			state.renderer.render(state.scene, state.camera);
		};
		state.lastT = performance.now();
		state.rafHandle = requestAnimationFrame(tick);
		return () => { cancelAnimationFrame(state.rafHandle); state.rafHandle = 0; };
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ready]);

	return (
		<canvas
			ref={canvasRef}
			className="crazygl-dwf-canvas"
			aria-hidden="true"
		/>
	);
}

/* ─── Geometry build (allocate-once per topology change) ─────────────── */

function buildGeometry(state: any, p: WaveStageProps) {
	const THREE = state.THREE;
	if (!THREE) return;

	const res = Math.max(8, Math.round(p.gridResolution));
	const extent = p.gridSize;
	const key = `${res}|${extent}`;
	if (state.geomKey === key && state.points) return;
	state.geomKey = key;

	// Remove + dispose the previous point cloud before replacing it (avoids
	// the "duplicate accumulates on slider drag" bug).
	if (state.points && state.scene) state.scene.remove(state.points);
	if (state.geometry?.dispose) state.geometry.dispose();

	const count = res * res;
	const positions = new Float32Array(count * 3);
	const half = extent * 0.5;
	const step = extent / (res - 1);
	let i = 0;
	for (let zi = 0; zi < res; zi++) {
		const z = -half + zi * step;
		for (let xi = 0; xi < res; xi++) {
			const x = -half + xi * step;
			positions[i * 3 + 0] = x;
			positions[i * 3 + 1] = 0;       // y is displaced in the vertex shader
			positions[i * 3 + 2] = z;
			i++;
		}
	}

	const geometry = new THREE.BufferGeometry();
	geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
	// A generous bounding sphere so the points never get frustum-culled when
	// the waves push them up/down out of the flat plane's bounds.
	geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), extent * 1.5);
	state.geometry = geometry;

	const points = new THREE.Points(geometry, state.material);
	points.frustumCulled = false;
	state.scene.add(points);
	state.points = points;
}

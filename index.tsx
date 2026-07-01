import * as React from 'react';
import CrazyGLWrapper, {
	useContent,
	useHeroReady,
	type HeroComponentProps,
} from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';

/* ─────────────────────────────────────────────────────────────────────────
   Depth Wave Field

   A large planar grid of small glowing dots laid in the XZ plane, displaced
   in Y by layered traveling sine waves, viewed through a tilted perspective
   camera so the field recedes into the distance like a topographic depth-
   sensing point cloud. Crests glow electric violet, troughs and far rows sink
   into deep indigo and dissolve to black via a distance fog.

   • All displacement, colour and per-point size happen in a custom three.js
     ShaderMaterial vertex shader (THREE.Points) for performance — the CPU
     never touches the wave height. Additive blending + depthWrite:false give
     the dots their additive glow on the crests.
   • Input mode is `pointer`. `input.x / input.y` push a Gaussian ripple-bulge
     into the field beneath the cursor (projected onto the grid plane). In
     'none' mode (or reducedMotion) the waves freeze at a flattering pose so
     the static capture / gallery thumbnail still reads as a finished poster.
   • The three.js scene lives in WaveStage.tsx and is React.lazy'd so the rest
     of the gallery isn't penalised with the three.js bundle weight.
   ───────────────────────────────────────────────────────────────────────── */

const WaveStage = React.lazy(() => import('./WaveStage'));

function DepthWaveFieldHero(props: HeroComponentProps) {
	const {
		rootRef,
		input,
		reducedMotion,
		gridResolution = 120,
		gridSize = 36,
		pointSize = 1.8,
		waveHeight = 2.2,
		waveSpeed = 1.0,
		waveScale = 1.0,
		crestColor = '#c14bff',
		troughColor = '#2a1a7a',
		backgroundColor = '#000000',
		cameraTilt = 38,
		fogDensity = 1.0,
		pointerRipple = 0.6,
		transparent = false,
	} = props as any;

	const content = useContent(props as any);
	useHeroReady(props);

	const inputMode = (input?.mode ?? 'pointer') as string;
	const inputActive = !!input?.active;
	const inputX = typeof input?.x === 'number' ? input.x : 0.5;
	const inputY = typeof input?.y === 'number' ? input.y : 0.5;
	const isStatic = !!reducedMotion || inputMode === 'none' || !inputActive;

	const stageProps = {
		gridResolution,
		gridSize,
		pointSize,
		waveHeight,
		waveSpeed,
		waveScale,
		crestColor,
		troughColor,
		backgroundColor,
		cameraTilt,
		fogDensity,
		pointerRipple,
		transparent: !!transparent,
		pointerX: inputX,
		pointerY: inputY,
		pointerActive: inputActive,
		isStatic,
		reducedMotion: !!reducedMotion,
		rootRef,
	};

	return (
		<>
			<crazygl-stage />
			<React.Suspense fallback={null}>
				<WaveStage {...(stageProps as any)} />
			</React.Suspense>
			<crazygl-content>
				<div className="crazygl-dwf-copy">{content.node}</div>
			</crazygl-content>
		</>
	);
}

export default function DepthWaveField(props: any) {
	return <CrazyGLWrapper hero={DepthWaveFieldHero} metadata={metadata as any} {...props} />;
}
export { metadata };

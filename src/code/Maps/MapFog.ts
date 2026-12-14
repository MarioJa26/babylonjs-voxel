import { type FogConfig, type SceneContext, setFog } from "@/code/Engine";
import { farTileReachBlocks } from "@/code/World/FarTiles/FarTileLadder";
import { WorldEnvironment } from "./WorldEnvironment";

export default class MapFog {
	public static readonly fogStartUnderWater = 1;
	public static readonly fogEndUnderWater = 100;

	// Above-water fog reaches the far-tile horizon when far tiles are active;
	// otherwise the legacy 1100-block cap applies.
	private static get computedFogEndAboveWater(): number {
		const farReach = farTileReachBlocks();
		return farReach > 0 ? Math.max(1100, farReach * 1.05) : 1100;
	}

	public static readonly fogStartAboveWater = 1;
	private static fogStartOverride: number | null = 300;
	private static fogEndOverride: number | null = 1750;

	private static readonly fogColor: [number, number, number] = [1.0, 0.0, 0.1];
	private static readonly fogDensity = 0.8;
	private static readonly fogMode = 1; // FOGMODE_LINEAR

	public static setFogStartOverride(value: number | null): void {
		MapFog.fogStartOverride = value;
	}

	public static setFogEndOverride(value: number | null): void {
		MapFog.fogEndOverride = value;
	}

	public static getFogStart(isUnderWater: boolean): number {
		if (MapFog.fogStartOverride !== null) return MapFog.fogStartOverride;
		return isUnderWater ? MapFog.fogStartUnderWater : MapFog.fogStartAboveWater;
	}

	public static getFogEnd(isUnderWater: boolean): number {
		if (MapFog.fogEndOverride !== null) return MapFog.fogEndOverride;
		return isUnderWater
			? MapFog.fogEndUnderWater
			: MapFog.computedFogEndAboveWater;
	}

	private static readonly fogColorAboveWater: [number, number, number] = [
		0.6, 0.7, 0.9,
	];
	private static readonly fogColorUnderWater: [number, number, number] = [
		0.6, 0.7, 0.9,
	];

	/**
	 * Fog colour once the world is fully wet.
	 *
	 * The sky goes overcast while it rains, so the haze has to follow or the
	 * horizon shows a bright blue band under a grey sky. Driven by effective
	 * wetness rather than raw rain intensity, so the wetness slider hazes
	 * the horizon the same way the terrain shaders darken.
	 */
	private static readonly fogColorWet: [number, number, number] = [
		0.42, 0.45, 0.5,
	];

	/**
	 * Scratch for the wetness-blended fog colour.
	 *
	 * Shared rather than allocated per call: `getFogColor` runs in the
	 * per-frame fog update for the chunk, far-tile and distant-terrain
	 * shaders, and all three copy the components out immediately.
	 */
	private static readonly fogColorWetScratch: [number, number, number] = [
		0, 0, 0,
	];

	public static getFogColor(isUnderWater: boolean): [number, number, number] {
		if (isUnderWater) {
			return MapFog.fogColorUnderWater;
		}

		const wetness = WorldEnvironment.instance?.effectiveWetness ?? 0;

		if (wetness <= 0) {
			return MapFog.fogColorAboveWater;
		}

		const base = MapFog.fogColorAboveWater;
		const wet = MapFog.fogColorWet;
		const scratch = MapFog.fogColorWetScratch;

		scratch[0] = base[0] + (wet[0] - base[0]) * wetness;
		scratch[1] = base[1] + (wet[1] - base[1]) * wetness;
		scratch[2] = base[2] + (wet[2] - base[2]) * wetness;

		return scratch;
	}

	public static applyToScene(scene: SceneContext, isUnderWater: boolean): void {
		const cfg: FogConfig = {
			mode: MapFog.fogMode,
			density: MapFog.fogDensity,
			start: MapFog.getFogStart(isUnderWater),
			end: MapFog.getFogEnd(isUnderWater),
			color: MapFog.fogColor,
		};
		setFog(scene, cfg);
	}

	constructor(scene: SceneContext) {
		MapFog.applyToScene(scene, true);
	}
}

import type { EngineContext, SceneContext } from "@/code/Engine";
import type { MobRegistry } from "../Entities/Mobs/Mob";
import { preloadMobSkins } from "../Entities/Mobs/MobInstancePool";
import { XpOrb } from "../Entities/Mobs/XpOrb";
import { clamp01 } from "../Generation/Caves/CaveCarver";
import { initDistantTerrain } from "../Generation/DistantTerrain/DistantTerrain";
import { setGameTimeScale } from "../Lib/GameRuntimeState";
import {
	WEATHER_RAMP_SEC,
	WeatherCycle,
	WeatherPhase,
} from "../Lib/WeatherCycle";
import type { RemoteMobManager } from "../Network/Remote/RemoteMobManager";
import { PlayerLoadingGate } from "../Player/Loop/PlayerLoadingGate";
import type { Player } from "../Player/Player";
import {
	disposeSharedResources,
	initAtlas,
	initEngineContext,
} from "../World/Chunk/Meshing/ChunkMesher";
import { WorldStorage } from "../World/Core/WorldStorage";
import { FarTileManager } from "../World/FarTiles/FarTileManager";
import { disposeRain, updateRain } from "./RainSystem";
import { WorldEnvironment } from "./WorldEnvironment";

export class Map1 {
	public static mainScene: SceneContext;
	public static engine: EngineContext;
	public static environment: WorldEnvironment;
	public static mobRegistry: MobRegistry | null = null;
	public static remoteMobManager: RemoteMobManager | null = null;
	public static mainPlayer: Player | null = null;

	static #weather = new WeatherCycle();

	static #rainCeiling = 1;

	static #serverRain = 0;

	static #serverRainSmoothed = 0;

	static #rainIsServerDriven = false;

	#player: Player;

	public readonly initPromise: Promise<void>;

	constructor(engine: EngineContext, scene: SceneContext, player: Player) {
		this.#player = player;
		Map1.mainPlayer = player;
		Map1.engine = engine;
		Map1.mainScene = scene;

		Map1.environment = new WorldEnvironment(engine, scene);
		initEngineContext(engine, scene);

		this.initPromise = this.asyncInit();
	}

	async asyncInit() {
		try {
			await initAtlas();
			await preloadMobSkins();
			await initDistantTerrain();
			FarTileManager.init(Map1.engine, Map1.mainScene);
			await WorldStorage.initialize();
		} catch (error) {
			console.error("Error loading environment or textures:", error);
		}
	}

	public startLoading(): void {
		new PlayerLoadingGate(Map1.mainScene, this.#player);
	}

	public static update(deltaMs: number = 16.67): void {
		Map1.updateWeather(deltaMs);
		Map1.environment?.update(deltaMs);
		updateRain(deltaMs);
	}

	private static updateWeather(deltaMs: number): void {
		const environment = Map1.environment;
		if (!environment) return;

		if (Map1.#rainIsServerDriven) {
			const step = (deltaMs * 0.001) / WEATHER_RAMP_SEC;
			const target = Map1.#serverRain;

			if (Map1.#serverRainSmoothed < target) {
				Map1.#serverRainSmoothed = Math.min(
					target,
					Map1.#serverRainSmoothed + step,
				);
			} else if (Map1.#serverRainSmoothed > target) {
				Map1.#serverRainSmoothed = Math.max(
					target,
					Map1.#serverRainSmoothed - step,
				);
			}

			environment.rainIntensity = Map1.#serverRainSmoothed;
			return;
		}

		Map1.#weather.update(deltaMs * 0.001);
		environment.rainIntensity = Math.min(
			Map1.#weather.intensity,
			Map1.#rainCeiling,
		);
	}

	public static setServerRain(intensity: number): void {
		Map1.#rainIsServerDriven = true;
		Map1.#serverRain = clamp01(intensity);
	}

	public static setWeather(raining: boolean): void {
		Map1.#weather.force(raining ? WeatherPhase.Raining : WeatherPhase.Clear);
	}

	public static setRainCeiling(ceiling: number): void {
		Map1.#rainCeiling = clamp01(ceiling);
	}

	public static get rainIntensity(): number {
		return Map1.environment?.rainIntensity ?? 0;
	}

	public static setTime(time: number): void {
		if (Map1.environment) {
			Map1.environment.setTime(time);
		}
	}

	public static get timeScale() {
		return Map1.environment ? Map1.environment.timeScale : 0;
	}

	public static set timeScale(v: number) {
		if (Map1.environment) Map1.environment.timeScale = v;
		setGameTimeScale(v);
	}

	public static get isPaused() {
		return Map1.environment ? Map1.environment.isPaused : false;
	}

	public static set isPaused(v: boolean) {
		if (Map1.environment) Map1.environment.isPaused = v;
	}

	public static setDebug(_enabled: boolean): void {
		console.warn("Map1.setDebug deferred in Lite milestone build.");
	}

	public static disposeAll(): void {
		Map1.mobRegistry?.disposeAll();
		XpOrb.disposeAll();
		Map1.mobRegistry = null;
		Map1.remoteMobManager = null;
		Map1.environment?.dispose();
		disposeRain();
		disposeSharedResources();
	}
}

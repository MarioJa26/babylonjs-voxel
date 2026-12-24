import {
	createEngine,
	createSceneContext,
	type EngineContext,
	enableSurfaceResizeObserver,
	onBeforeRender,
	registerScene,
	type SceneContext,
	startEngine,
	stopEngine,
	vec3,
} from "@/code/Engine";
import { applyAudioSettings } from "./Audio/AudioManager";
import { Arrow } from "./Entities/Arrow/Arrow";
import { CustomBoat } from "./Entities/Boats/CustomBoat";
import { createMayaDungeonEncounter } from "./Entities/Maya/MayaDungeonEncounter";
import { preloadMobSkins } from "./Entities/Mobs/MobInstancePool";
import { createMobCoordinator } from "./Entities/Mobs/MobSetup";
import { GenerationParams } from "./Generation/NoiseAndParameters/GenerationParams";
import { setTerrainSeed } from "./Generation/Surface/TerrainHeightMap";
import { computeSeedAsInt } from "./Generation/WorldSeed";
import { beginFrameClock } from "./Lib/FrameClock";
import { FRAME_WORK_BUDGET } from "./Lib/FrameWorkBudget";
import { Map1 } from "./Maps/Map1";
import { initBlockBreakParticles } from "./Maps/Particles";
import { initRain } from "./Maps/RainSystem";
import { type EyeCamera, UnderWaterEffect } from "./Maps/UnderWaterEffect";
import { NetworkManager } from "./Network/NetworkManager";
import { RemoteItemManager } from "./Network/Remote/RemoteItemManager";
import { RemoteMobManager } from "./Network/Remote/RemoteMobManager";
import { findSavedServerByName, getPlayerName } from "./Network/serverList";
import { PlayerCamera } from "./Player/Camera/PlayerCamera";
import { initializeBlockBreakingVisuals } from "./Player/Hud/BlockHighlight/BlockBreakingVisuals";
import { DroppedItem } from "./Player/Inventory/DroppedItem";
import { applyHeldItemBobSettings } from "./Player/Inventory/HeldItemBob";
import { Player } from "./Player/Player";
import { PlayerStatePersistence } from "./Player/State/PlayerStatePersistence";
import { applyGameSettingsToEngine, loadGameSettings } from "./UI/GameSettings";
import { installLightDebugTool } from "./World/Chunk/LightDebugTool";
import { updateGlobalUniforms } from "./World/Chunk/Meshing/ChunkMesher";
import { ensureDefaultInstance } from "./World/Chunk/Simulation/WaterSimulation";
import { createFallbackSpawn } from "./World/Core/SpawnPoint";
import {
	getIntegratedWorldFromUrl,
	getServerNameFromUrl,
	worldSeedFor,
} from "./World/Core/WorldContext";
import { WorldStorage } from "./World/Core/WorldStorage";
import { SETTING_PARAMS } from "./World/Settings/SETTINGS_PARAMS";

const MULTIPLAYER_ROOM_NAME = "__mp__";
const MSAA_SAMPLE_COUNT = 4;
const MIN_DEVICE_PIXEL_RATIO = 0.5;

/**
 * Lite native port of the engine/bootstrap entry point.
 *
 * Creates the WebGPU engine, scene, and follow camera, registers the scene,
 * and runs the render loop through startEngine's internal requestAnimationFrame
 * loop.
 */
export class TestScene {
	public readonly document: Document;
	public readonly initPromise: Promise<void>;

	public scene?: SceneContext;
	public engine?: EngineContext;

	#frameCounter = 0;
	#disposed = false;

	#player?: Player;
	#playerStatePersistence?: PlayerStatePersistence;
	#disposeLightDebugTool?: () => void;
	#networkManager?: NetworkManager;
	#remoteMobManager?: RemoteMobManager;
	#remoteItemManager?: RemoteItemManager;

	public constructor(
		document: Document,
		private readonly canvas: HTMLCanvasElement,
		private readonly worldName: string,
	) {
		this.document = document;
		this.initPromise = this.init();
	}

	public async init(): Promise<void> {
		/*
		 * Load persisted settings before creating the engine. Render scale and
		 * MSAA affect surface creation and cannot be changed without rebuilding
		 * the surface and its pipelines.
		 */
		const savedSettings = loadGameSettings();

		const devicePixelRatio =
			typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;

		const maxDevicePixelRatio = Math.max(
			MIN_DEVICE_PIXEL_RATIO,
			devicePixelRatio * savedSettings.renderScale,
		);

		const engine = await createEngine(this.canvas, {
			msaaSamples: savedSettings.msaaEnabled ? MSAA_SAMPLE_COUNT : 1,
			maxDevicePixelRatio,
		});

		/*
		 * dispose() may run while createEngine() is pending. Do not continue
		 * initializing a scene the caller has already retired.
		 */
		if (this.#disposed) {
			stopEngine(engine);
			return;
		}

		/*
		 * Keep surface dimensions cached through ResizeObserver so the render
		 * loop does not need to read canvas layout dimensions every frame.
		 */
		enableSurfaceResizeObserver(engine);

		const scene = createSceneContext(engine, {
			defaultRenderTask: true,
		});

		this.engine = engine;
		this.scene = scene;

		applyGameSettingsToEngine(savedSettings);
		applyAudioSettings(savedSettings);
		applyHeldItemBobSettings(savedSettings);

		const playerCamera = new PlayerCamera();
		playerCamera.mouseSensitivity = savedSettings.mouseSensitivity;

		const player = new Player(engine, scene, playerCamera, this.canvas);

		this.#player = player;

		this.#disposeLightDebugTool = installLightDebugTool(
			this.#getPlayerPosition,
		);

		scene.camera = playerCamera.playerCamera;

		const serverNick = getServerNameFromUrl();
		const integratedWorld = getIntegratedWorldFromUrl();

		if (integratedWorld !== null) {
			await this.initMultiplayer(
				engine,
				scene,
				player,
				playerCamera,
				null,
				integratedWorld,
			);
		} else if (serverNick === null) {
			await this.initSingleplayer(engine, scene, player, playerCamera);
		} else {
			await this.initMultiplayer(
				engine,
				scene,
				player,
				playerCamera,
				serverNick,
			);
		}

		// Register the boat chunk-entity loader before chunks restore their
		// saved entities. It used to be registered lazily from a CustomBoat
		// constructor - but after a reload no boat exists yet to register it,
		// so every saved boat stayed unresolved and vanished from the world.
		// Registering now both covers future chunk loads and retries chunks
		// that were already loaded during world init.
		CustomBoat.configureChunkReloadContext(player, GenerationParams.SEA_LEVEL);

		/*
		 * Initialization can involve world loading and network setup. Check
		 * again before registering or starting the scene.
		 */
		if (this.#disposed) {
			return;
		}

		await registerScene(scene);

		if (this.#disposed) {
			return;
		}

		await startEngine(engine);

		if (this.#disposed) {
			stopEngine(engine);
			return;
		}

		await initBlockBreakParticles(scene);
	}

	/**
	 * Stable callback used by the light-debug tool.
	 */
	readonly #getPlayerPosition = () => this.#player?.position;

	private async initMultiplayer(
		engine: EngineContext,
		scene: SceneContext,
		player: Player,
		playerCamera: PlayerCamera,
		serverNick: string | null,
		// Solo integrated server: the authoritative room runs in this tab.
		// The world keeps the singleplayer world's identity/seed; storage
		// is namespaced separately (`integrated:<name>`) so server-mode
		// saves never collide with the plain singleplayer saves.
		integratedWorldName: string | null = null,
	): Promise<void> {
		const savedServer =
			serverNick !== null ? findSavedServerByName(serverNick) : undefined;

		const serverUrl =
			integratedWorldName !== null
				? undefined
				: (savedServer?.url ?? reconstructWsUrl(serverNick ?? ""));

		const savedPlayerName = getPlayerName();

		const playerName =
			savedPlayerName || `Player${Math.floor(Math.random() * 1000)}`;

		/*
		 * Map initialization and skin preloading are independent. Start both
		 * before constructing networking systems so their asynchronous work
		 * overlaps.
		 */
		const map = new Map1(engine, scene, player);
		const mapReady = map.initPromise;
		const mobSkinsReady = preloadMobSkins();

		/*
		 * Build the HUD before connecting. The server's connected callback
		 * sends the held-item selection and reads player.playerHud.
		 */
		player.createHud(scene);

		const networkManager = new NetworkManager(
			player,
			serverUrl,
			integratedWorldName !== null
				? {
						worldName: `integrated:${integratedWorldName}`,
						seed: worldSeedFor(integratedWorldName),
					}
				: null,
		);

		this.#networkManager = networkManager;

		player.networkManager = networkManager;
		player.setDefaultBlockEditCallbacks(networkManager);

		/*
		 * Connection deliberately remains outside the scene-startup critical
		 * path. Observe rejection so a failed join cannot become an unhandled
		 * promise rejection.
		 */
		void networkManager
			.connect(playerName, MULTIPLAYER_ROOM_NAME)
			.catch((error: unknown) => {
				if (this.#disposed) {
					return;
				}

				console.error("[TestScene] Multiplayer connection failed:", error);

				networkManager.notifySystemMessage(
					"Unable to connect to the multiplayer server. Start it with start.bat (or npm run launch), then connect again.",
				);
			});

		const netClient = networkManager.netClient;

		const remoteMobManager = new RemoteMobManager(netClient);

		this.#remoteMobManager = remoteMobManager;
		Map1.remoteMobManager = remoteMobManager;

		const remoteItemManager = new RemoteItemManager(netClient);

		this.#remoteItemManager = remoteItemManager;

		Arrow.ensureNetworkHandler(netClient);

		/*
		 * Both operations are already running, so await them together rather
		 * than paying their latency sequentially.
		 */
		await Promise.all([mapReady, mobSkinsReady]);

		if (this.#disposed) {
			return;
		}

		this.initSharedPlayerSystems(scene, player);
		player.respawn();

		const persistence = new PlayerStatePersistence(
			scene,
			player,
			this.worldName,
			{
				persistPosition: false,
			},
		);

		this.#playerStatePersistence = persistence;

		/*
		 * Capture initialized instances once. The per-frame callback performs
		 * no manager lookup, optional chaining, or temporary allocation.
		 */
		this.registerFrameUpdate(
			engine,
			scene,
			player,
			playerCamera,
			(deltaMs: number): void => {
				persistence.update();
				networkManager.tick(deltaMs);
				remoteMobManager.update(deltaMs);
				remoteItemManager.update(deltaMs);
			},
		);
	}

	private async initSingleplayer(
		engine: EngineContext,
		scene: SceneContext,
		player: Player,
		playerCamera: PlayerCamera,
	): Promise<void> {
		/*
		 * worldSeedFor may normalize or hash the world name. Calculate it once
		 * and share the result between terrain generation and encounter seeding.
		 */
		const worldSeed = worldSeedFor(this.worldName);

		setTerrainSeed(worldSeed);

		const map = new Map1(engine, scene, player);

		await map.initPromise;

		if (this.#disposed) {
			return;
		}

		await ensureDefaultInstance();

		if (this.#disposed) {
			return;
		}

		this.initSharedPlayerSystems(scene, player);

		createFallbackSpawn(0, 0);
		player.respawn();

		const persistence = new PlayerStatePersistence(
			scene,
			player,
			this.worldName,
		);

		this.#playerStatePersistence = persistence;

		/*
		 * The mob systems may request the player position frequently. Reuse
		 * one borrowed vector rather than allocating a new vector per query.
		 */
		const coordinatorPosition = vec3(0, 0, 0);

		const getCoordinatorPosition = () => {
			const position = player.position;

			coordinatorPosition.x = position.x;
			coordinatorPosition.y = position.y;
			coordinatorPosition.z = position.z;

			return coordinatorPosition;
		};

		createMobCoordinator(scene, getCoordinatorPosition);

		/*
		 * Maya temple dungeons are populated on the main thread from the
		 * shared layout. Multiplayer servers own their encounter spawns.
		 */
		createMayaDungeonEncounter(
			scene,
			getCoordinatorPosition,
			computeSeedAsInt(worldSeed),
		);

		this.registerFrameUpdate(engine, scene, player, playerCamera, (): void => {
			persistence.update();
		});
	}

	private initSharedPlayerSystems(scene: SceneContext, player: Player): void {
		initializeBlockBreakingVisuals(scene);

		/*
		 * preloadAtlas currently starts its own loading process and returns void,
		 * so it must not be treated as a Promise.
		 */
		try {
			DroppedItem.preloadAtlas();
		} catch (error: unknown) {
			if (!this.#disposed) {
				console.warn(
					"[TestScene] Failed to start dropped-item atlas preload:",
					error,
				);
			}
		}

		player.createHud(scene);
	}

	private registerFrameUpdate(
		engine: EngineContext,
		scene: SceneContext,
		player: Player,
		playerCamera: PlayerCamera,
		perModeUpdate: (deltaMs: number) => void,
	): void {
		const underWaterEffect = new UnderWaterEffect(
			scene,
			playerCamera.playerCamera as unknown as EyeCamera,
			null,
		);

		/*
		 * Rain is registered here, before `registerScene` runs in init().
		 * addBillboardSystemToScene uses the scene's deferred-renderable
		 * hook, and registerScene is what builds it — registering the
		 * system any later leaves it without a GPU renderable.
		 */
		initRain(engine, scene);

		/*
		 * Cache configuration lookups outside the frame loop. These settings
		 * are treated as startup constants by the existing implementation.
		 */
		const uploadBudgetBytes = SETTING_PARAMS.FRAME_UPLOAD_BUDGET_BYTES;

		const collisionBudgetChecks = SETTING_PARAMS.FRAME_COLLISION_BUDGET_CHECKS;

		const decompressionBudget = SETTING_PARAMS.FRAME_DECOMPRESSION_BUDGET;

		const meshBuildBudget = SETTING_PARAMS.FRAME_MESH_BUILD_BUDGET;

		const streamingTimeBudgetMs = SETTING_PARAMS.FRAME_STREAMING_TIME_BUDGET_MS;

		onBeforeRender(scene, (deltaMs: number): void => {
			if (this.#disposed) {
				return;
			}

			/*
			 * Sample the clock and reset frame budgets before any subsystem
			 * runs. Downstream systems must see the current frame's values.
			 */
			beginFrameClock(deltaMs);

			FRAME_WORK_BUDGET.beginFrame(
				uploadBudgetBytes,
				collisionBudgetChecks,
				decompressionBudget,
				meshBuildBudget,
				streamingTimeBudgetMs,
			);

			const frameCounter = ++this.#frameCounter;

			Map1.update(deltaMs);
			player.tick(deltaMs);
			perModeUpdate(deltaMs);

			underWaterEffect.updateFromCamera();
			updateGlobalUniforms(frameCounter);
		});
	}

	public dispose(): void {
		if (this.#disposed) {
			return;
		}

		this.#disposed = true;

		/*
		 * Dispose external callbacks first so they cannot continue accessing
		 * player or scene state while teardown is underway.
		 */
		this.#disposeLightDebugTool?.();
		this.#disposeLightDebugTool = undefined;

		this.#playerStatePersistence?.dispose();
		this.#playerStatePersistence = undefined;

		this.#networkManager?.disconnect();
		this.#networkManager = undefined;

		this.#remoteMobManager?.dispose();
		this.#remoteMobManager = undefined;

		this.#remoteItemManager?.dispose();
		this.#remoteItemManager = undefined;

		/*
		 * Storage flush remains asynchronous, but rejection is observed to
		 * prevent teardown from producing an unhandled rejection.
		 */
		void WorldStorage.flush().catch((error: unknown) => {
			console.error("[TestScene] Failed to flush world storage:", error);
		});

		const engine = this.engine;

		if (engine !== undefined) {
			stopEngine(engine);
		}

		Map1.disposeAll();
		Map1.remoteMobManager = null;

		this.engine = undefined;
		this.scene = undefined;
		this.#player = undefined;
	}
}

/**
 * Rebuilds a ws:// or wss:// URL from a saved-server nickname.
 *
 * Used when the nickname in the URL is not present in the saved-server list.
 */
function reconstructWsUrl(nick: string | null): string | undefined {
	if (!nick) {
		return undefined;
	}

	if (nick.includes("://")) {
		return nick;
	}

	const protocol =
		typeof window !== "undefined" && window.location.protocol === "https:"
			? "wss:"
			: "ws:";

	return `${protocol}//${nick}`;
}

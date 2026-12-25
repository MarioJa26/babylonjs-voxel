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
} from "@/code/Engine";
import { applyAudioSettings } from "./Audio/AudioManager";
import { Arrow } from "./Entities/Arrow/Arrow";
import { CustomBoat } from "./Entities/Boats/CustomBoat";
import { preloadMobSkins } from "./Entities/Mobs/MobInstancePool";
import { GenerationParams } from "./Generation/NoiseAndParameters/GenerationParams";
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
import { getServerNameFromUrl, worldSeedFor } from "./World/Core/WorldContext";
import { WorldStorage } from "./World/Core/WorldStorage";
import { SETTING_PARAMS } from "./World/Settings/SETTINGS_PARAMS";

const MULTIPLAYER_ROOM_NAME = "__mp__";
const MSAA_SAMPLE_COUNT = 4;
const MIN_DEVICE_PIXEL_RATIO = 0.5;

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

		if (this.#disposed) {
			stopEngine(engine);
			return;
		}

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

		if (serverNick === null) {
			await this.initMultiplayer(
				engine,
				scene,
				player,
				playerCamera,
				null,
				this.worldName,
			);
		} else {
			await this.initMultiplayer(
				engine,
				scene,
				player,
				playerCamera,
				serverNick,
			);
		}

		CustomBoat.configureChunkReloadContext(player, GenerationParams.SEA_LEVEL);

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

	readonly #getPlayerPosition = () => this.#player?.position;

	private async initMultiplayer(
		engine: EngineContext,
		scene: SceneContext,
		player: Player,
		playerCamera: PlayerCamera,
		serverNick: string | null,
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

		const map = new Map1(engine, scene, player);
		const mapReady = map.initPromise;
		const mobSkinsReady = preloadMobSkins();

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

		void networkManager
			.connect(playerName, MULTIPLAYER_ROOM_NAME)
			.then(() => {
				if (!this.#disposed) {
					map.startLoading();
				}
			})
			.catch((error: unknown) => {
				if (this.#disposed) {
					return;
				}

				console.error("[TestScene] Multiplayer connection failed:", error);

				networkManager.notifySystemMessage(
					"Unable to connect to the server. Check that it is running, then connect again.",
				);
			});

		const netClient = networkManager.netClient;

		const remoteMobManager = new RemoteMobManager(netClient);

		this.#remoteMobManager = remoteMobManager;
		Map1.remoteMobManager = remoteMobManager;

		const remoteItemManager = new RemoteItemManager(netClient);

		this.#remoteItemManager = remoteItemManager;

		Arrow.ensureNetworkHandler(netClient);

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

	private initSharedPlayerSystems(scene: SceneContext, player: Player): void {
		initializeBlockBreakingVisuals(scene);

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

		initRain(engine, scene);

		const uploadBudgetBytes = SETTING_PARAMS.FRAME_UPLOAD_BUDGET_BYTES;

		const collisionBudgetChecks = SETTING_PARAMS.FRAME_COLLISION_BUDGET_CHECKS;

		const decompressionBudget = SETTING_PARAMS.FRAME_DECOMPRESSION_BUDGET;

		const meshBuildBudget = SETTING_PARAMS.FRAME_MESH_BUILD_BUDGET;

		const streamingTimeBudgetMs = SETTING_PARAMS.FRAME_STREAMING_TIME_BUDGET_MS;

		onBeforeRender(scene, (deltaMs: number): void => {
			if (this.#disposed) {
				return;
			}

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

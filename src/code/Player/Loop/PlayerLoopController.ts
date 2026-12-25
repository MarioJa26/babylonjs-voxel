import { onBeforeRender, type SceneContext, type Vec3 } from "@/code/Engine";
import { getUpdateChunksPercentiles } from "@/code/Lib/StreamingMetrics";
import { playFootstep } from "../../Audio/SurfaceAudio";
import { CustomBoat } from "../../Entities/Boats/CustomBoat";
import { MobTypeId } from "../../Entities/Mobs/MobConfig";
import { update as updateDistantTerrain } from "../../Generation/DistantTerrain/DistantTerrain";
import {
	getBiome,
	getFinalTerrainHeight,
	getTerrainNoiseDebug,
} from "../../Generation/Surface/TerrainHeightMap";
import type { IControls } from "../../Interface/IControls";
import { frameProfiler } from "../../Lib/FrameProfiler";
import { FRAME_WORK_BUDGET, FrameWorkKind } from "../../Lib/FrameWorkBudget";
import {
	getIsPaused,
	isUiOpen,
	onUiFocusChanged,
	setInCave,
} from "../../Lib/GameRuntimeState";
import { getPipelineStats } from "../../Lib/PipelineStats";
import { worldToChunkCoord } from "../../Lib/VoxelMath";
import { Map1 } from "../../Maps/Map1";
import { makeSprintEmitterState, playSprint } from "../../Maps/PlayParticles";
import { isEyeUnderwater } from "../../Maps/UnderWaterEffect";
import { tickStationRuntime } from "../../World/BlockInventory/StationRuntime";
import { Chunk } from "../../World/Chunk/Chunk";
import {
	getBlockByWorldCoords,
	getChunkIoTimeoutCount,
	getDebugStats,
	processFrameBudgetedStreamingWork,
	type ResolvedBlock,
	resolveBlockAtWorldCoordsInto,
	setBlock,
	updateChunksAround,
} from "../../World/Chunk/ChunkLoadingSystem";
import { ChunkWorkerPool } from "../../World/Chunk/ChunkWorkerPool";
import {
	ChunkPipelineStage,
	getChunkInFlight,
	getChunkLatencyPercentilesInto,
	getChunkStageCountsInto,
} from "../../World/Chunk/Loading/ChunkPipeline";
import { setChunkPriorityContext } from "../../World/Chunk/Loading/ChunkPriority";
import {
	getMergedLayerMemoryStats,
	getMergedMeshFlushStats,
	getMergedSlotStats,
} from "../../World/Chunk/Meshing/MergedMeshManager";
import {
	areChunkMeshesVisible,
	getPackedMeshMemoryStats,
	getPackedUploadStats,
	resetPackedUploadStats,
	setChunkMeshesVisible,
} from "../../World/Chunk/Meshing/PackedChunkMesh";
import { BlockTickScheduler } from "../../World/Chunk/Simulation/BlockTickScheduler";
import { tickFireOnRandomTick } from "../../World/Chunk/Simulation/FireRandomTick";
import { RandomTickEngine } from "../../World/Chunk/Simulation/RandomTickEngine";
import {
	ensureDefaultInstance,
	processWaterUpdate,
	scheduleChunkWaterUpdates,
} from "../../World/Chunk/Simulation/WaterSimulation";
import { onSpawnPrepared } from "../../World/Core/SpawnPoint";
import { FarTileManager } from "../../World/FarTiles/FarTileManager";
import {
	getLiquidDefinitionBySourceId,
	isLiquidBlockId,
} from "../../World/Liquid/LiquidRegistry";
import { tickMachineRuntime } from "../../World/Machines/MachineRuntime";
import { OcclusionCuller } from "../../World/Occlusion/OcclusionCuller";
import { SETTING_PARAMS } from "../../World/Settings/SETTINGS_PARAMS";
import {
	cycleGpuProbe,
	getGpuExecSnapshot,
	getLastBisectSummary,
	isBisectRunning,
	isLiveSortEnabled,
	runBucketBisect,
} from "../../World/Shader/gpuBottleneckProbe";
import {
	getGpuPressureFactor,
	getGpuPressureMs,
	onGpuWorkDone,
	publishGpuPressure,
	resetGpuPressure,
} from "../../World/Shader/liteGpuBuffer";
import { isCollidableBlock } from "../../World/Texture/BlockType";
import type { CameraFrameState, PlayerCamera } from "../Camera/PlayerCamera";
import {
	type BlockRaycastHit,
	pickTarget,
} from "../Hud/BlockHighlight/BlockRaycaster";
import { PlayerHud } from "../Hud/PlayerHud";
import { updateHeldItemView } from "../Inventory/HeldItemView";
import { Gamemodes, type PlayerStats } from "../State/PlayerStats";

const _topDispatchIndices = new Int32Array(4);
const _topDispatchCounts = new Float64Array(4);

const _fireSpreadBlock: ResolvedBlock = {
	blockId: 0,
	blockState: 0,
	loaded: false,
	unloaded: false,
};

function readFireSpreadBlock(
	x: number,
	y: number,
	z: number,
): number | undefined {
	resolveBlockAtWorldCoordsInto(x, y, z, _fireSpreadBlock);
	return _fireSpreadBlock.loaded ? _fireSpreadBlock.blockId : undefined;
}

export interface PlayerFrameState {
	deltaMs: number;
	dtSec: number;

	playerX: number;
	playerY: number;
	playerZ: number;

	cameraX: number;
	cameraY: number;
	cameraZ: number;
	cameraYaw: number;
	cameraPitch: number;
	forwardX: number;
	forwardY: number;
	forwardZ: number;

	chunkX: number;
	chunkY: number;
	chunkZ: number;

	velocityX: number;
	velocityY: number;
	velocityZ: number;
	horizontalSpeedSq: number;

	uiOpen: boolean;
	underwater: boolean;

	movementVersion: number;
	cameraVersion: number;
	chunkVersion: number;
}

const _playerFrameState: PlayerFrameState = {
	deltaMs: 0,
	dtSec: 0,

	playerX: 0,
	playerY: 0,
	playerZ: 0,

	cameraX: 0,
	cameraY: 0,
	cameraZ: 0,
	cameraYaw: 0,
	cameraPitch: 0,
	forwardX: 0,
	forwardY: 0,
	forwardZ: 1,

	chunkX: 0,
	chunkY: 0,
	chunkZ: 0,

	velocityX: 0,
	velocityY: 0,
	velocityZ: 0,
	horizontalSpeedSq: 0,

	uiOpen: false,
	underwater: false,

	movementVersion: 0,
	cameraVersion: 0,
	chunkVersion: 0,
};

const _captureCameraScratch: CameraFrameState = {
	x: 0,
	y: 0,
	z: 0,
	yaw: 0,
	pitch: 0,
	forwardX: 0,
	forwardY: 0,
	forwardZ: 1,
};
const _boatsPlayerScratch: Vec3 = { x: 0, y: 0, z: 0 };

const MOB_TYPE_NAMES: Record<number, string> = {
	[MobTypeId.Chicken]: "Chicken",
	[MobTypeId.Sheep]: "Sheep",
};

const _updPct = { p50: 0, p99: 0, max: 0 };
const _stageCounts = new Int32Array(8);
const _latency = { p50: 0, p90: 0, p99: 0, max: 0 };

export class PlayerLoopController {
	#loadLastCx = 0;
	#loadLastCy = 0;
	#loadLastCz = 0;
	#offSpawnPrepared: (() => void) | null = null;

	#lastMeshChunkVersion = -1;
	#prevCameraYaw = 0;
	#prevCameraPitch = 0;
	#rebuildActiveMeshes = false;
	static readonly CAMERA_STILL_EPSILON = 0.0001;

	#lastPickMovementVersion = -1;
	#lastPickCameraVersion = -1;
	#pickCachedHit: BlockRaycastHit | null = null;
	#pickStillFrames = 0;
	static readonly PICK_STILL_REFRESH_FRAMES = 6;
	static readonly PICK_MOVE_EPSILON = 0.001;

	#lastFramePlayerX = NaN;
	#lastFramePlayerY = NaN;
	#lastFramePlayerZ = NaN;
	#lastFrameYaw = NaN;
	#lastFramePitch = NaN;
	#lastFrameChunkX = NaN;
	#lastFrameChunkY = NaN;
	#lastFrameChunkZ = NaN;
	#movementVersion = 0;
	#cameraVersion = 0;
	#chunkVersion = 0;

	#disposed = false;

	#lastCaveState = false;

	#uiOpen = false;
	#paused = false;
	#unsubscribeUiFocus: (() => void) | null = null;

	#occlusionCuller = new OcclusionCuller();
	#lastOcclusionStats = { total: 0, occluded: 0, timeMs: 0 };

	#lastDebugHudUpdateMs = 0;
	#mainThreadMs = 0;
	static readonly DEBUG_HUD_INTERVAL_MS = 1250;
	static readonly DEBUG_HUD_SPIKE_INTERVAL_MS = 250;

	#lastProfilerReportMs = 0;
	#cachedReport: ReturnType<typeof frameProfiler.report> | null = null;

	static readonly SPIKE_FRAME_MS = 100;

	static readonly SLOW_FRAME_SAMPLE_MS = 24;

	#previousOnChunkLoaded: typeof Chunk.onChunkLoaded | null = null;

	#chunkHookInstalled = false;

	#blockTickScheduler = BlockTickScheduler.getInstance();
	#randomTickEngine = new RandomTickEngine((x, y, z, blockId) => {
		tickFireOnRandomTick(x, y, z, blockId, readFireSpreadBlock, setBlock);
	});

	static readonly BLOCK_TICK_MS = 50;

	#blockTickAccumulatorMs = 0;

	static readonly MAX_BLOCK_TICKS_PER_FRAME = 5;

	#sprintEmitter = makeSprintEmitterState();

	#strideDistance = 0;

	private readonly scene: SceneContext;

	constructor(
		scene: SceneContext,
		private readonly playerVehicle: {
			isSprinting: boolean;
			isClimbing: boolean;
			isFlying: boolean;
			isMounted: boolean;
			isGrounded: boolean;
			onAudibleStep: (() => void) | null;
			velocity: Vec3;
			inputDirection: Vec3;
			update(deltaMs: number): void;
			updateCameraAndVisuals(deltaMs?: number): void;
		},
		private readonly playerStats: PlayerStats,
		private readonly playerHud: PlayerHud,
		private readonly playerCamera: PlayerCamera,
		private readonly getKeyboardControls: () => IControls<unknown>,
		private readonly getPlayerPosition: () => Vec3,
		private readonly onDeath: () => void = () => {},
	) {
		this.scene = scene;

		this.#uiOpen = isUiOpen();
		this.#paused = getIsPaused();
		this.#unsubscribeUiFocus = onUiFocusChanged((uiOpen, paused) => {
			this.#uiOpen = uiOpen;
			this.#paused = paused;
		});
	}

	public bind(): void {
		void ensureDefaultInstance();
		this.#blockTickScheduler.setProcessCallback(processWaterUpdate);

		this.#offSpawnPrepared = onSpawnPrepared(() => this.#installStreaming());

		this.#previousOnChunkLoaded = Chunk.onChunkLoaded;
		this.#chunkHookInstalled = true;
		Chunk.onChunkLoaded = (chunk: Chunk) => {
			this.#previousOnChunkLoaded?.(chunk);
			this.#occlusionCuller.incrementalAdd(chunk);
			if (!ChunkWorkerPool.getInstance().isRemoteGenerationEnabled()) {
				scheduleChunkWaterUpdates(chunk);
			}
		};

		this.playerVehicle.onAudibleStep = () => {
			this.#strideDistance = 0;
		};

		window.addEventListener("keydown", this.#profilerKeyDown);
	}

	#profilerKeyDown = (e: KeyboardEvent): void => {
		const key = e.key.toLowerCase();
		if (key === "f5") {
			e.preventDefault();
			if (!frameProfiler.isEnabled()) frameProfiler.setEnabled(true);
			frameProfiler.logReport();
			PlayerHud.updateDebugInfo(
				"Profiler",
				frameProfiler.summaryLine(),
				"profiler",
			);
			console.info(
				`[Profiler] gpuLag peak in window: ${this.#gpuLagPeakMs.toFixed(1)}ms`,
			);
			resetPackedUploadStats();
			this.#gpuLagPeakMs = 0;
		} else if (key === "f6") {
			e.preventDefault();
			const next = !FarTileManager.isFarTilesVisible();
			FarTileManager.setFarTilesVisible(next);
			console.info(`[Profiler] far tiles visible: ${next} ...`);
		} else if (key === "f7") {
			e.preventDefault();
			const next = setChunkMeshesVisible(!areChunkMeshesVisible());
			console.info(
				`[Profiler] packed chunk meshes visible: ${next} ` +
					"(uploads and dirty state untouched; re-enabling restores everything)",
			);
		} else if (key === "f9") {
			e.preventDefault();
			const engine = Map1.engine;
			const scene = Map1.mainScene;
			if (!engine || !scene) {
				console.warn("[Profiler] F9: engine/scene not ready");
				return;
			}
			const level = cycleGpuProbe(engine, scene);
			console.info(`[Profiler] GPU probe level: ${level}`);
		} else if (key === "f10") {
			e.preventDefault();
			if (isBisectRunning()) {
				console.info("[Profiler] GPU bisect already running — ignoring");
				return;
			}
			const engine = Map1.engine;
			const scene = Map1.mainScene;
			if (!engine || !scene) {
				console.warn("[Profiler] F10: engine/scene not ready");
				return;
			}
			console.info(
				"[Profiler] GPU bisect starting — stand still with streaming " +
					"settled until it reports (~10s)",
			);
			void runBucketBisect(engine, scene, {
				isFarVisible: () => FarTileManager.isFarTilesVisible(),
				setFarVisible: (visible: boolean) => {
					FarTileManager.setFarTilesVisible(visible);
				},
				isChunksVisible: () => areChunkMeshesVisible(),
				setChunksVisible: (visible: boolean) => {
					setChunkMeshesVisible(visible);
				},
			});
		}
	};

	#gpuLagFrameCounter = 0;
	#pendingGpuLagMs = 0;
	#gpuLagPeakMs = 0;

	public tick(deltaMs: number): void {
		const frameStart = performance.now();

		if (this.#paused) {
			this.#commitFrame(deltaMs, frameStart);
			return;
		}

		const dtSec = deltaMs * 0.001;

		this.#blockTickAccumulatorMs += deltaMs;

		const maxAccumulatedMs =
			PlayerLoopController.MAX_BLOCK_TICKS_PER_FRAME *
			PlayerLoopController.BLOCK_TICK_MS;

		if (this.#blockTickAccumulatorMs > maxAccumulatedMs) {
			this.#blockTickAccumulatorMs = maxAccumulatedMs;
		}

		const blockTicks = Math.floor(
			this.#blockTickAccumulatorMs / PlayerLoopController.BLOCK_TICK_MS,
		);

		this.#blockTickAccumulatorMs -=
			blockTicks * PlayerLoopController.BLOCK_TICK_MS;

		frameProfiler.begin("blockTicks");
		Chunk.beginBlockEditBatch();
		try {
			const remoteGeneration =
				ChunkWorkerPool.getInstance().isRemoteGenerationEnabled();
			if (!remoteGeneration) {
				const randomTickPosition = this.getPlayerPosition();
				const randomTickChunkX = Math.floor(randomTickPosition.x / Chunk.SIZE);
				const randomTickChunkY = Math.floor(randomTickPosition.y / Chunk.SIZE);
				const randomTickChunkZ = Math.floor(randomTickPosition.z / Chunk.SIZE);
				for (let i = 0; i < blockTicks; i++) {
					this.#blockTickScheduler.processFrame();
					this.#randomTickEngine.tick(
						Chunk.loadedChunks,
						randomTickChunkX,
						randomTickChunkY,
						randomTickChunkZ,
						2,
					);
				}
				tickStationRuntime(dtSec, this.getPlayerPosition());
			}
			tickMachineRuntime(dtSec, this.getPlayerPosition(), {
				skipWorldEdits: remoteGeneration,
			});
		} finally {
			Chunk.endBlockEditBatch();
		}
		frameProfiler.end("blockTicks");

		this.playerHud.updateStationUI();

		const vehicle = this.playerVehicle;
		const stats = this.playerStats;

		if (
			vehicle.isSprinting &&
			(vehicle.inputDirection.x !== 0 || vehicle.inputDirection.z !== 0) &&
			!stats.consumeStamina(4 * dtSec) &&
			stats.gamemode !== Gamemodes.Creative
		) {
			vehicle.isSprinting = false;
		}

		frameProfiler.begin("physics");
		vehicle.update(deltaMs);
		vehicle.updateCameraAndVisuals(deltaMs);
		frameProfiler.end("physics");

		const frame = this.#captureFrameState(deltaMs);

		if (frame.underwater) {
			if (
				!stats.consumeStamina(8 * frame.dtSec) &&
				stats.gamemode !== Gamemodes.Creative
			) {
				stats.takeDamage(10 * frame.dtSec);
			}
		}

		if (stats.gamemode !== Gamemodes.Creative) {
			const liquidDps = this.#liquidContactDamagePerSecond(frame);
			if (liquidDps > 0) {
				stats.takeDamage(liquidDps * frame.dtSec);
			}
		}

		stats.update(
			frame.dtSec,
			vehicle.isSprinting,
			frame.underwater
				? 0
				: vehicle.isClimbing
					? stats.climbingStaminaRegenMultiplier
					: 1,
		);

		if (stats.health <= 0) {
			this.onDeath();
		}

		frameProfiler.begin("boats");
		_boatsPlayerScratch.x = frame.playerX;
		_boatsPlayerScratch.y = frame.playerY;
		_boatsPlayerScratch.z = frame.playerZ;
		CustomBoat.tickAllActiveBoats(this.scene, deltaMs, _boatsPlayerScratch);
		frameProfiler.end("boats");

		this.updateSprintParticles(frame.uiOpen, frame);
		this.updateFootsteps(frame.uiOpen, frame);

		frameProfiler.begin("pick");
		const pickHit = frame.uiOpen ? null : this.pickTargetGated(frame);
		frameProfiler.end("pick");

		this.playerHud.crossHair.setTargetHit(pickHit);

		frameProfiler.begin("controls");
		this.updateControls(frame.uiOpen, pickHit);
		updateHeldItemView(this.playerHud.player, frame.dtSec);
		frameProfiler.end("controls");

		if (this.updateCaveState(frame.playerY)) {
			this.#loadLastCx = -99999;
		}

		this.#updateActiveMeshSelection(frame);

		frameProfiler.begin("occlusion");
		this.#occlusionCuller.update(this.#lastOcclusionStats);
		frameProfiler.end("occlusion");

		const isSpike = deltaMs > PlayerLoopController.SPIKE_FRAME_MS;
		const isSlow = deltaMs > PlayerLoopController.SLOW_FRAME_SAMPLE_MS;
		const sampleGpuLag =
			Map1.engine !== null && (isSlow || ++this.#gpuLagFrameCounter % 30 === 0);

		if (sampleGpuLag) {
			const submittedAt = performance.now();
			void onGpuWorkDone(Map1.engine).then(() => {
				const lag = performance.now() - submittedAt;
				this.#pendingGpuLagMs = lag;
				if (lag > this.#gpuLagPeakMs) this.#gpuLagPeakMs = lag;
				publishGpuPressure(lag);
			});
		}

		const frameMs = performance.now() - frameStart;
		this.#mainThreadMs = this.#mainThreadMs * 0.9 + frameMs * 0.1;

		frameProfiler.begin("hud");
		this.updateDebugHud(deltaMs, frame, isSpike);
		frameProfiler.end("hud");

		this.#freezeActiveMeshes();

		this.#commitFrame(deltaMs, frameStart);
	}

	#commitDeltaMs = 0;
	#commitStartMs = 0;

	#commitFrame(deltaMs: number, frameStart: number): void {
		this.#commitDeltaMs = deltaMs;
		this.#commitStartMs = frameStart;
		queueMicrotask(this.#flushFrame);
	}

	// Bound once so committing a frame does not allocate a closure.
	#flushFrame = (): void => {
		if (this.#disposed) {
			return;
		}

		if (this.#pendingGpuLagMs > 0) {
			frameProfiler.noteSectionValue("gpuLag", this.#pendingGpuLagMs);
			this.#pendingGpuLagMs = 0;
		}

		frameProfiler.endFrame(
			this.#commitDeltaMs,
			performance.now() - this.#commitStartMs,
		);
	};

	public dispose(): void {
		this.#disposed = true;
		window.removeEventListener("keydown", this.#profilerKeyDown);
		resetGpuPressure();
		this.#unsubscribeUiFocus?.();
		this.#unsubscribeUiFocus = null;
		if (this.#offSpawnPrepared) {
			this.#offSpawnPrepared();
			this.#offSpawnPrepared = null;
		}
		// A null previous hook must be restored too, or the static keeps this
		// controller (and everything it references) alive.
		if (this.#chunkHookInstalled) {
			this.#chunkHookInstalled = false;
			Chunk.onChunkLoaded = this.#previousOnChunkLoaded!;
			this.#previousOnChunkLoaded = null;
		}
	}

	#captureFrameState(deltaMs: number): PlayerFrameState {
		const state = _playerFrameState;
		const playerPos = this.getPlayerPosition();
		const velocity = this.playerVehicle.velocity;

		this.playerCamera.writeFrameState(_captureCameraScratch);

		const playerX = playerPos.x;
		const playerY = playerPos.y;
		const playerZ = playerPos.z;
		const cameraYaw = _captureCameraScratch.yaw;
		const cameraPitch = _captureCameraScratch.pitch;

		setChunkPriorityContext(
			playerX / Chunk.SIZE,
			playerY / Chunk.SIZE,
			playerZ / Chunk.SIZE,
			_captureCameraScratch.forwardX,
			_captureCameraScratch.forwardY,
			_captureCameraScratch.forwardZ,
		);

		state.deltaMs = deltaMs;
		state.dtSec = deltaMs * 0.001;

		state.playerX = playerX;
		state.playerY = playerY;
		state.playerZ = playerZ;

		state.cameraX = _captureCameraScratch.x;
		state.cameraY = _captureCameraScratch.y;
		state.cameraZ = _captureCameraScratch.z;
		state.cameraYaw = cameraYaw;
		state.cameraPitch = cameraPitch;
		state.forwardX = _captureCameraScratch.forwardX;
		state.forwardY = _captureCameraScratch.forwardY;
		state.forwardZ = _captureCameraScratch.forwardZ;

		state.chunkX = worldToChunkCoord(playerX);
		state.chunkY = worldToChunkCoord(playerY);
		state.chunkZ = worldToChunkCoord(playerZ);

		state.velocityX = velocity.x;
		state.velocityY = velocity.y;
		state.velocityZ = velocity.z;
		state.horizontalSpeedSq = velocity.x * velocity.x + velocity.z * velocity.z;

		state.uiOpen = this.#uiOpen;
		state.underwater = isEyeUnderwater(
			state.cameraX,
			state.cameraY,
			state.cameraZ,
		);

		const epsilon = PlayerLoopController.PICK_MOVE_EPSILON;
		if (
			Math.abs(playerX - this.#lastFramePlayerX) >= epsilon ||
			Math.abs(playerY - this.#lastFramePlayerY) >= epsilon ||
			Math.abs(playerZ - this.#lastFramePlayerZ) >= epsilon
		) {
			this.#movementVersion++;
		}
		if (
			Math.abs(cameraYaw - this.#lastFrameYaw) >= epsilon ||
			Math.abs(cameraPitch - this.#lastFramePitch) >= epsilon
		) {
			this.#cameraVersion++;
		}
		if (
			state.chunkX !== this.#lastFrameChunkX ||
			state.chunkY !== this.#lastFrameChunkY ||
			state.chunkZ !== this.#lastFrameChunkZ
		) {
			this.#chunkVersion++;
		}
		this.#lastFramePlayerX = playerX;
		this.#lastFramePlayerY = playerY;
		this.#lastFramePlayerZ = playerZ;
		this.#lastFrameYaw = cameraYaw;
		this.#lastFramePitch = cameraPitch;
		this.#lastFrameChunkX = state.chunkX;
		this.#lastFrameChunkY = state.chunkY;
		this.#lastFrameChunkZ = state.chunkZ;

		state.movementVersion = this.#movementVersion;
		state.cameraVersion = this.#cameraVersion;
		state.chunkVersion = this.#chunkVersion;

		return state;
	}

	pickTargetGated(frame: PlayerFrameState): BlockRaycastHit | null {
		const still =
			frame.movementVersion === this.#lastPickMovementVersion &&
			frame.cameraVersion === this.#lastPickCameraVersion;

		if (
			still &&
			this.#pickStillFrames < PlayerLoopController.PICK_STILL_REFRESH_FRAMES
		) {
			this.#pickStillFrames++;
			return this.#pickCachedHit;
		}

		this.#lastPickMovementVersion = frame.movementVersion;
		this.#lastPickCameraVersion = frame.cameraVersion;
		this.#pickStillFrames = 0;
		this.#pickCachedHit = pickTarget(this.playerHud.player);

		return this.#pickCachedHit;
	}

	updateControls(uiOpen: boolean, hit?: BlockRaycastHit | null): void {
		const controls = this.getKeyboardControls();
		const type = controls.controlType;

		if (uiOpen) {
			const c = controls as unknown as {
				stopBlockBreaking?: () => void;
				cancelDraw?: () => void;
			};
			c.stopBlockBreaking?.();
			c.cancelDraw?.();
			this.playerHud.player.setUseHeld(false);
			return;
		}

		this.playerHud.player.updateUseHeld();

		if (type !== "walking" && type !== "customBoat" && type !== "paddleBoat") {
			return;
		}

		(
			controls as unknown as { update(hit?: BlockRaycastHit | null): void }
		).update(hit);
	}

	updateSprintParticles(uiOpen: boolean, frame: PlayerFrameState): void {
		const vehicle = this.playerVehicle;

		if (uiOpen || !vehicle.isSprinting || vehicle.isFlying) {
			return;
		}

		if (frame.horizontalSpeedSq < 4) {
			return;
		}

		playSprint(
			this.#sprintEmitter,
			frame.playerX,
			frame.playerY - 0.85,
			frame.playerZ,
			frame.velocityX,
			frame.velocityZ,
		);
	}

	updateFootsteps(uiOpen: boolean, frame: PlayerFrameState): void {
		const vehicle = this.playerVehicle;

		if (
			uiOpen ||
			vehicle.isMounted ||
			vehicle.isFlying ||
			vehicle.isClimbing ||
			!vehicle.isGrounded
		) {
			this.#strideDistance = 0;
			return;
		}

		const speedSq = frame.horizontalSpeedSq;

		if (speedSq < 1.2 * 1.2 || frame.dtSec <= 0) {
			this.#strideDistance = 0;
			return;
		}

		const horizontalSpeed = Math.sqrt(speedSq);

		this.#strideDistance += horizontalSpeed * frame.dtSec;

		const stride = vehicle.isSprinting ? 2.6 : 2.0;
		if (this.#strideDistance < stride) {
			return;
		}
		this.#strideDistance = stride;

		const intensity = Math.min(1, Math.max(0.4, horizontalSpeed / 6));

		const blockX = Math.floor(frame.playerX);
		const blockZ = Math.floor(frame.playerZ);
		const feetBlockY = Math.floor(frame.playerY - 0.85);

		for (let d = 0; d <= 2; d++) {
			const blockId = getBlockByWorldCoords(blockX, feetBlockY - d, blockZ);

			if (isLiquidBlockId(blockId)) {
				if (playFootstep(blockId, intensity)) this.#strideDistance = 0;
				return;
			}

			if (isCollidableBlock(blockId)) {
				if (playFootstep(blockId, intensity)) this.#strideDistance = 0;
				return;
			}
		}

		this.#strideDistance = 0;
	}

	#liquidContactDamagePerSecond(frame: PlayerFrameState): number {
		const x = Math.floor(frame.playerX);
		const z = Math.floor(frame.playerZ);
		const baseY = Math.floor(frame.playerY);
		let dps = 0;

		for (let dy = -1; dy <= 1; dy++) {
			const definition = getLiquidDefinitionBySourceId(
				getBlockByWorldCoords(x, baseY + dy, z),
			);

			if (definition !== null && definition.damagePerSecond > dps) {
				dps = definition.damagePerSecond;
			}
		}

		return dps;
	}

	updateCaveState(playerY: number): boolean {
		const inCave = playerY <= -16;

		if (inCave === this.#lastCaveState) {
			return false;
		}

		this.#lastCaveState = inCave;
		setInCave(inCave);
		return true;
	}

	updateChunksAroundPlayer(
		cx: number,
		cy: number,
		cz: number,
		playerPos: { x: number; z: number },
	): void {
		if (
			cx === this.#loadLastCx &&
			cy === this.#loadLastCy &&
			cz === this.#loadLastCz
		) {
			return;
		}

		const prevCx = this.#loadLastCx;
		const prevCy = this.#loadLastCy;
		const prevCz = this.#loadLastCz;

		this.#loadLastCx = cx;
		this.#loadLastCy = cy;
		this.#loadLastCz = cz;

		try {
			updateChunksAround(
				cx,
				cy,
				cz,
				undefined,
				undefined,
				prevCx,
				prevCy,
				prevCz,
				playerPos.x,
				playerPos.z,
			);
		} catch (error) {
			console.error("updateChunksAround failed:", error);
		}
	}

	#installStreaming(): void {
		const pos = this.getPlayerPosition();
		this.#loadLastCx = worldToChunkCoord(pos.x);
		this.#loadLastCy = worldToChunkCoord(pos.y);
		this.#loadLastCz = worldToChunkCoord(pos.z);
		onBeforeRender(this.scene, () => {
			if (this.#disposed) {
				return;
			}
			this.streamTick();
		});
	}

	streamTick(): void {
		if (this.#disposed) {
			return;
		}
		frameProfiler.begin("streaming");
		const pos = this.getPlayerPosition();
		updateDistantTerrain(pos.x, pos.z);
		const cx = worldToChunkCoord(pos.x);
		const cy = worldToChunkCoord(pos.y);
		const cz = worldToChunkCoord(pos.z);
		this.updateChunksAroundPlayer(cx, cy, cz, pos);
		// try/catch cannot see a rejected promise, so attach a handler.
		processFrameBudgetedStreamingWork(cx, cy, cz).catch(this.#onStreamingError);
		frameProfiler.end("streaming");
	}

	#onStreamingError = (err: unknown): void => {
		console.error("[T0-ERR] processFrameBudgetedStreamingWork threw:", err);
	};

	#frozenOnce = false;
	#cameraStillFrames = 0;
	static readonly FREEZE_DELAY_FRAMES = 4;

	#updateActiveMeshSelection(frame: PlayerFrameState): void {
		const chunkChanged = frame.chunkVersion !== this.#lastMeshChunkVersion;
		const cameraMoved =
			Math.abs(frame.cameraYaw - this.#prevCameraYaw) >
				PlayerLoopController.CAMERA_STILL_EPSILON ||
			Math.abs(frame.cameraPitch - this.#prevCameraPitch) >
				PlayerLoopController.CAMERA_STILL_EPSILON;

		if (chunkChanged) {
			this.#lastMeshChunkVersion = frame.chunkVersion;
		}

		if (cameraMoved) {
			this.#prevCameraYaw = frame.cameraYaw;
			this.#prevCameraPitch = frame.cameraPitch;
		}

		if (chunkChanged || cameraMoved) {
			this.#cameraStillFrames = 0;
			this.#rebuildActiveMeshes = false;
			this.#frozenOnce = false;
			return;
		}

		this.#cameraStillFrames++;

		if (
			this.#cameraStillFrames === PlayerLoopController.FREEZE_DELAY_FRAMES &&
			!this.#frozenOnce
		) {
			this.#rebuildActiveMeshes = true;
		}
	}

	#freezeActiveMeshes(): void {
		if (!this.#rebuildActiveMeshes || this.#frozenOnce) {
			return;
		}

		this.#frozenOnce = true;
		this.#rebuildActiveMeshes = false;
	}

	updateDebugHud(
		deltaMs: number,
		frame: PlayerFrameState,
		spike = false,
	): void {
		this.playerHud.updateStats();

		if (!PlayerHud.debugPanelVisible) {
			return;
		}

		const now = performance.now();
		// Spikes refresh sooner, but not on every slow frame: the full HUD
		// rebuild is costly enough to prolong a run of spikes.
		const minInterval = spike
			? PlayerLoopController.DEBUG_HUD_SPIKE_INTERVAL_MS
			: PlayerLoopController.DEBUG_HUD_INTERVAL_MS;
		if (now - this.#lastDebugHudUpdateMs < minInterval) {
			return;
		}

		this.#lastDebugHudUpdateMs = now;

		const cameraYaw = frame.cameraYaw;
		const cameraPitch = frame.cameraPitch;
		const floorX = Math.floor(frame.playerX);
		const floorZ = Math.floor(frame.playerZ);

		PlayerHud.updateDebugInfo(
			"FPS",
			deltaMs > 0 ? (1000 / deltaMs).toFixed() : "0",
			"performance",
		);
		PlayerHud.updateDebugInfo("Frame Ms", deltaMs.toFixed(1), "performance");
		PlayerHud.updateDebugInfo(
			"Main Thread Ms",
			this.#mainThreadMs.toFixed(1),
			"performance",
		);

		if (
			now - this.#lastProfilerReportMs >=
			PlayerLoopController.DEBUG_HUD_INTERVAL_MS
		) {
			this.#lastProfilerReportMs = now;
			this.#cachedReport = frameProfiler.report(300);
		}
		const profReport = this.#cachedReport;
		if (profReport !== null) {
			const refresh = frameProfiler.estimatedRefreshMs();
			PlayerHud.updateDebugInfo(
				"Frame CPU p95",
				`${profReport.frameCpu.p95.toFixed(1)}ms avg ${profReport.frameCpu.avg.toFixed(1)} ` +
					`(refresh ${refresh.toFixed(1)}ms)`,
				"performance",
			);
			const busy = Math.max(0, profReport.busy.p95);
			PlayerHud.updateDebugInfo(
				"Thread Busy",
				`${(busy * 100).toFixed(0)}% (avg ${(Math.max(0, profReport.busy.avg) * 100).toFixed(0)}%)`,
				"performance",
			);
			let offFrameTotal = 0;
			for (const s of profReport.offFrame) offFrameTotal += s.avg;
			PlayerHud.updateDebugInfo(
				"Off-Frame Work",
				`${offFrameTotal.toFixed(2)}ms/frame`,
				"performance",
			);
		}
		PlayerHud.updateDebugInfo(
			"GPU Lag Peak",
			`${this.#gpuLagPeakMs.toFixed(1)}ms${spike ? " SPIKE" : ""} ` +
				`throttle:${(getGpuPressureFactor() * 100).toFixed(0)}%`,
			"performance",
		);

		{
			const gpuEngine = Map1.engine;
			if (gpuEngine) {
				const snap = getGpuExecSnapshot(gpuEngine);
				PlayerHud.updateDebugInfo(
					"GPU Exec",
					!snap.supported
						? "unsupported (no timestamp-query)"
						: !snap.enabled
							? "off (F9 to enable)"
							: `${snap.frameMs.toFixed(2)}ms draws:${snap.draws} ` +
								`drain:${getGpuPressureMs().toFixed(1)}ms` +
								(isLiveSortEnabled() ? " SORT" : ""),
					"performance",
				);
				if (snap.supported && snap.enabled) {
					PlayerHud.updateDebugInfo(
						"GPU Tasks",
						snap.taskStatus === "available"
							? snap.tasks
									.map((t) => `${t.name}:${t.ms.toFixed(2)}ms`)
									.join(" ") +
									(snap.droppedTasks > 0
										? ` (+${snap.droppedTasks} dropped)`
										: "")
							: snap.taskStatus,
						"performance",
					);
				}
				PlayerHud.updateDebugInfo(
					"GPU Bisect",
					getLastBisectSummary(),
					"performance",
				);
			}
		}

		PlayerHud.updateDebugInfo(
			"Player Pos",
			`${frame.playerX.toFixed(2)}, ${frame.playerY.toFixed(2)}, ${frame.playerZ.toFixed(2)}`,
			"position",
		);
		PlayerHud.updateDebugInfo(
			"Chunk Pos",
			`${frame.chunkX}, ${frame.chunkY}, ${frame.chunkZ}`,
			"position",
		);
		PlayerHud.updateDebugInfo(
			"Camera Pos",
			`${frame.cameraX.toFixed(2)}, ${frame.cameraY.toFixed(2)}, ${frame.cameraZ.toFixed(2)}`,
			"position",
		);
		PlayerHud.updateDebugInfo(
			"Camera Angle",
			`Yaw: ${cameraYaw.toFixed(2)}, Pitch: ${cameraPitch.toFixed(2)}`,
			"position",
		);
		PlayerHud.updateDebugInfo(
			"Facing",
			this.#directionFromYaw(cameraYaw),
			"position",
		);

		PlayerHud.updateDebugInfo("Biome", getBiome(floorX, floorZ).name, "biome");

		const terrainNoise = getTerrainNoiseDebug(floorX, floorZ);

		PlayerHud.updateDebugInfo(
			"Continent",
			terrainNoise.continent.toFixed(3),
			"biome",
		);
		PlayerHud.updateDebugInfo(
			"Temperature",
			terrainNoise.temperature.toFixed(3),
			"biome",
		);
		PlayerHud.updateDebugInfo(
			"Humidity",
			terrainNoise.humidity.toFixed(3),
			"biome",
		);
		PlayerHud.updateDebugInfo(
			"Erosion",
			terrainNoise.erosion.toFixed(3),
			"biome",
		);
		PlayerHud.updateDebugInfo("P&V", terrainNoise.pv.toFixed(3), "biome");
		PlayerHud.updateDebugInfo(
			"River Noise",
			terrainNoise.river.toFixed(3),
			"biome",
		);
		PlayerHud.updateDebugInfo(
			"Height",
			getFinalTerrainHeight(floorX, floorZ),
			"biome",
		);

		PlayerHud.updateDebugInfo(
			"Rain",
			`${(Map1.rainIntensity * 100).toFixed(0)}%`,
			"weather",
		);

		PlayerHud.updateDebugInfo(
			"Loaded Chunks",
			Chunk.loadedChunks.size,
			"chunks",
		);

		const occ = this.#lastOcclusionStats;
		PlayerHud.updateDebugInfo(
			"Occlusion",
			`${occ.occluded}/${occ.total} culled (${occ.timeMs.toFixed(1)}ms)`,
			"chunks",
		);

		const loadStats = getDebugStats();
		const workerStats = ChunkWorkerPool.getInstance().getDebugStats();

		PlayerHud.updateDebugInfo(
			"Chunk Queues",
			`L:${loadStats.loadQueueLength} U:${loadStats.unloadQueueLength} B:${loadStats.loadBatchLimit}/${loadStats.unloadBatchLimit}`,
			"chunks",
		);
		PlayerHud.updateDebugInfo(
			"Chunk Loop",
			`${loadStats.lastProcessMs.toFixed(2)}ms (budget ${loadStats.frameBudgetMs.toFixed(1)}ms)`,
			"chunks",
		);
		PlayerHud.updateDebugInfo(
			"Chunk I/O",
			`load:${loadStats.lastLoadedFromStorage} gen:${loadStats.lastGenerated} hyd:${loadStats.lastHydrated} unload:${loadStats.lastUnloaded} save:${loadStats.lastSaved}`,
			"chunks",
		);
		PlayerHud.updateDebugInfo(
			"Orphan Rescue",
			`${loadStats.lastOrphanRescued} (total ${loadStats.totalOrphanRescued})`,
			"chunks",
		);
		PlayerHud.updateDebugInfo(
			"Orphan Candidates",
			`${loadStats.orphanCandidates} (inspected ${loadStats.totalOrphanCandidatesInspected})`,
			"chunks",
		);
		if (loadStats.hydrationRecycledDrops > 0) {
			PlayerHud.updateDebugInfo(
				"Hydration Recycled",
				`${loadStats.hydrationRecycledDrops} [press P]`,
				"chunks",
			);
		}
		const ioTimeouts = getChunkIoTimeoutCount();
		PlayerHud.updateDebugInfo(
			"Chunk IO Timeout",
			ioTimeouts > 0 ? `${ioTimeouts} [press P]` : "0",
			"chunks",
		);
		PlayerHud.updateDebugInfo(
			"Worker Queues",
			`T:${workerStats.terrainQueueLength} R:${workerStats.remeshQueueLength} P:${workerStats.lodPrecomputeQueueLength} D:${workerStats.distantTerrainQueueLength} DL:${workerStats.deferredLightingQueueLength} busy:${workerStats.busyWorkers}/${workerStats.workerCount} idle:${workerStats.idleWorkers}`,
			"workers",
		);
		PlayerHud.updateDebugInfo(
			"Worker Idle %",
			workerStats.workerCount > 0
				? ((workerStats.idleWorkers / workerStats.workerCount) * 100).toFixed(0)
				: "0",
			"workers",
		);
		PlayerHud.updateDebugInfo(
			"Deferred Light",
			`seed:${workerStats.deferredLightingSeedStateCount} pump:${workerStats.deferredLightingPumpScheduled ? "on" : "off"} enq:${workerStats.deferredLightingEnqueuedTotal} repl:${workerStats.deferredLightingSeedReplacedTotal} proc:${workerStats.deferredLightingProcessedLastFrame}/${workerStats.deferredLightingProcessedTotal} drop:${workerStats.deferredLightingDroppedTotal}`,
			"workers",
		);
		PlayerHud.updateDebugInfo(
			"Worker Dispatch",
			`last:${workerStats.lastDispatchCount} total:${workerStats.totalDispatchCount} budget:${workerStats.dispatchBudgetPerTick || "inf"}`,
			"workers",
		);

		const meshStats = getMergedMeshFlushStats();

		const mib = (b: number) => `${(b / 1048576).toFixed(1)}`;

		PlayerHud.updateDebugInfo(
			"Mesh Build",
			`${meshStats.lastMs.toFixed(1)}ms (avg ${meshStats.avgMs.toFixed(1)}ms)` +
				`${meshStats.budgetExhausted ? " [budget]" : ""}`,
			"workers",
		);

		const pipeline = getPipelineStats();
		getChunkLatencyPercentilesInto(_latency);
		const latency = _latency;
		_updPct.p50 = 0;
		_updPct.p99 = 0;
		_updPct.max = 0;
		getUpdateChunksPercentiles(_updPct);
		getChunkStageCountsInto(_stageCounts);
		const stageCounts = _stageCounts;
		const kindMs = FRAME_WORK_BUDGET.readKindElapsed();
		PlayerHud.updateDebugInfo(
			"Frame Budget",
			`left:${FRAME_WORK_BUDGET.remainingMs().toFixed(2)}ms ` +
				`str:${kindMs[FrameWorkKind.Streaming].toFixed(2)} ` +
				`sto:${kindMs[FrameWorkKind.Storage].toFixed(2)} ` +
				`dec:${kindMs[FrameWorkKind.Decompression].toFixed(2)} ` +
				`mes:${kindMs[FrameWorkKind.Meshing].toFixed(2)} ` +
				`lit:${kindMs[FrameWorkKind.Lighting].toFixed(2)}`,
			"workers",
		);

		PlayerHud.updateDebugInfo(
			"Chunk Pipeline",
			`req:${pipeline.chunksRequested} rcv:${stageCounts[ChunkPipelineStage.Received]} ` +
				`val:${stageCounts[ChunkPipelineStage.Validated]} ` +
				`mesh:${stageCounts[ChunkPipelineStage.Meshing]} ` +
				`gpu:${stageCounts[ChunkPipelineStage.Renderable]} ` +
				`store:${stageCounts[ChunkPipelineStage.Persisted]} ` +
				`live:${getChunkInFlight()} ` +
				`drop:${pipeline.chunksAbandoned}` +
				` upd p50:${_updPct.p50.toFixed(2)} p99:${_updPct.p99.toFixed(2)} max:${_updPct.max.toFixed(2)}`,
			"workers",
		);
		PlayerHud.updateDebugInfo(
			"Chunk Latency",
			`p50:${latency.p50.toFixed(0)} p90:${latency.p90.toFixed(0)} ` +
				`p99:${latency.p99.toFixed(0)} max:${latency.max.toFixed(0)}ms ` +
				`inflate:${pipeline.inflateMs.toFixed(0)}ms/` +
				`${mib(pipeline.inflateBytes)}M ` +
				`pace:${pipeline.inflatePaced}/${pipeline.meshBuildDeferred}d`,
			"workers",
		);

		const slotStats = getMergedSlotStats();
		const uploadStats = getPackedUploadStats();
		PlayerHud.updateDebugInfo(
			"GPU Uploads",
			`face:${mib(uploadStats.faceBytes)}M/${uploadStats.faceCalls}c ` +
				`rng:${uploadStats.faceRangeCalls} peak:${mib(uploadStats.peakFaceUploadBytes)}M ` +
				`inst:${mib(uploadStats.instanceBytes)}M/${uploadStats.instanceCalls}c ` +
				`dirty:${slotStats.dirtyFaces}f full:${slotStats.fullExtentUploads} ` +
				`grow:${uploadStats.arenaGrows}` +
				`/${uploadStats.arenaCompactions}`,
			"workers",
		);

		const mem = getPackedMeshMemoryStats();
		const layers = getMergedLayerMemoryStats();
		PlayerHud.updateDebugInfo(
			"Mesh Memory",
			`inst:${mib(mem.instanceBytes)} arenas:${mib(mem.arenaBytes)} ` +
				`(${mem.arenaUsedFaces}/${mem.arenaCapacityFaces}f) ` +
				`off:${mib(mem.offsetBytes)} grp:${layers.groups}/${mib(layers.layerBytes)}MiB`,
			"workers",
		);

		const engine = Map1.engine;
		if (engine !== null) {
			const canvas = engine.canvas;
			PlayerHud.updateDebugInfo(
				"Render Surface",
				`${canvas.width}x${canvas.height} = ${mib(
					canvas.width * canvas.height * 4,
				)}Mpx px ` +
					`dpr:${(typeof window === "undefined" ? 1 : window.devicePixelRatio).toFixed(2)} ` +
					`scale:${SETTING_PARAMS.RENDER_SCALE} ` +
					`msaa:${SETTING_PARAMS.ENABLE_MSAA ? "4x" : "off"}`,
				"performance",
			);
		}

		const flushStats = getMergedMeshFlushStats();
		PlayerHud.updateDebugInfo(
			"GPU Upload Flush",
			`${mib(flushStats.lastGpuBytes)}MiB/flush ` +
				`cpu:${flushStats.lastMs.toFixed(2)}ms ` +
				`${flushStats.budgetExhausted ? "capped" : "clear"}`,
			"performance",
		);

		const census = Chunk.getCensus();
		PlayerHud.updateDebugInfo(
			"Chunk Census",
			`total:${census.total} vox:${census.withVoxels} ` +
				`lod<=1:${census.lodLow} lod2-3:${census.lodMid} lod4+:${census.lodHigh} ` +
				`stale:${census.staleLod} ` +
				`(q:${census.staleQueued} latch:${census.staleLatched} ` +
				`dirty:${census.staleDirty} coarse:${census.staleTooCoarse}) ` +
				`meshes:${census.cachedMeshEntries}/${mib(census.cachedMeshBytes)}MiB`,
			"workers",
		);

		const dispatchHistogram = this.#formatTopDispatchWorkers(
			workerStats.workerDispatchCounts,
		);
		const recentWorkers = this.#formatRecentWorkers(
			workerStats.lastDispatchWorkerIndices,
		);

		PlayerHud.updateDebugInfo(
			"Worker Dist",
			`peakBusy:${workerStats.peakBusyWorkers} top:[${dispatchHistogram}] recent:[${recentWorkers}]`,
			"workers",
		);
		PlayerHud.updateDebugInfo(
			"Mesh Drain",
			`${workerStats.lastMeshProcessed} in ${workerStats.lastMeshDrainMs.toFixed(2)}ms`,
			"workers",
		);

		PlayerHud.updateDebugInfo(
			"Mesh Results",
			`applied:${workerStats.meshAppliedTotal} ` +
				`cached:${workerStats.meshCachedForOtherLodTotal} ` +
				`stale:${workerStats.meshStaleDroppedTotal} ` +
				`lost:${workerStats.meshUnknownChunkDroppedTotal} ` +
				`rmsh:${workerStats.totalRemeshDispatches} ` +
				`lod:${workerStats.totalLodPrecomputeDispatches}`,
			"workers",
		);

		PlayerHud.updateDebugInfo(
			"Remesh Drops",
			`disp:${workerStats.remeshDispatched} ` +
				`noload:${workerStats.remeshDropNotLoaded} ` +
				`novox:${workerStats.remeshDropNoVoxels} ` +
				`empty:${workerStats.remeshDropEmpty} ` +
				`latch:${workerStats.remeshDropLatch} ` +
				`notq:${workerStats.remeshDropNotQueued} ` +
				`inflight:${workerStats.remeshDropSameLodInflight}`,
			"workers",
		);

		const farStats = FarTileManager.getDebugStats();
		if (farStats) {
			const kib = (b: number) => `${(b / 1024).toFixed(0)}KiB`;
			const levelSummary = farStats.levels
				.map(
					(l, i) =>
						`L${i}:${l.faces}/${l.capacity}f(${l.straight}+${l.reversed})`,
				)
				.join(" ");
			PlayerHud.updateDebugInfo(
				"Far Tiles",
				`tiles:${farStats.tiles} pend:${farStats.pending} water:${farStats.water.faces}f origins:${farStats.origins.used}/${farStats.origins.capacity}`,
				"far",
			);
			PlayerHud.updateDebugInfo(
				"Far Detail",
				`${levelSummary} up:${kib(farStats.uploadBytes)}/f`,
				"far",
			);
			PlayerHud.updateDebugInfo(
				"Far Inst Up",
				`${kib(farStats.instanceUploadBytes)}/f ` +
					`full:${farStats.instanceUploadFull} rng:${farStats.instanceUploadRanged} ` +
					`calls:${farStats.instanceUploadCalls}`,
				"far",
			);
		}

		PlayerHud.updateDebugInfo(
			"Profiler",
			frameProfiler.summaryLine(),
			"profiler",
		);

		PlayerHud.updateDebugInfo(
			"Health",
			Math.ceil(this.playerStats.health),
			"stats",
		);
		PlayerHud.updateDebugInfo(
			"Hunger",
			Math.ceil(this.playerStats.hunger),
			"stats",
		);
		PlayerHud.updateDebugInfo(
			"Stamina",
			Math.ceil(this.playerStats.stamina),
			"stats",
		);
		PlayerHud.updateDebugInfo(
			"Mana",
			Math.ceil(this.playerStats.mana),
			"stats",
		);

		const localStats = Map1.mobRegistry?.getDebugStats();
		const remoteStats = Map1.remoteMobManager?.getDebugStats();
		if (!localStats && !remoteStats) {
			return;
		}

		if (localStats) {
			const eggCount = localStats.total - localStats.naturalTotal;
			const mobLabel =
				eggCount > 0
					? `${localStats.naturalTotal}/${localStats.cap} (+${eggCount})`
					: `${localStats.naturalTotal}/${localStats.cap}`;

			PlayerHud.updateDebugInfo("Mobs", mobLabel, "mobs");

			let breakdown = "";
			for (let i = 0; i < localStats.perType.length; i++) {
				const t = localStats.perType[i];
				if (i > 0) breakdown += "  ";
				breakdown += `${t.type}:${t.natural}/${t.max}`;
			}

			PlayerHud.updateDebugInfo("Mob Types", breakdown || "-", "mobs");
		}

		if (remoteStats) {
			PlayerHud.updateDebugInfo("Mobs", `${remoteStats.total}`, "mobs");

			let breakdown = "";
			for (let i = 0; i < remoteStats.perType.length; i++) {
				const t = remoteStats.perType[i];
				if (i > 0) breakdown += "  ";
				breakdown += `${MOB_TYPE_NAMES[t.typeId] ?? `type${t.typeId}`}:${t.count}`;
			}

			PlayerHud.updateDebugInfo("Mob Types", breakdown || "-", "mobs");
		}
	}

	#formatTopDispatchWorkers(counts: readonly number[]): string {
		_topDispatchIndices.fill(-1);
		_topDispatchCounts.fill(0);

		for (let index = 0; index < counts.length; index++) {
			const count = counts[index];

			if (count <= 0 || count <= _topDispatchCounts[3]) {
				continue;
			}

			let slot = 3;

			while (slot > 0 && count > _topDispatchCounts[slot - 1]) {
				_topDispatchCounts[slot] = _topDispatchCounts[slot - 1];
				_topDispatchIndices[slot] = _topDispatchIndices[slot - 1];
				slot--;
			}

			_topDispatchCounts[slot] = count;
			_topDispatchIndices[slot] = index;
		}

		let result = "";

		for (let slot = 0; slot < 4; slot++) {
			const workerIndex = _topDispatchIndices[slot];

			if (workerIndex < 0) {
				break;
			}

			if (result.length !== 0) {
				result += " ";
			}

			result += `${workerIndex}:${_topDispatchCounts[slot]}`;
		}

		return result || "-";
	}

	#formatRecentWorkers(indices: readonly number[]): string {
		const length = indices.length;

		if (length === 0) {
			return "-";
		}

		const start = length > 8 ? length - 8 : 0;
		let result = String(indices[start]);

		for (let index = start + 1; index < length; index++) {
			result += `,${indices[index]}`;
		}

		return result;
	}

	static readonly #DIRECTION_NAMES = [
		"West",
		"North-West",
		"North",
		"North-East",
		"East",
		"South-East",
		"South",
		"South-West",
	] as const;

	#directionFromYaw(yaw: number): string {
		const degrees = (yaw * (180 / Math.PI)) % 360;
		const normalizedDeg = degrees + (degrees < 0 ? 360 : 0);
		const index = Math.round(normalizedDeg / 45) & 7;

		return PlayerLoopController.#DIRECTION_NAMES[index];
	}
}

/*
 * Capture hook for chunk-streaming flight benchmarks. Mirrors __b102Profiler
 * in FrameProfiler.ts: no per-frame cost, and only reads the existing debug
 * counters when a capture harness calls it.
 */
if (typeof window !== "undefined") {
	(window as unknown as Record<string, unknown>).__b102ChunkCapture =
		(): Record<string, unknown> => {
			const pool = ChunkWorkerPool.getInstance();
			const report = frameProfiler.report(300);
			const latency = { p50: 0, p90: 0, p99: 0, max: 0 };
			getChunkLatencyPercentilesInto(latency);
			const updateChunks = { p50: 0, p99: 0, max: 0 };
			getUpdateChunksPercentiles(updateChunks);

			return {
				t: performance.now(),
				load: { ...getDebugStats() },
				worker: { ...pool.getDebugStats() },
				remote: pool.getRemotePipelineStats(),
				pipeline: {
					...getPipelineStats(),
					latency,
					updateChunks,
				},
				frame: {
					frames: report.frames,
					p50: report.frame.p50,
					p95: report.frame.p95,
					cpuP95: report.frameCpu.p95,
					streamingP95:
						report.sections.find((s) => s.name === "streaming")?.p95 ?? 0,
					remotePumpP95:
						report.offFrame.find((s) => s.name === "remotePump")?.p95 ?? 0,
				},
			};
		};
}

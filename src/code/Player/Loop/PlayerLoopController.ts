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

// Shared scratch is safe because debug-HUD formatting is synchronous and
// neither helper retains these arrays.
const _topDispatchIndices = new Int32Array(4);
const _topDispatchCounts = new Float64Array(4);

/*
 * Fire-spread reads go through the resolver instead of getBlockByWorldCoords
 * so unloaded terrain can be told apart from real air: the spread search
 * treats "unknown" as a wall (see FireSpreadReader) rather than flooding into
 * a chunk nobody has loaded.
 */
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

/**
 * Authoritative per-frame player snapshot, captured once after vehicle
 * physics and camera synchronization. All downstream systems (underwater,
 * picking, particles, footsteps, HUD, mesh selection) read this instead of
 * re-querying live position/camera objects at slightly different points in
 * the frame.
 */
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

	/** Bumped when the player moved (>= pick epsilon) since last capture. */
	movementVersion: number;
	/** Bumped when yaw/pitch moved (>= pick epsilon) since last capture. */
	cameraVersion: number;
	/** Bumped when the player chunk changed since last capture. */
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

// Scratch targets for the camera/boat reads inside #captureFrameState and
// tick(). Consumed synchronously within the frame; never retained.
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

/** Matches DEBUG_HUD_INTERVAL_MS — see #lastProfilerReportMs. */
const PROFILER_REPORT_INTERVAL_MS = 1250;

const _updPct = { p50: 0, p99: 0, max: 0 };
const _stageCounts = new Int32Array(8);
const _latency = { p50: 0, p90: 0, p99: 0, max: 0 };

export class PlayerLoopController {
	// ---- chunk-loading position tracking ----
	#loadLastCx = 0;
	#loadLastCy = 0;
	#loadLastCz = 0;
	// World streaming runs in its own per-frame hook that is installed only
	// once the spawn is prepared (see #installStreaming) — the hot tick()
	// path never touches spawn state.
	#offSpawnPrepared: (() => void) | null = null;

	// ---- active-mesh selection tracking (chunk via frame version, camera
	// via epsilon compare against the frame snapshot) ----
	#lastMeshChunkVersion = -1;
	#prevCameraYaw = 0;
	#prevCameraPitch = 0;
	#rebuildActiveMeshes = false;
	// Mouse-derived floats can keep the camera "moving" by tiny amounts, so
	// mesh freezing uses an epsilon instead of exact comparison. Yaw is
	// unbounded (never normalized), so a plain absolute delta needs no
	// angle-wrap handling.
	static readonly CAMERA_STILL_EPSILON = 0.0001;

	// ---- pick-target raycast gating (skip the 64-voxel DDA when still) ----
	#lastPickMovementVersion = -1;
	#lastPickCameraVersion = -1;
	#pickCachedHit: BlockRaycastHit | null = null;
	#pickStillFrames = 0;
	static readonly PICK_STILL_REFRESH_FRAMES = 6;
	// Same epsilon the legacy float-compare gating used; the frame snapshot
	// versions are computed with it in #captureFrameState.
	static readonly PICK_MOVE_EPSILON = 0.001;

	// ---- frame-snapshot version tracking (see PlayerFrameState) ----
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

	// ---- lifecycle ----
	// Lite's onBeforeRender returns void (no unsubscribe), and #commitFrame
	// queues a microtask every frame, so disposal is signalled by flag and
	// late callbacks become no-ops instead of touching torn-down state.
	#disposed = false;

	// ---- cave state ----
	#lastCaveState = false;

	// ---- UI focus caches (event-driven, see onUiFocusChanged) ----
	// The per-frame hot path reads these fields instead of re-deriving the
	// aggregate from the open-UI set; transitions update them synchronously.
	#uiOpen = false;
	#paused = false;
	#unsubscribeUiFocus: (() => void) | null = null;

	// ---- occlusion culling ----
	#occlusionCuller = new OcclusionCuller();
	#lastOcclusionStats = { total: 0, occluded: 0, timeMs: 0 };

	// ---- debug HUD throttle ----
	#lastDebugHudUpdateMs = 0;
	#mainThreadMs = 0;
	static readonly DEBUG_HUD_INTERVAL_MS = 1250;

	// Throttle for frameProfiler.report(). Separate from the HUD interval
	// because a spike frame deliberately bypasses that one, and report()
	// sorts several sample windows — too costly to repeat per spiking frame.
	#lastProfilerReportMs = 0;
	#cachedReport: ReturnType<typeof frameProfiler.report> | null = null;

	// A frame longer than this is flagged as a spike in the HUD and forces the
	// GPU-lag probe to sample EVERY frame. ~6x a 16.7 ms frame.
	static readonly SPIKE_FRAME_MS = 100;

	// Below roughly 42 FPS, sample the queue every frame instead of 1-in-30.
	// This is separate from SPIKE_FRAME_MS because the probe also drives
	// streaming back-pressure: at 10 FPS a 1-in-30 probe would only fire every
	// 3 seconds, far too slowly for the controller to react. The promise is
	// cheap (no synchronous wait), so sampling on every slow frame is fine.
	static readonly SLOW_FRAME_SAMPLE_MS = 24;

	// ---- captured static callback for restore-on-dispose ----
	#previousOnChunkLoaded: typeof Chunk.onChunkLoaded | null = null;

	// Cache singleton instead of resolving it multiple times in hot paths.
	#blockTickScheduler = BlockTickScheduler.getInstance();
	#randomTickEngine = new RandomTickEngine((x, y, z, blockId) => {
		tickFireOnRandomTick(x, y, z, blockId, readFireSpreadBlock, setBlock);
	});

	/*
	 * The water scheduler is tick-based, and a tick is 50 ms — the same
	 * cadence the server's room loop runs at (ServerConfig.tickRate = 20).
	 * Advancing the scheduler once per RENDERED frame would make the client
	 * flow water three times faster than the server at 60 FPS, so the ticks
	 * are accumulated here and drained at a fixed rate instead.
	 */
	static readonly BLOCK_TICK_MS = 50;

	// Pending scheduler ticks, in milliseconds, not yet drained.
	#blockTickAccumulatorMs = 0;

	/*
	 * Catch-up cap. A long stall (tab switch, a big hitch) would otherwise
	 * dump a burst of water updates in one frame, so the backlog is dropped
	 * instead: the water sim runs briefly slow, but never in a burst.
	 */
	static readonly MAX_BLOCK_TICKS_PER_FRAME = 5;

	// Per-emitter throttle state so the local player keeps its own sprint-dust
	// cadence independent of remote players.
	#sprintEmitter = makeSprintEmitterState();

	// Stride accumulator for footstep sounds (meters since the last step).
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
			// Units are MILLISECONDS (the motor converts at its boundary);
			// seconds are derived once per frame as frame.dtSec.
			update(deltaMs: number): void;
			updateCameraAndVisuals(deltaMs?: number): void;
		},
		private readonly playerStats: PlayerStats,
		private readonly playerHud: PlayerHud,
		private readonly playerCamera: PlayerCamera,
		private readonly getKeyboardControls: () => IControls<unknown>,
		private readonly getPlayerPosition: () => Vec3,
		/** Called when health reaches 0; the handler restores health. */
		private readonly onDeath: () => void = () => {},
	) {
		this.scene = scene;

		// Seed from the current state, then react to transitions only: the
		// tick gate and the frame snapshot read the cached fields below.
		this.#uiOpen = isUiOpen();
		this.#paused = getIsPaused();
		this.#unsubscribeUiFocus = onUiFocusChanged((uiOpen, paused) => {
			this.#uiOpen = uiOpen;
			this.#paused = paused;
		});
	}

	public bind(): void {
		// Kick off async init of the shared default instance (dynamic import of
		// ChunkLoadingSystem). The scheduler callback won't fire until the first
		// processFrame() on a later frame, by which point init has resolved.
		void ensureDefaultInstance();
		this.#blockTickScheduler.setProcessCallback(processWaterUpdate);

		// Install world streaming only once the spawn is prepared — a one-shot
		// notification instead of any spawn-state check in the per-frame hot
		// path. Before the teleport the player sits at the origin; loading
		// there would leave residual chunks at 0,0.
		this.#offSpawnPrepared = onSpawnPrepared(() => this.#installStreaming());

		this.#previousOnChunkLoaded = Chunk.onChunkLoaded;
		Chunk.onChunkLoaded = (chunk: Chunk) => {
			this.#previousOnChunkLoaded?.(chunk);
			this.#occlusionCuller.incrementalAdd(chunk);
			// In multiplayer the server owns liquid ticks and broadcasts the
			// resulting edits. Do not seed a second client-side simulation.
			if (!ChunkWorkerPool.getInstance().isRemoteGenerationEnabled()) {
				scheduleChunkWaterUpdates(chunk);
			}
		};

		// Step-up sounds share the stride cooldown: any audible step-up
		// restarts the walking cadence so the two never overlap.
		this.playerVehicle.onAudibleStep = () => {
			this.#strideDistance = 0;
		};

		// Profiling keys. These are a GPU-side bisect for the case where frame
		// CPU is small, every queue is empty, and frames are still slow — the
		// only way to attribute that is to remove one class of draw at a time:
		//   F5  dump a frame-section report plus the GPU-upload counters
		//   F6  far-tile visibility (also STOPS far-tile uploads, so it is a
		//       valid A/B for attributing a `writeBuffer` spike)
		//   F7  packed chunk-mesh visibility — the bulk of world draw work.
		//       Leaves uploads and dirty state untouched, so re-enabling
		//       restores the full picture at once.
		//   F9  GPU probe cycle: off → timings → timings+liveSort → off.
		//       Timings are Lite timestamp-queries (whole-frame GPU ms +
		//       per-task ms in the HUD — the number DevTools cannot show).
		//       The live sort orders opaque draws front-to-back within each
		//       renderOrder group to test the overdraw probe's sort-gain
		//       live; watch GPU Exec AND Main Thread Ms (bundle re-record
		//       costs CPU). No-op when the device lacks timestamp-query.
		//   F10 automated GPU bucket bisect: medians for all-on / far-off /
		//       chunks-off / both-off plus an overdraw replay, then restores
		//       visibility. Stand still with streaming settled until it
		//       reports (~10s); results go to console + the GPU Bisect row.
		// F3 (DebugControlHelper) hides the debug panel, which is the
		// DOM/compositing arm of the same bisect.
		window.addEventListener("keydown", this.#profilerKeyDown);
	}

	#profilerKeyDown = (e: KeyboardEvent): void => {
		const key = e.key.toLowerCase();
		if (key === "f5") {
			e.preventDefault();
			// F5 is the explicit "I'm profiling now" gesture; the profiler is
			// off by default, so make sure it records going forward. (The dump
			// itself may be empty on the first press — history starts here.)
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
			// Start a fresh upload-measurement window so the next F5 reports
			// only what happened after this one.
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
			// Diagnostic cycle: off → timings → timings+liveSort → off.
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
	// Worst queue-drain observed in the current F5 measurement window. The
	// 1-in-30 sampling below cannot reliably correlate with a single 400 ms
	// spike, so spikes get sampled every frame and recorded here separately.
	#gpuLagPeakMs = 0;

	public tick(deltaMs: number): void {
		const frameStart = performance.now();

		// Paused: skip the simulation body, but still commit a profiler sample.
		// The streaming and farTiles hooks are not pause-gated, so their
		// section time has to be committed somewhere or it accumulates.
		if (this.#paused) {
			this.#commitFrame(deltaMs, frameStart);
			return;
		}

		const dtSec = deltaMs * 0.001;

		// Batch the whole tick wave: a flood tick can write hundreds of blocks;
		// coalescing turns that into one remesh per touched chunk instead of
		// dozens of intermediate rebuilds.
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
				// Stations tick here rather than on BlockTickScheduler: that ring
				// is built for sparse one-shots (max 63 ticks of delay, a 4096-entry
				// safety ceiling), and a world full of smelting furnaces would blow
				// both budgets while needing continuous work every tick.
				//
				// Singleplayer only. In multiplayer the server owns smelting and
				// broadcasts authoritative station snapshots, so a second
				// client-side simulation would fight it (and overwrite the local
				// station store with state the server never saw).
				tickStationRuntime(dtSec, this.getPlayerPosition());
			}
			// Machines are client-owned in every mode: there is no server-side
			// machine simulation to defer to (unlike stations), so skipping
			// this in multiplayer simply froze every belt. Drills are skipped
			// while the server owns the world blocks.
			tickMachineRuntime(dtSec, this.getPlayerPosition(), {
				skipWorldEdits: remoteGeneration,
			});
		} finally {
			Chunk.endBlockEditBatch();
		}
		frameProfiler.end("blockTicks");

		// Station panel: reach check plus a progress redraw. Separate from the
		// runtime tick because it is UI, and it must run even while a station
		// overlay is open (only the pause menu freezes the world).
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

		// Phase 1 — player physics and camera. Movement input is event-driven
		// (key handlers maintain inputDirection), so updateControls() below
		// only consumes action state and the pick result; it does not produce
		// motion input for this frame and therefore stays after physics.
		frameProfiler.begin("physics");
		vehicle.update(deltaMs);
		vehicle.updateCameraAndVisuals(deltaMs);
		frameProfiler.end("physics");

		// Phase 2 — single authoritative snapshot. Everything below reads
		// `frame` instead of re-querying the live (mutable) position/velocity/
		// camera objects, so no system can observe a half-advanced frame.
		const frame = this.#captureFrameState(deltaMs);

		// Phase 3 — environment consequences of the finalized state. The
		// underwater check now sees this frame's camera position rather than
		// the previous frame's.
		if (frame.underwater) {
			if (
				!stats.consumeStamina(8 * frame.dtSec) &&
				stats.gamemode !== Gamemodes.Creative
			) {
				stats.takeDamage(10 * frame.dtSec);
			}
		}

		// Liquid contact: any body voxel inside lava burns at the registry's
		// damage-per-second (Creative immune, like starvation).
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

		// Any damage source can zero health (mobs, lava, starvation). Death is
		// handled once here; the handler drops the grid, respawns and restores
		// health, so this does not fire again next frame.
		if (stats.health <= 0) {
			this.onDeath();
		}

		// Phase 4 — presentation from the snapshot. Particles and footsteps
		// share the precomputed squared speed (sqrt only when footsteps need
		// it), and both see the post-physics position together with the
		// post-physics velocity instead of mixing old position with new
		// velocity.
		frameProfiler.begin("boats");
		_boatsPlayerScratch.x = frame.playerX;
		_boatsPlayerScratch.y = frame.playerY;
		_boatsPlayerScratch.z = frame.playerZ;
		CustomBoat.tickAllActiveBoats(this.scene, deltaMs, _boatsPlayerScratch);
		frameProfiler.end("boats");

		this.updateSprintParticles(frame.uiOpen, frame);
		this.updateFootsteps(frame.uiOpen, frame);

		// Pick runs on the finalized camera: the gate and the raycaster
		// agree on one view ray. (The raycaster still derives its ray from
		// the Lite camera directly — threading explicit ray inputs through
		// pickTarget would touch all of its call sites; this ordering closes
		// the gate-vs-raycast skew without that ripple.)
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

		// Chunk streaming / distant terrain run in #streamTick (installed when
		// the spawn is prepared, with its own position read — a separate hook
		// phase by design) — see #installStreaming.

		this.#updateActiveMeshSelection(frame);

		frameProfiler.begin("occlusion");
		this.#occlusionCuller.update(this.#lastOcclusionStats);
		frameProfiler.end("occlusion");

		// Best-effort GPU-lag probe: how long the queue takes to drain all
		// work submitted so far. Sampled every 30th frame in steady state —
		// the promise itself is cheap but not free. Once a frame is already
		// over the spike threshold we sample EVERY frame instead, because a
		// 1-in-30 probe is very unlikely to land on the one frame being
		// investigated. The async result is buffered and injected into the
		// frame right before endFrame (noteSectionValue drops samples that
		// land inside an open section).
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
				// Publish as flow control: the streaming pipeline throttles mesh
				// ingestion while the device is this far behind, so results are
				// not applied (and their group rebuilds uploaded) faster than
				// the GPU can retire them.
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

	/*
	 * Commit the frame from a microtask, not inline.
	 *
	 * Lite's `onBeforeRender` UNSHIFTS, so the most recently registered
	 * hook runs FIRST. That makes this callback (registered last, in
	 * TestScene.registerFrameUpdate) run before the `streaming` hook
	 * (PlayerLoopController.#installStreaming) and the `farTiles` hook
	 * (FarTileManager.init). Committing inline therefore recorded those
	 * two sections one frame late AND folded their time into
	 * (unaccounted) — the sections that matter most when diagnosing an
	 * upload spike were the two the profiler mis-attributed.
	 *
	 * `_update()` runs every hook synchronously and a microtask only drains
	 * once that stack empties, so this lands after all of them regardless
	 * of registration order. It also runs after `_record()`/submit, which
	 * is harmless: endFrame only timestamps and commits.
	 *
	 * The elapsed span from `frameStart` to here is therefore the CPU time of
	 * the whole rAF task, not just this controller's share.
	 */
	#commitFrame(deltaMs: number, frameStart: number): void {
		queueMicrotask(() => {
			if (this.#disposed) {
				return;
			}

			if (this.#pendingGpuLagMs > 0) {
				frameProfiler.noteSectionValue("gpuLag", this.#pendingGpuLagMs);
				this.#pendingGpuLagMs = 0;
			}

			frameProfiler.endFrame(deltaMs, performance.now() - frameStart);
		});
	}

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
		if (this.#previousOnChunkLoaded !== null) {
			Chunk.onChunkLoaded = this.#previousOnChunkLoaded;
			this.#previousOnChunkLoaded = null;
		}
	}

	/**
	 * Capture the authoritative per-frame snapshot into the shared
	 * `_playerFrameState` object (no allocation). Must run after
	 * `vehicle.update` + `vehicle.updateCameraAndVisuals`.
	 *
	 * `getPlayerPosition()` and `vehicle.velocity` return live mutable
	 * references — their components are copied to scalars here so later
	 * readers cannot observe a position from before physics alongside a
	 * velocity from after it (or vice versa).
	 */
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

		/*
		 * Publish the camera-derived streaming context.
		 *
		 * Must happen HERE, not at connect time: priority must reflect where the
		 * player is looking THIS frame. Published after the camera state is
		 * captured so no consumer can read a position from before the camera
		 * moved with a forward vector from after it.
		 */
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

		// Version counters use the same 0.001 epsilon the legacy pick gating
		// compared floats with, so still-detection behavior is unchanged.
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
			// Opening any UI cancels an in-progress E-hold vacuum.
			this.playerHud.player.setUseHeld(false);
			return;
		}

		// Holding E vacuums up nearby drops (pickup-only; block interactions
		// stay single-press). Runs for every control scheme, including ones
		// without a per-frame update below.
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

		// Sprint dust needs ~2 m/s; compare squared to skip the sqrt.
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

	/**
	 * Footstep sounds from stride distance. Plays the ground material's
	 * footstep (or a splash when wading) every ~2m walked / ~2.6m sprinted.
	 * Riding, flying, climbing, and UI-open states stay silent.
	 */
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

		// 1.2 m/s threshold, squared; the sqrt runs only when a step can
		// actually accumulate.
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
		// Hold at threshold while the shared cooldown suppresses us so at
		// most one step stays pending — it fires as soon as the gate opens
		// instead of bursting afterwards.
		this.#strideDistance = stride;

		const intensity = Math.min(1, Math.max(0.4, horizontalSpeed / 6));

		// Feet sit ~0.85 below the body origin (cf. sprint dust); scan down
		// for the first solid block so slabs and half-steps resolve.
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

		// No ground found (world edge): drop the pending step.
		this.#strideDistance = 0;
	}

	/**
	 * Highest contact damage-per-second among the liquid voxels the body
	 * overlaps (water and oil are 0; lava is lethal). Mirrors the vehicle's
	 * three-voxel liquid probe so contact and swimming agree.
	 */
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

	/**
	 * Installed exactly once, when the world spawn is prepared (server
	 * SpawnPosition or the singleplayer fallback). Registers its own per-frame
	 * scene hook — onBeforeRender prepends, so it runs first each frame — and
	 * tick() stays free of any spawn-state gating. #loadLast* is pre-absorbed
	 * at the still-current pre-teleport position so the teleport performed by
	 * PlayerLoadingGate later that same frame is what triggers the first real
	 * chunk update, never the origin.
	 */
	#installStreaming(): void {
		const pos = this.getPlayerPosition();
		this.#loadLastCx = worldToChunkCoord(pos.x);
		this.#loadLastCy = worldToChunkCoord(pos.y);
		this.#loadLastCz = worldToChunkCoord(pos.z);
		// NOTE: Lite's onBeforeRender returns void, so this hook cannot be
		// unregistered on dispose. The callback therefore checks #disposed
		// and no-ops instead of reaching into torn-down player state.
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
		try {
			void processFrameBudgetedStreamingWork(cx, cy, cz);
		} catch (err) {
			console.error("[T0-ERR] processFrameBudgetedStreamingWork threw:", err);
		}
		frameProfiler.end("streaming");
	}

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
		if (
			!spike &&
			now - this.#lastDebugHudUpdateMs <
				PlayerLoopController.DEBUG_HUD_INTERVAL_MS
		) {
			return;
		}

		this.#lastDebugHudUpdateMs = now;

		// Reads the post-physics snapshot — the same state the simulation
		// acted on — instead of re-querying live camera/position objects.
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

		// Whole-thread accounting, not just this hook. `Frame CPU` is the CPU
		// time inside the rAF task; `Thread Busy` adds the work done in tasks
		// that run between frames (the worker-pool MessageChannel drain,
		// worker messages, the chunk scheduler's async tail) and divides by the
		// frame delta. Anything over 100% means the main thread cannot keep up
		// with the refresh deadline, which is exactly when Chrome's Frames
		// track starts showing drops — even with every section reading ~0.
		//
		// The report sorts several 300-sample windows, so it carries its own
		// throttle rather than riding the HUD's: `spike` deliberately bypasses
		// the HUD interval, and re-sorting on every spiking frame would inflate
		// the very frames under investigation.
		if (now - this.#lastProfilerReportMs >= PROFILER_REPORT_INTERVAL_MS) {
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
		// PERF DIAGNOSTIC: peak queue-drain time in the current window, plus the
		// live back-pressure factor. A high peak alongside a low main-thread
		// time means the frame is GPU/queue-bound (the `writeBuffer`
		// back-pressure case) rather than CPU-bound in a measured section.
		// `factor` near 0 means mesh ingestion is being throttled hard.
		PlayerHud.updateDebugInfo(
			"GPU Lag Peak",
			`${this.#gpuLagPeakMs.toFixed(1)}ms${spike ? " SPIKE" : ""} ` +
				`throttle:${(getGpuPressureFactor() * 100).toFixed(0)}%`,
			"performance",
		);

		// PERF DIAGNOSTIC: true GPU EXECUTION time from Lite timestamp
		// queries (F9 toggles). Unlike GPU Lag Peak above (queue-drain
		// backlog), this is how long the GPU actually spent executing the
		// frame — the number that decides pixel-bound vs vertex-bound vs
		// upload-bound together with the RENDER_SCALE sweep and F6/F7.
		// `drain` is the live queue-drain EWMA: exec small + drain large
		// means transfer/upload backlog (hitches while streaming), not
		// shader cost.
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
		// Non-zero here means chunks wanted to load but had lost their request
		// and the safety net re-queued them. A climbing total while standing
		// still is the "chunk loading stopped" symptom.
		PlayerHud.updateDebugInfo(
			"Orphan Rescue",
			`${loadStats.lastOrphanRescued} (total ${loadStats.totalOrphanRescued})`,
			"chunks",
		);
		// Orphan candidates waiting to be swept. The sweep only inspects these,
		// so the set's size is the sweep's per-frame cost — it should hover near
		// zero. A count that climbs without dropping means requests are being
		// lost faster than the sweep rescues them.
		PlayerHud.updateDebugInfo(
			"Orphan Candidates",
			`${loadStats.orphanCandidates} (inspected ${loadStats.totalOrphanCandidatesInspected})`,
			"chunks",
		);
		// Non-zero means a Chunk object was disposed and recycled onto other
		// coordinates while its hydration read was in flight, so the write was
		// dropped rather than corrupting a neighbour. Should always be 0.
		if (loadStats.hydrationRecycledDrops > 0) {
			PlayerHud.updateDebugInfo(
				"Hydration Recycled",
				`${loadStats.hydrationRecycledDrops} [press P]`,
				"chunks",
			);
		}
		// IO timeouts mean a storage await never settled and had to be abandoned.
		// Any non-zero value is a bug worth reporting — press P for the full dump.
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

		/*
		 * PERF DIAGNOSTIC: end-to-end chunk pipeline.
		 *
		 * The per-stage upload rows above answer "how much are we uploading";
		 * these answer "why is a chunk not on screen yet". The stage counts are
		 * the useful part: a large gap between Requested/Received and
		 * Meshing/Renderable means the data arrived and is waiting on inflate,
		 * which is the opposite diagnosis from a network problem, and the two
		 * look identical without this.
		 *
		 * `inflatePaced` and `meshBuildDeferred` being non-zero means the
		 * frame-wide budget is throttling work. Inflates are only PACED (run with
		 * more yields between them, never skipped), while a mesh build that is
		 * deferred is genuinely waiting for the next flush. The distinction
		 * matters: paced inflates still complete this frame, deferred builds do
		 * not.
		 */
		const pipeline = getPipelineStats();
		getChunkLatencyPercentilesInto(_latency);
		const latency = _latency;
		_updPct.p50 = 0;
		_updPct.p99 = 0;
		_updPct.max = 0;
		getUpdateChunksPercentiles(_updPct);
		getChunkStageCountsInto(_stageCounts);
		const stageCounts = _stageCounts;
		// Aggregate frame budget. Every chunk-pipeline subsystem draws from this
		// one pool, so a low number here with a long frame means the cost is
		// somewhere else; a zero number with a long frame means the pool is the
		// binding constraint and FRAME_STREAMING_TIME_BUDGET_MS is the knob.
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

		// PERF DIAGNOSTIC: separates call-bound uploads (many small ranges) from
		// byte-bound ones (few huge ranges). `inst` is the thin-instance
		// (winding-record) traffic that Lite drains inside _record() and which
		// therefore shows up only as the native `writeBuffer` in DevTools.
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

		/*
		 * PERF DIAGNOSTIC: the actual GPU surface size, which nothing else
		 * reports. Fragment cost scales with these pixels, and RENDER_SCALE is
		 * a multiplier on devicePixelRatio — so a 2x DPR display at scale 1
		 * is 4x the pixels of a 1x one, and an MSAA 4x surface multiplies the
		 * raster and resolve cost again. When frame CPU is small and frames
		 * are still slow, this row is what decides between "too many pixels"
		 * and "too much geometry".
		 */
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

		/*
		 * PERF DIAGNOSTIC: face bytes the last merged-group flush handed to
		 * `queue.writeBuffer`. The flush has a 2 MiB ceiling on this (restored
		 * after it was dropped in 93e52bc) because a CPU-time budget cannot
		 * bound GPU work — an unbounded flush parks a large staging backlog and
		 * the next frame stalls inside writeBuffer during lite's _record(),
		 * after the onBeforeRender hooks have returned. That is why a
		 * budget-exhausted flush is expected during streaming and is not a bug.
		 * A value pinned at the ceiling with `stalled` means uploads are the
		 * limiter, not the CPU.
		 */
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

		/*
		 * PERF DIAGNOSTIC: mesh-ingestion outcome mix. A rising `stale` count is
		 * the signature of a remesh livelock — every discarded result re-queues
		 * itself via scheduleRemesh(), so the queue grows without the world
		 * actually changing, workers saturate, and each round still enqueues
		 * group-rebuild uploads. `applied` far exceeding chunks touched means
		 * redundant remesh volume for the same geometry.
		 */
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
			// PERF DIAGNOSTIC: winding-record (thin-instance) uploads are
			// flushed by Lite during _record(), not by flushDirty, so the
			// "up:.../f" line above never sees them. This is the counter that
			// covers the far-tile share of the opaque native `writeBuffer`.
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
			// Cap accounting covers only naturally spawned mobs; spawn-egg
			// mobs are cap-exempt and shown as a "+N" suffix when present.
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

	/**
	 * Formats the four workers with the highest dispatch counts.
	 *
	 * Runs in O(n) time with O(1) reusable storage, replacing an indexed-object
	 * allocation followed by a full O(n log n) sort.
	 */
	#formatTopDispatchWorkers(counts: readonly number[]): string {
		_topDispatchIndices.fill(-1);
		_topDispatchCounts.fill(0);

		for (let index = 0; index < counts.length; index++) {
			const count = counts[index];

			// Zero-count workers are omitted. Once all four slots are occupied,
			// values no greater than the current fourth place cannot enter.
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

	/**
	 * Formats at most the eight most recently dispatched worker indices.
	 * Iterates only the required suffix and creates no intermediate array.
	 */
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

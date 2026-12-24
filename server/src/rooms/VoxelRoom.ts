/**
 * VoxelRoom — Colyseus room for a shared voxel world.
 *
 * Engine Optimizations Applied:
 * 1. Hot-Loop Array Indexing: Replaced all `.push()` calls in the tick loop,
 *    snapshot broadcasts, and batch handlers with direct array index assignments
 *    (`arr[i] = val`). This eliminates V8 array resizing overhead and bounds
 *    checking in the most frequently executed paths.
 * 2. Tick Loop Unification: Merged `collectPlayerPositions` directly into the
 *    main `tick()` pass. This halves the iteration count over the player map
 *    per server tick.
 * 3. Deflate Concurrency: Replaced `Array.from({ length }, async ...)` in
 *    `sendChunkDataBatchDeflated` with a pre-allocated promise array and a
 *    standard `for` loop. This prevents closure and array allocation overhead
 *    per compression window.
 * 4. Batch Request Workspace Pool: Concurrent batch handlers check out
 *    isolated reusable workspaces. Coordinate and classification objects are
 *    retained between requests, while large chunk references are cleared
 *    before the workspace returns to the bounded pool.
 * 5. Edit Application Scratch: Replaced the `new Map()` allocation in
 *    `ensureEditsApplied` with a class-level `appliedEditsScratch` array to
 *    track pending edits without GC pressure.
 */
/**
 * Transport seam: the room core below never imports Colyseus at runtime.
 * The Node server passes the real Room class as the factory base; the
 * integrated in-tab server passes a loopback base with the same shape.
 * `state` mirrors Colyseus ClientState numerically (LEAVING=4, CLOSED=5)
 * and the close code mirrors CloseCode.WITH_ERROR (4002).
 */
export interface VoxelRoomClient {
	sessionId: string;
	state?: number;
	sendBytes(type: string, data: Uint8Array): void;
	leave?(code?: number, message?: string): unknown;
}

type Client = VoxelRoomClient;

const CLIENT_STATE_LEAVING = 4;
const CLIENT_STATE_CLOSED = 5;
const CLOSE_CODE_WITH_ERROR = 4002;

/** The slice of the Colyseus Room API this room actually uses. */
export interface VoxelRoomBase {
	maxClients: number;
	onMessageBytes(
		type: string,
		handler: (client: VoxelRoomClient, data: Uint8Array) => void,
	): void;
	broadcastBytes(
		type: string,
		data: Uint8Array,
		options?: { except?: VoxelRoomClient },
	): void;
	/**
	 * When set to false, chunk data is sent RAW (no deflate). Absent or true
	 * means "deflate when the runtime supports it" — the real network server.
	 *
	 * The integrated in-tab loopback sets this false: there is no wire to
	 * compress for, so deflating and then inflating the bytes in the same
	 * process is pure waste. The client already decodes the raw
	 * ChunkData/ChunkDataBatch message types, so no client change is needed.
	 */
	deflateChunks?: boolean;
}

/**
 * Construct signature of a transport base class. Non-abstract on
 * purpose: the room class extends a type variable, and TypeScript only
 * allows non-abstract extension of an abstract-construct signature by an
 * abstract class (which the concrete room is not). Both bases in use
 * (Colyseus Room, IntegratedRoomBase) are concrete.
 */
export type VoxelRoomBaseCtor = new (...args: any[]) => VoxelRoomBase;

/** The room as both bases' consumers need it: lifecycle + transport. */
export interface VoxelRoomInstance extends VoxelRoomBase {
	onCreate(options: { worldName?: string; seed?: string }): Promise<void>;
	onJoin(
		client: VoxelRoomClient,
		options: { name?: string },
	): Promise<void>;
	onLeave(client: VoxelRoomClient, code?: number): void;
	onDispose(): Promise<void>;
}
import { ChatRelay } from "@b102/chat/server";
import { isNightTimeFraction, MOB_STATS } from "@/code/Entities/Mobs/MobConfig";
import { setTerrainSeed } from "@/code/Generation/Surface/TerrainHeightMap.ts";
import { computeSeedAsInt } from "@/code/Generation/WorldSeed.ts";
import { DEBUG_ENABLED, debugLog } from "@/code/Lib/debugLog";
import { CHUNK_SHIFT, CHUNK_SIZE } from "@/code/Lib/VoxelMath.ts";
import { WeatherCycle, WeatherPhase } from "@/code/Lib/WeatherCycle";
import {
	BinaryDecoder,
	BinaryEncoder,
	BLOCK_EDIT_ENTRY_BYTES,
	decodeArrowShootInto,
	decodeContainerCloseInto,
	decodeContainerInsertInto,
	decodeContainerOpenInto,
	decodeContainerSetSlotInto,
	decodeExplosionInto,
	decodeHeldItemSelectInto,
	decodeItemDropInto,
	decodeItemPickupInto,
	decodeMobDamageInto,
	decodeMobSpawnRequestInto,
	decodePitchByte,
	decodeStationClaimResultInto,
	decodeStationOpenInto,
	decodeStationSetSlotInto,
	decodeStationUpgradeInto,
	decodeTntIgniteInto,
	decodeYawByte,
	encodeArrowSpawn,
	encodeBlockEditBatch,
	encodeBlockEditRejected,
	encodeChunkData,
	encodeChunkDataDeflatedPayload,
	encodeChunkUnchanged,
	encodeContainerRejected,
	encodeContainerSlotUpdate,
	encodeContainerState,
	encodeExplosionBroadcast,
	encodeItemDespawn,
	encodeItemPickupRejected,
	encodeItemSpawn,
	encodeMobDamage,
	encodeMobDespawn,
	encodeMobImpact,
	encodeMobSpawn,
	encodePitchByte,
	encodePlayerHeldItem,
	encodePlayerLeave,
	encodePlayerSkin,
	encodeSpawnPosition,
	encodeStationRejected,
	encodeStationResultClaimed,
	encodeStationState,
	encodeTntIgnite,
	encodeWorldConfig,
	encodeYawByte,
	writeItemSpawn,
	writeItemUpdateBatch,
	writeMobUpdateBatch,
	writePlayerJoin,
	writePlayerStateBatch,
} from "@/code/Network/protocol/encoder.ts";
import {
	type ArrowTrajectoryData,
	BlockActionType,
	type BlockEditData,
	BlockEditRejectReason,
	type ChatMessageData,
	type ContainerCloseData,
	type ContainerInsertData,
	type ContainerOpenData,
	ContainerRejectReason,
	type ContainerSetSlotData,
	type ExplosionData,
	type HeldItemSelectionData,
	type ItemDropData,
	type ItemPickupData,
	ItemPickupRejectReason,
	type ItemSpawnData,
	type ItemUpdateBatchEntry,
	MAX_SKIN_BYTES,
	MessageType,
	type MobDamageData,
	type MobSpawnRequestData,
	type MobUpdateBatchEntry,
	type PlayerJoinData,
	type PlayerStateBatchEntry,
	type PlayerStateData,
	type StationClaimResultData,
	type StationOpenData,
	StationRejectReason,
	type StationSetSlotData,
	type StationUpgradeData,
	type TntIgniteData,
} from "@/code/Network/protocol/messages.ts";
import {
	TOOL_KINDS,
	TOOL_MATERIALS,
} from "@/code/Player/Inventory/ProceduralTools";
import {
	parseWeatherAction,
	weatherLabel,
} from "@/code/Player/Commands/WeatherCommand";
import { stationKindForBlock } from "@/code/World/BlockInventory/StationManager.ts";
import type { StationKind } from "@/code/World/BlockInventory/StationTypes.ts";
import { unpackBlockId } from "@/code/World/Chunk/DataStructures/BlockEncoding.ts";
import { BlockTickScheduler } from "@/code/World/Chunk/Simulation/BlockTickScheduler.ts";
import { tickFireOnRandomTick } from "@/code/World/Chunk/Simulation/FireRandomTick.ts";
import {
	type RandomTickChunkAccess,
	RandomTickEngine,
} from "@/code/World/Chunk/Simulation/RandomTickEngine.ts";
import { WaterSimulation } from "@/code/World/Chunk/Simulation/WaterSimulation.ts";
import {
	blastMobDamages,
	collectExplosionTargets,
	TNT_MAX_DAMAGE,
} from "@/code/World/Explosion/ExplosionSim.ts";
import { isRegisteredBlockId } from "@/code/World/Shape/BlockShapes";
import {
	deflate,
	deflateSupported,
} from "@/code/World/Storage/BlobCompression.ts";
import {
	packChunkKeyFast,
	unpackChunkKeyFast,
} from "@/code/World/Storage/ChunkKey.ts";
import { serializeVoxelData } from "@/code/World/Storage/VoxelSerializer.ts";
import { BlockType } from "@/code/World/Texture/BlockType.ts";
import heldItemDefinitions from "../../../public/data/items.json";
import { getServerConfig } from "../config/ServerConfig.ts";
import { TaskPriority } from "../workers/workerProtocol.ts";
import { ChunkGenerationService } from "../world/ChunkGenerationService.ts";
import {
	CONTAINER_HEIGHT,
	CONTAINER_WIDTH,
	containerKey,
	MAX_CONTAINER_ITEM_ID,
	MAX_CONTAINER_STACK,
	ServerContainerStore,
} from "../world/ContainerSimulation.ts";
import type { ServerItem } from "../world/ItemSimulation.ts";
import { ServerItemSimulation } from "../world/ItemSimulation.ts";
import { rollMobFoodDrop, rollMobItemDrops } from "../world/MobDrops.ts";
import {
	type ServerMob,
	type ServerMobDeath,
	ServerMobEventKind,
	ServerMobSimulation,
} from "../world/MobSimulation.ts";
import type { StoredChunkData } from "../world/ServerWorldStorage.ts";
import { ServerWorldStorage } from "../world/ServerWorldStorage.ts";
import {
	PHASE_3A_STATION_KINDS,
	type ServerStation,
	ServerStationStore,
	STATION_KIND_IDS,
	STATION_TICK_MS,
	stationKey,
} from "../world/StationSimulation.ts";
import { ServerWaterBlockAccess } from "../world/WaterBlockAccess.ts";
import {
	createWorldSpawn,
	type WorldSpawn,
} from "../world/WorldSpawnGenerator.ts";

let onlinePlayers = 0;

export function getOnlinePlayers(): number {
	return onlinePlayers;
}

async function runWithConcurrency<T>(
	items: readonly T[],
	limit: number,
	handler: (item: T, index: number) => Promise<void>,
): Promise<void> {
	const count = items.length;
	if (count === 0) return;

	const workerCount = Math.min(Math.max(1, limit | 0), count);
	let nextIndex = 0;

	const worker = async (): Promise<void> => {
		for (;;) {
			const index = nextIndex++;
			if (index >= count) return;
			await handler(items[index], index);
		}
	};

	const workers = new Array<Promise<void>>(workerCount);
	for (let i = 0; i < workerCount; i++) {
		workers[i] = worker();
	}

	await Promise.all(workers);
}

function timeOfDayLabel(fraction: number): string {
	if (fraction < 0.25) return "morning";
	if (fraction < 0.5) return "day";
	if (fraction < 0.75) return "evening";
	return "night";
}

/** PNG signature bytes (\x89PNG\r\n\x1a\n). */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPngBytes(bytes: Uint8Array): boolean {
	if (bytes.byteLength < PNG_SIGNATURE.length) return false;
	for (let i = 0; i < PNG_SIGNATURE.length; i++) {
		if (bytes[i] !== PNG_SIGNATURE[i]) return false;
	}
	return true;
}

interface ServerPlayerState {
	sessionId: string;
	index: number;
	name: string;
	x: number;
	y: number;
	z: number;
	yaw: number;
	pitch: number;
	animation: number;
	heldItemId: number;
	heldItemBlockState: number;
	/** Session-scoped avatar skin PNG (validated on upload; never persisted). */
	skin: Uint8Array | null;
	dirty: boolean;
	saveDirty: boolean;
	lastSaveTime: number;
}

type DenseRandomTickChunk = Omit<
	RandomTickChunkAccess,
	"chunkX" | "chunkY" | "chunkZ"
> & {
	chunkX: number;
	chunkY: number;
	chunkZ: number;
	blocks: Uint8Array | Uint16Array;
};

function getDenseRandomTickBlock(
	this: DenseRandomTickChunk,
	localX: number,
	localY: number,
	localZ: number,
): number {
	return unpackBlockId(
		this.blocks[
			localX + (localY << CHUNK_SHIFT) + (localZ << (CHUNK_SHIFT * 2))
		]!,
	);
}

const MAX_STORED_EDITS = 2048;
const TIME_BROADCAST_INTERVAL = 5000;
const FULL_SNAPSHOT_INTERVAL = 2000;
const PLAYER_SAVE_INTERVAL = 3000;
const MOB_UPDATE_INTERVAL = 100;
const ITEM_UPDATE_INTERVAL = 100;
/** Fixed smelt step, matching the client's 20 Hz station tick. */
const STATION_TICK_INTERVAL = STATION_TICK_MS;
const ITEM_PICKUP_RADIUS = 2.5;
const ITEM_PICKUP_RADIUS_SQ = ITEM_PICKUP_RADIUS * ITEM_PICKUP_RADIUS;
const MAX_ITEM_ID = 65535;
const MAX_ITEM_STACK = 1024;
const MAX_ITEM_VELOCITY = 64;

const MAX_CHUNK_BATCH = 256;
const WORLD_BOUNDARY = 1_000_000;
// Arrow trajectory sync is cosmetic only (damage is validated separately
// via MobDamage), so just reject absurd speeds and non-finite input.
const MAX_ARROW_SPEED = 200;
// Spawn-egg reach: the client raycasts up to REACH_DISTANCE (64) blocks,
// so the server accepts a little headroom beyond that.
const MAX_MOB_SPAWN_REQUEST_DIST = 72;
const MAX_MOB_SPAWN_REQUEST_DIST_SQ =
	MAX_MOB_SPAWN_REQUEST_DIST * MAX_MOB_SPAWN_REQUEST_DIST;
const MAX_CHUNK_COORD = WORLD_BOUNDARY >> 5;
// 10-bit block ids, matching the client's BlockEncoding (mason shape
// variants occupy the 500+ range).
const MAX_BLOCK_ID = 1023;
const MAX_BLOCK_STATE = 63;
// TNT explosions: the blast center is validated against the sender with a
// generous slack (primed TNT travels during its 4s fuse and the player can
// run away), but the radius is hard-capped — the crater footprint itself is
// always small and server-computed from authoritative state, so per-block
// reach checks are unnecessary.
const MAX_EXPLOSION_RADIUS = 8;
const EXPLOSION_REACH_SLACK = 40;
// TntIgnite relay: ignition happens at E-press range, so only a small slack
// for stale positions is needed. Fuse is capped — receivers count it down
// locally, so absurd values would desync the shared detonation moment.
const TNT_IGNITE_REACH_SLACK = 8;
const MAX_TNT_FUSE = 10;
const MAX_PROTOCOL_VIOLATIONS = 16;
const FLUSH_CONCURRENCY = 8;
const CHUNK_BATCH_BYTE_LIMIT = 256 * 1024;
/**
 * Chunks per generation sub-batch when streaming a chunk request.
 *
 * A request's response used to wait for every missing chunk in it, making the
 * whole request one head-of-line blocking window. Generating in groups and
 * sending each group as soon as it completes bounds the wait to one group.
 */
const CHUNK_GEN_STREAM_GROUP = 8;
/**
 * How many sub-batches generate concurrently. Higher than the group size so
 * several workers stay fed, low enough that in-flight generated chunks (and
 * their deflate buffers) stay bounded per client.
 */
const CHUNK_GEN_STREAM_GROUP_CONCURRENCY = 8;
const MAX_POOLED_EDIT_ENTRIES = 8192;
const PREWARM_HORIZONTAL_RADIUS = 3;
const PREWARM_MIN_CHUNK_Y = -5;
const PREWARM_MAX_CHUNK_Y = 7;
// Reserved sessionId for block edits generated by the server's water
// simulation (vs. player edits). Lets clients tag these as server-authoritative.
const WATER_EDIT_SESSION_ID = "water";

const HELD_ITEM_EMPTY = 0;
const HELD_ITEM_BLOCK_STATE_MAX = 63;

const validHeldItemIds = new Set(heldItemDefinitions.map((entry) => entry.id));

// Stack ceiling per item id, so a station's result slot respects the item's
// own limit (chains cap at 1, most materials at 64). Ids absent from the
// definitions are block-backed items, which use the 64 default.
const itemMaxStackById = new Map<number, number>(
	heldItemDefinitions.map((entry) => [
		entry.id,
		entry.maxStack > 1 ? Math.floor(entry.maxStack) : 1,
	]),
);

function maxStackForItemId(itemId: number): number {
	return itemMaxStackById.get(itemId) ?? 64;
}

// Engine perf: tiny integer/boundary checks for per-message validation.
// Monomorphic number ops; V8 inlines, no allocation.
function withinWorldBoundary(x: number, y: number, z: number): boolean {
	return (
		Math.abs(x) <= WORLD_BOUNDARY &&
		Math.abs(y) <= WORLD_BOUNDARY &&
		Math.abs(z) <= WORLD_BOUNDARY
	);
}

function withinReach(
	ax: number,
	ay: number,
	az: number,
	bx: number,
	by: number,
	bz: number,
	maxReachSq: number,
): boolean {
	const dx = ax - bx;
	const dy = ay - by;
	const dz = az - bz;
	return dx * dx + dy * dy + dz * dz <= maxReachSq;
}

// Engine perf: cold container path only. Shared "delete member, drop empty
// set" bookkeeping for the containerViewers/viewerContainers dual maps.
function dropFromViewerSet(
	map: Map<string, Set<string>>,
	key: string,
	member: string,
): void {
	const set = map.get(key);
	if (!set) return;
	set.delete(member);
	if (set.size === 0) map.delete(key);
}
for (const material of TOOL_MATERIALS) {
	for (let i = 0; i < TOOL_KINDS.length; i++) {
		validHeldItemIds.add(material.baseToolItemId + i);
	}
}

function isValidHeldItemSelection(selection: HeldItemSelectionData): boolean {
	const itemId = selection.itemId;
	if (!Number.isInteger(itemId) || itemId < 0 || itemId > 65535) return false;
	if (itemId === HELD_ITEM_EMPTY) return selection.blockState === 0;
	if (!validHeldItemIds.has(itemId) && !isRegisteredBlockId(itemId))
		return false;
	return (
		Number.isInteger(selection.blockState) &&
		selection.blockState >= 0 &&
		selection.blockState <= HELD_ITEM_BLOCK_STATE_MAX
	);
}

/** One pending voxel edit queued for persistence. blockId/blockState are the
 * raw (unpacked) fields — applyBlockEdits packs them for storage. */
type PendingBlockEdit = {
	x: number;
	y: number;
	z: number;
	blockId: number;
	blockState: number;
};

/** One chunk request inside a batch request message. */
interface ChunkBatchRequest {
	cx: number;
	cy: number;
	cz: number;
	lod: number;
	cachedVersion: number;
}

/** Chunk coordinate used for storage lookups. */
interface ChunkBatchCoord {
	cx: number;
	cy: number;
	cz: number;
}

/** Chunk coordinate queued for generation (missing from storage). */
interface MissingChunkCoord {
	chunkX: number;
	chunkY: number;
	chunkZ: number;
}

/** Chunk the client already holds at the current version. */
interface UnchangedChunk {
	cx: number;
	cy: number;
	cz: number;
	version: number;
}

/**
 * Reusable scratch buffers for a single batch chunk request.
 *
 * Pooled workspaces keep their object references between invocations so the
 * per-request hot path stays allocation-free.
 */
interface ChunkBatchWorkspace {
	uniqueRequests: ChunkBatchRequest[];
	coords: ChunkBatchCoord[];
	keys: number[];
	missingCoords: MissingChunkCoord[];
	fullChunks: StoredChunkData[];
	unchangedChunks: UnchangedChunk[];
	seen: Set<number>;

	/**
	 * One pre-allocated generation group per streaming worker.
	 *
	 * The worker loop lives in `runChunkGenWorker`, so a batch request no
	 * longer allocates an async IIFE, a group array and `CHUNK_GEN_STREAM_GROUP`
	 * coordinate objects per worker.
	 */
	workerGroups: MissingChunkCoord[][];
	/** Next generation group to claim — shared by this request's workers. */
	workerCursor: number;

	/*
	 * Logical lengths are separate from Array.length so pooled objects remain
	 * reachable and can be reused by the next invocation.
	 */
	uniqueCount: number;
	missingCount: number;
	fullCount: number;
	unchangedCount: number;
}

/**
 * Build a workspace with its generation-group buffers pre-filled.
 *
 * Shared by both checkout sites so a pooled workspace always carries the
 * per-worker group arrays `runChunkGenWorker` expects.
 */
function createChunkBatchWorkspace(): ChunkBatchWorkspace {
	const workerGroups: MissingChunkCoord[][] = [];
	for (let i = 0; i < CHUNK_GEN_STREAM_GROUP_CONCURRENCY; i++) {
		const group: MissingChunkCoord[] = new Array(CHUNK_GEN_STREAM_GROUP);
		for (let j = 0; j < CHUNK_GEN_STREAM_GROUP; j++) {
			group[j] = { chunkX: 0, chunkY: 0, chunkZ: 0 };
		}
		workerGroups[i] = group;
	}

	return {
		uniqueRequests: [],
		coords: [],
		keys: [],
		missingCoords: [],
		fullChunks: [],
		unchangedChunks: [],
		seen: new Set<number>(),
		workerGroups,
		workerCursor: 0,
		uniqueCount: 0,
		missingCount: 0,
		fullCount: 0,
		unchangedCount: 0,
	};
}

/**
 * Generation-service factory override, installed by the integrated
 * in-tab host (Web Worker pool) and null on the Node server (worker
 * threads). Set before room creation, cleared on dispose.
 */
let chunkGenerationFactory: (() => ChunkGenerationService) | null = null;

export function setChunkGenerationFactory(
	factory: (() => ChunkGenerationService) | null,
): void {
	chunkGenerationFactory = factory;
}

/**
 * Build the room class on a transport base: the real Colyseus Room on the
 * Node server, a loopback base in the browser. The class body is shared
 * verbatim — its self-references (VoxelRoom.EMPTY_BLOCKS etc.) bind to
 * the class-expression name either way.
 */
export function createVoxelRoomClass<B extends VoxelRoomBaseCtor>(Base: B) {
return class VoxelRoom extends Base {
	private players = new Map<string, ServerPlayerState>();
	/**
	 * Self-correcting tick timer.
	 *
	 * A `setTimeout` chain instead of `setInterval`: each tick is scheduled
	 * against a drifting deadline (`expectedNext += tickIntervalMs`), so a GC
	 * pause or chunk-compression spike cannot be followed by a burst of
	 * near-zero-delta ticks. The chain stops itself when the room empties and
	 * is restarted by `ensureTickLoopRunning()` on join.
	 */
	private tickTimer: ReturnType<typeof setTimeout> | null = null;
	/** Wall-clock time of the last weather advance (frozen while empty). */
	private lastWeatherSyncMs = 0;
	/** Terrain seed folded to the int32 worldgen features hash against. */
	private seedAsInt = 0;
	private mobSim!: ServerMobSimulation;
	private mobDebugAccum = 0;
	private mobTickAccum = 0;
	private mobStatePool: MobUpdateBatchEntry[] = [];
	private mobStateScratch: MobUpdateBatchEntry[] = [];
	private mobSnapshotScratch: ServerMob[] = [];
	private mobDeathScratch: ServerMobDeath[] = [];
	private mobUpdateEncoder = new BinaryEncoder(2048);
	private itemSim!: ServerItemSimulation;
	private itemTickAccum = 0;
	private stationTickAccum = 0;
	private itemStatePool: ItemUpdateBatchEntry[] = [];
	private itemStateScratch: ItemUpdateBatchEntry[] = [];
	private itemSnapshotScratch: ServerItem[] = [];
	private itemUpdateEncoder = new BinaryEncoder(4096);
	// Server-authoritative crate inventories + per-crate viewer fan-out.
	// Shared live view: every viewer gets SlotUpdates for every accepted
	// write (last-write-wins per slot, no exclusive lock).
	private containerStore!: ServerContainerStore;
	private stationStore!: ServerStationStore;
	private readonly containerViewers = new Map<string, Set<string>>();
	private readonly viewerContainers = new Map<string, Set<string>>();
	// Authoritative water simulation — shares the client's WaterSimulation logic
	// via injected ServerWaterBlockAccess + a dedicated BlockTickScheduler.
	private waterSim!: WaterSimulation;
	private waterScheduler!: BlockTickScheduler;
	private waterBlockAccess!: ServerWaterBlockAccess;
	private randomTickEngine!: RandomTickEngine;
	private readonly randomTickChunkPool: DenseRandomTickChunk[] = [];
	private readonly randomTickChunkScratch: DenseRandomTickChunk[] = [];
	private readonly randomTickChunkKeys = new Set<number>();
	/**
	 * Player chunk centers covered by `randomTickChunkScratch` when it was
	 * last rebuilt. A rebuild is forced when any player leaves this set
	 * (i.e. crosses a 32-block chunk boundary) or when the rebuild interval
	 * elapses, so the 125-chunk scan does not run on every tick.
	 */
	private readonly randomTickCenterKeys = new Set<number>();
	/** `performance.now()` of the last `collectRandomTickChunks()` rebuild. */
	private randomTickCollectMs = 0;
	/**
	 * Set when a block write may have swapped a cached chunk buffer.
	 *
	 * `setCachedBlock` copy-on-writes (and can widen u8 → u16), so a pooled
	 * wrapper can be left holding a superseded buffer. Any edit forces the
	 * next tick to rebuild the set — the throttle only applies while nothing
	 * is changing, which keeps stale reads as unlikely as they were when the
	 * set was rebuilt every tick.
	 */
	private randomTickChunksDirty = false;
	private playerPosPool: Array<{ x: number; y: number; z: number }> = [];
	private playerPosScratch: Array<{ x: number; y: number; z: number }> = [];
	private readonly blockEdits: Array<BlockEditData | undefined> = new Array(
		MAX_STORED_EDITS,
	);
	private blockEditStart = 0;
	private blockEditCount = 0;
	private timeOfDay = 0.2;
	/**
	 * Authoritative weather.
	 *
	 * The server owns the rain so every player in a world sees the same
	 * weather. The eased intensity rides along in the WorldTime packet.
	 */
	private weather = new WeatherCycle();
	private rainIntensityByte = 0;
	private worldStorage!: ServerWorldStorage;
	private worldName = "default";
	private seed = "default";
	private dirtyChunks = new Set<number>();
	private pendingChunkEdits = new Map<number, Map<number, PendingBlockEdit>>();
	private flushTimer: ReturnType<typeof setTimeout> | null = null;
	private flushPromise: Promise<void> | null = null;
	private flushRequested = false;
	private activeFlushKeys: Set<number> | null = null;
	private activeFlushPromise: Promise<void> | null = null;
	private timeAccum = 0;
	/**
	 * Last known position per player name, bounded by an LRU cap.
	 *
	 * Positions are persisted to disk anyway (`worldStorage.savePlayerPosition`),
	 * so this is only a join-latency cache — evicting the oldest name past
	 * `MAX_PLAYER_POS_CACHE` costs a disk read at most, and keeps a long-lived
	 * server from accumulating one entry per name that ever joined.
	 */
	private playerPositionCache = new Map<
		string,
		{ x: number; y: number; z: number; yaw: number; pitch: number }
	>();
	/**
	 * O(1) session → client dispatch for the 20 Hz station/container fan-out.
	 *
	 * `sendToSession` used to linear-scan `this.clients` for every viewer on
	 * every tick; the map is maintained alongside `this.players` in onJoin /
	 * onLeave.
	 */
	private readonly clientBySession = new Map<string, Client>();
	private chunkGen!: ChunkGenerationService;
	private disposing = false;
	private config = getServerConfig();
	private playersReady = new Set<string>();
	private protocolViolations = new Map<string, number>();
	private reachRejectWarned = new Set<string>();
	private unknownTypeWarned = new Set<string>();
	private lastTickTime = 0;

	private statePool: PlayerStateBatchEntry[] = [];
	private statesScratch: PlayerStateBatchEntry[] = [];
	private tickEncoder = new BinaryEncoder(2048);
	private chunkBatchEncoder = new BinaryEncoder(65536);

	/**
	 * Wrapping 16-bit counter stamped onto every PlayerStateBatch.
	 *
	 * Clients use it to discard batches that arrive out of order, which would
	 * otherwise snap a player backwards. 65535 ticks of headroom is far more
	 * than can be in flight on a reliable transport, and the client's
	 * `isSequenceNewer` uses serial-number arithmetic so the wrap itself is
	 * handled correctly.
	 */
	private stateSequence = 0;

	/**
	 * Monotonic explosion id, echoed to clients for dedup.
	 *
	 * Wrapping u32 compared with serial-number arithmetic on the client, so the
	 * wrap needs no reset and cannot silently collide with a recent id.
	 */
	private explosionSequence = 0;

	private readonly singleChunkKeyScratch: number[] = [0];

	private static readonly WIRE_CACHE_CAP = 2048;
	/**
	 * Shared zero-length sentinel for released pool slots.
	 *
	 * Pooled random-tick wrappers must not keep a strong reference to an
	 * evicted chunk's 32–64 KB TypedArray: the wrapper would pin the buffer
	 * in memory and `worldStorage`'s LRU could never reclaim it.
	 */
	private static readonly EMPTY_BLOCKS = new Uint8Array(0);
	/** LRU cap for the join-latency position cache. */
	private static readonly MAX_PLAYER_POS_CACHE = 1024;
	/**
	 * Minimum spacing between random-tick chunk-set rebuilds.
	 *
	 * A rebuild scans 5×5×5 chunks per player (125 cache lookups each).
	 * Players move ~4–6 blocks/s, so a chunk boundary is crossed roughly
	 * every 5–8 s; 250 ms bounds the staleness of the set while removing
	 * the per-tick scan.
	 */
	private static readonly RANDOM_TICK_COLLECT_INTERVAL_MS = 250;
	private readonly wireCache = new Map<
		number,
		{ version: number; origLen: number; payload: Uint8Array }
	>();

	/**
	 * In-flight deflates by chunk key. `deflate` is async, so two clients
	 * requesting the same chunk in the same window can both miss `wireCache`
	 * before either fills it; this coalesces them onto one serialize+deflate.
	 */
	private readonly wireInflight = new Map<
		number,
		{
			version: number;
			promise: Promise<{ origLen: number; payload: Uint8Array }>;
		}
	>();

	private getWireEntry(
		key: number,
		version: number,
	): { version: number; origLen: number; payload: Uint8Array } | undefined {
		const entry = this.wireCache.get(key);
		if (entry === undefined) return undefined;
		if (entry.version !== version) return undefined;
		this.wireCache.delete(key);
		this.wireCache.set(key, entry);
		return entry;
	}

	private setWireEntry(
		key: number,
		entry: { version: number; origLen: number; payload: Uint8Array },
	): void {
		this.wireCache.set(key, entry);
		if (this.wireCache.size > VoxelRoom.WIRE_CACHE_CAP) {
			const oldest = this.wireCache.keys().next().value;
			if (oldest !== undefined) this.wireCache.delete(oldest);
		}
	}

	/**
	 * PERF: reuse the existing cache entry object instead of allocating a fresh
	 * one on every write (the tick save path runs every PLAYER_SAVE_INTERVAL per
	 * player). The Map retains the reference, so a single shared scratch would
	 * alias every player's entry — we mutate in place when the entry exists.
	 *
	 * Insertion order doubles as LRU order: a hit (or a fresh insert) is
	 * re-inserted so it becomes the newest key, and the oldest key is dropped
	 * once the cap is exceeded. Without this every name that ever joined would
	 * stay reachable for the lifetime of the room.
	 */
	private cachePlayerPosition(
		name: string,
		x: number,
		y: number,
		z: number,
		yaw: number,
		pitch: number,
	): void {
		const existing = this.playerPositionCache.get(name);
		if (existing) {
			existing.x = x;
			existing.y = y;
			existing.z = z;
			existing.yaw = yaw;
			existing.pitch = pitch;
			this.playerPositionCache.delete(name);
			this.playerPositionCache.set(name, existing);
			return;
		}
		this.playerPositionCache.set(name, { x, y, z, yaw, pitch });
		if (this.playerPositionCache.size > VoxelRoom.MAX_PLAYER_POS_CACHE) {
			const oldest = this.playerPositionCache.keys().next().value;
			if (oldest !== undefined) this.playerPositionCache.delete(oldest);
		}
	}

	/** LRU read: a hit is promoted so it is not the eviction candidate. */
	private peekPlayerPosition(
		name: string,
	): { x: number; y: number; z: number; yaw: number; pitch: number } | undefined {
		const cached = this.playerPositionCache.get(name);
		if (cached === undefined) return undefined;
		this.playerPositionCache.delete(name);
		this.playerPositionCache.set(name, cached);
		return cached;
	}

	private timeEncoder = new BinaryEncoder(16);
	/**
	 * Join-fan-out encoder: every existing-player `PlayerJoin` frame and every
	 * live-drop `ItemSpawn` frame is appended here and sent as one payload —
	 * no per-frame `Uint8Array` and no second copy into a merged buffer.
	 */
	private joinEncoder = new BinaryEncoder(512);
	/**
	 * Reusable palette buffer for `serializeStored()`.
	 *
	 * Serializing a palette chunk used to allocate a fresh `Uint16Array` on
	 * every wire-cache miss; the view handed to `serializeVoxelData` is only
	 * read synchronously, so one shared buffer is safe.
	 */
	private readonly paletteScratch = new Uint16Array(MAX_BLOCK_ID + 1);
	/** Scratch frames for the join fan-out (fed to the write* helpers). */
	private readonly playerJoinScratch: PlayerJoinData = {
		index: 0,
		sessionId: "",
		name: "",
	};
	private readonly itemSpawnScratch: ItemSpawnData = {
		id: 0,
		itemId: 0,
		stackSize: 0,
		x: 0,
		y: 0,
		z: 0,
		vx: 0,
		vy: 0,
		vz: 0,
	};
	/**
	 * Flat x/y/z triples of the crate/station blocks found in an explosion
	 * crater, buffered so a radius-8 blast does not allocate one object per
	 * container it vaporizes.
	 */
	private readonly explosionCrateScratch: number[] = [];
	private readonly explosionStationScratch: number[] = [];
	private editBroadcastEncoder = new BinaryEncoder(64);
	private decoder = new BinaryDecoder(new Uint8Array(0));
	private readonly stateScratch: PlayerStateData = {
		x: 0,
		y: 0,
		z: 0,
		yaw: 0,
		pitch: 0,
		animation: 0,
	};
	private readonly editScratch: BlockEditData = {
		sessionId: "",
		x: 0,
		y: 0,
		z: 0,
		blockId: 0,
		blockState: 0,
		action: 0,
	};
	private readonly chunkRequestScratch = {
		cx: 0,
		cy: 0,
		cz: 0,
		lod: 0,
		cachedVersion: 0,
	};
	private readonly chatScratch: ChatMessageData = {
		sessionId: "",
		name: "",
		message: "",
	};
	/**
	 * Reusable chat relay from the @b102/chat package. It owns the command
	 * routing decision and the `!`-command registry; the transport below gives
	 * it the Colyseus send/broadcast primitives. Commands (`!time`, `!weather`)
	 * are registered in onCreate.
	 */
	private readonly chatRelay = new ChatRelay<Client>({
		sendTo: (client, bytes) => client.sendBytes("binary", bytes),
		broadcastExcept: (client, bytes) =>
			this.broadcastBytes("binary", bytes, { except: client }),
	});
	private readonly itemDropScratch: ItemDropData = {
		itemId: 0,
		stackSize: 0,
		x: 0,
		y: 0,
		z: 0,
		vx: 0,
		vy: 0,
		vz: 0,
	};
	private readonly containerOpenScratch: ContainerOpenData = {
		x: 0,
		y: 0,
		z: 0,
	};
	private readonly containerInsertScratch: ContainerInsertData = {
		x: 0,
		y: 0,
		z: 0,
		itemId: 0,
	};
	// Reusable decode targets for the station family, in the house style for hot
	// binary paths: zero allocation per message.
	private readonly stationOpenScratch: StationOpenData = {
		x: 0,
		y: 0,
		z: 0,
	};
	private readonly stationClaimResultScratch: StationClaimResultData = {
		x: 0,
		y: 0,
		z: 0,
	};

	private readonly stationSetSlotScratch: StationSetSlotData = {
		x: 0,
		y: 0,
		z: 0,
		slot: 0,
		itemId: 0,
		stackSize: 0,
	};
	private readonly stationUpgradeScratch: StationUpgradeData = {
		x: 0,
		y: 0,
		z: 0,
		capTier: 0,
	};
	private readonly containerSetSlotScratch: ContainerSetSlotData = {
		x: 0,
		y: 0,
		z: 0,
		row: 0,
		col: 0,
		itemId: 0,
		stackSize: 0,
	};
	private readonly containerCloseScratch: ContainerCloseData = {
		x: 0,
		y: 0,
		z: 0,
	};
	private readonly itemPickupScratch: ItemPickupData = { itemId: 0 };
	private readonly heldItemSelectionScratch: HeldItemSelectionData = {
		itemId: 0,
		blockState: 0,
	};
	private readonly mobSpawnRequestScratch: MobSpawnRequestData = {
		typeId: 0,
		x: 0,
		y: 0,
		z: 0,
	};
	private readonly mobDamageScratch: MobDamageData = { mobId: 0, damage: 0 };
	private readonly arrowShootScratch: ArrowTrajectoryData = {
		x: 0,
		y: 0,
		z: 0,
		vx: 0,
		vy: 0,
		vz: 0,
		arrowType: 0,
	};
	private readonly explosionScratch: ExplosionData = {
		x: 0,
		y: 0,
		z: 0,
		radius: 0,
	};
	private readonly tntIgniteScratch: TntIgniteData = {
		x: 0,
		y: 0,
		z: 0,
		fuse: 0,
		radius: 0,
	};

	private editEntryPool: Array<{
		x: number;
		y: number;
		z: number;
		blockId: number;
		blockState: number;
	}> = [];
	private nextPlayerIndex = 0;
	private freedIndices: number[] = [];
	private freedIndexSet = new Set<number>();
	private lastFullSnapshot = 0;

	// Mixin-compatible: Colyseus Room takes (type, options); the loopback
	// base takes nothing, and extra args are ignored there.
	constructor(..._args: any[]) {
		super(...(_args as []));
		const maxPlayers = this.config.maxPlayers;
		if (!Number.isInteger(maxPlayers) || maxPlayers < 1 || maxPlayers > 256) {
			throw new Error("maxPlayers must be an integer from 1 to 256");
		}
		if (!Number.isFinite(this.config.tickRate) || this.config.tickRate <= 0) {
			throw new Error("tickRate must be a positive number");
		}
		this.maxClients = maxPlayers;
	}

	async onCreate(options: { worldName?: string; seed?: string }) {
		this.worldName = options.worldName ?? "default";
		console.log(`[VoxelRoom] created for world: ${this.worldName}`);

		// Register the room's authoritative chat commands with the relay.
		this.registerChatCommands();

		this.chunkGen =
			chunkGenerationFactory !== null
				? chunkGenerationFactory()
				: new ChunkGenerationService();
		this.seed = this.config.seed;
		this.chunkGen.setSeed(
			this.seed,
			this.config.wasmEnabled,
			this.config.chunkWorkerThreads,
		);
		console.log(
			`[VoxelRoom] terrain seed: ${this.seed} (from server.properties), wasm: ${this.config.wasmEnabled}`,
		);

		// Seed the shared terrain functions in THIS process too. The chunk
		// workers seed their own copies, but main-thread code that needs to
		// reproduce a worldgen decision — currently Maya temple loot caches,
		// which resolve a crate's position through getFinalTerrainHeight —
		// would otherwise read unseeded noise and disagree with the workers.
		setTerrainSeed(this.seed);

		this.seedAsInt = computeSeedAsInt(this.seed);

		this.worldStorage = new ServerWorldStorage(
			this.worldName,
			this.seed,
			this.config.worldStoragePath,
			this.config.chunkCacheSize,
		);
		await this.worldStorage.init();
		this.chunkGen.setStorage(this.worldStorage);
		this.worldStorage.setWorldGenerator(this.chunkGen);

		this.mobSim = new ServerMobSimulation(this.worldStorage);
		this.itemSim = new ServerItemSimulation(this.worldStorage);
		this.containerStore = new ServerContainerStore(
			this.worldStorage,
			this.seedAsInt,
			maxStackForItemId,
		);
		this.stationStore = new ServerStationStore(
			this.worldStorage,
			maxStackForItemId,
		);

		// Authoritative water simulation. Shares the client's WaterSimulation
		// class (single definition) — only the block access and scheduler are
		// server-specific. The scheduler drives processFrame() every room tick.
		this.waterBlockAccess = new ServerWaterBlockAccess(this.worldStorage);
		this.waterScheduler = new BlockTickScheduler();
		this.waterSim = new WaterSimulation(
			this.waterBlockAccess,
			this.waterScheduler,
		);
		this.waterScheduler.setProcessCallback((x, y, z) =>
			this.waterSim.processWaterUpdate(x, y, z),
		);
		this.randomTickEngine = new RandomTickEngine((x, y, z, blockId) => {
			tickFireOnRandomTick(
				x,
				y,
				z,
				blockId,
				(readX, readY, readZ) =>
					this.waterBlockAccess.getBlockOrNull(readX, readY, readZ),
				(writeX, writeY, writeZ, blockIdToWrite, state) =>
					this.waterBlockAccess.setBlock(
						writeX,
						writeY,
						writeZ,
						blockIdToWrite,
						state,
					),
			);
		});

		void this.ensureWorldSpawn();

		this.onMessageBytes("binary", (client, data: Uint8Array) => {
			this.handleBinaryMessage(client, data);
		});
	}

	async onJoin(client: Client, options: { name?: string }) {
		const index = this.allocateIndex();
		const name = this.sanitizeName(options?.name, index);
		console.log(`[VoxelRoom] ${name} (${client.sessionId}) joined`);

		try {
			const cached = this.peekPlayerPosition(name);
			const saved =
				cached ?? (await this.worldStorage.loadPlayerPosition(name));

			if (
				client.state === CLIENT_STATE_LEAVING ||
				client.state === CLIENT_STATE_CLOSED
			) {
				this.freeIndex(index);
				return;
			}

			const worldSpawn = await this.ensureWorldSpawn();

			const state: ServerPlayerState = {
				sessionId: client.sessionId,
				index,
				name,
				x: saved?.x ?? worldSpawn.x,
				y: saved?.y ?? worldSpawn.y,
				z: saved?.z ?? worldSpawn.z,
				yaw: saved?.yaw ?? worldSpawn.yaw,
				pitch: saved?.pitch ?? worldSpawn.pitch,
				animation: 0,
				heldItemId: HELD_ITEM_EMPTY,
				heldItemBlockState: 0,
				skin: null,
				dirty: true,
				saveDirty: false,
				lastSaveTime: 0,
			};

			if (!cached) {
				this.cachePlayerPosition(
					name,
					state.x,
					state.y,
					state.z,
					encodeYawByte(state.yaw),
					encodePitchByte(state.pitch),
				);
			}
			this.players.set(client.sessionId, state);
			this.clientBySession.set(client.sessionId, client);
			onlinePlayers++;
			// The tick chain pauses while the room is empty; a join restarts it
			// (and lazily fast-forwards the weather to now).
			this.ensureTickLoopRunning();

			const joinEnc = this.joinEncoder;
			joinEnc.reset();
			const joinSelf = this.playerJoinScratch;
			joinSelf.index = index;
			joinSelf.sessionId = client.sessionId;
			joinSelf.name = name;
			writePlayerJoin(joinEnc, joinSelf);
			const joinMsg = joinEnc.getBytes();
			this.broadcastBytes("binary", joinMsg, { except: client });
			client.sendBytes("binary", joinMsg);

			if (this.players.size > 1) {
				// One buffer for every existing-player frame: the client
				// parses concatenated messages from a single binary payload.
				joinEnc.reset();
				for (const [sid, p] of this.players) {
					if (sid === client.sessionId) continue;
					joinSelf.index = p.index;
					joinSelf.sessionId = sid;
					joinSelf.name = p.name;
					writePlayerJoin(joinEnc, joinSelf);
				}
				client.sendBytes("binary", joinEnc.getBytes());
			}

			this.sendFullPlayerSnapshot(client);

			// Bring the newcomer up to date with every mob already in the
			// world — spawn/despawn events are only broadcast for mobs that
			// change after they connect, so a late joiner would otherwise see
			// none of the existing mobs until they happened to respawn.
			this.sendFullMobSnapshot(client);

			// Deliver existing players' skins to the newcomer. One frame per
			// skin — clients parse a single message per binary frame.
			for (const [sid, p] of this.players) {
				if (sid === client.sessionId || !p.skin) continue;
				client.sendBytes(
					"binary",
					encodePlayerSkin({ index: p.index, png: p.skin }),
				);
			}

			for (const [sid, p] of this.players) {
				if (sid === client.sessionId || p.heldItemId === HELD_ITEM_EMPTY) {
					continue;
				}
				client.sendBytes(
					"binary",
					encodePlayerHeldItem({
						index: p.index,
						itemId: p.heldItemId,
						blockState: p.heldItemBlockState,
					}),
				);
			}

			if (this.blockEditCount > 0) {
				client.sendBytes(
					"binary",
					encodeBlockEditBatch(this.getBlockEditHistory()),
				);
			}

			// sendFullMobSnapshot above already covers existing mobs.
			if (this.itemSim.size > 0) {
				const items = this.itemSim.snapshotInto(this.itemSnapshotScratch);
				if (items.length > 0) {
					joinEnc.reset();
					const spawn = this.itemSpawnScratch;
					for (const item of items) {
						spawn.id = item.id;
						spawn.itemId = item.itemId;
						spawn.stackSize = item.stackSize;
						spawn.x = item.x;
						spawn.y = item.y;
						spawn.z = item.z;
						spawn.vx = item.vx;
						spawn.vy = item.vy;
						spawn.vz = item.vz;
						writeItemSpawn(joinEnc, spawn);
					}
					client.sendBytes("binary", joinEnc.getBytes());
				}
			}

			client.sendBytes(
				"binary",
				encodeWorldConfig(
					this.seed,
					this.config.dayDuration,
					this.config.dayCycle,
				),
			);

			this.timeEncoder.reset();
			this.writeWorldTime(this.timeEncoder);
			client.sendBytes("binary", this.timeEncoder.getBytes());

			client.sendBytes(
				"binary",
				encodeSpawnPosition(
					state.x,
					state.y,
					state.z,
					saved ? decodeYawByte(state.yaw) : state.yaw,
					saved ? decodePitchByte(state.pitch) : state.pitch,
				),
			);
			this.playersReady.add(client.sessionId);
		} catch (error) {
			const wasPresent = this.players.delete(client.sessionId);
			if (wasPresent) onlinePlayers--;
			this.clientBySession.delete(client.sessionId);
			this.playersReady.delete(client.sessionId);
			this.freeIndex(index);
			console.error(
				`[VoxelRoom] Join failed for ${name} (${client.sessionId}):`,
				error,
			);
			throw error;
		}
	}

	onLeave(client: Client, code?: number) {
		this.protocolViolations.delete(client.sessionId);
		this.reachRejectWarned.delete(client.sessionId);
		this.unknownTypeWarned.delete(client.sessionId);
		this.clientBySession.delete(client.sessionId);
		this.removeClientFromContainers(client.sessionId);
		const player = this.players.get(client.sessionId);
		console.log(
			`[VoxelRoom] ${player?.name ?? client.sessionId} left (code: ${code})`,
		);

		if (!player) return;

		this.cachePlayerPosition(
			player.name,
			player.x,
			player.y,
			player.z,
			player.yaw,
			player.pitch,
		);
		this.reportAsync(
			`Failed to save position for ${player.name} on disconnect`,
			this.worldStorage.savePlayerPosition(
				player.name,
				player.x,
				player.y,
				player.z,
				player.yaw,
				player.pitch,
			),
		);

		this.players.delete(client.sessionId);
		onlinePlayers--;
		this.playersReady.delete(client.sessionId);
		this.freeIndex(player.index);

		this.broadcastBytes(
			"binary",
			encodePlayerLeave({ index: player.index }),
			{},
		);
	}

	/**
	 * Register the room's authoritative `!` commands with the chat relay.
	 *
	 * The relay handles routing + dispatch; the room supplies the actual time /
	 * weather logic because it owns the world state. Called once in onCreate.
	 */
	private registerChatCommands(): void {
		this.chatRelay.registerCommand(
			"time",
			(args, reply) => this.handleTimeCommand(args, reply),
		);
		this.chatRelay.registerCommand(
			"weather",
			(args, reply) => this.handleWeatherCommand(args, reply),
		);
	}

	/**
	 * `!time [<0-1000> | +<amount> | day]` — the current time, or set / advance it.
	 *
	 * The server owns the clock, so the change has to happen here.
	 */
	private handleTimeCommand(
		args: string[],
		reply: (text: string) => void,
	): void {
		if (args.length === 0) {
			reply(
				`Time: ${Math.round(this.timeOfDay * 1000)} (${timeOfDayLabel(this.timeOfDay)})`,
			);
			return;
		}

		let fraction: number | null = null;
		const arg = args[0].toLowerCase();

		if (arg === "day") {
			fraction = 0.25;
		} else {
			const isRelative = arg.startsWith("+") || arg.startsWith("-");
			const numeric = Number.parseFloat(arg);
			if (Number.isFinite(numeric)) {
				if (isRelative) {
					fraction = (this.timeOfDay + numeric / 1000) % 1;
					if (fraction < 0) fraction += 1;
				} else {
					fraction = Math.max(0, Math.min(1000, numeric)) / 1000;
				}
			}
		}

		if (fraction === null) {
			reply("Usage: !time [<0-1000> | +<amount> | day]");
			return;
		}

		this.timeOfDay = fraction;

		/*
		 * The whole world state goes out, not just the clock: the rain
		 * byte carries the current weather, and dropping it would read as
		 * "no rain" on every client and stop their rain for a tick.
		 */
		this.timeEncoder.reset();
		this.writeWorldTime(this.timeEncoder);
		this.broadcastBytes("binary", this.timeEncoder.getBytes(), {});

		reply(
			`Time set to ${Math.round(fraction * 1000)} (${timeOfDayLabel(fraction)})`,
		);
	}

	/**
	 * `!weather [rain|clear]` - the current weather, or set it.
	 *
	 * The server owns the weather, so the change happens here. Only the
	 * phase target flips; the intensity ramps over the normal weather curve
	 * and the periodic WorldTime broadcasts carry it to the clients, which
	 * ease towards it. The immediate broadcast carries the new target so
	 * clients start easing right away instead of waiting for the next tick
	 * of the broadcast cadence.
	 */
	private handleWeatherCommand(
		args: string[],
		reply: (text: string) => void,
	): void {
		// Fast-forward the cycle first: while the room is empty the tick loop
		// is paused, so the stored intensity/phase may be minutes old.
		this.syncWeatherToNow();
		const action = parseWeatherAction(args);

		if (action === null) {
			reply("Usage: !weather [rain | clear]");
			return;
		}

		if (action === "show") {
			const intensity = this.weather.intensity;
			reply(
				`Weather: ${weatherLabel(intensity)} (${Math.round(intensity * 100)}%)`,
			);
			return;
		}

		const raining = action === "rain";
		this.weather.force(raining ? WeatherPhase.Raining : WeatherPhase.Clear);

		/*
		 * Hand clients the target, not the still-unchanged intensity: they
		 * ease at the same ramp rate as the server, so they track the
		 * transition from its first frame. The periodic broadcasts that
		 * follow carry the real intensity and keep them aligned.
		 */
		this.rainIntensityByte = raining ? 255 : 0;

		this.timeEncoder.reset();
		this.writeWorldTime(this.timeEncoder);
		this.broadcastBytes("binary", this.timeEncoder.getBytes(), {});

		reply(`Weather set to ${raining ? "rain" : "clear"}`);
	}

	/**
	 * Write the world time and weather into a packet.
	 *
	 * The rain and flags bytes are both optional on the client side, so
	 * this stays readable by clients that predate either of them.
	 */
	private writeWorldTime(enc: BinaryEncoder): void {
		enc.writeUint8(MessageType.WorldTime);
		enc.writeFloat32(this.timeOfDay);
		enc.writeUint8(this.rainIntensityByte);
		// Reserved flags byte (always 0); kept for wire compatibility.
		enc.writeUint8(0);
	}

	async onDispose() {
		this.disposing = true;
		console.log("[VoxelRoom] disposed");
		if (this.tickTimer) {
			clearTimeout(this.tickTimer);
			this.tickTimer = null;
		}
		/*
		 * Drop retained buffers promptly. The wire cache holds up to 2048
		 * compressed chunk payloads (off-heap ArrayBuffer memory) and the
		 * random-tick pool pins one dense block buffer per slot — neither is
		 * reachable for reuse once the room is gone, so releasing them here
		 * lets V8 reclaim the RSS immediately instead of at GC convenience.
		 */
		this.wireCache.clear();
		for (const chunk of this.randomTickChunkPool) {
			chunk.blocks = VoxelRoom.EMPTY_BLOCKS;
		}
		this.randomTickChunkPool.length = 0;
		this.randomTickChunkScratch.length = 0;
		this.randomTickChunkKeys.clear();
		this.randomTickCenterKeys.clear();
		this.clientBySession.clear();
		this.playerPositionCache.clear();
		const remainingPlayers = this.players.size;
		onlinePlayers = Math.max(0, onlinePlayers - remainingPlayers);
		this.players.clear();
		this.playersReady.clear();
		this.protocolViolations.clear();
		this.reachRejectWarned.clear();
		this.unknownTypeWarned.clear();
		this.containerViewers.clear();
		this.viewerContainers.clear();
		this.containerStore?.clear();
		// The room disposes when the last player leaves (a site reload), so
		// persist in-flight smelts before dropping the in-memory store: the
		// next join must find the furnace where it stopped, not reset.
		await this.stationStore?.flush();
		this.stationStore?.clear();

		await this.mobSim.persistAll();
		this.clearChunkFlush();
		await this.requestChunkFlush();
		this.pendingChunkEdits.clear();
		await this.chunkGen.terminate();
		if (this.worldStorage) await this.worldStorage.dispose();
	}

	private scheduleChunkFlush(): void {
		if (this.flushTimer || this.flushRequested) return;
		this.flushTimer = setTimeout(() => {
			this.flushTimer = null;
			this.requestChunkFlush();
		}, 500);
	}

	private clearChunkFlush(): void {
		if (this.flushTimer) {
			clearTimeout(this.flushTimer);
			this.flushTimer = null;
		}
	}

	private requestChunkFlush(): Promise<void> {
		this.flushRequested = true;
		if (!this.flushPromise) {
			this.flushPromise = this.runChunkFlushLoop().finally(() => {
				this.flushPromise = null;
				if (this.dirtyChunks.size > 0) this.requestChunkFlush();
			});
		}
		return this.flushPromise;
	}

	private async runChunkFlushLoop(): Promise<void> {
		while (this.flushRequested || this.dirtyChunks.size > 0) {
			this.flushRequested = false;
			try {
				await this.flushDirtyChunksOnce();
			} catch (error) {
				console.error(
					"[VoxelRoom] Chunk flush failed (edits requeued):",
					error,
				);
				this.scheduleChunkFlush();
				return;
			}
		}
	}

	private async flushDirtyChunksOnce(): Promise<void> {
		if (this.dirtyChunks.size === 0) return;
		const dirty = this.dirtyChunks;
		const edits = this.pendingChunkEdits;
		this.dirtyChunks = new Set();
		this.pendingChunkEdits = new Map();

		this.activeFlushKeys = new Set(dirty);
		this.activeFlushPromise = this.applyFlushedEdits(dirty, edits).finally(
			() => {
				this.activeFlushKeys = null;
				this.activeFlushPromise = null;
			},
		);
		await this.activeFlushPromise;
	}

	private async applyFlushedEdits(
		dirty: Set<number>,
		edits: Map<number, Map<number, PendingBlockEdit>>,
	): Promise<void> {
		try {
			await this.applyDirtyEditMapsWithConcurrency(
				dirty,
				edits,
				FLUSH_CONCURRENCY,
			);

			await this.worldStorage.flush();

			for (const editMap of edits.values()) {
				this.releaseEditEntries(editMap);
			}
		} catch (error) {
			this.mergeFailedChunkEdits(dirty, edits);
			throw error;
		}
	}
	private async applyDirtyEditMapsWithConcurrency(
		dirty: Set<number>,
		edits: Map<number, Map<number, PendingBlockEdit>>,
		limit: number,
	): Promise<void> {
		if (dirty.size === 0) return;

		const iterator = dirty.values();
		const workerCount = Math.min(Math.max(1, limit | 0), dirty.size);
		const workers = new Array<Promise<void>>(workerCount);

		const worker = async (): Promise<void> => {
			for (;;) {
				const next = iterator.next();
				if (next.done) return;

				const key = next.value;
				const editMap = edits.get(key);
				if (editMap === undefined || editMap.size === 0) continue;

				const coordinates = unpackChunkKeyFast(key);
				await this.worldStorage.applyBlockEdits(
					coordinates[0],
					coordinates[1],
					coordinates[2],
					editMap.values(),
				);
			}
		};

		for (let i = 0; i < workerCount; i++) {
			workers[i] = worker();
		}

		await Promise.all(workers);
	}

	private async waitForOverlappingFlush(
		keys: readonly number[],
	): Promise<void> {
		const activeKeys = this.activeFlushKeys;
		const activePromise = this.activeFlushPromise;
		if (!activeKeys || !activePromise) return;
		for (let i = 0; i < keys.length; i++) {
			if (activeKeys.has(keys[i])) {
				try {
					await activePromise;
				} catch {}
				return;
			}
		}
	}

	private acquireEditEntry(): PendingBlockEdit {
		return (
			this.editEntryPool.pop() ?? {
				x: 0,
				y: 0,
				z: 0,
				blockId: 0,
				blockState: 0,
			}
		);
	}

	private releaseEditEntry(entry: PendingBlockEdit): void {
		if (this.editEntryPool.length < MAX_POOLED_EDIT_ENTRIES)
			this.editEntryPool.push(entry);
	}

	private releaseEditEntries(editMap: Map<number, PendingBlockEdit>): void {
		for (const entry of editMap.values()) this.releaseEditEntry(entry);
	}

	private mergeFailedChunkEdits(
		dirty: Set<number>,
		failed: Map<number, Map<number, PendingBlockEdit>>,
	): void {
		for (const key of dirty) {
			const failedMap = failed.get(key);
			if (!failedMap) continue;
			let currentMap = this.pendingChunkEdits.get(key);
			if (!currentMap) {
				currentMap = new Map();
				this.pendingChunkEdits.set(key, currentMap);
			}
			for (const [voxel, edit] of failedMap) {
				/*
				 * Newer edits win. A failed entry that is superseded by an edit
				 * already queued for the same voxel is dropped, so it must be
				 * released back to the pool instead of being leaked.
				 */
				if (currentMap.has(voxel)) {
					this.releaseEditEntry(edit);
				} else {
					currentMap.set(voxel, edit);
				}
			}
			this.dirtyChunks.add(key);
		}
	}

	private allocateIndex(): number {
		const recycled = this.freedIndices.pop();
		if (recycled !== undefined) {
			this.freedIndexSet.delete(recycled);
			return recycled;
		}
		if (this.nextPlayerIndex > 255)
			throw new Error("Player index space exhausted");
		return this.nextPlayerIndex++;
	}

	private freeIndex(index: number): void {
		if (!Number.isInteger(index) || index < 0 || index > 255) return;
		if (this.freedIndexSet.has(index)) return;
		this.freedIndexSet.add(index);
		this.freedIndices.push(index);
	}

	private sanitizeName(raw: string | undefined, index: number): string {
		const cleaned = (raw ?? "")
			.trim()
			// biome-ignore lint/suspicious/noControlCharactersInRegex: <allow it here>
			.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
		return cleaned.slice(0, 32) || `Player${index + 1}`;
	}

	private reportAsync(label: string, promise: Promise<unknown>): void {
		void promise.catch((error) =>
			console.error(`[VoxelRoom] ${label}:`, error),
		);
	}

	private worldSpawnPromise: Promise<{
		x: number;
		y: number;
		z: number;
		yaw: number;
		pitch: number;
	}> | null = null;

	private ensureWorldSpawn(): Promise<{
		x: number;
		y: number;
		z: number;
		yaw: number;
		pitch: number;
	}> {
		if (this.worldSpawnPromise) return this.worldSpawnPromise;
		this.worldSpawnPromise = this.computeWorldSpawn().catch((err) => {
			this.worldSpawnPromise = null;
			throw err;
		});
		return this.worldSpawnPromise;
	}

	private async computeWorldSpawn(): Promise<WorldSpawn> {
		return createWorldSpawn({
			seed: this.seed,
			chunkGen: this.chunkGen,
			worldStorage: this.worldStorage,
			prewarmSpawnArea: (chunkX, chunkZ) =>
				this.prewarmSpawnArea(chunkX, chunkZ),
		});
	}

	private prewarmSpawnArea(centerCx = 0, centerCz = 0): void {
		this.reportAsync(
			"Spawn area prewarm failed",
			this.prewarmSpawnAreaImpl(centerCx, centerCz),
		);
	}

	private async prewarmSpawnAreaImpl(
		centerCx: number,
		centerCz: number,
	): Promise<void> {
		const coords: Array<{ cx: number; cy: number; cz: number }> = [];
		for (
			let dx = -PREWARM_HORIZONTAL_RADIUS;
			dx <= PREWARM_HORIZONTAL_RADIUS;
			dx++
		) {
			for (
				let dz = -PREWARM_HORIZONTAL_RADIUS;
				dz <= PREWARM_HORIZONTAL_RADIUS;
				dz++
			) {
				for (let cy = PREWARM_MIN_CHUNK_Y; cy <= PREWARM_MAX_CHUNK_Y; cy++) {
					coords.push({ cx: centerCx + dx, cy, cz: centerCz + dz });
				}
			}
		}
		const storedMap = await this.worldStorage.readChunks(coords);
		const missing: Array<{ chunkX: number; chunkY: number; chunkZ: number }> =
			[];
		for (const c of coords) {
			if (!storedMap.has(packChunkKeyFast(c.cx, c.cy, c.cz)))
				missing.push({ chunkX: c.cx, chunkY: c.cy, chunkZ: c.cz });
		}
		if (missing.length === 0) return;

		/*
		 * BACKGROUND tier.
		 *
		 * This runs at room creation, before any player exists, and used to be
		 * enqueued into the same FIFO as player chunk requests — so a player
		 * joining while it drained queued behind all 637 chunks. Background work
		 * is by definition replaceable, so it goes to its own tier: idle capacity
		 * is still used, but it yields immediately to anything a player is
		 * actually waiting on.
		 */
		await this.chunkGen.generateChunksBatch(missing, TaskPriority.Background);
	}

	/**
	 * Advance the weather cycle to `nowMs`.
	 *
	 * The tick chain stops itself while the room is empty, so the cycle is
	 * frozen between sessions; this applies the whole gap in one call (from
	 * onJoin and from `!weather`) instead of running a timer nobody sees.
	 */
	private syncWeatherToNow(nowMs = performance.now()): void {
		if (this.lastWeatherSyncMs === 0) {
			this.lastWeatherSyncMs = nowMs;
			return;
		}
		const elapsedSec = (nowMs - this.lastWeatherSyncMs) * 0.001;
		if (elapsedSec > 0) {
			this.weather.update(elapsedSec);
			this.rainIntensityByte = Math.round(this.weather.intensity * 255);
			this.lastWeatherSyncMs = nowMs;
		}
	}

	/**
	 * Start the self-correcting tick chain unless it is already running.
	 *
	 * Called from onJoin (the chain idles at zero players). Each tick is
	 * scheduled against `expectedNext += tickIntervalMs`, so a delayed tick
	 * does not cascade: `setInterval` would fire the next tick immediately
	 * with a near-zero delta, whereas this catches up to the schedule and
	 * restarts from "now" when it has fallen a full interval behind.
	 */
	private ensureTickLoopRunning(): void {
		if (this.tickTimer !== null || this.disposing) return;

		const tickIntervalMs = 1000 / this.config.tickRate;
		this.lastTickTime = performance.now();
		this.syncWeatherToNow(this.lastTickTime);
		let expectedNext = this.lastTickTime + tickIntervalMs;

		const step = (): void => {
			this.tickTimer = null;
			// Empty room: stop waking the event loop 20×/s. Weather resumes
			// through syncWeatherToNow() on the next join.
			if (this.disposing || this.players.size === 0) return;

			const now = performance.now();
			const deltaMs = Math.min(now - this.lastTickTime, 250);
			this.lastTickTime = now;

			/*
			 * `setInterval` survived a throwing callback; a setTimeout chain
			 * would not, so keep the chain alive and report instead of silently
			 * freezing the room until the next join.
			 */
			try {
				this.tick(deltaMs);
			} catch (tickError) {
				console.error(`[VoxelRoom] tick() failed; loop kept alive`, tickError);
			}

			if (this.disposing || this.players.size === 0) return;
			expectedNext += tickIntervalMs;
			if (expectedNext < now) expectedNext = now + tickIntervalMs;
			this.tickTimer = setTimeout(step, Math.max(0, expectedNext - now));
		};

		this.tickTimer = setTimeout(step, tickIntervalMs);
	}

	private tick(deltaMs: number): void {
		/*
		 * Weather advances on wall-clock time. With the chain paused while
		 * the room is empty, this is a no-op-sized catch-up every tick —
		 * a player joining mid-shower still sees the weather that is
		 * actually happening rather than a frozen snapshot.
		 */
		this.syncWeatherToNow();

		if (this.players.size === 0) return;

		if (this.config.dayCycle && this.config.dayDuration > 0) {
			this.timeOfDay = (this.timeOfDay + deltaMs / this.config.dayDuration) % 1;
		}

		this.timeAccum += deltaMs;
		if (this.timeAccum >= TIME_BROADCAST_INTERVAL) {
			this.timeAccum = 0;
			this.timeEncoder.reset();
			this.writeWorldTime(this.timeEncoder);
			this.broadcastBytes("binary", this.timeEncoder.getBytes(), {});
		}

		const now = Date.now();
		const fullSnapshotDue =
			now - this.lastFullSnapshot >= FULL_SNAPSHOT_INTERVAL;
		if (fullSnapshotDue) this.lastFullSnapshot = now;

		// Engine optimization: Single pass over players for position collection
		const posScratch = this.playerPosScratch;
		const posPool = this.playerPosPool;
		let playerCount = 0;

		for (const p of this.players.values()) {
			let slot = posPool[playerCount];
			if (!slot) {
				slot = { x: 0, y: 0, z: 0 };
				posPool[playerCount] = slot;
			}
			slot.x = p.x;
			slot.y = p.y;
			slot.z = p.z;
			posScratch[playerCount++] = slot;
		}
		posScratch.length = playerCount;
		this.worldStorage.setPlayerPositions(posScratch);

		const mobEvents = this.mobSim.tick(
			deltaMs,
			posScratch,
			isNightTimeFraction(this.timeOfDay),
		);

		this.mobDebugAccum += deltaMs;
		if (this.mobDebugAccum >= 5000) {
			this.mobDebugAccum = 0;
		}

		for (let i = 0; i < mobEvents.length; i++) {
			const event = mobEvents[i];
			if (event.kind === ServerMobEventKind.Spawn) {
				this.broadcastBytes(
					"binary",
					encodeMobSpawn(
						event.mob.id,
						event.mob.typeId,
						event.mob.x,
						event.mob.y,
						event.mob.z,
						event.mob.yaw,
					),
					{},
				);
			} else if (event.kind === ServerMobEventKind.Impact) {
				const stats = MOB_STATS[event.mob.typeId];
				this.broadcastBytes(
					"binary",
					encodeMobImpact({
						mobId: event.mob.id,
						x: event.mob.x,
						y: event.mob.y - stats.feetHeight,
						z: event.mob.z,
						fallDistance: event.fallDistance ?? 0,
					}),
					{},
				);
				if (event.damage !== undefined && event.damage > 0) {
					this.broadcastBytes(
						"binary",
						encodeMobDamage({
							mobId: event.mob.id,
							damage: event.damage,
						}),
						{},
					);
				}
			} else {
				this.broadcastBytes("binary", encodeMobDespawn(event.mob.id), {});
			}
		}
		this.spawnMobDeathDrops();
		this.mobTickAccum += deltaMs;
		if (this.mobTickAccum >= MOB_UPDATE_INTERVAL) {
			this.mobTickAccum = 0;
			this.writeMobUpdateBatch();
		}

		const itemEvents = this.itemSim.tick(deltaMs);
		for (let i = 0; i < itemEvents.length; i++) {
			this.broadcastBytes(
				"binary",
				encodeItemDespawn(itemEvents[i].item.id),
				{},
			);
		}
		this.itemTickAccum += deltaMs;
		if (this.itemTickAccum >= ITEM_UPDATE_INTERVAL) {
			this.itemTickAccum = 0;
			this.writeItemUpdateBatch();
		}

		// Authoritative water simulation — process this tick's due water updates.
		// The scheduler drains one ring-bucket per frame; processWaterUpdate flows
		// water and reschedules neighbors. Block changes are written to the world
		// cache synchronously and broadcast to clients so their meshes update.
		this.waterScheduler.processFrame();
		// The active chunk set is rebuilt at most every RANDOM_TICK_
		// COLLECT_INTERVAL_MS (or on a chunk-boundary crossing); the engine
		// still samples it on every tick.
		this.refreshRandomTickChunks();
		this.randomTickEngine.tick(this.randomTickChunkScratch);
		this.broadcastWaterEdits();

		// Authoritative smelting. Runs on a fixed 20 Hz step rather than the frame
		// delta so a stutter cannot accelerate a smelt, and only active stations
		// are visited.
		this.stationTickAccum += deltaMs;
		while (this.stationTickAccum >= STATION_TICK_MS) {
			this.stationTickAccum -= STATION_TICK_MS;
			this.tickStations();
		}

		// Engine optimization: Single pass over players for state batch and save logic
		const stateScratch = this.statesScratch;
		const statePool = this.statePool;
		let stateIdx = 0;

		for (const p of this.players.values()) {
			if (
				p.saveDirty &&
				this.playersReady.has(p.sessionId) &&
				now - p.lastSaveTime >= PLAYER_SAVE_INTERVAL
			) {
				p.lastSaveTime = now;
				p.saveDirty = false;
				this.cachePlayerPosition(p.name, p.x, p.y, p.z, p.yaw, p.pitch);
				void this.worldStorage
					.savePlayerPosition(p.name, p.x, p.y, p.z, p.yaw, p.pitch)
					.catch((error) => {
						p.saveDirty = true;
						console.error(
							`[VoxelRoom] Position save failed for ${p.name}:`,
							error,
						);
					});
			}

			if (!p.dirty && !fullSnapshotDue) continue;

			let slot = statePool[stateIdx];
			if (!slot) {
				slot = { index: 0, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, animation: 0 };
				statePool[stateIdx] = slot;
			}
			slot.index = p.index;
			slot.x = p.x;
			slot.y = p.y;
			slot.z = p.z;
			slot.yaw = p.yaw;
			slot.pitch = p.pitch;
			slot.animation = p.animation;
			stateScratch[stateIdx++] = slot;
			p.dirty = false;
		}

		stateScratch.length = stateIdx;
		if (stateIdx === 0) return;

		this.tickEncoder.reset();
		writePlayerStateBatch(this.tickEncoder, stateScratch, this.stateSequence++);
		this.broadcastBytes("binary", this.tickEncoder.getBytes(), {});
	}

	private sendFullPlayerSnapshot(client: Client): void {
		const scratch = this.statesScratch;
		let idx = 0;
		for (const p of this.players.values()) {
			if (p.sessionId === client.sessionId) continue;
			let slot = this.statePool[idx];
			if (!slot) {
				slot = { index: 0, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, animation: 0 };
				this.statePool[idx] = slot;
			}
			slot.index = p.index;
			slot.x = p.x;
			slot.y = p.y;
			slot.z = p.z;
			slot.yaw = p.yaw;
			slot.pitch = p.pitch;
			slot.animation = p.animation;
			scratch[idx++] = slot;
		}
		scratch.length = idx;
		if (idx === 0) return;

		this.tickEncoder.reset();
		// A join snapshot must CONSUME a sequence value, not reuse the pending
		// one: if the next tick broadcast carried the same number, the joining
		// client would reject it as stale and never see the player move again.
		writePlayerStateBatch(this.tickEncoder, scratch, this.stateSequence++);
		client.sendBytes("binary", this.tickEncoder.getBytes());
	}

	/** Send every active server mob to a single (newly-joined) client. */
	private sendFullMobSnapshot(client: Client): void {
		for (const mob of this.mobSim.getActiveMobs()) {
			client.sendBytes(
				"binary",
				encodeMobSpawn(mob.id, mob.typeId, mob.x, mob.y, mob.z, mob.yaw),
			);
		}
	}

	/**
	 * Spawn food drops for mobs that died since the last tick (player kills
	 * via MobDamage and server-side fall damage alike). Runs before
	 * itemSim.tick() so fresh drops get physics on the same tick, and uses
	 * the exact ItemDrop broadcast shape so clients render/pick them up
	 * like any other drop.
	 */
	private spawnMobDeathDrops(): void {
		const deaths = this.mobSim.drainDeaths(this.mobDeathScratch);
		for (let i = 0; i < deaths.length; i++) {
			const death = deaths[i];
			const drop = rollMobFoodDrop(death.typeId);
			if (drop) this.spawnDeathDrop(death, drop.itemId, drop.stackSize);

			// Hostile item drops (rotten flesh, bones, arrows).
			const itemDrops = rollMobItemDrops(death.typeId);
			for (let j = 0; j < itemDrops.length; j++) {
				this.spawnDeathDrop(death, itemDrops[j].itemId, itemDrops[j].stackSize);
			}
		}
	}

	private spawnDeathDrop(
		death: { x: number; y: number; z: number },
		itemId: number,
		stackSize: number,
	): void {
		const item = this.itemSim.add(
			itemId,
			stackSize,
			death.x,
			death.y + 0.5,
			death.z,
			(Math.random() - 0.5) * 1.5,
			2,
			(Math.random() - 0.5) * 1.5,
		);
		this.broadcastBytes(
			"binary",
			encodeItemSpawn({
				id: item.id,
				itemId: item.itemId,
				stackSize: item.stackSize,
				x: item.x,
				y: item.y,
				z: item.z,
				vx: item.vx,
				vy: item.vy,
				vz: item.vz,
			}),
			{},
		);
	}

	private writeMobUpdateBatch(): void {
		const mobs = this.mobSim.snapshotInto(this.mobSnapshotScratch);
		const mobCount = mobs.length;
		if (mobCount === 0) return;

		const scratch = this.mobStateScratch;
		for (let i = 0; i < mobCount; i++) {
			const mob = mobs[i];
			let slot = this.mobStatePool[i];
			if (!slot) {
				slot = { mobId: 0, x: 0, y: 0, z: 0, yaw: 0 };
				this.mobStatePool[i] = slot;
			}
			slot.mobId = mob.id;
			slot.x = mob.x;
			slot.y = mob.y;
			slot.z = mob.z;
			slot.yaw = mob.yaw;
			scratch[i] = slot;
		}
		scratch.length = mobCount;

		this.mobUpdateEncoder.reset();
		writeMobUpdateBatch(this.mobUpdateEncoder, scratch);
		this.broadcastBytes("binary", this.mobUpdateEncoder.getBytes(), {});
	}

	private writeItemUpdateBatch(): void {
		const items = this.itemSim.snapshotInto(this.itemSnapshotScratch);
		const itemCount = items.length;
		if (itemCount === 0) return;

		const scratch = this.itemStateScratch;
		for (let i = 0; i < itemCount; i++) {
			const item = items[i];
			let slot = this.itemStatePool[i];
			if (!slot) {
				slot = { id: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 };
				this.itemStatePool[i] = slot;
			}
			slot.id = item.id;
			slot.x = item.x;
			slot.y = item.y;
			slot.z = item.z;
			slot.vx = item.vx;
			slot.vy = item.vy;
			slot.vz = item.vz;
			scratch[i] = slot;
		}
		scratch.length = itemCount;

		// The wire format stores the entry count in one byte, so batches are
		// capped at 255. Split larger snapshots into consecutive messages
		// instead of silently truncating (which would freeze distant items).
		// The window is addressed as [start, end) inside the pooled scratch, so
		// neither branch allocates — the old `scratch.slice()` copied up to 255
		// entries per message on a 10 Hz broadcast.
		if (itemCount <= 255) {
			this.itemUpdateEncoder.reset();
			writeItemUpdateBatch(this.itemUpdateEncoder, scratch);
			this.broadcastBytes("binary", this.itemUpdateEncoder.getBytes(), {});
			return;
		}

		for (let offset = 0; offset < itemCount; offset += 255) {
			this.itemUpdateEncoder.reset();
			writeItemUpdateBatch(this.itemUpdateEncoder, scratch, offset, itemCount);
			this.broadcastBytes("binary", this.itemUpdateEncoder.getBytes(), {});
		}
	}

	/**
	 * Broadcasts water-induced block changes accumulated this tick to all
	 * clients. Uses the existing BlockEditBroadcast wire format with the
	 * reserved sessionId "water" so clients can distinguish server-simulated
	 * flow from player edits. Each change is also recorded in the edit history
	 * so late joiners receive them.
	 */
	private broadcastWaterEdits(): void {
		const changes = this.waterBlockAccess.drainChanges();
		const count = changes.length;
		if (count === 0) return;
		// Water writes go through setCachedBlock too (same buffer swap as a
		// player edit), so they invalidate the pooled random-tick view as well.
		this.randomTickChunksDirty = true;

		const encoder = this.editBroadcastEncoder;
		for (let i = 0; i < count; i++) {
			const c = changes[i];
			const action =
				c.blockId === 0 ? BlockActionType.Break : BlockActionType.Place;
			// Record into the ring buffer for late-join snapshots.
			this.recordBlockEdit({
				sessionId: WATER_EDIT_SESSION_ID,
				x: c.x,
				y: c.y,
				z: c.z,
				blockId: c.blockId,
				blockState: c.blockState,
				action,
			});

			encoder.reset();
			encoder.writeUint8(MessageType.BlockEditBroadcast);
			encoder.writeString(WATER_EDIT_SESSION_ID);
			encoder.writeInt32(c.x);
			encoder.writeInt32(c.y);
			encoder.writeInt32(c.z);
			encoder.writeUint16(c.blockId);
			encoder.writeUint8(c.blockState);
			encoder.writeUint8(action);
			this.broadcastBytes("binary", encoder.getBytes(), {});
		}
	}

	private handleBinaryMessage(client: Client, data: Uint8Array): void {
		if (data.byteLength < 1) return;
		try {
			this.decodeAndHandleBinaryMessage(client, data);
		} catch (error) {
			if (this.recordProtocolViolation(client) === 1) {
				console.warn(
					`[VoxelRoom] Invalid binary packet from ${client.sessionId}:`,
					error,
				);
			}
		}
	}

	private recordProtocolViolation(client: Client): number {
		const count = (this.protocolViolations.get(client.sessionId) ?? 0) + 1;
		this.protocolViolations.set(client.sessionId, count);
		if (count >= MAX_PROTOCOL_VIOLATIONS) {
			this.protocolViolations.delete(client.sessionId);
			void client.leave?.(CLOSE_CODE_WITH_ERROR, "Too many malformed packets");
		}
		return count;
	}

	private isValidPlayerState(state: {
		x: number;
		y: number;
		z: number;
		yaw: number;
		pitch: number;
		animation: number;
	}): boolean {
		return (
			Number.isFinite(state.x) &&
			Number.isFinite(state.y) &&
			Number.isFinite(state.z) &&
			Number.isInteger(state.yaw) &&
			state.yaw >= 0 &&
			state.yaw <= 255 &&
			Number.isInteger(state.pitch) &&
			state.pitch >= 0 &&
			state.pitch <= 255 &&
			Number.isInteger(state.animation) &&
			state.animation >= 0 &&
			state.animation <= 255 &&
			withinWorldBoundary(state.x, state.y, state.z)
		);
	}

	private isValidBlockEdit(edit: {
		x: number;
		y: number;
		z: number;
		blockId: number;
		blockState: number;
		action: number;
	}): boolean {
		return (
			Number.isSafeInteger(edit.x) &&
			Number.isSafeInteger(edit.y) &&
			Number.isSafeInteger(edit.z) &&
			withinWorldBoundary(edit.x, edit.y, edit.z) &&
			Number.isInteger(edit.blockId) &&
			edit.blockId >= 0 &&
			edit.blockId <= MAX_BLOCK_ID &&
			Number.isInteger(edit.blockState) &&
			edit.blockState >= 0 &&
			edit.blockState <= MAX_BLOCK_STATE &&
			(edit.action === BlockActionType.Place ||
				edit.action === BlockActionType.Break)
		);
	}

	private isValidItemDrop(drop: ItemDropData): boolean {
		return (
			Number.isInteger(drop.itemId) &&
			drop.itemId >= 1 &&
			drop.itemId <= MAX_ITEM_ID &&
			Number.isInteger(drop.stackSize) &&
			drop.stackSize >= 1 &&
			drop.stackSize <= MAX_ITEM_STACK &&
			Number.isFinite(drop.x) &&
			Number.isFinite(drop.y) &&
			Number.isFinite(drop.z) &&
			Number.isFinite(drop.vx) &&
			Number.isFinite(drop.vy) &&
			Number.isFinite(drop.vz) &&
			withinWorldBoundary(drop.x, drop.y, drop.z) &&
			Math.abs(drop.vx) <= MAX_ITEM_VELOCITY &&
			Math.abs(drop.vy) <= MAX_ITEM_VELOCITY &&
			Math.abs(drop.vz) <= MAX_ITEM_VELOCITY
		);
	}

	private isValidChunkRequest(
		cx: number,
		cy: number,
		cz: number,
		lod: number,
		cachedVersion: number,
	): boolean {
		return (
			Number.isSafeInteger(cx) &&
			Number.isSafeInteger(cy) &&
			Number.isSafeInteger(cz) &&
			Math.abs(cx) <= MAX_CHUNK_COORD &&
			Math.abs(cy) <= MAX_CHUNK_COORD &&
			Math.abs(cz) <= MAX_CHUNK_COORD &&
			lod === 0 &&
			Number.isInteger(cachedVersion) &&
			cachedVersion >= 0 &&
			cachedVersion <= 0xffffffff
		);
	}

	private sendBlockEditRejected(
		client: Client,
		edit: {
			x: number;
			y: number;
			z: number;
			blockId: number;
			blockState: number;
			action: number;
		},
		reason: number,
	): void {
		client.sendBytes(
			"binary",
			encodeBlockEditRejected({
				x: edit.x,
				y: edit.y,
				z: edit.z,
				blockId: edit.blockId,
				blockState: edit.blockState,
				action: edit.action,
				reason,
			}),
		);
	}

	private recordBlockEdit(edit: BlockEditData): void {
		const index =
			(this.blockEditStart + this.blockEditCount) % MAX_STORED_EDITS;
		if (this.blockEditCount < MAX_STORED_EDITS) {
			this.blockEdits[index] = edit;
			this.blockEditCount++;
		} else {
			this.blockEdits[this.blockEditStart] = edit;
			this.blockEditStart = (this.blockEditStart + 1) % MAX_STORED_EDITS;
		}
	}

	private getBlockEditHistory(): BlockEditData[] {
		const history = new Array<BlockEditData>(this.blockEditCount);
		for (let i = 0; i < this.blockEditCount; i++) {
			history[i] =
				this.blockEdits[(this.blockEditStart + i) % MAX_STORED_EDITS]!;
		}
		return history;
	}

	/**
	 * Authoritative single-voxel edit shared by the BlockEdit and Explosion
	 * handlers: history ring (join snapshot), persistence queue, cache write
	 * (immediate MobSimulation visibility), and mob notification.
	 */
	private applyServerEdit(
		sessionId: string,
		x: number,
		y: number,
		z: number,
		blockId: number,
		blockState: number,
		action: number,
	): BlockEditData {
		const storedEdit: BlockEditData = {
			sessionId,
			x,
			y,
			z,
			blockId,
			blockState,
			action,
		};
		this.recordBlockEdit(storedEdit);

		const cx = x >> 5;
		const cy = y >> 5;
		const cz = z >> 5;
		const key = packChunkKeyFast(cx, cy, cz);
		let editMap = this.pendingChunkEdits.get(key);
		if (!editMap) {
			editMap = new Map();
			this.pendingChunkEdits.set(key, editMap);
		}

		const lx = x & 31;
		const ly = y & 31;
		const lz = z & 31;
		const voxelIndex = lx + (ly << 5) + (lz << 10);

		const prev = editMap.get(voxelIndex);
		if (prev) this.releaseEditEntry(prev);
		const entry = this.acquireEditEntry();
		entry.x = x;
		entry.y = y;
		entry.z = z;
		entry.blockId = blockId;
		entry.blockState = blockState;
		editMap.set(voxelIndex, entry);
		this.dirtyChunks.add(key);
		this.scheduleChunkFlush();
		// Make the edit visible to MobSimulation immediately — otherwise
		// TickBlockSampler.getCachedChunkBlocks() keeps returning the old
		// block for up to 500 ms (flush debounce), so mobs hover after
		// their support is mined in multiplayer.
		const cached = this.worldStorage.setCachedBlock(
			x,
			y,
			z,
			blockId,
			blockState,
		);
		// A copy-on-write/widen swaps the cached buffer the random-tick pool
		// may still be holding — force a rebuild before the next sample.
		if (cached) this.randomTickChunksDirty = true;
		this.mobSim.notifyBlockEdit(x, y, z, blockId);

		// Player edits must wake the authoritative water simulation. Without
		// this, a placed source only flows on the editing client; the server
		// keeps (and persists) the unflowed source, so flowing water vanishes
		// after a reload.
		if (cached) {
			if (action === BlockActionType.Place) {
				this.waterSim.scheduleBlockPlaceWaterUpdates(x, y, z, blockId);
			} else if (action === BlockActionType.Break) {
				this.waterSim.scheduleBlockBreakWaterUpdates(x, y, z);
				this.waterSim.checkNewInfiniteSource(x, y, z);
			}
		}

		return storedEdit;
	}

	/**
	 * Rebuild `randomTickChunkScratch` when it has gone stale.
	 *
	 * Rebuilding scans 5×5×5 chunks per player on every call, so it is
	 * throttled: at most once per RANDOM_TICK_COLLECT_INTERVAL_MS, plus an
	 * immediate rebuild as soon as any player's chunk center leaves the set
	 * recorded by the previous rebuild (i.e. crossed a 32-block boundary).
	 * The set itself is still sampled by `randomTickEngine` every tick.
	 */
	private refreshRandomTickChunks(): void {
		const now = performance.now();
		if (
			this.randomTickChunksDirty ||
			now - this.randomTickCollectMs >=
				VoxelRoom.RANDOM_TICK_COLLECT_INTERVAL_MS
		) {
			this.collectRandomTickChunks(now);
			return;
		}

		const centers = this.randomTickCenterKeys;
		for (const player of this.players.values()) {
			const key = packChunkKeyFast(
				Math.floor(player.x / CHUNK_SIZE),
				Math.floor(player.y / CHUNK_SIZE),
				Math.floor(player.z / CHUNK_SIZE),
			);
			if (!centers.has(key)) {
				this.collectRandomTickChunks(now);
				return;
			}
		}
	}

	/** Build the server's simulation-distance chunk view for random ticks. */
	private collectRandomTickChunks(now = performance.now()): DenseRandomTickChunk[] {
		const chunks = this.randomTickChunkScratch;
		const pool = this.randomTickChunkPool;
		const seen = this.randomTickChunkKeys;
		const centers = this.randomTickCenterKeys;
		const prevCount = chunks.length;
		chunks.length = 0;
		seen.clear();
		centers.clear();
		this.randomTickCollectMs = now;
		this.randomTickChunksDirty = false;

		for (const player of this.players.values()) {
			const centerX = Math.floor(player.x / CHUNK_SIZE);
			const centerY = Math.floor(player.y / CHUNK_SIZE);
			const centerZ = Math.floor(player.z / CHUNK_SIZE);
			centers.add(packChunkKeyFast(centerX, centerY, centerZ));

			for (let cy = centerY - 2; cy <= centerY + 2; cy++) {
				for (let cz = centerZ - 2; cz <= centerZ + 2; cz++) {
					for (let cx = centerX - 2; cx <= centerX + 2; cx++) {
						const key = packChunkKeyFast(cx, cy, cz);
						if (seen.has(key)) continue;

						const blocks = this.worldStorage.getCachedChunkBlocks(cx, cy, cz);
						if (!blocks) continue;

						seen.add(key);
						const index = chunks.length;
						let chunk = pool[index];
						if (!chunk) {
							chunk = {
								chunkX: cx,
								chunkY: cy,
								chunkZ: cz,
								isLoaded: true,
								hasVoxelData: true,
								blocks,
								getBlock: getDenseRandomTickBlock,
							};
							pool[index] = chunk;
						} else {
							chunk.chunkX = cx;
							chunk.chunkY = cy;
							chunk.chunkZ = cz;
							chunk.blocks = blocks;
						}

						chunks[index] = chunk;
					}
				}
			}
		}

		/*
		 * Release chunk TypedArrays no longer in simulation range. Without
		 * this, every pooled wrapper would keep its last 32–64 KB block
		 * buffer alive forever, pinning evicted chunks in memory and defeating
		 * worldStorage's LRU cache.
		 */
		for (let i = chunks.length; i < prevCount; i++) {
			pool[i].blocks = VoxelRoom.EMPTY_BLOCKS;
		}
		return chunks;
	}

	/**
	 * Authoritative block lookup for explosion collection. Uncached chunks
	 * read as air (never delete blind) — the lighting client already removed
	 * those blocks locally and its chunk data will converge on flush/reload.
	 */
	private getAuthoritativeBlock(x: number, y: number, z: number): number {
		const cx = Math.floor(x / CHUNK_SIZE);
		const cy = Math.floor(y / CHUNK_SIZE);
		const cz = Math.floor(z / CHUNK_SIZE);
		const blocks = this.worldStorage.getCachedChunkBlocks(cx, cy, cz);
		if (!blocks) return 0;

		const lx = x - cx * CHUNK_SIZE;
		const ly = y - cy * CHUNK_SIZE;
		const lz = z - cz * CHUNK_SIZE;
		return unpackBlockId(blocks[lx + (ly << CHUNK_SHIFT) + (lz << 10)]);
	}

	private estimateChunkBytes(c: StoredChunkData): number {
		let size = 12 + 4 + 1;
		if (c.isUniform) size += 2;
		else if (c.palette) size += 2 + c.palette.length * 2 + c.blocks.byteLength;
		else size += c.blocks.byteLength;
		return size + 4 + c.light.length;
	}

	/**
	 * Serialize a stored chunk for the wire (cache miss path).
	 *
	 * The palette is copied into a reusable scratch buffer and handed over as
	 * a `subarray` view: `serializeVoxelData` copies it into the result
	 * synchronously, so the old `Uint16Array.from(c.palette)` allocation per
	 * miss is gone.
	 */
	private serializeStored(c: StoredChunkData): Uint8Array {
		const palette = c.palette;
		let paletteArr: Uint16Array | null = null;
		if (palette) {
			const scratch = this.paletteScratch;
			const length = palette.length;
			if (length <= scratch.length) {
				for (let i = 0; i < length; i++) scratch[i] = palette[i];
				paletteArr = scratch.subarray(0, length);
			} else {
				// Defensive: the chunk codec caps palettes at 16 entries, so this
				// only guards a hand-edited/foreign blob from being truncated.
				paletteArr = Uint16Array.from(palette);
			}
		}
		return serializeVoxelData(
			c.blocks,
			paletteArr,
			c.isUniform,
			c.uniformBlockId,
			c.light,
			false,
			c.version,
		);
	}

	private async sendChunkDataBatch(
		client: Client,
		chunks: StoredChunkData[],
	): Promise<void> {
		const count = chunks.length;
		if (count === 0) return;

		// Loopback (no wire) or an unsupported codec both send raw.
		if (this.deflateChunks === false || !deflateSupported()) {
			let groupStart = 0;
			let size = 0;

			for (let i = 0; i < count; i++) {
				const chunk = chunks[i];

				// Defensive check. This should never trigger after fixing ownership.
				if (chunk === undefined) {
					console.error(
						`[VoxelRoom] Undefined chunk in uncompressed batch at index ${i}/${count}`,
					);
					continue;
				}

				const chunkSize = this.estimateChunkBytes(chunk);

				if (groupStart < i && size + chunkSize > CHUNK_BATCH_BYTE_LIMIT) {
					client.sendBytes(
						"binary",
						this.encodeChunkBatch(chunks, groupStart, i),
					);

					groupStart = i;
					size = 0;
				}

				size += chunkSize;
			}

			if (groupStart < count) {
				client.sendBytes(
					"binary",
					this.encodeChunkBatch(chunks, groupStart, count),
				);
			}

			return;
		}

		/*
		 * Critical: await compression and sending before the caller is allowed to
		 * clear or recycle the chunks array.
		 */
		await this.sendChunkDataBatchDeflated(client, chunks);
	}

	private async sendChunkDataBatchDeflated(
		client: Client,
		chunks: StoredChunkData[],
	): Promise<void> {
		const count = chunks.length;
		if (count === 0) return;

		const payloads = new Array<Uint8Array>(count);
		const origLens = new Array<number>(count);
		const sizes = new Array<number>(count);

		await runWithConcurrency(chunks, 4, async (chunk, index): Promise<void> => {
			/*
			 * This guard produces a useful error if another caller passes a
			 * sparse or prematurely-cleared array.
			 */
			if (chunk === undefined) {
				throw new Error(
					`Undefined chunk at index ${index}/${count} during deflate`,
				);
			}

			await this.deflateSingleChunk(chunk, payloads, origLens, sizes, index);
		});

		let groupStart = 0;
		let groupSize = 0;

		for (let i = 0; i < count; i++) {
			const chunkSize = sizes[i];

			if (groupStart < i && groupSize + chunkSize > CHUNK_BATCH_BYTE_LIMIT) {
				client.sendBytes(
					"binary",
					this.encodeDeflatedChunkBatch(
						payloads,
						origLens,
						chunks,
						groupStart,
						i,
					),
				);

				groupStart = i;
				groupSize = 0;
			}

			groupSize += chunkSize;
		}

		if (groupStart < count) {
			client.sendBytes(
				"binary",
				this.encodeDeflatedChunkBatch(
					payloads,
					origLens,
					chunks,
					groupStart,
					count,
				),
			);
		}
	}

	private async deflateSingleChunk(
		c: StoredChunkData,
		payloads: Uint8Array[],
		origLens: number[],
		sizes: number[],
		i: number,
	): Promise<void> {
		const key = packChunkKeyFast(c.chunkX, c.chunkY, c.chunkZ);
		const cached = this.getWireEntry(key, c.version);
		if (cached) {
			payloads[i] = cached.payload;
			origLens[i] = cached.origLen;
			sizes[i] = 24 + cached.payload.byteLength;
			return;
		}

		// Coalesce with an in-flight deflate for the same chunk version.
		let inflight = this.wireInflight.get(key);
		if (inflight !== undefined && inflight.version !== c.version) {
			inflight = undefined;
		}

		if (inflight === undefined) {
			const version = c.version;
			const promise = (async () => {
				const blob = this.serializeStored(c);
				const deflated = await deflate(blob);
				const entry = {
					version,
					origLen: blob.byteLength,
					payload: deflated,
				};
				this.setWireEntry(key, entry);
				return entry;
			})();

			const created = { version, promise };
			this.wireInflight.set(key, created);

			// Settle cleanup: handle both outcomes so the derived promise
			// never becomes an unhandled rejection.
			const settle = (): void => {
				if (this.wireInflight.get(key) === created) {
					this.wireInflight.delete(key);
				}
			};
			promise.then(settle, settle);

			inflight = created;
		}

		const entry = await inflight.promise;
		payloads[i] = entry.payload;
		origLens[i] = entry.origLen;
		sizes[i] = 24 + entry.payload.byteLength;
	}

	private encodeChunkBatch(
		chunks: StoredChunkData[],
		start: number,
		end: number,
	): Uint8Array {
		const enc = this.chunkBatchEncoder;
		enc.reset();
		enc.writeUint8(MessageType.ChunkDataBatch);
		enc.writeUint16(Math.min(end - start, 65535));
		for (let i = start; i < end; i++) {
			const c = chunks[i];
			enc.writeInt32(c.chunkX);
			enc.writeInt32(c.chunkY);
			enc.writeInt32(c.chunkZ);
			enc.writeUint32(c.version);
			const denseU16 =
				!c.isUniform && !c.palette && c.blocks instanceof Uint16Array;
			let flags = 0;
			if (c.isUniform) flags |= 1;
			if (c.palette) flags |= 2;
			if (denseU16) flags |= 4;
			enc.writeUint8(flags);
			if (c.isUniform) {
				enc.writeUint16(c.uniformBlockId);
			} else if (c.palette) {
				enc.writeUint16(c.palette.length);
				for (let j = 0; j < c.palette.length; j++)
					enc.writeUint16(c.palette[j]);
				enc.writeBytes(c.blocks as Uint8Array);
			} else {
				const b = c.blocks;
				enc.writeBytes(
					b instanceof Uint16Array
						? new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
						: b,
				);
			}
			enc.writeUint32(c.light.length);
			enc.writeBytes(c.light);
		}
		return enc.getBytes();
	}

	private encodeDeflatedChunkBatch(
		payloads: readonly Uint8Array[],
		origLens: readonly number[],
		chunks: readonly StoredChunkData[],
		start: number,
		end: number,
	): Uint8Array {
		const enc = this.chunkBatchEncoder;
		enc.reset();
		enc.writeUint8(MessageType.ChunkDataDeflatedBatch);
		enc.writeUint16(Math.min(end - start, 65535));
		for (let i = start; i < end; i++) {
			const c = chunks[i];
			enc.writeInt32(c.chunkX);
			enc.writeInt32(c.chunkY);
			enc.writeInt32(c.chunkZ);
			enc.writeUint32(c.version);
			enc.writeUint32(payloads[i].byteLength);
			enc.writeUint32(origLens[i]);
			enc.writeBytes(payloads[i]);
		}
		return enc.getBytes();
	}

	private decodeAndHandleBinaryMessage(client: Client, data: Uint8Array): void {
		const dec = this.decoder;
		dec.setBuffer(data);
		const msgType = dec.readUint8();

		switch (msgType) {
			case MessageType.PlayerState: {
				const state = dec.readPlayerStateInto(this.stateScratch);
				const player = this.players.get(client.sessionId);
				if (player && this.isValidPlayerState(state)) {
					player.x = state.x;
					player.y = state.y;
					player.z = state.z;
					player.yaw = state.yaw;
					player.pitch = state.pitch;
					player.animation = state.animation;
					player.dirty = true;
					player.saveDirty = true;
				}
				break;
			}

			case MessageType.HeldItemSelect: {
				if (dec.remaining !== 3)
					throw new Error("Invalid held item selection length");
				const selection = decodeHeldItemSelectInto(
					dec,
					this.heldItemSelectionScratch,
				);
				const player = this.players.get(client.sessionId);
				if (!player) return;
				if (!isValidHeldItemSelection(selection)) return;
				if (
					player.heldItemId === selection.itemId &&
					player.heldItemBlockState === selection.blockState
				) {
					return;
				}
				player.heldItemId = selection.itemId;
				player.heldItemBlockState = selection.blockState;
				this.broadcastBytes(
					"binary",
					encodePlayerHeldItem({
						index: player.index,
						itemId: selection.itemId,
						blockState: selection.blockState,
					}),
					{},
				);
				break;
			}

			case MessageType.SkinUpload: {
				const player = this.players.get(client.sessionId);
				if (!player) break;

				const len = dec.readUint16();
				if (len === 0 || len > MAX_SKIN_BYTES) {
					throw new Error(`skin upload out of range: ${len} bytes`);
				}
				const png = dec.readBytes(len);
				if (!isPngBytes(png)) {
					throw new Error("skin upload is not a PNG");
				}

				// Session-scoped: store and relay to everyone else. Late joiners
				// get it via the onJoin snapshot.
				player.skin = png;
				this.broadcastBytes(
					"binary",
					encodePlayerSkin({ index: player.index, png }),
					{ except: client },
				);
				break;
			}

			case MessageType.BlockEdit: {
				const edit = dec.readBlockEditInto(this.editScratch);
				const player = this.players.get(client.sessionId);
				if (!player) {
					this.sendBlockEditRejected(
						client,
						edit,
						BlockEditRejectReason.NotAPlayer,
					);
					return;
				}
				if (!this.isValidBlockEdit(edit)) {
					this.sendBlockEditRejected(
						client,
						edit,
						BlockEditRejectReason.InvalidEdit,
					);
					return;
				}

				const dx = edit.x - player.x;
				const dy = edit.y - player.y;
				const dz = edit.z - player.z;
				const distSq = dx * dx + dy * dy + dz * dz;
				const maxReachSq = this.config.maxReach * this.config.maxReach;
				if (distSq > maxReachSq) {
					this.warnReachRejected(client.sessionId, "Block edit", distSq);
					this.sendBlockEditRejected(
						client,
						edit,
						BlockEditRejectReason.TooFar,
					);
					return;
				}

				// Capture the pre-edit block so a broken crate can scatter its
				// server-owned contents (clients never see crate inventories).
				const preEditBlock = this.getAuthoritativeBlock(edit.x, edit.y, edit.z);
				const brokeCrate =
					edit.action === BlockActionType.Break &&
					preEditBlock === BlockType.WoodCrate;
				const brokeStation =
					edit.action === BlockActionType.Break &&
					stationKindForBlock(preEditBlock) !== undefined;
				const blockId =
					edit.action === BlockActionType.Break ? 0 : edit.blockId;
				const blockState =
					edit.action === BlockActionType.Break ? 0 : edit.blockState;
				const storedEdit = this.applyServerEdit(
					client.sessionId,
					edit.x,
					edit.y,
					edit.z,
					blockId,
					blockState,
					edit.action,
				);
				if (brokeCrate) this.scatterContainerContents(edit.x, edit.y, edit.z);
				if (brokeStation) this.scatterStationContents(edit.x, edit.y, edit.z);

				this.editBroadcastEncoder.reset();
				this.editBroadcastEncoder.writeUint8(MessageType.BlockEditBroadcast);
				this.editBroadcastEncoder.writeString(storedEdit.sessionId);
				this.editBroadcastEncoder.writeInt32(storedEdit.x);
				this.editBroadcastEncoder.writeInt32(storedEdit.y);
				this.editBroadcastEncoder.writeInt32(storedEdit.z);
				this.editBroadcastEncoder.writeUint16(storedEdit.blockId);
				this.editBroadcastEncoder.writeUint8(storedEdit.blockState);
				this.editBroadcastEncoder.writeUint8(storedEdit.action);
				this.broadcastBytes("binary", this.editBroadcastEncoder.getBytes(), {
					except: client,
				});
				break;
			}

			case MessageType.Explosion: {
				const boom = decodeExplosionInto(dec, this.explosionScratch);
				const player = this.players.get(client.sessionId);
				if (!player) break;

				if (
					!Number.isFinite(boom.x) ||
					!Number.isFinite(boom.y) ||
					!Number.isFinite(boom.z) ||
					Math.abs(boom.x) > WORLD_BOUNDARY ||
					Math.abs(boom.y) > WORLD_BOUNDARY ||
					Math.abs(boom.z) > WORLD_BOUNDARY ||
					!Number.isFinite(boom.radius) ||
					boom.radius <= 0 ||
					boom.radius > MAX_EXPLOSION_RADIUS
				) {
					break;
				}

				// The blast center gets fuse-travel slack (primed TNT moves
				// during its 4s fuse and the player can run away), but the
				// crater itself is server-computed and radius-capped — so no
				// per-block reach check is needed or wanted here.
				const dx = boom.x - player.x;
				const dy = boom.y - player.y;
				const dz = boom.z - player.z;
				const distSq = dx * dx + dy * dy + dz * dz;
				const maxDist = this.config.maxReach + EXPLOSION_REACH_SLACK;
				if (distSq > maxDist * maxDist) {
					this.warnReachRejected(client.sessionId, "Explosion", distSq);
					break;
				}

				const { destroy, chain } = collectExplosionTargets(
					boom.x,
					boom.y,
					boom.z,
					boom.radius,
					(x, y, z) => this.getAuthoritativeBlock(x, y, z),
				);

				// The server has no fuse/entity sim: chained TNT vaporizes
				// immediately. The lighting client's local sim still ripples
				// and sends follow-up Explosion messages for the cascade.
				/*
				 * Every target becomes exactly one edit, so the batch header is
				 * known before the first edit is applied — even a radius-8 blast
				 * is bounded by its 17³ candidate cube (4,913 < 65535). The
				 * crater is therefore encoded straight into the shared chunk
				 * batch encoder instead of collecting a BlockEditData[] for
				 * encodeBlockEditBatch() to allocate a second encoder around.
				 * The payload still goes out after the scatter broadcasts, which
				 * is the order clients saw before.
				 */
				const editCount = destroy.length + chain.length;
				const enc = this.chunkBatchEncoder;
				enc.reset();
				enc.writeUint8(MessageType.BlockEditBatch);
				enc.writeUint16(editCount);
				enc.reserve(editCount * BLOCK_EDIT_ENTRY_BYTES);

				const crates = this.explosionCrateScratch;
				const stations = this.explosionStationScratch;
				crates.length = 0;
				stations.length = 0;

				/*
				 * `target.blockId` is the block collectExplosionTargets just read
				 * at this coordinate: re-querying getAuthoritativeBlock here
				 * doubled the lookups per crater block (~2,144 for radius 8) and
				 * could only ever disagree if an earlier target in the same blast
				 * had already overwritten it. Crate/station hits go into flat
				 * x/y/z triples so a blast does not allocate an object each.
				 */
				const collectCrater = (targets: typeof destroy): void => {
					for (const target of targets) {
						const preBlock = target.blockId;
						if (preBlock === BlockType.WoodCrate) {
							crates.push(target.x, target.y, target.z);
						} else if (stationKindForBlock(preBlock) !== undefined) {
							stations.push(target.x, target.y, target.z);
						}
						const storedEdit = this.applyServerEdit(
							client.sessionId,
							target.x,
							target.y,
							target.z,
							0,
							0,
							BlockActionType.Break,
						);
						enc.writeInt32(storedEdit.x);
						enc.writeInt32(storedEdit.y);
						enc.writeInt32(storedEdit.z);
						enc.writeUint16(storedEdit.blockId);
						enc.writeUint8(storedEdit.blockState);
						enc.writeUint8(storedEdit.action);
					}
				};
				collectCrater(destroy);
				collectCrater(chain);
				for (let i = 0; i < crates.length; i += 3) {
					this.scatterContainerContents(crates[i], crates[i + 1], crates[i + 2]);
				}
				for (let i = 0; i < stations.length; i += 3) {
					this.scatterStationContents(
						stations[i],
						stations[i + 1],
						stations[i + 2],
					);
				}

				if (editCount > 0) {
					this.broadcastBytes("binary", enc.getBytes(), { except: client });
				}

				/*
				 * Authoritative explosion record, broadcast to EVERYONE.
				 *
				 * The crater's block edits go to everyone EXCEPT the sender, who
				 * already applied them locally. This record goes to everyone
				 * INCLUDING the sender, because it carries things the block
				 * edits cannot express:
				 *
				 * - eventId: makes the whole event idempotent. Without it a
				 *   redelivered packet replays every particle, sound and flash.
				 * - seed: lets each client derive identical particles. Currently
				 *   each client's debris is an artifact of how IT happened to
				 *   batch the block edits, so no two clients see the same blast.
				 *
				 * Sent AFTER the block edits so a client has the crater by the
				 * time it renders the explosion.
				 */
				this.explosionSequence = (this.explosionSequence + 1) >>> 0;

				// Seed from the id plus the centre, so two blasts at the same
				// place in the same room still look different.
				const blastSeed =
					(this.explosionSequence * 2654435761 +
						Math.round(boom.x * 16) * 73856093 +
						Math.round(boom.y * 16) * 19349663 +
						Math.round(boom.z * 16) * 83492791) >>>
					0;

				this.broadcastBytes(
					"binary",
					encodeExplosionBroadcast({
						x: boom.x,
						y: boom.y,
						z: boom.z,
						radius: boom.radius,
						eventId: this.explosionSequence,
						seed: blastSeed,
					}),
					{},
				);

				// Authoritative mob damage: MP clients simulate no local mobs
				// (empty registry — mobs are server-owned), so without this,
				// explosions would never hurt mobs in multiplayer. Hit FX goes
				// to EVERYONE including the sender, which simulates nothing
				// locally for server mobs. Kills resolve through the mob tick
				// (despawn + food drops) like the MobDamage path.
				const blastMobs = this.mobSim.snapshotInto(this.mobSnapshotScratch);
				const mobDamages = blastMobDamages(
					blastMobs,
					boom.x,
					boom.y,
					boom.z,
					boom.radius,
					TNT_MAX_DAMAGE,
				);
				for (let i = 0; i < blastMobs.length; i++) {
					const mobDamage = mobDamages[i];
					if (mobDamage <= 0) continue;

					const target = blastMobs[i];
					const killed = this.mobSim.damageMob(target.id, mobDamage);
					this.broadcastBytes(
						"binary",
						encodeMobDamage({ mobId: target.id, damage: mobDamage }),
						{},
					);
					if (killed) {
						this.broadcastBytes("binary", encodeMobDespawn(target.id), {});
					}
				}
				break;
			}

			case MessageType.TntIgnite: {
				const ignite = decodeTntIgniteInto(dec, this.tntIgniteScratch);
				const player = this.players.get(client.sessionId);
				if (!player) break;

				if (
					!Number.isFinite(ignite.x) ||
					!Number.isFinite(ignite.y) ||
					!Number.isFinite(ignite.z) ||
					Math.abs(ignite.x) > WORLD_BOUNDARY ||
					Math.abs(ignite.y) > WORLD_BOUNDARY ||
					Math.abs(ignite.z) > WORLD_BOUNDARY ||
					!Number.isFinite(ignite.fuse) ||
					ignite.fuse <= 0 ||
					ignite.fuse > MAX_TNT_FUSE ||
					!Number.isFinite(ignite.radius) ||
					ignite.radius <= 0 ||
					ignite.radius > MAX_EXPLOSION_RADIUS
				) {
					break;
				}

				// Ignition happens at E-press aim range; only slack for stale
				// positions. Block state is deliberately NOT checked: the
				// igniter's own Break is processed first and would race it.
				// Receivers spawn a cosmetic entity (bounce/flash/fuse + FX);
				// only the lighting client's Explosion message edits the world.
				const maxDist = this.config.maxReach + TNT_IGNITE_REACH_SLACK;
				if (
					!withinReach(
						ignite.x,
						ignite.y,
						ignite.z,
						player.x,
						player.y,
						player.z,
						maxDist * maxDist,
					)
				)
					break;

				this.broadcastBytes("binary", encodeTntIgnite(ignite), {
					except: client,
				});
				break;
			}

			case MessageType.ChunkRequest: {
				const req = dec.readChunkRequestInto(this.chunkRequestScratch);
				if (
					!this.isValidChunkRequest(
						req.cx,
						req.cy,
						req.cz,
						req.lod,
						req.cachedVersion,
					)
				)
					break;
				void this.handleChunkRequest(
					client,
					req.cx,
					req.cy,
					req.cz,
					req.cachedVersion,
				);
				break;
			}

			case MessageType.ChunkRequestBatch: {
				this.handleChunkRequestBatchMessage(client, dec);
				break;
			}

			case MessageType.ChatMessage: {
				const player = this.players.get(client.sessionId);
				if (!player) return;

				// The outer dispatcher already consumed the 0x18 type byte.
				// `readChatMessageInto` reads the chat payload (sessionId, name,
				// message) — it delegates to the standalone @b102/chat codec.
				const chat = dec.readChatMessageInto(this.chatScratch);

				// Hand off to the reusable relay: it routes `!` commands and
				// relays plain messages. `name` is the sender's *authoritative*
				// display name from the room's player map (a client cannot
				// impersonate another player), so the relayed frame is signed by
				// the server, not the client's self-declared name.
				this.chatRelay.handleIncoming({
					client,
					sessionId: client.sessionId,
					name: player.name,
					message: chat.message,
				});
				break;
			}

			case MessageType.ItemDrop: {
				const drop = decodeItemDropInto(dec, this.itemDropScratch);
				const player = this.players.get(client.sessionId);
				if (!player) return;
				if (!this.isValidItemDrop(drop)) return;

				const item = this.itemSim.add(
					drop.itemId,
					drop.stackSize,
					drop.x,
					drop.y,
					drop.z,
					drop.vx,
					drop.vy,
					drop.vz,
				);
				this.broadcastBytes(
					"binary",
					encodeItemSpawn({
						id: item.id,
						itemId: item.itemId,
						stackSize: item.stackSize,
						x: item.x,
						y: item.y,
						z: item.z,
						vx: item.vx,
						vy: item.vy,
						vz: item.vz,
					}),
					{},
				);
				break;
			}

			case MessageType.ItemPickup: {
				const pickup = decodeItemPickupInto(dec, this.itemPickupScratch);
				const player = this.players.get(client.sessionId);
				if (!player) return;

				const item = this.itemSim.get(pickup.itemId);
				if (!item) {
					// Tell the picker their optimistic pickup failed so they can
					// roll the phantom stack out of their inventory.
					client.sendBytes(
						"binary",
						encodeItemPickupRejected({
							id: pickup.itemId,
							reason: ItemPickupRejectReason.NotFound,
						}),
					);
					return;
				}

				if (
					!withinReach(
						item.x,
						item.y,
						item.z,
						player.x,
						player.y,
						player.z,
						ITEM_PICKUP_RADIUS_SQ,
					)
				) {
					client.sendBytes(
						"binary",
						encodeItemPickupRejected({
							id: pickup.itemId,
							reason: ItemPickupRejectReason.TooFar,
						}),
					);
					return;
				}

				this.itemSim.remove(pickup.itemId);
				this.broadcastBytes("binary", encodeItemDespawn(pickup.itemId), {});
				break;
			}

			case MessageType.ContainerOpen: {
				const open = decodeContainerOpenInto(dec, this.containerOpenScratch);
				const player = this.players.get(client.sessionId);
				if (!player) return;
				if (!this.isValidContainerCoords(open)) return;
				// Async (LevelDB load-through) — copy coords out of the scratch.
				void this.handleContainerOpen(client, open.x, open.y, open.z);
				break;
			}

			case MessageType.ContainerSetSlot: {
				const write = decodeContainerSetSlotInto(
					dec,
					this.containerSetSlotScratch,
				);
				const player = this.players.get(client.sessionId);
				if (!player) return;
				if (!this.isValidContainerCoords(write)) return;
				this.handleContainerSetSlot(
					client,
					player,
					write.x,
					write.y,
					write.z,
					write.row,
					write.col,
					write.itemId,
					write.stackSize,
				);
				break;
			}

			case MessageType.ContainerClose: {
				const close = decodeContainerCloseInto(dec, this.containerCloseScratch);
				if (!this.players.has(client.sessionId)) return;
				this.removeContainerViewer(
					containerKey(close.x, close.y, close.z),
					client.sessionId,
				);
				break;
			}

			case MessageType.ContainerInsert: {
				const insert = decodeContainerInsertInto(
					dec,
					this.containerInsertScratch,
				);
				if (!this.players.has(client.sessionId)) return;
				if (!this.isValidContainerCoords(insert)) return;
				// Async (LevelDB load-through) — copy the fields out of the
				// scratch before awaiting, the next message reuses it.
				void this.handleContainerInsert(
					insert.x,
					insert.y,
					insert.z,
					insert.itemId,
				);
				break;
			}

			case MessageType.StationOpen: {
				const open = decodeStationOpenInto(dec, this.stationOpenScratch);
				void this.handleStationOpen(client, open.x, open.y, open.z);
				break;
			}

			case MessageType.StationSetSlot: {
				const write = decodeStationSetSlotInto(dec, this.stationSetSlotScratch);
				const player = this.players.get(client.sessionId);
				if (!player) return;
				this.handleStationSetSlot(
					client,
					player,
					write.x,
					write.y,
					write.z,
					write.slot,
					write.itemId,
					write.stackSize,
				);
				break;
			}

			case MessageType.StationClaimResult: {
				const claim = decodeStationClaimResultInto(
					dec,
					this.stationClaimResultScratch,
				);
				const player = this.players.get(client.sessionId);
				if (!player) return;
				this.handleStationClaimResult(
					client,
					player,
					claim.x,
					claim.y,
					claim.z,
				);
				break;
			}

			case MessageType.StationUpgrade: {
				const up = decodeStationUpgradeInto(dec, this.stationUpgradeScratch);
				const player = this.players.get(client.sessionId);
				if (!player) return;
				this.handleStationUpgrade(client, player, up.x, up.y, up.z, up.capTier);
				break;
			}

			case MessageType.MobSpawnRequest: {
				const request = decodeMobSpawnRequestInto(
					dec,
					this.mobSpawnRequestScratch,
				);
				const player = this.players.get(client.sessionId);
				if (!player) return;

				const validRequest =
					Number.isFinite(request.x) &&
					Number.isFinite(request.y) &&
					Number.isFinite(request.z) &&
					withinWorldBoundary(request.x, request.y, request.z);
				if (!validRequest) return;

				if (
					!withinReach(
						request.x,
						request.y,
						request.z,
						player.x,
						player.y,
						player.z,
						MAX_MOB_SPAWN_REQUEST_DIST_SQ,
					)
				) {
					return;
				}

				// Egg mobs are cap-exempt on the server too; the sim validates
				// the typeId and the spawn cell (loaded chunk, non-solid).
				const mob = this.mobSim.spawnEggMob(
					request.typeId,
					request.x,
					request.y,
					request.z,
				);
				if (!mob) return;

				// Broadcast to everyone (including the requester) so all
				// clients render the new mob via RemoteMobManager.
				this.broadcastBytes(
					"binary",
					encodeMobSpawn(mob.id, mob.typeId, mob.x, mob.y, mob.z, mob.yaw),
					{},
				);
				break;
			}

			case MessageType.MobDamage: {
				const damage = decodeMobDamageInto(dec, this.mobDamageScratch);
				const player = this.players.get(client.sessionId);
				if (!player) return;

				// Clamp hostile values; arrows may deal fractional damage (e.g. 0.4).
				if (damage.damage <= 0 || damage.damage > 20) return;

				const mob = this.mobSim.findMob(damage.mobId);
				if (!mob) return;

				if (
					!withinReach(
						mob.x,
						mob.y,
						mob.z,
						player.x,
						player.y,
						player.z,
						MAX_MOB_SPAWN_REQUEST_DIST_SQ,
					)
				) {
					return;
				}

				const killed = this.mobSim.damageMob(damage.mobId, damage.damage);
				// Relay accepted damage as a cosmetic event so every client sees the
				// hit, including clients that do not own the projectile.
				this.broadcastBytes(
					"binary",
					encodeMobDamage({ mobId: damage.mobId, damage: damage.damage }),
					{ except: client },
				);
				if (killed) {
					this.broadcastBytes("binary", encodeMobDespawn(damage.mobId), {});
				}
				break;
			}

			case MessageType.ArrowShoot: {
				const arrow = decodeArrowShootInto(dec, this.arrowShootScratch);
				const player = this.players.get(client.sessionId);
				if (!player) return;

				const speedSq =
					arrow.vx * arrow.vx + arrow.vy * arrow.vy + arrow.vz * arrow.vz;

				const validTrajectory =
					Number.isFinite(arrow.x) &&
					Number.isFinite(arrow.y) &&
					Number.isFinite(arrow.z) &&
					Number.isFinite(arrow.vx) &&
					Number.isFinite(arrow.vy) &&
					Number.isFinite(arrow.vz) &&
					Math.abs(arrow.x) <= WORLD_BOUNDARY &&
					Math.abs(arrow.y) <= WORLD_BOUNDARY &&
					Math.abs(arrow.z) <= WORLD_BOUNDARY &&
					speedSq <= MAX_ARROW_SPEED * MAX_ARROW_SPEED;
				if (!validTrajectory) return;

				// Relay to everyone except the shooter — their own arrow is
				// already simulated locally.
				this.broadcastBytes(
					"binary",
					encodeArrowSpawn({
						x: arrow.x,
						y: arrow.y,
						z: arrow.z,
						vx: arrow.vx,
						vy: arrow.vy,
						vz: arrow.vz,
						arrowType: arrow.arrowType,
					}),
					{ except: client },
				);
				break;
			}

			default:
				if (!this.unknownTypeWarned.has(client.sessionId)) {
					this.unknownTypeWarned.add(client.sessionId);
					console.warn(
						`[VoxelRoom] Unknown message type: 0x${msgType.toString(16)}`,
					);
				}
		}
	}
	private handleChunkRequestBatchMessage(
		client: Client,
		dec: BinaryDecoder,
	): void {
		const encodedCount = dec.readUint16();

		/*
		 * Reject oversized batches instead of decoding only the first records:
		 * the remaining records would stay unread in the packet and desync the
		 * decoder for anything that follows.
		 */
		if (encodedCount > MAX_CHUNK_BATCH) {
			throw new Error(`Chunk request batch too large: ${encodedCount}`);
		}

		if (encodedCount === 0) return;

		const workspace = this.checkoutChunkBatchWorkspace();

		try {
			const uniqueRequests = workspace.uniqueRequests;
			const coords = workspace.coords;
			const keys = workspace.keys;
			const seen = workspace.seen;

			seen.clear();

			let uniqueCount = 0;

			/*
			 * Decode, validate and dedupe straight into the pooled workspace: no
			 * per-message request array and no second pass over the records.
			 * The first request for a coordinate wins, preserving the existing
			 * cached-version behavior.
			 */
			for (let i = 0; i < encodedCount; i++) {
				const cx = dec.readInt32();
				const cy = dec.readInt32();
				const cz = dec.readInt32();
				const lod = dec.readUint8();
				const cachedVersion = dec.readUint32();

				if (!this.isValidChunkRequest(cx, cy, cz, lod, cachedVersion)) {
					continue;
				}

				const key = packChunkKeyFast(cx, cy, cz);

				if (seen.has(key)) continue;
				seen.add(key);

				let unique = uniqueRequests[uniqueCount];
				if (unique === undefined) {
					unique = { cx: 0, cy: 0, cz: 0, lod: 0, cachedVersion: 0 };
					uniqueRequests[uniqueCount] = unique;
				}

				unique.cx = cx;
				unique.cy = cy;
				unique.cz = cz;
				unique.lod = lod;
				unique.cachedVersion = cachedVersion;

				let coord = coords[uniqueCount];
				if (coord === undefined) {
					coord = { cx: 0, cy: 0, cz: 0 };
					coords[uniqueCount] = coord;
				}

				coord.cx = cx;
				coord.cy = cy;
				coord.cz = cz;

				keys[uniqueCount] = key;
				uniqueCount++;
			}

			workspace.uniqueCount = uniqueCount;

			if (uniqueCount === 0) {
				seen.clear();
				this.releaseChunkBatchWorkspace(workspace);
				return;
			}
		} catch (error) {
			this.releaseChunkBatchWorkspace(workspace);
			throw error;
		}

		void this.handleBatchChunkRequest(client, workspace);
	}
	private async ensureEditsApplied(keys: readonly number[]): Promise<void> {
		const keyCount = keys.length;
		if (keyCount === 0) return;

		await this.waitForOverlappingFlush(keys);

		const claimed: Array<{
			key: number;
			editMap: Map<number, PendingBlockEdit>;
		}> = [];

		let claimedCount = 0;

		for (let i = 0; i < keyCount; i++) {
			const key = keys[i];
			const editMap = this.pendingChunkEdits.get(key);

			if (!editMap || editMap.size === 0) continue;

			/*
			 * Only delete the exact map we claimed. JavaScript execution is
			 * synchronous until the next await, but keeping ownership explicit
			 * makes future changes safer.
			 */
			if (this.pendingChunkEdits.get(key) !== editMap) continue;

			this.pendingChunkEdits.delete(key);
			this.dirtyChunks.delete(key);

			claimed[claimedCount++] = { key, editMap };
		}

		if (claimedCount === 0) return;

		try {
			await runWithConcurrency(
				claimed,
				FLUSH_CONCURRENCY,
				async ({ key, editMap }) => {
					/*
					 * unpackChunkKeyFast returns a shared scratch tuple; read the
					 * indices immediately so no destructuring array is allocated and
					 * no later await can observe a clobbered value.
					 */
					const coords = unpackChunkKeyFast(key);
					await this.worldStorage.applyBlockEdits(
						coords[0],
						coords[1],
						coords[2],
						editMap.values(),
					);
				},
			);

			await this.worldStorage.flush();

			for (let i = 0; i < claimedCount; i++) {
				this.releaseEditEntries(claimed[i].editMap);
			}
		} catch (error) {
			for (let i = 0; i < claimedCount; i++) {
				const { key, editMap } = claimed[i];

				let current = this.pendingChunkEdits.get(key);
				if (!current) {
					current = new Map();
					this.pendingChunkEdits.set(key, current);
				}

				/*
				 * Newer edits win. If the same voxel was edited while the claimed
				 * batch was being persisted, do not overwrite that newer edit.
				 */
				for (const [voxelIndex, entry] of editMap) {
					if (current.has(voxelIndex)) {
						this.releaseEditEntry(entry);
					} else {
						current.set(voxelIndex, entry);
					}
				}

				this.dirtyChunks.add(key);
			}

			this.scheduleChunkFlush();
			throw error;
		}
	}

	private isClientActive(client: Client): boolean {
		return (
			!this.disposing &&
			client.state !== CLIENT_STATE_LEAVING &&
			client.state !== CLIENT_STATE_CLOSED &&
			this.players.has(client.sessionId)
		);
	}

	private async handleChunkRequest(
		client: Client,
		cx: number,
		cy: number,
		cz: number,
		cachedVersion: number,
	): Promise<void> {
		if (!this.isClientActive(client)) return;

		try {
			const key = packChunkKeyFast(cx, cy, cz);
			const keyScratch = this.singleChunkKeyScratch;
			keyScratch[0] = key;

			await this.ensureEditsApplied(keyScratch);
			if (!this.isClientActive(client)) return;

			const stored = await this.worldStorage.readChunk(cx, cy, cz);
			if (!this.isClientActive(client)) return;

			const chunk = stored ?? (await this.chunkGen.generateChunk(cx, cy, cz));
			if (!this.isClientActive(client)) return;

			if (stored?.version === cachedVersion) {
				if (DEBUG_ENABLED) {
					debugLog(
						`[VoxelRoom] handleChunkRequest ${cx},${cy},${cz} cachedVersion=${cachedVersion} serverVersion=${stored.version} unchanged`,
					);
				}

				client.sendBytes(
					"binary",
					encodeChunkUnchanged(cx, cy, cz, stored.version),
				);
				return;
			}

			if (DEBUG_ENABLED && stored !== undefined) {
				debugLog(
					`[VoxelRoom] handleChunkRequest ${cx},${cy},${cz} cachedVersion=${cachedVersion} serverVersion=${stored?.version} sendingFullData`,
				);
			}

			if (this.deflateChunks === false || !deflateSupported()) {
				client.sendBytes("binary", encodeChunkData(chunk));
				return;
			}

			const chunkKey = packChunkKeyFast(
				chunk.chunkX,
				chunk.chunkY,
				chunk.chunkZ,
			);

			let entry = this.getWireEntry(chunkKey, chunk.version);
			if (entry === undefined) {
				const blob = this.serializeStored(chunk);
				const payload = await deflate(blob);
				if (!this.isClientActive(client)) return;

				entry = {
					version: chunk.version,
					origLen: blob.byteLength,
					payload,
				};
				this.setWireEntry(chunkKey, entry);
			}

			client.sendBytes(
				"binary",
				encodeChunkDataDeflatedPayload({
					chunkX: chunk.chunkX,
					chunkY: chunk.chunkY,
					chunkZ: chunk.chunkZ,
					version: chunk.version,
					origLen: entry.origLen,
					deflated: entry.payload,
				}),
			);
		} catch (error) {
			if (!this.isClientActive(client)) return;

			console.error(
				`[VoxelRoom] Chunk gen failed for ${cx},${cy},${cz}:`,
				error,
			);
		}
	}

	private async handleBatchChunkRequest(
		client: Client,
		workspace: ChunkBatchWorkspace,
	): Promise<void> {
		const uniqueRequests = workspace.uniqueRequests;
		const coords = workspace.coords;
		const keys = workspace.keys;
		const missingCoords = workspace.missingCoords;
		const fullChunks = workspace.fullChunks;
		const unchangedChunks = workspace.unchangedChunks;

		/*
		 * The message handler already decoded, validated and deduped the batch
		 * into this workspace, so only the logical counts are left to track.
		 */
		const uniqueCount = workspace.uniqueCount;
		const requestCount = uniqueCount;

		let missingCount = 0;
		let fullCount = 0;
		let unchangedCount = 0;

		try {
			if (uniqueCount === 0) return;
			if (!this.isClientActive(client)) return;

			/*
			 * These two APIs consume complete arrays, so expose only the active
			 * prefix. Truncating the pooled arrays instead would permanently
			 * delete the reusable entries above the active prefix, because
			 * shrinking .length removes the indexed objects.
			 */
			const activeKeys =
				keys.length === uniqueCount ? keys : keys.slice(0, uniqueCount);

			const activeCoords =
				coords.length === uniqueCount ? coords : coords.slice(0, uniqueCount);

			await this.ensureEditsApplied(activeKeys);
			if (!this.isClientActive(client)) return;

			const storedMap = await this.worldStorage.readChunks(activeCoords);
			if (!this.isClientActive(client)) return;

			for (let i = 0; i < uniqueCount; i++) {
				const request = uniqueRequests[i];
				const stored = storedMap.get(keys[i]);

				if (stored === undefined) {
					let missing = missingCoords[missingCount];

					if (missing === undefined) {
						missing = {
							chunkX: 0,
							chunkY: 0,
							chunkZ: 0,
						};
						missingCoords[missingCount] = missing;
					}

					missing.chunkX = request.cx;
					missing.chunkY = request.cy;
					missing.chunkZ = request.cz;
					missingCount++;
					continue;
				}

				if (stored.version === request.cachedVersion) {
					let unchanged = unchangedChunks[unchangedCount];

					if (unchanged === undefined) {
						unchanged = {
							cx: 0,
							cy: 0,
							cz: 0,
							version: 0,
						};
						unchangedChunks[unchangedCount] = unchanged;
					}

					unchanged.cx = request.cx;
					unchanged.cy = request.cy;
					unchanged.cz = request.cz;
					unchanged.version = stored.version;
					unchangedCount++;
				} else {
					fullChunks[fullCount++] = stored;
				}
			}

			workspace.missingCount = missingCount;
			workspace.fullCount = fullCount;
			workspace.unchangedCount = unchangedCount;

			if (!this.isClientActive(client)) return;

			if (fullCount > 0) {
				/*
				 * sendChunkDataBatch reads the array across awaits, so hand it an
				 * invocation-owned copy instead of the pooled buffer.
				 */
				const chunksToSend = new Array<StoredChunkData>(fullCount);
				for (let i = 0; i < fullCount; i++) {
					chunksToSend[i] = fullChunks[i];
				}

				await this.sendChunkDataBatch(client, chunksToSend);
				if (!this.isClientActive(client)) return;
			}

			if (unchangedCount > 0) {
				this.sendUnchangedBatchRange(client, unchangedChunks, unchangedCount);
			}

			if (missingCount === 0) return;

			/*
			 * Workers claim generation groups through a shared counter on the
			 * workspace, and each worker owns one pre-filled group array, so a
			 * batch request allocates no per-worker closure, group array or
			 * coordinate object.
			 */
			const groupCount = Math.ceil(missingCount / CHUNK_GEN_STREAM_GROUP);
			const workerCount = Math.min(
				CHUNK_GEN_STREAM_GROUP_CONCURRENCY,
				groupCount,
			);

			workspace.workerCursor = 0;
			const workers = new Array<Promise<void>>(workerCount);

			for (let workerIndex = 0; workerIndex < workerCount; workerIndex++) {
				workers[workerIndex] = this.runChunkGenWorker(
					client,
					workspace,
					workerIndex,
					groupCount,
				);
			}

			await Promise.all(workers);
		} catch (error) {
			if (!this.isClientActive(client)) return;

			console.error(
				`[VoxelRoom] Batch chunk request FAILED (${requestCount} chunks):`,
				error,
			);
		} finally {
			this.releaseChunkBatchWorkspace(workspace, fullCount, uniqueCount);
		}
	}

	/**
	 * Take a batch workspace from the pool, building a fresh one (with its
	 * generation groups pre-filled) when the pool is empty.
	 */
	private checkoutChunkBatchWorkspace(): ChunkBatchWorkspace {
		return this.chunkBatchWorkspacePool.pop() ?? createChunkBatchWorkspace();
	}

	/**
	 * Reset a workspace and hand it back to the pool (capped at 8).
	 *
	 * The stored chunk buffers are cleared first: they hold dense block data
	 * and light buffers, so they must not stay reachable from the pool. The
	 * reusable coordinate and classification objects are kept, because the
	 * arrays are never truncated — shrinking .length deletes the indexed
	 * objects instead of releasing them.
	 */
	private releaseChunkBatchWorkspace(
		workspace: ChunkBatchWorkspace,
		fullCount = 0,
		uniqueCount = 0,
	): void {
		const fullChunks = workspace.fullChunks;

		for (let i = 0; i < fullCount; i++) {
			fullChunks[i] = undefined as unknown as StoredChunkData;
		}
		fullChunks.length = 0;

		/*
		 * Number arrays retain no object graph, so trimming them only
		 * normalizes the logical length for the next invocation.
		 */
		workspace.keys.length = uniqueCount;

		workspace.seen.clear();

		workspace.uniqueCount = 0;
		workspace.missingCount = 0;
		workspace.fullCount = 0;
		workspace.unchangedCount = 0;

		if (this.chunkBatchWorkspacePool.length < 8) {
			this.chunkBatchWorkspacePool.push(workspace);
		}
	}

	/**
	 * Claim generation groups from the shared workspace cursor until they run
	 * out or the client goes away.
	 *
	 * `group` is worker-local for the lifetime of the request: it is refilled
	 * from `missingCoords` on every claim and reused across claims, so no group
	 * array or coordinate object is allocated per worker.
	 */
	private async runChunkGenWorker(
		client: Client,
		workspace: ChunkBatchWorkspace,
		workerIndex: number,
		groupCount: number,
	): Promise<void> {
		const group = workspace.workerGroups[workerIndex];
		const missingCoords = workspace.missingCoords;
		const missingCount = workspace.missingCount;
		const groupSize = CHUNK_GEN_STREAM_GROUP;

		for (;;) {
			const groupIndex = workspace.workerCursor++;
			if (groupIndex >= groupCount) return;
			if (!this.isClientActive(client)) return;

			const start = groupIndex * groupSize;
			const activeCount = Math.min(groupSize, missingCount - start);

			for (let i = 0; i < activeCount; i++) {
				const source = missingCoords[start + i];

				/*
				 * Truncating the group below removes the slots above the active
				 * count, so a slot may be missing after a short group. Re-create
				 * it on demand rather than assuming it survived.
				 */
				let target = group[i];
				if (target === undefined) {
					target = { chunkX: 0, chunkY: 0, chunkZ: 0 };
					group[i] = target;
				}

				target.chunkX = source.chunkX;
				target.chunkY = source.chunkY;
				target.chunkZ = source.chunkZ;
			}

			/*
			 * generateChunksBatch consumes a complete array, so expose only the
			 * active prefix. Capacity is restored below so the next claim sees a
			 * full-length group again.
			 */
			group.length = activeCount;

			try {
				const generated = await this.chunkGen.generateChunksBatch(group);

				if (!this.isClientActive(client)) return;

				await this.sendChunkDataBatch(client, generated);
			} catch (groupError) {
				if (!this.isClientActive(client)) return;

				console.warn(
					`[VoxelRoom] Sub-batch generation failed; retrying ${activeCount} chunks individually`,
					groupError,
				);

				await runWithConcurrency(
					group,
					4,
					async (coord): Promise<void> => {
						if (!this.isClientActive(client)) return;

						try {
							const data = await this.chunkGen.generateChunk(
								coord.chunkX,
								coord.chunkY,
								coord.chunkZ,
							);

							if (!this.isClientActive(client)) return;

							await this.sendChunkDataBatch(client, [data]);
						} catch (singleError) {
							if (!this.isClientActive(client)) return;

							console.error(
								`[VoxelRoom] Single chunk gen failed: ${coord.chunkX},${coord.chunkY},${coord.chunkZ}`,
								singleError,
							);
						}
					},
				);
			} finally {
				/*
				 * Restore capacity for the next claimed group, including on the
				 * early-return paths. The coordinate objects remain in the array
				 * (or are re-created on the next claim) and are reused.
				 */
				group.length = groupSize;
			}
		}
	}

	private readonly chunkBatchWorkspacePool: ChunkBatchWorkspace[] = [];
	// ─── Server-authoritative crates ────────────────────────────────────

	private isValidContainerCoords(coords: {
		x: number;
		y: number;
		z: number;
	}): boolean {
		return (
			Number.isSafeInteger(coords.x) &&
			Number.isSafeInteger(coords.y) &&
			Number.isSafeInteger(coords.z) &&
			Math.abs(coords.x) <= WORLD_BOUNDARY &&
			Math.abs(coords.y) <= WORLD_BOUNDARY &&
			Math.abs(coords.z) <= WORLD_BOUNDARY
		);
	}

	private isContainerInReach(
		player: { x: number; y: number; z: number },
		x: number,
		y: number,
		z: number,
	): boolean {
		const maxReachSq = this.config.maxReach * this.config.maxReach;
		return withinReach(x, y, z, player.x, player.y, player.z, maxReachSq);
	}

	// ─── Stations ───

	private stationKindAt(
		x: number,
		y: number,
		z: number,
	): StationKind | undefined {
		const kind = stationKindForBlock(this.getAuthoritativeBlock(x, y, z));
		if (kind === undefined) return undefined;
		// Phase 3a ships three kinds. Refuse the rest until Phase 3c lands, so a
		// client cannot open a crucible that has no recipes.
		return PHASE_3A_STATION_KINDS.includes(kind) ? kind : undefined;
	}

	private sendStationRejected(
		client: Client,
		x: number,
		y: number,
		z: number,
		reason: number,
	): void {
		client.sendBytes("binary", encodeStationRejected({ x, y, z, reason }));
	}

	private encodeStationState(station: ServerStation): Uint8Array {
		return encodeStationState({
			x: station.x,
			y: station.y,
			z: station.z,
			version: station.version,
			kind: STATION_KIND_IDS.indexOf(station.kind),
			capTier: station.capTier,
			input: station.input ?? { itemId: 0, stackSize: 0 },
			fuel: station.fuel ?? { itemId: 0, stackSize: 0 },
			output: station.output ?? { itemId: 0, stackSize: 0 },
			smeltProgress: station.smeltProgress,
			burnRemaining: station.burnRemaining,
			lit: this.stationStore.isStationLit(station),
		});
	}

	private async handleStationOpen(
		client: Client,
		x: number,
		y: number,
		z: number,
	): Promise<void> {
		const player = this.players.get(client.sessionId);
		if (!player) return;

		if (!this.isContainerInReach(player, x, y, z)) {
			this.sendStationRejected(client, x, y, z, StationRejectReason.TooFar);
			return;
		}

		const kind = this.stationKindAt(x, y, z);
		if (kind === undefined) {
			this.sendStationRejected(client, x, y, z, StationRejectReason.NotStation);
			return;
		}

		const station = await this.stationStore.open(x, y, z, kind);

		// Re-validate after the await: the station may have been broken and the
		// client may have disconnected while loading from storage.
		if (!this.players.has(client.sessionId)) return;
		if (this.stationKindAt(x, y, z) === undefined) {
			this.sendStationRejected(client, x, y, z, StationRejectReason.NotStation);
			return;
		}

		this.addContainerViewer(stationKey(x, y, z), client.sessionId);
		client.sendBytes("binary", this.encodeStationState(station));
	}

	private handleStationSetSlot(
		client: Client,
		player: { x: number; y: number; z: number },
		x: number,
		y: number,
		z: number,
		slot: number,
		itemId: number,
		stackSize: number,
	): void {
		if (!this.isContainerInReach(player, x, y, z)) {
			this.sendStationRejected(client, x, y, z, StationRejectReason.TooFar);
			return;
		}
		if (this.stationKindAt(x, y, z) === undefined) {
			this.sendStationRejected(client, x, y, z, StationRejectReason.NotStation);
			return;
		}

		const result = this.stationStore.setSlot(x, y, z, slot, itemId, stackSize);
		if (result.rejected !== null) {
			const reason =
				result.rejected === "notfound"
					? StationRejectReason.NotFound
					: result.rejected === "badslot"
						? StationRejectReason.BadSlot
						: StationRejectReason.ReadOnlySlot;
			this.sendStationRejected(client, x, y, z, reason);
			return;
		}

		if (result.station !== null) this.fanOutStationState(result.station);
	}

	private handleStationUpgrade(
		client: Client,
		player: { x: number; y: number; z: number },
		x: number,
		y: number,
		z: number,
		capTier: number,
	): void {
		if (!this.isContainerInReach(player, x, y, z)) {
			this.sendStationRejected(client, x, y, z, StationRejectReason.TooFar);
			return;
		}

		const result = this.stationStore.upgradeCap(x, y, z, capTier);
		if (result.rejected !== null) {
			this.sendStationRejected(
				client,
				x,
				y,
				z,
				result.rejected === "notfound"
					? StationRejectReason.NotFound
					: StationRejectReason.BadUpgrade,
			);
			return;
		}

		if (result.station !== null) this.fanOutStationState(result.station);
	}

	/**
	 * Hand the result stack to one client.
	 *
	 * The store removes the stack, so two clients racing for the same output get
	 * one stack between them: the loser sees an empty result and is told nothing.
	 * Inventory is client-side in this build, so the server sends the taken stack
	 * to the winner and it adds it locally.
	 */
	private handleStationClaimResult(
		client: Client,
		player: { x: number; y: number; z: number },
		x: number,
		y: number,
		z: number,
	): void {
		if (!this.isContainerInReach(player, x, y, z)) {
			this.sendStationRejected(client, x, y, z, StationRejectReason.TooFar);
			return;
		}
		if (this.stationKindAt(x, y, z) === undefined) {
			this.sendStationRejected(client, x, y, z, StationRejectReason.NotStation);
			return;
		}

		const result = this.stationStore.claimResult(x, y, z);
		if (result.rejected !== null) {
			this.sendStationRejected(client, x, y, z, StationRejectReason.NotFound);
			return;
		}
		if (result.claimed !== null) {
			const taken = encodeStationResultClaimed({
				x,
				y,
				z,
				itemId: result.claimed.itemId,
				stackSize: result.claimed.stackSize,
			});
			this.sendToSession(client.sessionId, taken);
		}
		if (result.station !== null) this.fanOutStationState(result.station);
	}

	/** Push a fresh snapshot to everyone viewing the station. */
	private fanOutStationState(station: ServerStation): void {
		const bytes = this.encodeStationState(station);
		const viewers = this.containerViewers.get(
			stationKey(station.x, station.y, station.z),
		);
		if (viewers === undefined) return;
		for (const sessionId of viewers) {
			this.sendToSession(sessionId, bytes);
		}
	}

	/**
	 * Advance every active station and fan out to its viewers.
	 *
	 * Only stations with contents or progress are ticked, so a world full of cold
	 * furnaces costs nothing. Views are capped by the client: the panel shows a
	 * progress bar, and a player who walks away gets no updates until they look
	 * again.
	 */
	private tickStations(): void {
		const changed = this.stationStore.tick();
		for (const station of changed) {
			this.fanOutStationState(station);
		}
	}

	// Engine perf: per-message validation path. Once-per-session reach warning
	// (avoids warn spam when a stale client keeps missing).
	private warnReachRejected(
		sessionId: string,
		label: string,
		distSq: number,
	): void {
		if (this.reachRejectWarned.has(sessionId)) return;
		this.reachRejectWarned.add(sessionId);
		console.warn(
			`[VoxelRoom] ${label} rejected: too far (${Math.sqrt(distSq).toFixed(1)} blocks)`,
		);
	}

	private sendContainerRejected(
		client: Client,
		x: number,
		y: number,
		z: number,
		reason: number,
	): void {
		client.sendBytes("binary", encodeContainerRejected({ x, y, z, reason }));
	}

	private sendToSession(sessionId: string, bytes: Uint8Array): void {
		this.clientBySession.get(sessionId)?.sendBytes("binary", bytes);
	}

	private addContainerViewer(key: string, sessionId: string): void {
		let viewers = this.containerViewers.get(key);
		if (!viewers) {
			viewers = new Set();
			this.containerViewers.set(key, viewers);
		}
		viewers.add(sessionId);
		let owned = this.viewerContainers.get(sessionId);
		if (!owned) {
			owned = new Set();
			this.viewerContainers.set(sessionId, owned);
		}
		owned.add(key);
	}

	private removeContainerViewer(key: string, sessionId: string): void {
		dropFromViewerSet(this.containerViewers, key, sessionId);
		dropFromViewerSet(this.viewerContainers, sessionId, key);
	}

	private removeClientFromContainers(sessionId: string): void {
		const owned = this.viewerContainers.get(sessionId);
		if (!owned) return;
		for (const key of owned) {
			dropFromViewerSet(this.containerViewers, key, sessionId);
		}
		this.viewerContainers.delete(sessionId);
	}

	private async handleContainerOpen(
		client: Client,
		x: number,
		y: number,
		z: number,
	): Promise<void> {
		const player = this.players.get(client.sessionId);
		if (!player) return;
		if (!this.isContainerInReach(player, x, y, z)) {
			this.sendContainerRejected(client, x, y, z, ContainerRejectReason.TooFar);
			return;
		}
		if (this.getAuthoritativeBlock(x, y, z) !== BlockType.WoodCrate) {
			this.sendContainerRejected(
				client,
				x,
				y,
				z,
				ContainerRejectReason.NotCrate,
			);
			return;
		}
		const container = await this.containerStore.open(x, y, z);
		// Re-validate after the await: the crate may have been broken and the
		// client may have disconnected while loading from storage.
		if (!this.players.has(client.sessionId)) return;
		if (this.getAuthoritativeBlock(x, y, z) !== BlockType.WoodCrate) {
			this.sendContainerRejected(
				client,
				x,
				y,
				z,
				ContainerRejectReason.NotCrate,
			);
			return;
		}
		this.addContainerViewer(containerKey(x, y, z), client.sessionId);
		client.sendBytes(
			"binary",
			encodeContainerState({
				x,
				y,
				z,
				version: container.version,
				width: container.width,
				height: container.height,
				slots: container.slots,
			}),
		);
	}

	private handleContainerSetSlot(
		client: Client,
		player: { x: number; y: number; z: number },
		x: number,
		y: number,
		z: number,
		row: number,
		col: number,
		itemId: number,
		stackSize: number,
	): void {
		if (!this.isContainerInReach(player, x, y, z)) {
			this.sendContainerRejected(client, x, y, z, ContainerRejectReason.TooFar);
			return;
		}
		if (this.getAuthoritativeBlock(x, y, z) !== BlockType.WoodCrate) {
			this.sendContainerRejected(
				client,
				x,
				y,
				z,
				ContainerRejectReason.NotCrate,
			);
			return;
		}
		const key = containerKey(x, y, z);
		const viewers = this.containerViewers.get(key);
		if (!viewers?.has(client.sessionId)) {
			this.sendContainerRejected(
				client,
				x,
				y,
				z,
				ContainerRejectReason.NotFound,
			);
			return;
		}
		if (
			!Number.isInteger(row) ||
			!Number.isInteger(col) ||
			row < 0 ||
			col < 0 ||
			row >= CONTAINER_HEIGHT ||
			col >= CONTAINER_WIDTH
		) {
			this.sendContainerRejected(
				client,
				x,
				y,
				z,
				ContainerRejectReason.BadSlot,
			);
			return;
		}
		const empty = itemId === 0 && stackSize === 0;
		const stocked =
			Number.isInteger(itemId) &&
			Number.isInteger(stackSize) &&
			itemId >= 1 &&
			itemId <= MAX_CONTAINER_ITEM_ID &&
			stackSize >= 1 &&
			stackSize <= MAX_CONTAINER_STACK;
		if (!empty && !stocked) {
			this.sendContainerRejected(
				client,
				x,
				y,
				z,
				ContainerRejectReason.BadItem,
			);
			return;
		}
		const container = this.containerStore.setSlot(
			x,
			y,
			z,
			row,
			col,
			itemId,
			stackSize,
		);
		if (!container) {
			this.sendContainerRejected(
				client,
				x,
				y,
				z,
				ContainerRejectReason.NotFound,
			);
			return;
		}
		const stored = container.slots[row * container.width + col];
		const update = encodeContainerSlotUpdate({
			x,
			y,
			z,
			version: container.version,
			row,
			col,
			itemId: stored.itemId,
			stackSize: stored.stackSize,
		});
		// Fan-out to every viewer (including the writer — the echo carries
		// the authoritative version and is idempotent client-side).
		for (const sessionId of viewers) {
			this.sendToSession(sessionId, update);
		}
	}

	/**
	 * One item handed to a crate by a belt/machine (client-side machine
	 * runtime, server-owned crate). No viewer or reach requirement — the
	 * belt already removed the item from its line, and factories keep
	 * running while their owner is away — but the block must still be a
	 * crate. A refused insert (crate gone or full) drops the item as a
	 * world item at the crate instead of deleting it: the client removed
	 * it from the belt optimistically, so the server owes it a landing
	 * spot either way.
	 */
	private async handleContainerInsert(
		x: number,
		y: number,
		z: number,
		itemId: number,
	): Promise<void> {
		if (
			!Number.isInteger(itemId) ||
			itemId < 1 ||
			itemId > MAX_CONTAINER_ITEM_ID
		) {
			return;
		}
		if (this.getAuthoritativeBlock(x, y, z) !== BlockType.WoodCrate) {
			this.dropRejectedInsert(x, y, z, itemId);
			return;
		}
		await this.containerStore.open(x, y, z);
		// Re-validate after the await: the crate may have been broken while
		// its contents loaded from storage.
		if (this.getAuthoritativeBlock(x, y, z) !== BlockType.WoodCrate) {
			this.dropRejectedInsert(x, y, z, itemId);
			return;
		}
		const result = this.containerStore.insertOne(x, y, z, itemId);
		if (result === null) {
			this.dropRejectedInsert(x, y, z, itemId);
			return;
		}
		const { container, row, col } = result;
		const stored = container.slots[row * container.width + col];
		const update = encodeContainerSlotUpdate({
			x,
			y,
			z,
			version: container.version,
			row,
			col,
			itemId: stored.itemId,
			stackSize: stored.stackSize,
		});
		const viewers = this.containerViewers.get(containerKey(x, y, z));
		if (viewers !== undefined) {
			for (const sessionId of viewers) {
				this.sendToSession(sessionId, update);
			}
		}
	}

	/** Land a refused belt insert as a world item at the crate position. */
	private dropRejectedInsert(
		x: number,
		y: number,
		z: number,
		itemId: number,
	): void {
		const item = this.itemSim.add(
			itemId,
			1,
			x + 0.5,
			y + 0.5,
			z + 0.5,
			(Math.random() - 0.5) * 1.5,
			2,
			(Math.random() - 0.5) * 1.5,
		);
		this.broadcastBytes(
			"binary",
			encodeItemSpawn({
				id: item.id,
				itemId: item.itemId,
				stackSize: item.stackSize,
				x: item.x,
				y: item.y,
				z: item.z,
				vx: item.vx,
				vy: item.vy,
				vz: item.vz,
			}),
			{},
		);
	}

	/**
	 * A crate was broken (mined or exploded): drop its server-owned contents
	 * as world items for everyone and force-close every viewer's UI. Runs on
	 * the authoritative edit path, so multiplayer clients must NOT scatter
	 * crate contents locally.
	 */
	/**
	 * A station was broken: drop its server-owned input and fuel as world items
	 * and force-close every viewer. The result slot is excluded on purpose —
	 * returning a finished smelt on break would let a player bank progress for
	 * free by replacing the block.
	 */
	private scatterStationContents(x: number, y: number, z: number): void {
		const key = stationKey(x, y, z);
		const contents = this.stationStore.takeAll(x, y, z);

		const viewers = this.containerViewers.get(key);
		if (viewers) {
			const rejected = encodeStationRejected({
				x,
				y,
				z,
				reason: StationRejectReason.NotFound,
			});
			for (const sessionId of viewers) {
				this.sendToSession(sessionId, rejected);
				const owned = this.viewerContainers.get(sessionId);
				if (owned) {
					owned.delete(key);
					if (owned.size === 0) this.viewerContainers.delete(sessionId);
				}
			}
			this.containerViewers.delete(key);
		}

		for (let i = 0; i < contents.length; i++) {
			const slot = contents[i];
			const item = this.itemSim.add(
				slot.itemId,
				slot.stackSize,
				x + 0.5,
				y + 0.5,
				z + 0.5,
				(Math.random() - 0.5) * 1.5,
				2,
				(Math.random() - 0.5) * 1.5,
			);
			this.broadcastBytes(
				"binary",
				encodeItemSpawn({
					id: item.id,
					itemId: item.itemId,
					stackSize: item.stackSize,
					x: item.x,
					y: item.y,
					z: item.z,
					vx: item.vx,
					vy: item.vy,
					vz: item.vz,
				}),
				{},
			);
		}
	}

	private scatterContainerContents(x: number, y: number, z: number): void {
		const key = containerKey(x, y, z);
		const contents = this.containerStore.takeAll(x, y, z);
		const viewers = this.containerViewers.get(key);
		if (viewers) {
			const rejected = encodeContainerRejected({
				x,
				y,
				z,
				reason: ContainerRejectReason.NotFound,
			});
			for (const sessionId of viewers) {
				this.sendToSession(sessionId, rejected);
				const owned = this.viewerContainers.get(sessionId);
				if (owned) {
					owned.delete(key);
					if (owned.size === 0) this.viewerContainers.delete(sessionId);
				}
			}
			this.containerViewers.delete(key);
		}
		for (let i = 0; i < contents.length; i++) {
			const slot = contents[i];
			const item = this.itemSim.add(
				slot.itemId,
				slot.stackSize,
				x + 0.5,
				y + 0.5,
				z + 0.5,
				(Math.random() - 0.5) * 1.5,
				2,
				(Math.random() - 0.5) * 1.5,
			);
			this.broadcastBytes(
				"binary",
				encodeItemSpawn({
					id: item.id,
					itemId: item.itemId,
					stackSize: item.stackSize,
					x: item.x,
					y: item.y,
					z: item.z,
					vx: item.vx,
					vy: item.vy,
					vz: item.vz,
				}),
				{},
			);
		}
	}

	/**
	 * Send the first `count` entries of a reusable chunk classification buffer.
	 *
	 * The buffer is never truncated, so its length can exceed the number of
	 * active entries and must not be used as the count.
	 */
	private sendUnchangedBatchRange(
		client: Client,
		unchangedChunks: readonly UnchangedChunk[],
		count: number,
	): void {
		if (count === 0) return;
		const enc = this.chunkBatchEncoder;
		enc.reset();
		enc.writeUint8(MessageType.ChunkUnchangedBatch);
		enc.writeUint16(count);
		for (let i = 0; i < count; i++) {
			const u = unchangedChunks[i];
			enc.writeInt32(u.cx);
			enc.writeInt32(u.cy);
			enc.writeInt32(u.cz);
			enc.writeUint32(u.version);
		}
		client.sendBytes("binary", enc.getBytes());
	}
};
}

export type VoxelRoomClass = ReturnType<typeof createVoxelRoomClass>;

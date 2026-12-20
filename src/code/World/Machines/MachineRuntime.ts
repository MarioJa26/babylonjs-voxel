import type { Vec3 } from "@/code/Engine";
import { type Recipe, Recipes } from "@/code/Player/Crafting/CraftingManager";
import {
	getDroppedBlockId,
	getOnBlockBroken,
} from "@/code/Player/Hud/BlockHighlight/BreakingBlockHandler";
import { getItemMaxStack } from "@/code/Player/Inventory/ItemRegistry";
import {
	getBlockInventory,
	saveBlockInventory,
} from "@/code/World/BlockInventory/BlockInventoryManager";
import {
	getStationState,
	saveStationState,
	stationKindForBlock,
} from "@/code/World/BlockInventory/StationManager";
import { fuelValueFor } from "@/code/World/BlockInventory/StationTypes";
import { Chunk } from "@/code/World/Chunk/Chunk";
import {
	deleteBlock,
	getBlockByWorldCoords,
	getBlockStateByWorldCoords,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import { packCoords } from "@/code/World/Chunk/DataStructures/ChunkCoords";
import { SETTING_PARAMS } from "@/code/World/Settings/SETTINGS_PARAMS";
import { BlockType } from "@/code/World/Texture/BlockType";
import { getBlockRequiredLevel } from "@/code/World/Texture/TextureDefinitions";
import { syncBeltItemVisuals } from "./BeltItemVisuals";
import {
	type BeltNode,
	beltKey,
	downstreamFirstOrder,
	stepBelts,
} from "./BeltSimulation";
import {
	BELT_HOP_TICKS,
	beltFacingForBlock,
	DRILL_SPECS,
	flushMachineStore,
	forgetMachine,
	getMachineRecord,
	machineKindForBlock,
	saveMachineRecord,
	updateMachineRecord,
} from "./MachineManager";
import {
	facingDelta,
	GENERATOR_POWER,
	type ItemStack,
	MACHINE_POWER_DEMAND,
	MACHINE_TICKS_PER_SECOND,
	MachineKind,
	type MachineRecord,
	powerFactor,
} from "./MachineTypes";

/**
 * Drives every loaded factory machine: drills mine, belts carry, loaders move,
 * assemblers craft and generators feed the cable network.
 *
 * Singleplayer-first, like `StationRuntime`: there is no server-side machine
 * simulation yet, so the client owns the state. Only machines near the player
 * tick; a factory on the other side of the world costs nothing.
 */

/** Largest discovery/marker radius the settings allow. */
const MAX_SCAN_RADIUS = 128;
const SAVE_INTERVAL_SEC = 2;

/**
 * Active scan radius from the persisted setting (8..48 blocks): the range in
 * which machines tick.
 */
function scanRadius(): number {
	const value = SETTING_PARAMS.MACHINE_SCAN_RADIUS;
	if (!Number.isFinite(value)) return 32;
	return Math.max(8, Math.min(MAX_SCAN_RADIUS, Math.round(value)));
}

/**
 * Radius for belt item markers (0 = off). Independent of the simulation
 * radius: chunks are tracked out to whichever radius is larger, machines only
 * tick within scanRadius(), markers only render within this one.
 */
function markerRadius(): number {
	const value = SETTING_PARAMS.BELT_MARKER_RADIUS;
	if (!Number.isFinite(value)) return 32;
	return Math.max(0, Math.min(MAX_SCAN_RADIUS, Math.round(value)));
}

export interface TrackedMachine {
	x: number;
	y: number;
	z: number;
	blockId: number;
	kind: MachineKind;
	record: MachineRecord;
	/** Signature of the record as last persisted ("" = never). */
	savedSignature: string;
	/** Position key, computed once so hot paths never rebuild the string. */
	key: string;
	/** Network power factor, refreshed once a second (0 = unpowered). */
	power: number;
}

/**
 * Cheap fingerprint of the persisted parts of a record.
 *
 * Progress fractions and carried progress are excluded on purpose: they
 * change every tick but are not worth a localStorage write. Anything that
 * changes what a save would restore is included.
 */
function stackSignature(value: ItemStack | null | undefined): string {
	return value === null || value === undefined
		? "-"
		: `${value.itemId}x${value.stackSize}`;
}

function machineSignature(record: MachineRecord): string {
	let inputs = "";
	const list = record.inputs;
	for (let i = 0; i < list.length; i++) {
		if (i > 0) inputs += ",";
		inputs += stackSignature(list[i]);
	}
	return `${record.facing}|${record.burnRemaining}|${record.progress}|${record.targetId}|${stackSignature(record.carried)}|${stackSignature(record.output)}|${stackSignature(record.fuel)}|${inputs}`;
}

const tracked = new Map<string, TrackedMachine>();
let saveAccumulator = 0;

// ─── Chunk-sliced discovery ───
// Every loaded chunk in range is scanned ONCE (one Y layer per frame) and
// remembered. It is rescanned only when something invalidates it: a machine
// is placed in it, or the player leaves and returns. This replaces the
// endless sweep that re-read the whole volume forever.
const scannedChunks = new Set<string>();
const pendingChunks: string[] = [];
const pendingChunkSet = new Set<string>();
/** Y layers scanned per frame (each layer is one 32x32 block sweep). */
const SCAN_LAYERS_PER_FRAME = 8;
let scanJob: {
	key: string;
	baseX: number;
	baseY: number;
	baseZ: number;
	layer: number;
} | null = null;
let lastEnqueueChunk = "";
let lastEnqueueRadius = -1;
let enqueueRetryTimer = 0;

/** Block-presence re-validation cadence for tracked machines (seconds). */
const VALIDATE_INTERVAL_SEC = 1;
let validationTimer = 0;

/**
 * Assembler recipe lookup by result id.
 *
 * `Recipes.find` scans the table per assembler per tick; first match wins
 * here too, so behaviour is identical at O(1) average.
 */
const recipeByResult = new Map<number, Recipe>();
for (const recipe of Recipes) {
	if (!recipeByResult.has(recipe.resultId)) {
		recipeByResult.set(recipe.resultId, recipe);
	}
}

// ─── Topology cache ───
// The belt graph, the machine lists and the power structure are derived from
// the tracked set. Rebuilding them every 20 Hz tick is pure waste: they change
// only when a machine is added/removed/rotated or the player's chunk changes.
const beltNodes = new Map<string, BeltNode>();
let beltOrder: string[] = [];
let beltTopologyDirty = true;
let powerStructureDirty = true;

/** Every tracked belt (marker pass iterates this, not every machine kind). */
const trackedBelts: TrackedMachine[] = [];
/** Machines that run through tickMachine: everything but belts and cables. */
const activeMachines: TrackedMachine[] = [];
/** Reused per marker sync so it allocates nothing. */
const markerScratch: TrackedMachine[] = [];

type PowerComponent = {
	consumers: TrackedMachine[];
	generators: TrackedMachine[];
	/** Sum of the demand of everything on the component; constant per layout. */
	demand: number;
};
let powerComponents: PowerComponent[] = [];

/** The belt graph / lists need a rebuild (rotation, player chunk change). */
function markBeltTopologyDirty(): void {
	beltTopologyDirty = true;
}

/** A machine entered or left the tracked set: everything derived is stale. */
function markTrackedSetChanged(): void {
	beltTopologyDirty = true;
	powerStructureDirty = true;
}

function rebuildTopology(): void {
	beltTopologyDirty = false;
	beltNodes.clear();
	trackedBelts.length = 0;
	activeMachines.length = 0;
	for (const machine of tracked.values()) {
		if (machine.kind === MachineKind.Cable) continue;
		if (machine.kind !== MachineKind.Belt) {
			activeMachines.push(machine);
			continue;
		}
		trackedBelts.push(machine);
		// Every tracked belt is simulated, wherever it is: a factory keeps
		// running while the player is away. Only marker RENDERING is
		// radius-filtered (see the visual sync).
		beltNodes.set(beltKey(machine.x, machine.y, machine.z), {
			x: machine.x,
			y: machine.y,
			z: machine.z,
			blockId: machine.blockId,
			facing: beltFacingForBlock(machine.blockId) ?? machine.record.facing,
			record: machine.record,
		});
	}
	beltOrder = downstreamFirstOrder(beltNodes);
	if (powerStructureDirty) rebuildPowerStructure();
}

function key(x: number, y: number, z: number): string {
	return `${x},${y},${z}`;
}

/** Forget every tracked machine. Test/teardown helper. */
export function clearMachineTracking(): void {
	tracked.clear();
	beltNodes.clear();
	beltOrder = [];
	beltTopologyDirty = true;
	validationTimer = 0;
	saveAccumulator = 0;
	scannedChunks.clear();
	pendingChunks.length = 0;
	pendingChunkSet.clear();
	scanJob = null;
	lastEnqueueChunk = "";
	lastEnqueueRadius = -1;
	enqueueRetryTimer = 0;
	framePlayerX = 0;
	framePlayerY = 0;
	framePlayerZ = 0;
	tickAccumulator = 0;
	powerCacheTimer = 0;
	visualSyncTimer = 0;
	trackedBelts.length = 0;
	activeMachines.length = 0;
	markerScratch.length = 0;
	powerComponents = [];
	powerStructureDirty = true;
}

export function getTrackedMachines(): readonly TrackedMachine[] {
	return [...tracked.values()];
}

/**
 * Fixed simulation step. Machines run at 20 Hz regardless of frame rate:
 * per-frame precision buys nothing for a belt or drill, and the step makes
 * the cost independent of refresh rate.
 */
const TICK_STEP_SEC = 1 / MACHINE_TICKS_PER_SECOND;
/** Bound catch-up work so a long frame cannot spiral. */
const MAX_STEPS_PER_FRAME = 4;
/** Power graph rebuild cadence (seconds). */
const POWER_CACHE_SEC = 1;
/** Belt marker reconcile cadence (seconds). */
const VISUAL_SYNC_SEC = 0.1;

let tickAccumulator = 0;
let powerCacheTimer = 0;
let visualSyncTimer = 0;
/** Player position of the current frame, shared with the tick step. */
let framePlayerX = 0;
let framePlayerY = 0;
let framePlayerZ = 0;

export function tickMachineRuntime(dtSec: number, position: Vec3): void {
	if (dtSec <= 0) return;

	const px = Math.floor(position.x);
	const py = Math.floor(position.y);
	const pz = Math.floor(position.z);

	framePlayerX = px;
	framePlayerY = py;
	framePlayerZ = pz;

	maybeEnqueueChunks(px, py, pz, dtSec);
	// Several layers per frame: a 32-layer chunk then registers in a few
	// frames instead of half a second, which is what made machines take
	// forever to appear at larger radii.
	for (let i = 0; i < SCAN_LAYERS_PER_FRAME; i++) scanChunkStep();
	prune(dtSec);

	tickAccumulator = Math.min(
		tickAccumulator + dtSec,
		TICK_STEP_SEC * MAX_STEPS_PER_FRAME,
	);
	while (tickAccumulator >= TICK_STEP_SEC) {
		tickAccumulator -= TICK_STEP_SEC;
		runTickStep();
	}

	// Cheap 2D markers above belts that are carrying something. Reconciled at
	// 10 Hz, not per frame - nothing here needs frame precision. The marker
	// radius is its own setting: 0 hides markers without stopping the belts.
	visualSyncTimer += dtSec;
	if (visualSyncTimer >= VISUAL_SYNC_SEC) {
		visualSyncTimer = 0;

		// Lists are rebuilt lazily by the tick step; make sure they are current.
		if (beltTopologyDirty) rebuildTopology();

		markerScratch.length = 0;
		const radius = markerRadius();
		if (radius > 0) {
			const markerRadiusSq = radius * radius;
			for (let i = 0; i < trackedBelts.length; i++) {
				const machine = trackedBelts[i];
				const dx = machine.x - px;
				const dy = machine.y - py;
				const dz = machine.z - pz;
				if (dx * dx + dy * dy + dz * dz > markerRadiusSq) continue;
				markerScratch.push(machine);
			}
		}
		syncBeltItemVisuals(markerScratch);
	}

	saveAccumulator += dtSec;
	if (saveAccumulator >= SAVE_INTERVAL_SEC) {
		saveAccumulator = 0;
		persistChangedMachines();
	}
}

/** Persist only machines whose state changed since the last write. */
function persistChangedMachines(): void {
	for (const machine of tracked.values()) {
		const signature = machineSignature(machine.record);
		if (signature === machine.savedSignature) continue;
		machine.savedSignature = signature;
		updateMachineRecord(machine.x, machine.y, machine.z, machine.record);
	}
	flushMachineStore();
}

const beltHopTicks = (blockId: number): number =>
	BELT_HOP_TICKS[blockId as keyof typeof BELT_HOP_TICKS] ?? 10;

/** Hoisted so the tick step allocates no closures. */
function beltInsert(node: BeltNode, stack: ItemStack): number {
	const delta = facingDelta(node.facing);
	return tryInsertInto(node.x + delta[0], node.y, node.z + delta[1], stack);
}

/** One 20 Hz simulation step over every tracked machine. */
function runTickStep(): void {
	// Lists and belt graph are derived from the tracked set: refresh first.
	if (beltTopologyDirty) rebuildTopology();

	// Power supply is re-evaluated once a second; the component layout itself
	// only changes with the tracked set (see rebuildPowerStructure).
	powerCacheTimer -= TICK_STEP_SEC;
	if (powerCacheTimer <= 0) {
		powerCacheTimer = POWER_CACHE_SEC;
		updatePower();
	}

	// Belts move as one queue, downstream-first: a full line advances together
	// and extending or removing a belt reorders on the next step.
	stepBelts(beltNodes, 1, beltHopTicks, beltInsert, beltOrder);

	for (let i = 0; i < activeMachines.length; i++) {
		const machine = activeMachines[i];
		// A machine broken mid-step (a drill mined it) must not tick again.
		if (beltTopologyDirty && tracked.get(machine.key) !== machine) continue;
		tickMachine(machine, 1, machine.power);
	}
}

export function flushMachineRuntime(): void {
	persistChangedMachines();
}

if (typeof window !== "undefined") {
	window.addEventListener("pagehide", flushMachineRuntime);
}

/** Called when a machine block is broken, so no stale record lingers. */
export function notifyMachineBlockBroken(
	x: number,
	y: number,
	z: number,
): void {
	tracked.delete(key(x, y, z));
	markTrackedSetChanged();
	forgetMachine(x, y, z);
}

// ─── Chunk-sliced discovery ───

function chunkKeyOf(x: number, y: number, z: number): string {
	const size = Chunk.SIZE;
	return `${Math.floor(x / size)},${Math.floor(y / size)},${Math.floor(z / size)}`;
}

/**
 * Queue every loaded chunk in range that has not been scanned yet.
 *
 * Runs only when the player's chunk changes (plus explicit invalidation):
 * scanning is per chunk now, so standing still needs no re-enqueue.
 */
function maybeEnqueueChunks(
	px: number,
	py: number,
	pz: number,
	dtSec: number,
): void {
	const size = Chunk.SIZE;
	const playerChunk = `${Math.floor(px / size)},${Math.floor(py / size)},${Math.floor(pz / size)}`;
	// Track out to the larger of the two radii: simulation may end at the
	// scan radius, but markers can extend past it.
	const r = Math.max(scanRadius(), markerRadius());

	// Re-offer once a second even while standing still: chunks (LOD 0 and 1,
	// which keep voxel data) finish streaming in after the first enqueue, and
	// their machines must be discovered without the player moving.
	enqueueRetryTimer -= dtSec;
	if (
		playerChunk === lastEnqueueChunk &&
		r === lastEnqueueRadius &&
		enqueueRetryTimer > 0
	) {
		return;
	}
	enqueueRetryTimer = 1;
	lastEnqueueChunk = playerChunk;
	lastEnqueueRadius = r;
	// The simulated belt set is radius-filtered: re-evaluate it when the
	// player crosses a chunk boundary.
	markBeltTopologyDirty();

	// Snapshot loaded chunk ids once per enqueue (at most once a second).
	const loadedChunkIds = new Set<bigint>();
	for (const chunk of Chunk.loadedChunks) loadedChunkIds.add(chunk.id);
	const cx0 = Math.floor((px - r) / size);
	const cx1 = Math.floor((px + r) / size);
	const cy0 = Math.floor((py - r) / size);
	const cy1 = Math.floor((py + r) / size);
	const cz0 = Math.floor((pz - r) / size);
	const cz1 = Math.floor((pz + r) / size);

	for (let cy = cy0; cy <= cy1; cy++) {
		for (let cz = cz0; cz <= cz1; cz++) {
			for (let cx = cx0; cx <= cx1; cx++) {
				const k = `${cx},${cy},${cz}`;
				if (scannedChunks.has(k) || pendingChunkSet.has(k)) continue;
				// Loaded check by chunk identity: a block probe returns 0 both
				// for air and for unloaded chunks, so it would mark a chunk as
				// scanned before it loaded and hide its machines forever.
				if (!loadedChunkIds.has(packCoords(cx, cy, cz))) continue;
				pendingChunkSet.add(k);
				pendingChunks.push(k);
			}
		}
	}

	// Nearest chunks first: the factory you are standing in registers at
	// once instead of after every far chunk.
	const distanceSq = (chunkKey: string): number => {
		const [cx, cy, cz] = chunkKey.split(",").map(Number);
		const dx = cx * size + size / 2 - px;
		const dy = cy * size + size / 2 - py;
		const dz = cz * size + size / 2 - pz;
		return dx * dx + dy * dy + dz * dz;
	};
	const distances = new Map<string, number>();
	for (const k of pendingChunks) distances.set(k, distanceSq(k));
	pendingChunks.sort(
		(a, b) => (distances.get(a) ?? 0) - (distances.get(b) ?? 0),
	);
}

/** Scan one Y layer of the current chunk job (one chunk at a time). */
function scanChunkStep(): void {
	if (scanJob === null) {
		const next = pendingChunks.shift();
		if (next === undefined) return;
		pendingChunkSet.delete(next);
		const [cx, cy, cz] = next.split(",").map(Number);
		scanJob = {
			key: next,
			baseX: cx * Chunk.SIZE,
			baseY: cy * Chunk.SIZE,
			baseZ: cz * Chunk.SIZE,
			layer: 0,
		};
	}

	const job = scanJob;
	const size = Chunk.SIZE;
	const y = job.baseY + job.layer;

	for (let dz = 0; dz < size; dz++) {
		for (let dx = 0; dx < size; dx++) {
			const x = job.baseX + dx;
			const z = job.baseZ + dz;

			const blockId = getBlockByWorldCoords(x, y, z);
			if (blockId === 0 || blockId === undefined) continue;

			const kind = machineKindForBlock(blockId);
			if (kind === undefined) continue;

			const k = key(x, y, z);
			if (tracked.has(k)) continue;

			// Facing comes from the block: directional belts encode it in the
			// id (arrow baked per direction), everything else in block state
			// (the machine shape rotates with it).
			const record = getMachineRecord(x, y, z, kind);
			record.facing = (beltFacingForBlock(blockId) ??
				getBlockStateByWorldCoords(x, y, z) & 3) as typeof record.facing;

			markTrackedSetChanged();
			tracked.set(k, {
				x,
				y,
				z,
				blockId,
				kind,
				record,
				savedSignature: "",
				key: k,
				power: 0,
			});
		}
	}

	job.layer++;
	if (job.layer >= size) {
		scannedChunks.add(job.key);
		scanJob = null;
	}
}

/** Drop a chunk from the scanned set so the next enqueue rescans it. */
function invalidateChunkKey(chunkKey: string): void {
	scannedChunks.delete(chunkKey);
	lastEnqueueChunk = "";
}

/** Force a chunk to be rescanned (a machine was just placed in it). */
export function invalidateMachineChunkAt(
	x: number,
	y: number,
	z: number,
): void {
	const k = chunkKeyOf(x, y, z);
	invalidateChunkKey(k);
	if (!pendingChunkSet.has(k)) {
		pendingChunkSet.add(k);
		pendingChunks.push(k);
	}
}

/**
 * Retire machines whose block is gone.
 *
 * Once discovered, a machine stays tracked for the session - simulation and
 * markers are radius-filtered elsewhere. Removing them by distance and then
 * rescanning the chunk churned records against the store (fresh inserts were
 * overwritten by older copies), so distance is no longer a reason to forget.
 *
 * Unloaded chunks read as air: validation skips them, or every machine in an
 * unloaded chunk would be mistaken for a broken one.
 */
function prune(dtSec: number): void {
	if (tracked.size === 0) return;

	validationTimer -= dtSec;
	if (validationTimer > 0) return;
	validationTimer = VALIDATE_INTERVAL_SEC;

	// Snapshot loaded chunk ids once per pass.
	const loadedChunkIds = new Set<bigint>();
	for (const chunk of Chunk.loadedChunks) loadedChunkIds.add(chunk.id);
	const size = Chunk.SIZE;

	for (const [k, machine] of tracked) {
		const chunkId = packCoords(
			Math.floor(machine.x / size),
			Math.floor(machine.y / size),
			Math.floor(machine.z / size),
		);
		// Unloaded chunks read as air, not as a broken block.
		if (!loadedChunkIds.has(chunkId)) continue;

		if (
			getBlockByWorldCoords(machine.x, machine.y, machine.z) === machine.blockId
		) {
			continue;
		}

		updateMachineRecord(machine.x, machine.y, machine.z, machine.record);
		forgetMachine(machine.x, machine.y, machine.z);
		tracked.delete(k);
		markTrackedSetChanged();
	}
}

/** Reload a tracked machine after an external write to the store. */
export function refreshTrackedMachine(
	x: number,
	y: number,
	z: number,
	blockId?: number,
): void {
	const entry = tracked.get(key(x, y, z));
	if (entry === undefined) return;
	// A belt rotation replaces the block id; without this the entry keeps
	// ticking the old direction until a rescan re-adds it.
	if (blockId !== undefined) entry.blockId = blockId;
	entry.record = getMachineRecord(x, y, z, entry.kind);
	markBeltTopologyDirty();
}

/**
 * Live record for a position: the tracked instance (in-memory truth, saved on
 * the runtime cadence) when tracked, otherwise the stored copy.
 */
export function getLiveMachineRecord(
	x: number,
	y: number,
	z: number,
	kind: MachineKind,
): MachineRecord {
	return tracked.get(key(x, y, z))?.record ?? getMachineRecord(x, y, z, kind);
}

// ─── Power ───

const NEIGHBORS: ReadonlyArray<readonly [number, number, number]> = [
	[0, 0, 1],
	[1, 0, 0],
	[0, 0, -1],
	[-1, 0, 0],
	[0, 1, 0],
	[0, -1, 0],
];

/**
 * Group tracked machines into the cable networks they touch.
 *
 * Cables form connected components; a component's supply is the output of
 * burning generators adjacent to it, its demand the draw of adjacent machines.
 * The flood fill depends only on WHICH machines are tracked, so it runs when
 * the tracked set changes; updatePower then only re-reads burn state.
 */
function rebuildPowerStructure(): void {
	powerStructureDirty = false;
	powerComponents = [];

	const cablePositions = new Map<string, TrackedMachine>();
	for (const machine of tracked.values()) {
		if (machine.kind === MachineKind.Cable) {
			cablePositions.set(machine.key, machine);
		}
	}
	if (cablePositions.size === 0) return;

	const visited = new Set<string>();

	for (const [startKey, start] of cablePositions) {
		if (visited.has(startKey)) continue;

		// Flood the cable component.
		const component: TrackedMachine[] = [];
		const queue = [start];
		visited.add(startKey);
		while (queue.length > 0) {
			const cable = queue.pop() as TrackedMachine;
			component.push(cable);
			for (const [ox, oy, oz] of NEIGHBORS) {
				const nk = key(cable.x + ox, cable.y + oy, cable.z + oz);
				const next = cablePositions.get(nk);
				if (next === undefined || visited.has(nk)) continue;
				visited.add(nk);
				queue.push(next);
			}
		}

		// Machines and generators touching this component.
		const members = new Map<string, TrackedMachine>();
		for (const cable of component) {
			for (const [ox, oy, oz] of NEIGHBORS) {
				const nk = key(cable.x + ox, cable.y + oy, cable.z + oz);
				const machine = tracked.get(nk);
				if (machine !== undefined) members.set(nk, machine);
			}
		}

		const consumers: TrackedMachine[] = [];
		const generators: TrackedMachine[] = [];
		let demand = 0;
		for (const machine of members.values()) {
			if (machine.kind === MachineKind.Generator) {
				generators.push(machine);
				continue;
			}
			demand += MACHINE_POWER_DEMAND[machine.kind];
			if (machine.kind !== MachineKind.Cable) consumers.push(machine);
		}

		powerComponents.push({ consumers, generators, demand });
	}
}

/**
 * Refresh each machine's power factor from the cached component layout.
 * Machines not touching a cable get 0 and fall back to their own fuel.
 */
function updatePower(): void {
	for (let i = 0; i < activeMachines.length; i++) activeMachines[i].power = 0;

	for (const component of powerComponents) {
		let supply = 0;
		for (const generator of component.generators) {
			if (generator.record.burnRemaining > 0) supply += GENERATOR_POWER;
		}
		const factor = powerFactor(supply, component.demand);
		for (const consumer of component.consumers) consumer.power = factor;
	}
}

// ─── Per-machine tick ───

function tickMachine(
	machine: TrackedMachine,
	ticks: number,
	networkFactor: number,
): void {
	const record = machine.record;
	const fueled =
		record.kind === MachineKind.Drill ||
		record.kind === MachineKind.Assembler ||
		record.kind === MachineKind.Generator;

	// Ignite fuel only when the network is not powering this machine. The burn
	// itself is spent after the work below, so an idle machine never eats its
	// coal (the bug phase 3a's furnace tests caught).
	if (
		fueled &&
		networkFactor <= 0 &&
		record.burnRemaining <= 0 &&
		record.fuel !== null
	) {
		const value = fuelValueFor(record.fuel.itemId);
		if (value > 0) {
			record.burnRemaining += value;
			record.fuel.stackSize--;
			if (record.fuel.stackSize <= 0) record.fuel = null;
		}
	}

	const speed =
		record.kind === MachineKind.Belt || record.kind === MachineKind.Loader
			? 1
			: networkFactor > 0
				? networkFactor
				: record.burnRemaining > 0
					? 1
					: 0;

	if (speed <= 0) return;

	let worked = false;
	switch (record.kind) {
		case MachineKind.Drill:
			worked = tickDrill(machine, ticks * speed);
			break;
		case MachineKind.Loader:
			tickLoader(machine);
			worked = true;
			break;
		case MachineKind.Assembler:
			worked = tickAssembler(machine, ticks * speed);
			break;
		case MachineKind.Generator:
			worked = true;
			break;
		default:
			break;
	}

	if (fueled && worked && networkFactor <= 0 && record.burnRemaining > 0) {
		record.burnRemaining -= ticks;
	}
}

/** Returns true when the drill advanced work (so fuel is spent). */
function tickDrill(machine: TrackedMachine, ticks: number): boolean {
	const record = machine.record;
	const spec = DRILL_SPECS[machine.blockId as keyof typeof DRILL_SPECS];
	if (spec === undefined) return false;

	const [dx, dz] = facingDelta(record.facing);
	const tx = machine.x + dx;
	const ty = machine.y;
	const tz = machine.z + dz;

	const targetId = getBlockByWorldCoords(tx, ty, tz);
	if (!targetId) {
		record.progress = 0;
		return false;
	}
	const requiredLevel = getBlockRequiredLevel(targetId);
	if (requiredLevel !== undefined && requiredLevel > spec.level) {
		record.progress = 0;
		return false;
	}

	const dropId = getDroppedBlockId(targetId, 0);
	if (dropId === 0) {
		record.progress = 0;
		return false;
	}
	const maxStack = getItemMaxStack(dropId);
	if (
		record.output !== null &&
		(record.output.itemId !== dropId || record.output.stackSize >= maxStack)
	) {
		return false; // output full
	}

	record.progress += ticks;
	if (record.progress < spec.ticksPerOre) return true;

	record.progress -= spec.ticksPerOre;
	if (record.output === null) {
		record.output = { itemId: dropId, stackSize: 1 };
	} else {
		record.output.stackSize++;
	}

	getOnBlockBroken()?.(tx, ty, tz, targetId);
	deleteBlock(tx, ty, tz);

	// Push finished ore out of the back so a drill can feed a belt directly.
	const [bx, bz] = facingDelta(
		((record.facing + 2) & 3) as typeof record.facing,
	);
	if (record.output !== null) {
		const accepted = tryInsertInto(
			machine.x + bx,
			machine.y,
			machine.z + bz,
			record.output,
		);
		if (accepted > 0) {
			record.output.stackSize -= accepted;
			if (record.output.stackSize <= 0) record.output = null;
		}
	}
	return true;
}

function tickLoader(machine: TrackedMachine): void {
	const record = machine.record;
	const [dx, dz] = facingDelta(record.facing);

	// Pull from behind when empty.
	if (record.carried === null) {
		const pulled = tryExtractFrom(machine.x - dx, machine.y, machine.z - dz);
		if (pulled !== null) record.carried = pulled;
	}

	// Push ahead.
	if (record.carried !== null) {
		const accepted = tryInsertInto(
			machine.x + dx,
			machine.y,
			machine.z + dz,
			record.carried,
		);
		if (accepted >= record.carried.stackSize) {
			record.carried = null;
		} else if (accepted > 0) {
			record.carried.stackSize -= accepted;
		}
	}
}

function tickAssembler(machine: TrackedMachine, ticks: number): boolean {
	const record = machine.record;
	if (record.targetId === 0) return false;

	const recipe = recipeByResult.get(record.targetId);
	if (recipe === undefined) return false;

	// Output room?
	const maxStack = getItemMaxStack(recipe.resultId);
	if (
		record.output !== null &&
		(record.output.itemId !== recipe.resultId ||
			record.output.stackSize + recipe.resultCount > maxStack)
	) {
		return false;
	}

	// Inputs present?
	for (const ingredient of recipe.ingredients) {
		let available = 0;
		for (const stack of record.inputs) {
			if (stack !== null && stack.itemId === ingredient.itemId) {
				available += stack.stackSize;
			}
		}
		if (available < ingredient.count) return false;
	}

	record.progress += ticks;
	if (record.progress < ASSEMBLER_TICKS_PER_CRAFT) return true;
	record.progress -= ASSEMBLER_TICKS_PER_CRAFT;

	for (const ingredient of recipe.ingredients) {
		let left = ingredient.count;
		for (let i = 0; i < record.inputs.length && left > 0; i++) {
			const stack = record.inputs[i];
			if (stack === null || stack.itemId !== ingredient.itemId) continue;
			const take = Math.min(left, stack.stackSize);
			stack.stackSize -= take;
			left -= take;
			if (stack.stackSize <= 0) record.inputs[i] = null;
		}
	}

	if (record.output === null) {
		record.output = { itemId: recipe.resultId, stackSize: recipe.resultCount };
	} else {
		record.output.stackSize += recipe.resultCount;
	}
	return true;
}

const ASSEMBLER_TICKS_PER_CRAFT = 60;

// ─── Transfer helpers ───

/** Whether the record last returned by getLiveRecord came from the store. */
let liveFromStore = false;

/**
 * Live record for a position: the tracked instance when one exists (it owns
 * the in-memory truth and is persisted on the runtime cadence), otherwise a
 * store copy that commitLive writes back immediately.
 *
 * Returns the record directly (no wrapper object or closure per call: this is
 * on the per-hop belt path). Always pair with commitLive before the next
 * getLiveRecord call.
 */
function getLiveRecord(
	x: number,
	y: number,
	z: number,
	kind: MachineKind,
): MachineRecord {
	const entry = tracked.get(key(x, y, z));
	if (entry !== undefined) {
		liveFromStore = false;
		return entry.record;
	}
	liveFromStore = true;
	return getMachineRecord(x, y, z, kind);
}

function commitLive(
	x: number,
	y: number,
	z: number,
	record: MachineRecord,
): void {
	if (liveFromStore) saveMachineRecord(x, y, z, record);
}

/**
 * Try to insert `stack` into whatever block is at (x, y, z): a belt, a machine
 * input/fuel, a station input, or a crate.
 *
 * Returns how many items were accepted - a belt takes the whole stack, the
 * other sinks take one per call. Callers subtract exactly what was accepted,
 * so a partial transfer can never delete items.
 */
function tryInsertInto(
	x: number,
	y: number,
	z: number,
	stack: ItemStack,
): number {
	const blockId = getBlockByWorldCoords(x, y, z);
	if (blockId === 0 || blockId === undefined) return 0;

	// Belt: one stack per block.
	const kind = machineKindForBlock(blockId);
	if (kind === MachineKind.Belt) {
		const target = getLiveRecord(x, y, z, kind);
		if (target.carried !== null) return 0;
		target.carried = { ...stack };
		commitLive(x, y, z, target);
		return stack.stackSize;
	}

	if (
		kind === MachineKind.Assembler ||
		kind === MachineKind.Drill ||
		kind === MachineKind.Generator
	) {
		const target = getLiveRecord(x, y, z, kind);
		const maxStack = getItemMaxStack(stack.itemId);

		// Fuel first for fuel-burning blocks.
		if (
			(kind === MachineKind.Drill || kind === MachineKind.Generator) &&
			fuelValueFor(stack.itemId) > 0 &&
			(target.fuel === null ||
				(target.fuel.itemId === stack.itemId &&
					target.fuel.stackSize < maxStack))
		) {
			if (target.fuel === null) {
				target.fuel = { itemId: stack.itemId, stackSize: 0 };
			}
			target.fuel.stackSize++;
			commitLive(x, y, z, target);
			return 1;
		}

		if (kind === MachineKind.Assembler) {
			for (let i = 0; i < target.inputs.length; i++) {
				const slot = target.inputs[i];
				if (slot === null) {
					target.inputs[i] = { itemId: stack.itemId, stackSize: 1 };
					commitLive(x, y, z, target);
					return 1;
				}
				if (slot.itemId === stack.itemId && slot.stackSize < maxStack) {
					slot.stackSize++;
					commitLive(x, y, z, target);
					return 1;
				}
			}
		}
		return 0;
	}

	// Station: feed its input slot.
	const stationKind = stationKindForBlock(blockId);
	if (stationKind !== undefined) {
		const state = getStationState(x, y, z, stationKind);
		const maxStack = getItemMaxStack(stack.itemId);
		if (
			state.input === null ||
			(state.input.itemId === stack.itemId && state.input.stackSize < maxStack)
		) {
			if (state.input === null) {
				state.input = { itemId: stack.itemId, stackSize: 0 };
			}
			state.input.stackSize++;
			saveStationState(x, y, z, state);
			return 1;
		}
		return 0;
	}

	// Crate / container: first free slot.
	if (blockId === BlockType.WoodCrate) {
		const inv = getBlockInventory(x, y, z);
		for (const row of inv.slots) {
			for (const slot of row) {
				if (slot === null) continue;
				if (slot.itemId !== stack.itemId) continue;
				const maxStack = getItemMaxStack(stack.itemId);
				if (slot.stackSize < maxStack) {
					slot.stackSize++;
					saveBlockInventory(x, y, z, inv);
					return 1;
				}
			}
		}
		for (const row of inv.slots) {
			for (let i = 0; i < row.length; i++) {
				if (row[i] !== null) continue;
				row[i] = { itemId: stack.itemId, stackSize: 1 };
				saveBlockInventory(x, y, z, inv);
				return 1;
			}
		}
	}

	return 0;
}

/** Pull one item from a belt or machine output into a loader. */
function tryExtractFrom(x: number, y: number, z: number): ItemStack | null {
	const blockId = getBlockByWorldCoords(x, y, z);
	if (blockId === 0 || blockId === undefined) return null;

	const kind = machineKindForBlock(blockId);
	if (kind === undefined) return null;

	const record = getLiveRecord(x, y, z, kind);
	const source = kind === MachineKind.Belt ? record.carried : record.output;
	if (source === null) return null;

	const taken: ItemStack = { itemId: source.itemId, stackSize: 1 };
	source.stackSize--;
	if (source.stackSize <= 0) {
		if (kind === MachineKind.Belt) record.carried = null;
		else record.output = null;
	}
	commitLive(x, y, z, record);
	return taken;
}

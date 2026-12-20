/**
 * Chunk-sliced discovery of machine blocks.
 *
 * Every loaded chunk in range is scanned ONCE (a few Y layers per frame) and
 * remembered. It is rescanned only when something invalidates it: a machine
 * is placed in it, or the player leaves and returns. This replaces an endless
 * world sweep that re-read the whole volume forever.
 *
 * Also owns block-presence validation: once discovered, a machine stays
 * tracked for the session, so the only thing that retires it is its block
 * actually being gone - never distance.
 */

import { Chunk } from "@/code/World/Chunk/Chunk";
import {
	getBlockByWorldCoords,
	getBlockStateByWorldCoords,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import { packCoords } from "@/code/World/Chunk/DataStructures/ChunkCoords";
import { SETTING_PARAMS } from "@/code/World/Settings/SETTINGS_PARAMS";
import {
	beltFacingForBlock,
	forgetMachine,
	getMachineRecord,
	machineKindForBlock,
	updateMachineRecord,
} from "./MachineManager";
import {
	key,
	markBeltTopologyDirty,
	markTrackedSetChanged,
	tracked,
} from "./MachineState";

/** Largest discovery/marker radius the settings allow. */
const MAX_SCAN_RADIUS = 128;

/**
 * Active scan radius from the persisted setting (8..128 blocks): the range in
 * which chunks are discovered.
 */
function scanRadius(): number {
	const value = SETTING_PARAMS.MACHINE_SCAN_RADIUS;
	if (!Number.isFinite(value)) return 32;
	return Math.max(8, Math.min(MAX_SCAN_RADIUS, Math.round(value)));
}

/**
 * Radius for belt item markers (0 = off). Independent of the simulation
 * radius: chunks are tracked out to whichever radius is larger, machines tick
 * everywhere once tracked, markers only render within this one.
 */
export function markerRadius(): number {
	const value = SETTING_PARAMS.BELT_MARKER_RADIUS;
	if (!Number.isFinite(value)) return 32;
	return Math.max(0, Math.min(MAX_SCAN_RADIUS, Math.round(value)));
}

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

export function chunkKeyOf(x: number, y: number, z: number): string {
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
	// Track out to the larger of the two radii: markers can extend past the
	// discovery radius.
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
	// The tracked set may grow with this pass.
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

/**
 * One frame of discovery: enqueue new chunks, scan a few layers, validate.
 */
export function updateMachineScan(
	px: number,
	py: number,
	pz: number,
	dtSec: number,
): void {
	maybeEnqueueChunks(px, py, pz, dtSec);
	// Several layers per frame: a 32-layer chunk then registers in a few
	// frames instead of half a second, which is what made machines take
	// forever to appear at larger radii.
	for (let i = 0; i < SCAN_LAYERS_PER_FRAME; i++) scanChunkStep();
	prune(dtSec);
}

/** Forget every chunk scanned so far (world reload / teardown). */
export function clearScanState(): void {
	scannedChunks.clear();
	pendingChunks.length = 0;
	pendingChunkSet.clear();
	scanJob = null;
	lastEnqueueChunk = "";
	lastEnqueueRadius = -1;
	enqueueRetryTimer = 0;
	validationTimer = 0;
}

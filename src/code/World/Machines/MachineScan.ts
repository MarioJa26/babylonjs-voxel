
import { Chunk } from "@/code/World/Chunk/Chunk";
import {
	getBlockByWorldCoords,
	getBlockStateByWorldCoords,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import { packCoords } from "@/code/World/Chunk/DataStructures/ChunkCoords";
import { SETTING_PARAMS } from "@/code/World/Settings/SETTINGS_PARAMS";
import {
	getMachineHosts,
	hostRuntimeCoords,
	isMachineHostRegistered,
	type MachineAddress,
	type MachineHost,
} from "./MachineHost";
import {
	beltFacingForBlock,
	forgetMachine,
	getMachineRecord,
	machineKindForBlock,
	splitterFacingForBlock,
} from "./MachineManager";
import {
	createTracked,
	key,
	markBeltTopologyDirty,
	markTrackedSetChanged,
	type TrackedMachine,
	tracked,
} from "./MachineState";

const MAX_SCAN_RADIUS = 128;

function scanRadius(): number {
	const value = SETTING_PARAMS.MACHINE_SCAN_RADIUS;
	if (!Number.isFinite(value)) return 32;
	return Math.max(8, Math.min(MAX_SCAN_RADIUS, Math.round(value)));
}

export function markerRadius(): number {
	const value = SETTING_PARAMS.BELT_MARKER_RADIUS;
	if (!Number.isFinite(value)) return 32;
	return Math.max(0, Math.min(MAX_SCAN_RADIUS, Math.round(value)));
}

const scannedChunks = new Set<string>();
const pendingChunks: string[] = [];
const pendingChunkSet = new Set<string>();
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

const VALIDATE_INTERVAL_SEC = 1;
let validationTimer = 0;

export function chunkKeyOf(x: number, y: number, z: number): string {
	const size = Chunk.SIZE;
	return `${Math.floor(x / size)},${Math.floor(y / size)},${Math.floor(z / size)}`;
}

function maybeEnqueueChunks(
	px: number,
	py: number,
	pz: number,
	dtSec: number,
): void {
	const size = Chunk.SIZE;
	const playerChunk = `${Math.floor(px / size)},${Math.floor(py / size)},${Math.floor(pz / size)}`;
	const r = Math.max(scanRadius(), markerRadius());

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
				if (!loadedChunkIds.has(packCoords(cx, cy, cz))) continue;
				pendingChunkSet.add(k);
				pendingChunks.push(k);
			}
		}
	}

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

			const record = getMachineRecord(x, y, z, kind);
			record.facing = (beltFacingForBlock(blockId) ??
				splitterFacingForBlock(blockId) ??
				getBlockStateByWorldCoords(x, y, z) & 3) as typeof record.facing;

			markTrackedSetChanged();
			tracked.set(k, createTracked(x, y, z, blockId, kind, record));
		}
	}

	job.layer++;
	if (job.layer >= size) {
		scannedChunks.add(job.key);
		scanJob = null;
	}
}

function invalidateChunkKey(chunkKey: string): void {
	scannedChunks.delete(chunkKey);
	lastEnqueueChunk = "";
}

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


const hostUnsubscribes = new Map<MachineHost, () => void>();
const hostAddress: MachineAddress = {
	host: null,
	x: 0,
	y: 0,
	z: 0,
	lx: 0,
	ly: 0,
	lz: 0,
};

function addHostMachine(
	host: MachineHost,
	lx: number,
	ly: number,
	lz: number,
	blockId: number,
	blockState: number,
): void {
	const kind = machineKindForBlock(blockId);
	if (kind === undefined) return;

	hostRuntimeCoords(host, lx, ly, lz, hostAddress);
	const k = key(hostAddress.x, hostAddress.y, hostAddress.z);
	if (tracked.has(k)) return;

	const record = host.getHostMachineRecord(lx, ly, lz, kind);
	record.facing = (beltFacingForBlock(blockId) ??
		blockState & 3) as typeof record.facing;

	markTrackedSetChanged();
	tracked.set(
		k,
		createTracked(
			hostAddress.x,
			hostAddress.y,
			hostAddress.z,
			blockId,
			kind,
			record,
			host,
			lx,
			ly,
			lz,
		),
	);
}

function scanHost(host: MachineHost): void {
	for (let ly = 0; ly < Chunk.SIZE; ly++) {
		for (let lz = 0; lz < Chunk.SIZE; lz++) {
			for (let lx = 0; lx < Chunk.SIZE; lx++) {
				const blockId = host.getBlockLocal(lx, ly, lz);
				if (blockId === 0) continue;
				addHostMachine(
					host,
					lx,
					ly,
					lz,
					blockId,
					host.getBlockStateLocal(lx, ly, lz),
				);
			}
		}
	}
}

function onHostBlockChanged(
	host: MachineHost,
	lx: number,
	ly: number,
	lz: number,
	blockId: number,
	blockState: number,
): void {
	const kind = machineKindForBlock(blockId);
	hostRuntimeCoords(host, lx, ly, lz, hostAddress);
	const k = key(hostAddress.x, hostAddress.y, hostAddress.z);
	const existing = tracked.get(k);

	if (kind === undefined) {
		if (existing !== undefined) {
			host.forgetHostMachineRecord(lx, ly, lz);
			tracked.delete(k);
			markTrackedSetChanged();
		}
		return;
	}

	if (existing !== undefined) {
		if (existing.kind === kind) {
			existing.blockId = blockId;
			existing.record.facing = (beltFacingForBlock(blockId) ??
				blockState & 3) as typeof existing.record.facing;
			existing.sleep = 0;
			markBeltTopologyDirty();
			return;
		}
		host.forgetHostMachineRecord(lx, ly, lz);
		tracked.delete(k);
	}

	addHostMachine(host, lx, ly, lz, blockId, blockState);
}

function syncMachineHosts(): void {
	for (const host of getMachineHosts()) {
		if (hostUnsubscribes.has(host)) continue;
		hostUnsubscribes.set(
			host,
			host.subscribeBlockChanges((lx, ly, lz, blockId, blockState) =>
				onHostBlockChanged(host, lx, ly, lz, blockId, blockState),
			),
		);
		scanHost(host);
	}
	for (const host of hostUnsubscribes.keys()) {
		if (isMachineHostRegistered(host)) continue;
		hostUnsubscribes.get(host)?.();
		hostUnsubscribes.delete(host);
	}
}

const PRUNE_PER_FRAME = 256;
let pruneIter: Iterator<TrackedMachine> | null = null;
let pruneLoaded: Set<bigint> | null = null;

function snapshotLoadedChunks(): Set<bigint> {
	const ids = new Set<bigint>();
	for (const chunk of Chunk.loadedChunks) ids.add(chunk.id);
	return ids;
}

function isChunkLoadedNow(chunkId: bigint): boolean {
	for (const chunk of Chunk.loadedChunks) if (chunk.id === chunkId) return true;
	return false;
}

function prune(dtSec: number): void {
	if (pruneIter === null) {
		if (tracked.size === 0) return;
		validationTimer -= dtSec;
		if (validationTimer > 0) return;
		validationTimer = VALIDATE_INTERVAL_SEC;
		pruneIter = tracked.values();
		pruneLoaded = snapshotLoadedChunks();
	}

	const loaded = pruneLoaded as Set<bigint>;
	const size = Chunk.SIZE;

	for (let n = 0; n < PRUNE_PER_FRAME; n++) {
		const step = pruneIter.next();
		if (step.done === true) {
			pruneIter = null;
			pruneLoaded = null;
			return;
		}
		const machine = step.value;

		if (machine.host !== null) {
			const host = machine.host;
			if (
				isMachineHostRegistered(host) &&
				host.getBlockLocal(machine.lx, machine.ly, machine.lz) ===
					machine.blockId
			) {
				continue;
			}
			host.forgetHostMachineRecord(machine.lx, machine.ly, machine.lz);
			tracked.delete(machine.key);
			markTrackedSetChanged();
			continue;
		}

		let chunkId = machine.chunkId;
		if (chunkId === null) {
			chunkId = packCoords(
				Math.floor(machine.x / size),
				Math.floor(machine.y / size),
				Math.floor(machine.z / size),
			);
			machine.chunkId = chunkId;
		}
		if (!loaded.has(chunkId)) continue;

		if (
			getBlockByWorldCoords(machine.x, machine.y, machine.z) === machine.blockId
		) {
			continue;
		}
		if (!isChunkLoadedNow(chunkId)) continue;

		forgetMachine(machine.x, machine.y, machine.z);
		tracked.delete(machine.key);
		markTrackedSetChanged();
	}
}

export function updateMachineScan(
	px: number,
	py: number,
	pz: number,
	dtSec: number,
): void {
	syncMachineHosts();
	maybeEnqueueChunks(px, py, pz, dtSec);
	for (let i = 0; i < SCAN_LAYERS_PER_FRAME; i++) scanChunkStep();
	prune(dtSec);
}

export function clearScanState(): void {
	for (const unsubscribe of hostUnsubscribes.values()) unsubscribe();
	hostUnsubscribes.clear();
	scannedChunks.clear();
	pendingChunks.length = 0;
	pendingChunkSet.clear();
	scanJob = null;
	lastEnqueueChunk = "";
	lastEnqueueRadius = -1;
	enqueueRetryTimer = 0;
	validationTimer = 0;
	pruneIter = null;
	pruneLoaded = null;
}

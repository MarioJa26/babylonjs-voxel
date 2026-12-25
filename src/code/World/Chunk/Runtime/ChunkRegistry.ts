import { packChunkKeyFast } from "../../Storage/ChunkKey.js";
import type { Chunk } from "../Chunk";
import { packCoords } from "../DataStructures/ChunkCoords";

export const chunkInstances = new Map<bigint, Chunk>();
export const chunkByNumericKey = new Map<number, Chunk>();

const FAST_SET_COUNT = 256;
const FAST_WAYS = 4;
const FAST_SLOTS = FAST_SET_COUNT * FAST_WAYS;
const FAST_SET_MASK = FAST_SET_COUNT - 1;
const FAST_WAY_MASK = FAST_WAYS - 1;
const FAST_SET_SHIFT = 2;

if (
	(FAST_SET_COUNT & FAST_SET_MASK) !== 0 ||
	(FAST_WAYS & FAST_WAY_MASK) !== 0 ||
	FAST_SET_COUNT !== 1 << FAST_SET_SHIFT
) {
	throw new Error("fast cache sizing must use powers of two");
}

const NUMERIC_XZ_MIN = -1048576;
const NUMERIC_XZ_MAX = 1048576;
const NUMERIC_Y_MIN = -1024;
const NUMERIC_Y_MAX = 1024;

const fastX = new Int32Array(FAST_SLOTS);
const fastY = new Int32Array(FAST_SLOTS);
const fastZ = new Int32Array(FAST_SLOTS);
const fastChunks: (Chunk | undefined)[] = new Array(FAST_SLOTS);

const fastOccupied = new Uint8Array(FAST_SLOTS);

const fastCursors = new Uint8Array(FAST_SET_COUNT);

const fastSlotByChunk = new WeakMap<Chunk, number>();

function inNumericRange(x: number, y: number, z: number): boolean {
	return (
		x >= NUMERIC_XZ_MIN &&
		x < NUMERIC_XZ_MAX &&
		z >= NUMERIC_XZ_MIN &&
		z < NUMERIC_XZ_MAX &&
		y >= NUMERIC_Y_MIN &&
		y < NUMERIC_Y_MAX
	);
}

function getFastSet(x: number, y: number, z: number): number {
	return (
		(Math.imul(x, 93) ^ Math.imul(y, 159) ^ Math.imul(z, 183)) & FAST_SET_MASK
	);
}

function clearFastSlot(index: number): void {
	if (fastOccupied[index] === 0) {
		return;
	}

	const cached = fastChunks[index];

	if (cached !== undefined && fastSlotByChunk.get(cached) === index) {
		fastSlotByChunk.delete(cached);
	}

	fastOccupied[index] = 0;
	fastChunks[index] = undefined;
}

function writeFastSlot(
	index: number,
	x: number,
	y: number,
	z: number,
	chunk: Chunk | undefined,
): void {
	clearFastSlot(index);

	if (chunk !== undefined) {
		const previousIndex = fastSlotByChunk.get(chunk);

		if (previousIndex !== undefined && previousIndex !== index) {
			clearFastSlot(previousIndex);
		}

		fastSlotByChunk.set(chunk, index);
	}

	fastX[index] = x;
	fastY[index] = y;
	fastZ[index] = z;
	fastChunks[index] = chunk;

	fastOccupied[index] = 1;
}

export function invalidateFastChunkCache(chunk: Chunk): void {
	const x = chunk.chunkX;
	const y = chunk.chunkY;
	const z = chunk.chunkZ;

	const chunkSlot = fastSlotByChunk.get(chunk);

	if (chunkSlot !== undefined) {
		clearFastSlot(chunkSlot);
	}

	const setStart = getFastSet(x, y, z) << FAST_SET_SHIFT;
	const end = setStart + FAST_WAYS;

	for (let index = setStart; index < end; index++) {
		if (
			fastOccupied[index] !== 0 &&
			fastX[index] === x &&
			fastY[index] === y &&
			fastZ[index] === z
		) {
			clearFastSlot(index);
		}
	}
}

export function registerChunk(chunk: Chunk): void {
	const x = chunk.chunkX;
	const y = chunk.chunkY;
	const z = chunk.chunkZ;

	invalidateFastChunkCache(chunk);

	chunkInstances.set(chunk.id, chunk);

	if (inNumericRange(x, y, z)) {
		chunkByNumericKey.set(packChunkKeyFast(x, y, z), chunk);
	}
}

export function unregisterChunk(chunk: Chunk): void {
	const x = chunk.chunkX;
	const y = chunk.chunkY;
	const z = chunk.chunkZ;

	if (chunkInstances.get(chunk.id) === chunk) {
		chunkInstances.delete(chunk.id);
	}

	if (inNumericRange(x, y, z)) {
		const numericKey = packChunkKeyFast(x, y, z);

		if (chunkByNumericKey.get(numericKey) === chunk) {
			chunkByNumericKey.delete(numericKey);
		}
	}

	invalidateFastChunkCache(chunk);
}

export function peekChunk(x: number, y: number, z: number): Chunk | undefined {
	if (
		x >= NUMERIC_XZ_MIN &&
		x < NUMERIC_XZ_MAX &&
		z >= NUMERIC_XZ_MIN &&
		z < NUMERIC_XZ_MAX &&
		y >= NUMERIC_Y_MIN &&
		y < NUMERIC_Y_MAX
	) {
		return chunkByNumericKey.get(packChunkKeyFast(x, y, z));
	}

	return chunkInstances.get(packCoords(x, y, z));
}

export function getChunkFast(
	x: number,
	y: number,
	z: number,
): Chunk | undefined {
	const set =
		(Math.imul(x, 93) ^ Math.imul(y, 159) ^ Math.imul(z, 183)) & FAST_SET_MASK;

	const setStart = set << FAST_SET_SHIFT;

	let index = setStart;

	if (
		fastOccupied[index] !== 0 &&
		fastX[index] === x &&
		fastY[index] === y &&
		fastZ[index] === z
	) {
		const cached = fastChunks[index];

		if (cached === undefined) {
			return undefined;
		}

		if (cached.chunkX === x && cached.chunkY === y && cached.chunkZ === z) {
			return cached;
		}

		clearFastSlot(index);
	}

	index = setStart + 1;

	if (
		fastOccupied[index] !== 0 &&
		fastX[index] === x &&
		fastY[index] === y &&
		fastZ[index] === z
	) {
		const cached = fastChunks[index];

		if (cached === undefined) {
			return undefined;
		}

		if (cached.chunkX === x && cached.chunkY === y && cached.chunkZ === z) {
			return cached;
		}

		clearFastSlot(index);
	}

	index = setStart + 2;

	if (
		fastOccupied[index] !== 0 &&
		fastX[index] === x &&
		fastY[index] === y &&
		fastZ[index] === z
	) {
		const cached = fastChunks[index];

		if (cached === undefined) {
			return undefined;
		}

		if (cached.chunkX === x && cached.chunkY === y && cached.chunkZ === z) {
			return cached;
		}

		clearFastSlot(index);
	}

	index = setStart + 3;

	if (
		fastOccupied[index] !== 0 &&
		fastX[index] === x &&
		fastY[index] === y &&
		fastZ[index] === z
	) {
		const cached = fastChunks[index];

		if (cached === undefined) {
			return undefined;
		}

		if (cached.chunkX === x && cached.chunkY === y && cached.chunkZ === z) {
			return cached;
		}

		clearFastSlot(index);
	}

	let chunk: Chunk | undefined;

	if (
		x >= NUMERIC_XZ_MIN &&
		x < NUMERIC_XZ_MAX &&
		z >= NUMERIC_XZ_MIN &&
		z < NUMERIC_XZ_MAX &&
		y >= NUMERIC_Y_MIN &&
		y < NUMERIC_Y_MAX
	) {
		chunk = chunkByNumericKey.get(packChunkKeyFast(x, y, z));
	} else {
		chunk = chunkInstances.get(packCoords(x, y, z));
	}

	const replacementWay = fastCursors[set];
	const replacementIndex = setStart + replacementWay;

	fastCursors[set] = (replacementWay + 1) & FAST_WAY_MASK;

	writeFastSlot(replacementIndex, x, y, z, chunk);

	return chunk;
}

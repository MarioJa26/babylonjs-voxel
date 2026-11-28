// ---------------------------------------------------------------------------
// Chunk key packing
//
// Packs (chunkX, chunkY, chunkZ) into a bigint for use as an OPFS lookup key.
// Uses 21 bits per axis (range ±1,048,576) — plenty for any sane render
// distance and well within bigint's safe integer range.
//
// Delegates to the shared packCoords/unpackChunkCoords encoding in
// ChunkCoords.ts so there is a single source of truth for the bias-based
// 21-bit-per-axis layout.
// ---------------------------------------------------------------------------

import {
	packCoords,
	unpackChunkCoords,
} from "../Chunk/DataStructures/ChunkCoords";

const AXIS_BITS = 21;
const AXIS_BIAS = 1 << (AXIS_BITS - 1); // 1,048,576
const AXIS_MIN = -AXIS_BIAS;
const AXIS_MAX = AXIS_BIAS - 1;

function validateAxis(v: number, name: string): void {
	if (!Number.isInteger(v) || v < AXIS_MIN || v > AXIS_MAX) {
		throw new RangeError(
			`${name} out of range: ${v}. Expected ${AXIS_MIN}..${AXIS_MAX}`,
		);
	}
}

export function packChunkKey(
	chunkX: number,
	chunkY: number,
	chunkZ: number,
): bigint {
	validateAxis(chunkX, "chunkX");
	validateAxis(chunkY, "chunkY");
	validateAxis(chunkZ, "chunkZ");
	return packCoords(chunkX, chunkY, chunkZ);
}

export function unpackChunkKey(key: bigint): {
	chunkX: number;
	chunkY: number;
	chunkZ: number;
} {
	const { x, y, z } = unpackChunkCoords(key);
	return { chunkX: x, chunkY: y, chunkZ: z };
}
export const BIAS_XZ = 1 << 20; // 1,048,576
export const RANGE_XZ = 1 << 21; // 2,097,152
export const BIAS_Y = 1 << 10; // 1,024
export const RANGE_Y = 1 << 11; // 2,048

export function packChunkKeyFast(cx: number, cy: number, cz: number): number {
	return ((cx + BIAS_XZ) * RANGE_Y + (cy + BIAS_Y)) * RANGE_XZ + (cz + BIAS_XZ);
}

/**
 * Unpacks a key back into [cx, cy, cz]. Returns a shared scratch tuple,
 * the same convention used by other scratch buffers in this codebase
 * (e.g. the Int32Array(6) voxel-coordinate scratch in ChunkWorkerPool).
 *
 * Read the values out (destructure immediately) before calling unpack
 * again — the tuple is overwritten on the next call. Safe across `await`
 * only if you've already copied cx/cy/cz into locals beforehand.
 */
const _scratch: [number, number, number] = [0, 0, 0];
export function unpackChunkKeyFast(
	key: number,
): readonly [number, number, number] {
	// Layout (see packChunkKeyFast): cx:21 | cy:11 | cz:21 = 53 bits, so the low
	// 32 bits hold cy and cz exactly and the high 21 bits hold cx. Int32 bit ops
	// replace two float modulos, two floors and three divisions.
	// Split with float math first: `key >>> 0` on a >2^32 double hits V8's slow
	// truncation path (measured slower than the original). `| 0` on the already
	// reduced remainder is a plain uint32->int32 reinterpret.
	const hi = Math.floor(key / 4294967296);
	const lo = (key - hi * 4294967296) | 0;
	_scratch[0] = hi - BIAS_XZ;
	_scratch[1] = (lo >>> 21) - BIAS_Y;
	_scratch[2] = (lo & (RANGE_XZ - 1)) - BIAS_XZ;
	return _scratch;
}

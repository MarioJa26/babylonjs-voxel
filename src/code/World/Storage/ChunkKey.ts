
import {
	packCoords,
	unpackChunkCoords,
} from "../Chunk/DataStructures/ChunkCoords";

const AXIS_BITS = 21;
const AXIS_BIAS = 1 << (AXIS_BITS - 1);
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
export const BIAS_XZ = 1 << 20;
export const RANGE_XZ = 1 << 21;
export const BIAS_Y = 1 << 10;
export const RANGE_Y = 1 << 11;

export function packChunkKeyFast(cx: number, cy: number, cz: number): number {
	return ((cx + BIAS_XZ) * RANGE_Y + (cy + BIAS_Y)) * RANGE_XZ + (cz + BIAS_XZ);
}

const _scratch: [number, number, number] = [0, 0, 0];
export function unpackChunkKeyFast(
	key: number,
): readonly [number, number, number] {
	const hi = Math.floor(key / 4294967296);
	const lo = (key - hi * 4294967296) | 0;
	_scratch[0] = hi - BIAS_XZ;
	_scratch[1] = (lo >>> 21) - BIAS_Y;
	_scratch[2] = (lo & (RANGE_XZ - 1)) - BIAS_XZ;
	return _scratch;
}

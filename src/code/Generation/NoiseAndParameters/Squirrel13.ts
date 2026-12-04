/**
 * A simple, fast hashing utility for deterministic randomness.
 * It uses the Squirrel3 noise function, which is great for procedural generation.
 */
const NOISE1 = 0xb5297a4d;
const NOISE2 = 0x68e31da4;
const NOISE3 = 0x1b56c4e9;
let HASH = 0xc4ceb9fe;

/**
 * Generates a pseudo-random integer for a given 1D position and seed.
 */
export function getPRNGBySeed(position: number, seed: number): number {
	let mangled = position;
	mangled *= NOISE1;
	mangled += seed;
	mangled ^= mangled >> 8;
	mangled += NOISE2;
	mangled ^= mangled << 8;
	mangled *= NOISE3;
	return mangled ^ (mangled >> 8);
}

const POSITION_MIX_SEED = 0x27d4eb2d;
const POSITION_MIX_X = 0x85ebca6b;
const POSITION_MIX_Y = 0x27d4eb2d;
const POSITION_MIX_Z = 0xc2b2ae35;
const POSITION_MIX_SALT = 0x9e3779b1;

/** Final avalanche step for the exact position hashes below. */
function fmixPosition(value: number): number {
	value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
	value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
	return value ^ (value >>> 16);
}

/**
 * Exact 32-bit hash of a world column for per-position generation choices.
 *
 * `getPRNGBySeed` does its multiply/add mixing in float64. Once the
 * intermediate exceeds 2^53, the low bits are lost before the int32
 * conversions, which makes position-derived choices collapse into bands at
 * large world coordinates (tree lean is the most visible example).
 *
 * Every step here stays inside int32 via Math.imul, so the result remains
 * well mixed far from the origin. Coordinates wrap modulo 2^32, which is far
 * beyond the playable range.
 */
export function getPositionPRNG(
	x: number,
	z: number,
	seed: number,
	salt = 0,
): number {
	let h = (seed ^ Math.imul(salt | 0, POSITION_MIX_SALT)) | 0;
	h = Math.imul(h ^ (h >>> 16), POSITION_MIX_SEED);
	h = Math.imul(h ^ (x | 0), POSITION_MIX_X);
	h = (h << 13) | (h >>> 19);
	h = Math.imul(h ^ (z | 0), POSITION_MIX_Z);
	h = (h << 13) | (h >>> 19);
	return fmixPosition(h) | 0;
}

/**
 * Exact 32-bit hash of a world block position for per-block generation
 * choices (leaf holes, small offsets).
 */
export function getPositionPRNG3D(
	x: number,
	y: number,
	z: number,
	seed: number,
	salt = 0,
): number {
	let h = (seed ^ Math.imul(salt | 0, POSITION_MIX_SALT)) | 0;
	h = Math.imul(h ^ (h >>> 16), POSITION_MIX_SEED);
	h = Math.imul(h ^ (x | 0), POSITION_MIX_X);
	h = (h << 13) | (h >>> 19);
	h = Math.imul(h ^ (y | 0), POSITION_MIX_Y);
	h = (h << 13) | (h >>> 19);
	h = Math.imul(h ^ (z | 0), POSITION_MIX_Z);
	h = (h << 13) | (h >>> 19);
	return fmixPosition(h) | 0;
}

export function getPRNG(position: number): number {
	let mangled = position;
	mangled *= NOISE1;
	mangled += HASH;
	mangled ^= mangled >> 8;
	mangled += NOISE2;
	mangled ^= mangled << 8;
	mangled *= NOISE3;
	mangled ^= mangled >> 8;
	HASH = mangled;
	return mangled;
}

/**
 * Like `getPRNG`, but returns a float in [0, 1).
 *
 * NOTE: the hash's final `mangled ^ (mangled >> 8)` uses a sign-extending
 * shift, so bit 31 is always 0 — the output is uniform over [0, 2^31), not
 * [0, 2^32). Dividing by 2^31 compensates.
 */
export function getPRNGUnit(position: number): number {
	let mangled = position;
	mangled *= NOISE1;
	mangled += HASH;
	mangled ^= mangled >> 8;
	mangled += NOISE2;
	mangled ^= mangled << 8;
	mangled *= NOISE3;
	mangled ^= mangled >> 8;
	HASH = mangled;
	return mangled / 2147483648;
}
export function getPRNGUnit2(): number {
	let mangled = HASH;
	mangled *= NOISE1;
	mangled ^= mangled >> 8;
	mangled += NOISE2;
	mangled ^= mangled << 8;
	mangled *= NOISE3;
	mangled ^= mangled >> 8;
	HASH = mangled;
	return mangled / 2147483648;
}

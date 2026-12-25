const NOISE1 = 0xb5297a4d;
const NOISE2 = 0x68e31da4;
const NOISE3 = 0x1b56c4e9;
let HASH = 0xc4ceb9fe;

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

function fmixPosition(value: number): number {
	value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
	value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
	return value ^ (value >>> 16);
}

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

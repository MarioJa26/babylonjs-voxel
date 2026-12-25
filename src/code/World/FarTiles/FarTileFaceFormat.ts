
export const FAR_TILE_Y_OFFSET = 1024;

export const FAR_TILE_MAX_ORIGIN_SLOTS = 1 << 16;

export const KIND_OPAQUE = 0;
export const KIND_WATER = 1;

export const LIGHT_FULL = 0xf0;
export const LIGHT_SIDE = 0xc0;

const COORD_MASK = 0x3ff;
const HEIGHT_MASK = 0xfff;
const BYTE_MASK = 0xff;

const Y_SHIFT = 10;
const Z_SHIFT = 22;

const FACE_HEIGHT_SHIFT = 10;
const BACK_FACE_SHIFT = 20;
const AXIS_SHIFT = 21;

const TILE_Y_SHIFT = 8;
const LIGHT_SHIFT = 16;

export function packWord1(
	w: number,
	h: number,
	axis: number,
	backFace: number,
): number {
	return (
		((w & COORD_MASK) |
			((h & COORD_MASK) << FACE_HEIGHT_SHIFT) |
			((backFace & 1) << BACK_FACE_SHIFT) |
			((axis & 3) << AXIS_SHIFT)) >>>
		0
	);
}

export interface DecodedFarTileFace {
	x: number;
	y: number;
	z: number;
	w: number;
	h: number;
	axis: number;
	backFace: number;
	tileX: number;
	tileY: number;
	light: number;
	kind: number;
	originSlot: number;
}

export function decodeFarTileFace(
	faces: Uint32Array,
	faceIndex: number,
): DecodedFarTileFace {
	const offset = faceIndex << 2;

	const word0 = faces[offset];
	const word1 = faces[offset + 1];
	const word2 = faces[offset + 2];
	const word3 = faces[offset + 3];

	return {
		x: word0 & COORD_MASK,
		y: ((word0 >>> Y_SHIFT) & HEIGHT_MASK) - FAR_TILE_Y_OFFSET,
		z: (word0 >>> Z_SHIFT) & COORD_MASK,

		w: word1 & COORD_MASK,
		h: (word1 >>> FACE_HEIGHT_SHIFT) & COORD_MASK,
		backFace: (word1 >>> BACK_FACE_SHIFT) & 1,
		axis: (word1 >>> AXIS_SHIFT) & 3,

		tileX: word2 & BYTE_MASK,
		tileY: (word2 >>> TILE_Y_SHIFT) & BYTE_MASK,
		light: (word2 >>> LIGHT_SHIFT) & BYTE_MASK,

		kind: word3 & BYTE_MASK,
		originSlot: (word3 >>> 8) & 0xffff,
	};
}

import {
	unpackBlockId,
	unpackBlockState,
} from "../../Chunk/DataStructures/BlockEncoding";
import {
	BLOCK_TYPE,
	FIRE_BLOCK_ID,
	LAVA_BLOCK_ID,
	OIL_BLOCK_ID,
	WATER_BLOCK_ID,
} from "../../Chunk/Worker/ChunkMesherConstants";
import {
	FACE_ALL,
	FACE_NX,
	FACE_NY,
	FACE_NZ,
	FACE_PX,
	FACE_PY,
	FACE_PZ,
	getShapeForBlockId,
	isCrossBlockId,
	isCrossDiagonalBlockId,
} from "../../Shape/BlockShapes";
import {
	getTransformedShapeBoxes,
	type ShapeBounds,
} from "../../Shape/BlockShapeTransforms";
import { isFenceBlockId } from "../../Shape/FenceConnect";
import {
	getSourceBlockId,
	getVirtualBlockIdsForSource,
	isGlassBlockId,
} from "../../Texture/BlockMaterial";
import { type BlockShapeInfo, MaterialType } from "../types/MeshTypes";

export const FLAG_SOLID = 1 << 0;
export const FLAG_TRANSPARENT = 1 << 1;
export const FLAG_PARTIAL = 1 << 2;
export const FLAG_GREEDY = 1 << 3;
export const FLAG_WATER_GLASS = 1 << 4;
export const FLAG_CUSTOM_CROSS = 1 << 5;
export const FLAG_CUSTOM_CROSS_DIAGONAL = 1 << 6;
export const FLAG_CUSTOM_FENCE = 1 << 7;

const DENSE_CACHE_SIZE = 1 << 16;
const DENSE_CACHE_MASK = DENSE_CACHE_SIZE - 1;

const FIC_READY = 1 << 31;
const FIC_ISCUBE = 1 << 30;
const FIC_ID_SHIFT = 16;
const FIC_ID_MASK = 0x3ff << FIC_ID_SHIFT;
const FIC_FLAGS_MASK = 0xffff;

const ENTRIES = new Int32Array(DENSE_CACHE_SIZE);
const SHAPES: (BlockShapeInfo | undefined)[] = new Array(DENSE_CACHE_SIZE).fill(
	undefined,
);
const BOXES: (readonly ShapeBounds[] | undefined)[] = new Array(
	DENSE_CACHE_SIZE,
).fill(undefined);

export const CLOSED_FACES_LUT = new Uint8Array(DENSE_CACHE_SIZE);

const ENTRIES_OVERFLOW = new Map<number, number>();
const SHAPES_OVERFLOW = new Map<number, BlockShapeInfo>();
const BOXES_OVERFLOW = new Map<number, readonly ShapeBounds[]>();

function canUseDenseCache(packed: number): boolean {
	return packed >= 0 && packed <= DENSE_CACHE_MASK;
}

const GLASS_BLOCK_IDS = new Set([60, 61]);
export const GLASS_ID_LUT = (() => {
	const lut = new Uint8Array(2048);
	for (const id of GLASS_BLOCK_IDS) {
		lut[id] = 1;
		for (const virtualId of getVirtualBlockIdsForSource(id)) {
			if (virtualId >= 0 && virtualId < lut.length) lut[virtualId] = 1;
		}
	}
	return lut;
})();

export function isGlassBlock(blockId: number): boolean {
	if (typeof blockId !== "number" || !Number.isFinite(blockId)) return false;
	const id = Math.floor(blockId);
	if (id >= 0 && id < GLASS_ID_LUT.length) {
		if (GLASS_ID_LUT[id] !== 0) return true;
	}
	return isGlassBlockId(id);
}

const TINT_BUCKET_LUT_SIZE = 2048;
const TINT_BUCKET_LUT: Uint8Array = new Uint8Array(TINT_BUCKET_LUT_SIZE).fill(
	1,
);

for (const id of [WATER_BLOCK_ID, 60, 61]) TINT_BUCKET_LUT[id] = 4;
for (const id of [15, 43, 44, 64, 66]) TINT_BUCKET_LUT[id] = 3;
for (const id of [3, 8, 14, 23, 45, 46, 47]) TINT_BUCKET_LUT[id] = 2;
for (const id of [10, 11, 12, 13, 22, 28, 31]) TINT_BUCKET_LUT[id] = 5;
for (let id = 32; id <= 42; id++) TINT_BUCKET_LUT[id] = 5;

for (let source = 1; source < 128; source++) {
	const tint = TINT_BUCKET_LUT[source];
	if (tint === 1) continue;
	const base = 500 + (source - 1) * 5;
	for (let i = 0; i < 5; i++) {
		const virtualId = base + i;
		if (virtualId >= 0 && virtualId < TINT_BUCKET_LUT_SIZE) {
			TINT_BUCKET_LUT[virtualId] = tint;
		}
	}
}
for (const source of [WATER_BLOCK_ID, 60, 61]) {
	for (const virtualId of getVirtualBlockIdsForSource(source)) {
		if (virtualId >= 0 && virtualId < TINT_BUCKET_LUT_SIZE) {
			TINT_BUCKET_LUT[virtualId] = 4;
		}
	}
}

export const BlockTint: Uint8Array = new Uint8Array(TINT_BUCKET_LUT_SIZE);
for (let id = 0; id < TINT_BUCKET_LUT_SIZE; id++) {
	BlockTint[id] = TINT_BUCKET_LUT[id];
}

export function getBlockTint(blockId: number): number {
	if (typeof blockId !== "number" || !Number.isFinite(blockId)) return 1;
	const id = Math.floor(blockId);
	if (id >= 0 && id < BlockTint.length) return BlockTint[id];
	const source = getSourceBlockId(id);
	if (source >= 0 && source < BlockTint.length) return BlockTint[source];
	return 1;
}

const MATERIAL_TYPE_LUT_SIZE = 2048;
export const MATERIAL_TYPE_LUT: Uint8Array = new Uint8Array(
	MATERIAL_TYPE_LUT_SIZE,
);
for (const id of [WATER_BLOCK_ID, LAVA_BLOCK_ID, OIL_BLOCK_ID, 60, 61]) {
	MATERIAL_TYPE_LUT[id] = MaterialType.WaterOrGlass;
	for (const virtualId of getVirtualBlockIdsForSource(id)) {
		if (virtualId >= 0 && virtualId < MATERIAL_TYPE_LUT_SIZE) {
			MATERIAL_TYPE_LUT[virtualId] = MaterialType.WaterOrGlass;
		}
	}
}
MATERIAL_TYPE_LUT[FIRE_BLOCK_ID] = MaterialType.Cutout;
for (const id of [64, 66, 91]) {
	MATERIAL_TYPE_LUT[id] = MaterialType.Cutout;
	for (const virtualId of getVirtualBlockIdsForSource(id)) {
		if (virtualId >= 0 && virtualId < MATERIAL_TYPE_LUT_SIZE) {
			MATERIAL_TYPE_LUT[virtualId] = MaterialType.Cutout;
		}
	}
}

export function getMaterialType(blockId: number): MaterialType {
	if (typeof blockId !== "number" || !Number.isFinite(blockId)) {
		return MaterialType.Default;
	}
	const id = Math.floor(blockId);
	if (id >= 0 && id < MATERIAL_TYPE_LUT.length) {
		const viaLut = MATERIAL_TYPE_LUT[id];
		if (viaLut !== MaterialType.Default) return viaLut as MaterialType;
	}
	const source = getSourceBlockId(id);
	if (
		source === WATER_BLOCK_ID ||
		source === LAVA_BLOCK_ID ||
		source === OIL_BLOCK_ID ||
		source === 60 ||
		source === 61
	) {
		return MaterialType.WaterOrGlass;
	}
	if (
		source === FIRE_BLOCK_ID ||
		source === 64 ||
		source === 66 ||
		source === 91
	) {
		return MaterialType.Cutout;
	}
	return MaterialType.Default;
}

const EPS = 1e-6;

const EMPTY_SHAPE_INFO: BlockShapeInfo = {
	isCube: false,
	isSliceCompatible: false,
	sliceMask: 0,
	closedFaceMask: 0,
};

type FaceRect = {
	u0: number;
	u1: number;
	v0: number;
	v1: number;
};

const FACE_RECT_POOL: FaceRect[] = [];
for (let i = 0; i < 64; i++) {
	FACE_RECT_POOL.push({ u0: 0, u1: 0, v0: 0, v1: 0 });
}
let _faceRectPoolIndex = 0;

function obtainFaceRect(): FaceRect {
	if (_faceRectPoolIndex < FACE_RECT_POOL.length) {
		return FACE_RECT_POOL[_faceRectPoolIndex++];
	}
	const r: FaceRect = { u0: 0, u1: 0, v0: 0, v1: 0 };
	FACE_RECT_POOL.push(r);
	_faceRectPoolIndex++;
	return r;
}

function resetFaceRectPool(): void {
	_faceRectPoolIndex = 0;
}

const _uEdgesScratch: number[] = [0, 1];
const _vEdgesScratch: number[] = [0, 1];

const pxArr: FaceRect[] = [];
const nxArr: FaceRect[] = [];
const pyArr: FaceRect[] = [];
const nyArr: FaceRect[] = [];
const pzArr: FaceRect[] = [];
const nzArr: FaceRect[] = [];

function clamp01(v: number): number {
	return Math.min(1, Math.max(0, v));
}

function pushRect(
	rects: FaceRect[],
	u0: number,
	u1: number,
	v0: number,
	v1: number,
): void {
	const cu0 = clamp01(Math.min(u0, u1));
	const cu1 = clamp01(Math.max(u0, u1));
	const cv0 = clamp01(Math.min(v0, v1));
	const cv1 = clamp01(Math.max(v0, v1));

	if (cu1 - cu0 <= EPS || cv1 - cv0 <= EPS) return;

	const r = obtainFaceRect();
	r.u0 = cu0;
	r.u1 = cu1;
	r.v0 = cv0;
	r.v1 = cv1;
	rects.push(r);
}

function doesRectUnionCoverUnitSquare(rects: FaceRect[]): boolean {
	const n = rects.length;
	if (n === 0) return false;

	if (n === 1) {
		const r = rects[0];
		if (!r) return false;
		return r.u0 <= EPS && r.u1 >= 1 - EPS && r.v0 <= EPS && r.v1 >= 1 - EPS;
	}

	if (n === 2) {
		const a = rects[0];
		const b = rects[1];
		if (!a || !b) return false;
		if (a.u0 <= EPS && a.u1 >= 1 - EPS && a.v0 <= EPS && a.v1 >= 1 - EPS)
			return true;
		if (b.u0 <= EPS && b.u1 >= 1 - EPS && b.v0 <= EPS && b.v1 >= 1 - EPS)
			return true;
		if (
			a.v0 <= EPS &&
			a.v1 >= 1 - EPS &&
			b.v0 <= EPS &&
			b.v1 >= 1 - EPS &&
			a.u0 <= EPS &&
			a.u1 + EPS >= b.u0 &&
			b.u1 >= 1 - EPS
		)
			return true;
		if (
			a.u0 <= EPS &&
			a.u1 >= 1 - EPS &&
			b.u0 <= EPS &&
			b.u1 >= 1 - EPS &&
			a.v0 <= EPS &&
			a.v1 + EPS >= b.v0 &&
			b.v1 >= 1 - EPS
		)
			return true;
		return doesTwoRectsCoverUnitSquare(a, b);
	}

	for (let i = 0; i < n; i++) {
		const r = rects[i];
		if (!r) continue;
		if (r.u0 <= EPS && r.u1 >= 1 - EPS && r.v0 <= EPS && r.v1 >= 1 - EPS)
			return true;
	}

	return doesRectUnionCoverUnitSquareGeneral(rects);
}

const CORNERS: ReadonlyArray<readonly [number, number]> = [
	[0, 0],
	[1, 0],
	[0, 1],
	[1, 1],
];

function doesTwoRectsCoverUnitSquare(a: FaceRect, b: FaceRect): boolean {
	for (const [u, v] of CORNERS) {
		const inA =
			u >= a.u0 - EPS && u <= a.u1 + EPS && v >= a.v0 - EPS && v <= a.v1 + EPS;
		const inB =
			u >= b.u0 - EPS && u <= b.u1 + EPS && v >= b.v0 - EPS && v <= b.v1 + EPS;
		if (!inA && !inB) return false;
	}
	const uOverlap = Math.min(a.u1, b.u1) - Math.max(a.u0, b.u0) >= -EPS;
	const vOverlap = Math.min(a.v1, b.v1) - Math.max(a.v0, b.v0) >= -EPS;
	return uOverlap || vOverlap;
}

function doesRectUnionCoverUnitSquareGeneral(rects: FaceRect[]): boolean {
	_uEdgesScratch.length = 2;
	_uEdgesScratch[0] = 0;
	_uEdgesScratch[1] = 1;
	_vEdgesScratch.length = 2;
	_vEdgesScratch[0] = 0;
	_vEdgesScratch[1] = 1;

	for (const r of rects) {
		_uEdgesScratch.push(r.u0, r.u1);
		_vEdgesScratch.push(r.v0, r.v1);
	}

	_uEdgesScratch.sort((a, b) => a - b);
	_vEdgesScratch.sort((a, b) => a - b);

	for (let ui = 0; ui < _uEdgesScratch.length - 1; ui++) {
		const u0 = _uEdgesScratch[ui];
		const u1 = _uEdgesScratch[ui + 1];
		if (u1 - u0 <= EPS) continue;

		for (let vi = 0; vi < _vEdgesScratch.length - 1; vi++) {
			const v0 = _vEdgesScratch[vi];
			const v1 = _vEdgesScratch[vi + 1];
			if (v1 - v0 <= EPS) continue;

			let covered = false;

			for (const r of rects) {
				if (
					r.u0 <= u0 + EPS &&
					r.u1 >= u1 - EPS &&
					r.v0 <= v0 + EPS &&
					r.v1 >= v1 - EPS
				) {
					covered = true;
					break;
				}
			}

			if (!covered) return false;
		}
	}

	return true;
}

function computeClosedFaceMaskFromBoxes(boxes: readonly ShapeBounds[]): number {
	if (boxes.length === 0) return 0;

	resetFaceRectPool();
	pxArr.length = 0;
	nxArr.length = 0;
	pyArr.length = 0;
	nyArr.length = 0;
	pzArr.length = 0;
	nzArr.length = 0;

	for (const box of boxes) {
		const min = box.min;
		const max = box.max;
		const faceMask = box.faceMask;

		if ((faceMask & FACE_PX) !== 0 && max[0] >= 1 - EPS) {
			pushRect(pxArr, min[1], max[1], min[2], max[2]);
		}
		if ((faceMask & FACE_NX) !== 0 && min[0] <= EPS) {
			pushRect(nxArr, min[1], max[1], min[2], max[2]);
		}

		if ((faceMask & FACE_PY) !== 0 && max[1] >= 1 - EPS) {
			pushRect(pyArr, min[0], max[0], min[2], max[2]);
		}
		if ((faceMask & FACE_NY) !== 0 && min[1] <= EPS) {
			pushRect(nyArr, min[0], max[0], min[2], max[2]);
		}

		if ((faceMask & FACE_PZ) !== 0 && max[2] >= 1 - EPS) {
			pushRect(pzArr, min[0], max[0], min[1], max[1]);
		}
		if ((faceMask & FACE_NZ) !== 0 && min[2] <= EPS) {
			pushRect(nzArr, min[0], max[0], min[1], max[1]);
		}
	}

	let mask = 0;
	if (doesRectUnionCoverUnitSquare(pxArr)) mask |= FACE_PX;
	if (doesRectUnionCoverUnitSquare(nxArr)) mask |= FACE_NX;
	if (doesRectUnionCoverUnitSquare(pyArr)) mask |= FACE_PY;
	if (doesRectUnionCoverUnitSquare(nyArr)) mask |= FACE_NY;
	if (doesRectUnionCoverUnitSquare(pzArr)) mask |= FACE_PZ;
	if (doesRectUnionCoverUnitSquare(nzArr)) mask |= FACE_NZ;

	return mask;
}

function isFullCubeFromBoxes(
	shapeBoxCount: number,
	boxes: readonly ShapeBounds[],
): boolean {
	if (shapeBoxCount !== 1 || boxes.length !== 1) {
		return false;
	}

	const box = boxes[0];

	return (
		box.min[0] === 0 &&
		box.min[1] === 0 &&
		box.min[2] === 0 &&
		box.max[0] === 1 &&
		box.max[1] === 1 &&
		box.max[2] === 1 &&
		box.faceMask === FACE_ALL
	);
}

function isGreedyCompatibleFromShape(
	blockId: number,
	packedBlock: number,
	shapeInfo: BlockShapeInfo,
	boxes: readonly ShapeBounds[],
): boolean {
	if (!packedBlock) return false;

	const shape = getShapeForBlockId(blockId);

	if (shapeInfo.isCube) {
		return true;
	}

	if (
		shape.usesSliceState &&
		shape.boxes.length === 1 &&
		shape.boxes[0].faceMask === FACE_ALL &&
		shape.boxes[0].min[0] === 0 &&
		shape.boxes[0].min[1] === 0 &&
		shape.boxes[0].min[2] === 0 &&
		shape.boxes[0].max[0] === 1 &&
		shape.boxes[0].max[1] === 1 &&
		shape.boxes[0].max[2] === 1
	) {
		return true;
	}

	void boxes;
	return false;
}

function buildEntry(packed: number): number {
	const id = unpackBlockId(packed);
	const blockState = unpackBlockState(packed);
	const shape = getShapeForBlockId(id);
	const boxes = getTransformedShapeBoxes(id, blockState);
	const materialType = getMaterialType(id);

	const isGlassOrWater = materialType === MaterialType.WaterOrGlass;

	const shapeInfo: BlockShapeInfo = {
		isCube: isFullCubeFromBoxes(shape.boxes.length, boxes),
		isSliceCompatible: shape.usesSliceState,
		sliceMask: shape.usesSliceState ? (blockState >> 3) & 0x7 : 0,
		closedFaceMask: isGlassOrWater ? 0 : computeClosedFaceMaskFromBoxes(boxes),
	};
	const greedyCompatible = isGreedyCompatibleFromShape(
		id,
		packed,
		shapeInfo,
		boxes,
	);

	let flags = 0;
	if (id !== 0) flags |= FLAG_SOLID;
	if (materialType === MaterialType.WaterOrGlass || BLOCK_TYPE[id] !== 0) {
		flags |= FLAG_TRANSPARENT;
	}
	if (!shapeInfo.isCube) flags |= FLAG_PARTIAL;
	if (greedyCompatible) flags |= FLAG_GREEDY;
	if (materialType === MaterialType.WaterOrGlass) flags |= FLAG_WATER_GLASS;
	if (!greedyCompatible) {
		if (isCrossBlockId(id)) flags |= FLAG_CUSTOM_CROSS;
		else if (isCrossDiagonalBlockId(id)) flags |= FLAG_CUSTOM_CROSS_DIAGONAL;
		else if (isFenceBlockId(id)) flags |= FLAG_CUSTOM_FENCE;
	}

	const entry =
		FIC_READY |
		(id << FIC_ID_SHIFT) |
		(flags & FIC_FLAGS_MASK) |
		(shapeInfo.isCube ? FIC_ISCUBE : 0);

	if (canUseDenseCache(packed)) {
		CLOSED_FACES_LUT[packed] = shapeInfo.closedFaceMask;
		ENTRIES[packed] = entry | 0;
		SHAPES[packed] = shapeInfo;
		BOXES[packed] = boxes;
	} else {
		ENTRIES_OVERFLOW.set(packed, entry | 0);
		SHAPES_OVERFLOW.set(packed, shapeInfo);
		BOXES_OVERFLOW.set(packed, boxes);
	}

	return entry | 0;
}

function getEntry(packed: number): number {
	if (!packed) return 0;

	if (canUseDenseCache(packed)) {
		const e = ENTRIES[packed];
		if (e < 0) return e;
		return buildEntry(packed);
	}

	const overflow = ENTRIES_OVERFLOW.get(packed);
	if (overflow !== undefined) return overflow;
	return buildEntry(packed);
}

export const ENTRY_IS_CUBE = FIC_ISCUBE;

export function getFullBlockEntry(packed: number): number {
	return getEntry(packed);
}

export function getCachedFlagsAndId(packed: number): number {
	return getEntry(packed) & (FIC_FLAGS_MASK | FIC_ID_MASK);
}

const FLAGS_AND_ID_ID_MASK = 0xffff0000;

export function getFlagsFromCombined(combined: number): number {
	return combined & 0xffff;
}

export function getIdFromCombined(combined: number): number {
	return (combined & FLAGS_AND_ID_ID_MASK) >>> 16;
}

export function getCachedFlags(packed: number): number {
	return getEntry(packed) & FIC_FLAGS_MASK;
}

export function getCachedBlockId(packed: number): number {
	if (!packed) return 0;
	return (getEntry(packed) & FIC_ID_MASK) >>> FIC_ID_SHIFT;
}

export function getCachedIsCube(packed: number): boolean {
	if (!packed) return false;
	return (getEntry(packed) & FIC_ISCUBE) !== 0;
}

export function isGreedyCompatiblePackedBlock(packed: number): boolean {
	if (!packed) return false;
	return (getEntry(packed) & FLAG_GREEDY) !== 0;
}

export function getShapeInfo(packed: number): BlockShapeInfo {
	if (!packed) return EMPTY_SHAPE_INFO;

	if (canUseDenseCache(packed)) {
		const cached = SHAPES[packed];
		if (cached) return cached;

		buildEntry(packed);
		return SHAPES[packed] ?? EMPTY_SHAPE_INFO;
	}

	const overflow = SHAPES_OVERFLOW.get(packed);
	if (overflow) return overflow;

	buildEntry(packed);
	return SHAPES_OVERFLOW.get(packed) ?? EMPTY_SHAPE_INFO;
}

export function getRuntimeShapeBoxes(packed: number): readonly ShapeBounds[] {
	if (!packed) return [];

	if (canUseDenseCache(packed)) {
		const cached = BOXES[packed];
		if (cached) return cached;

		buildEntry(packed);
		return BOXES[packed] ?? [];
	}

	const overflow = BOXES_OVERFLOW.get(packed);
	if (overflow) return overflow;

	buildEntry(packed);
	return BOXES_OVERFLOW.get(packed) ?? [];
}

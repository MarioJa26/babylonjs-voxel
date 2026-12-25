import { unpackBlockId } from "../../Chunk/DataStructures/BlockEncoding";
import { isLiquidSourceId } from "../../Liquid/LiquidRegistry";
import { getSourceBlockId } from "../../Texture/BlockMaterial";
import { type FaceName, getFaceName } from "../../Texture/FaceName";
import { FLAG_SOLID, getCachedFlagsAndId } from "./BlockInfoCache";
import { quantizeByteForLOD } from "./LightPipeline";
import type { QuadBuffer } from "./QuadBuffer";
import type { MeshBuildSession, PaddedGrids } from "./WorkerMeshHelpers";


const FACE_PX: FaceName = getFaceName(0, false);
const FACE_PZ: FaceName = getFaceName(2, false);

const TOP_NONE = -1;
const TOP_UNKNOWN = -2;

export function emitLodBorderSkirts(session: MeshBuildSession): void {
	const size = session.size;
	const step = session.lodStep;
	const grids = session.activeGrids;

	if (session.blocksChangedThisBuild && grids) {
		invalidateBorderCache(grids, size, step);
	}

	if (step <= 1) return;

	const sides = session.borderSkirtSides;
	if (sides === 0) return;

	if (session.uniformFillId === 0) return;

	const depth = Math.min(48, step * 8);
	const span = step < size ? step : size;
	const out = session.quadOpaque;

	if (sides & 1)
		emitSide(session, out, 0, 0, 0, 1, size, step, depth, span, true, FACE_PX);
	if (sides & 2)
		emitSide(
			session,
			out,
			1,
			size - 1,
			size,
			0,
			size,
			step,
			depth,
			span,
			true,
			FACE_PX,
		);
	if (sides & 4)
		emitSide(session, out, 2, 0, 0, 1, size, step, depth, span, false, FACE_PZ);
	if (sides & 8)
		emitSide(
			session,
			out,
			3,
			size - 1,
			size,
			0,
			size,
			step,
			depth,
			span,
			false,
			FACE_PZ,
		);
}

function emitSide(
	session: MeshBuildSession,
	out: QuadBuffer,
	slot: number,
	fixed: number,
	plane: number,
	back: number,
	size: number,
	step: number,
	depth: number,
	span: number,
	isX: boolean,
	face: FaceName,
): void {
	for (let i = 0; i < size; i += step) {
		emitBorderColumn(
			session,
			out,
			slot,
			i,
			isX ? fixed : i,
			isX ? i : fixed,
			isX ? 0 : 2,
			back,
			isX ? plane : i,
			isX ? i : plane,
			span,
			depth,
			face,
		);
	}
}

function ensureBorderCache(
	grids: PaddedGrids,
	size: number,
	step: number,
): void {
	const n = 4 * size;
	if (
		!grids.borderTopY ||
		!grids.borderTopPacked ||
		grids.borderTopY.length < n ||
		grids.borderTopSize !== size ||
		grids.borderTopStep !== step
	) {
		grids.borderTopY = new Int16Array(n).fill(TOP_UNKNOWN);
		grids.borderTopPacked = new Uint16Array(n);
		grids.borderTopSize = size;
		grids.borderTopStep = step;
	}
}

function invalidateBorderCache(
	grids: PaddedGrids,
	size: number,
	step: number,
): void {
	ensureBorderCache(grids, size, step);
	grids.borderTopY!.fill(TOP_UNKNOWN);
}

function isLiquidPacked(packed: number): boolean {
	return isLiquidSourceId(getSourceBlockId(unpackBlockId(packed & 0xffff)));
}

function emitSkirt(
	out: QuadBuffer,
	yTop: number,
	packedBlockId: number,
	blockId: number,
	light: number,
	axis: number,
	back: number,
	x: number,
	yBottomRaw: number,
	z: number,
	span: number,
	face: FaceName,
): void {
	void packedBlockId;

	if (blockId <= 0) {
		return;
	}

	const yBottom = yBottomRaw > 0 ? yBottomRaw : 0;
	const vertical = yTop + 1 - yBottom;

	if (vertical <= 0) {
		return;
	}

	const quantizedLight = quantizeByteForLOD(light) & 0xff;

	out.emitQuadRawUnits(
		x,
		yBottom,
		z,
		axis,
		axis === 0 ? vertical : span,
		axis === 0 ? span : vertical,
		blockId,
		back,
		quantizedLight,
		0,
		face,
	);
}

function emitBorderColumn(
	session: MeshBuildSession,
	out: QuadBuffer,
	slot: number,
	col: number,
	cx: number,
	cz: number,
	axis: number,
	back: number,
	qx: number,
	qz: number,
	span: number,
	depth: number,
	face: FaceName,
): void {
	const size = session.size;
	const step = session.lodStep;
	const ps = session.ps;
	const ps2 = session.ps2;

	const blocks = session.block;
	const opaque = session.opaque;
	const lights = session.light;
	const grids = session.activeGrids;

	let outwardOffset: number;

	switch (slot) {
		case 0:
			outwardOffset = -1;
			break;
		case 1:
			outwardOffset = 1;
			break;
		case 2:
			outwardOffset = -ps2;
			break;
		default:
			outwardOffset = ps2;
			break;
	}

	const cacheIndex = slot * size + col;

	let startY = size - 1;
	let cacheHit = false;

	if (
		grids !== undefined &&
		!session.blocksChangedThisBuild &&
		grids.borderTopY !== undefined &&
		grids.borderTopPacked !== undefined &&
		grids.borderTopSize === size &&
		grids.borderTopStep === step
	) {
		const cachedTopY = grids.borderTopY[cacheIndex];

		if (cachedTopY === TOP_NONE) {
			return;
		}

		if (cachedTopY !== TOP_UNKNOWN) {
			startY = cachedTopY;
			cacheHit = true;
		}
	}

	let firstY = TOP_NONE;
	let firstPacked = 0;
	let stopY = 0;

	let runTop = TOP_NONE;
	let runPacked = 0;
	let runBlockId = 0;
	let runLight = 0;

	let index = cx + 1 + (startY + 1) * ps + (cz + 1) * ps2;

	for (let y = startY; y >= 0; y--, index -= ps) {
		if (firstY >= 0 && y < stopY) {
			if (runTop >= 0) {
				emitSkirt(
					out,
					runTop,
					runPacked,
					runBlockId,
					runLight,
					axis,
					back,
					qx,
					stopY,
					qz,
					span,
					face,
				);

				runTop = TOP_NONE;
			}

			break;
		}

		const packed = blocks[index];

		let solid = opaque[index] !== 0;

		if (!solid && packed !== 0) {
			const flags = getCachedFlagsAndId(packed) & 0xffff;
			solid = (flags & FLAG_SOLID) !== 0;
		}

		if (!solid || packed === 0) {
			if (runTop >= 0) {
				emitSkirt(
					out,
					runTop,
					runPacked,
					runBlockId,
					runLight,
					axis,
					back,
					qx,
					y + 1,
					qz,
					span,
					face,
				);

				runTop = TOP_NONE;
			}

			continue;
		}

		const blockId = unpackBlockId(packed);
		const sourceBlockId = getSourceBlockId(blockId);

		if (isLiquidSourceId(sourceBlockId)) {
			if (firstY < 0) {
				break;
			}

			if (runTop >= 0) {
				emitSkirt(
					out,
					runTop,
					runPacked,
					runBlockId,
					runLight,
					axis,
					back,
					qx,
					y + 1,
					qz,
					span,
					face,
				);

				runTop = TOP_NONE;
			}

			continue;
		}

		if (firstY < 0) {
			firstY = y;
			firstPacked = packed;
			stopY = y + 1 - depth;
		}

		if (runTop < 0) {
			runTop = y;
			runPacked = packed;
			runBlockId = blockId;

			const aboveLight = lights[index + ps];
			const outwardLight = lights[index + outwardOffset];

			runLight = aboveLight > outwardLight ? aboveLight : outwardLight;

			continue;
		}

		if (blockId !== runBlockId) {
			emitSkirt(
				out,
				runTop,
				runPacked,
				runBlockId,
				runLight,
				axis,
				back,
				qx,
				y + 1,
				qz,
				span,
				face,
			);

			runTop = y;
			runPacked = packed;
			runBlockId = blockId;

			const aboveLight = lights[index + ps];
			const outwardLight = lights[index + outwardOffset];

			runLight = aboveLight > outwardLight ? aboveLight : outwardLight;

			continue;
		}

		const outwardLight = lights[index + outwardOffset];

		if (outwardLight > runLight) {
			runLight = outwardLight;
		}
	}

	if (runTop >= 0) {
		emitSkirt(
			out,
			runTop,
			runPacked,
			runBlockId,
			runLight,
			axis,
			back,
			qx,
			stopY,
			qz,
			span,
			face,
		);
	}

	if (grids === undefined || cacheHit) {
		return;
	}

	ensureBorderCache(grids, size, step);

	const topYCache = grids.borderTopY;
	const packedCache = grids.borderTopPacked;

	if (topYCache === undefined || packedCache === undefined) {
		return;
	}

	if (firstY < 0) {
		topYCache[cacheIndex] = TOP_NONE;
		packedCache[cacheIndex] = 0;
		return;
	}

	topYCache[cacheIndex] = firstY;
	packedCache[cacheIndex] = firstPacked;
}

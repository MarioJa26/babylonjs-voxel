import { isLiquidBlockId } from "@/code/World/Liquid/LiquidRegistry";
import { BlockType } from "@/code/World/Texture/BlockType";
import {
	CAVE_FLAG_CARVED,
	CAVE_FLAG_TUNNEL_CORE,
	evaluateCaveCarve,
} from "../Caves/CaveCarver";
import type { CaveNoiseGrid } from "../Caves/CaveNoiseGrid";
import type { GenerationParamsType } from "../NoiseAndParameters/GenerationParams";
import {
	getPositionPRNG,
	getPositionPRNG3D,
} from "../NoiseAndParameters/Squirrel13";
import { fillMineshaftSealMask } from "../Structure/MineshaftSeal";
import { fillSealColumnMask } from "../Structure/StructureSeal";
import { fillLakeSealMask } from "../Surface/LakeGeneration";

const SMOOTHING_PASSES = 2;

const MAX_CHUNK_EDGE = 32;
const MAX_CHUNK_VOLUME = MAX_CHUNK_EDGE * MAX_CHUNK_EDGE * MAX_CHUNK_EDGE;

const _carve = new Uint8Array(MAX_CHUNK_VOLUME);
const _caveSample = new Float32Array(3);

const _carvedIndices = new Uint32Array(MAX_CHUNK_VOLUME);

/*
 * Store voxel coordinates alongside each carved index.
 *
 * This costs about 96 KiB of persistent scratch storage, but removes index
 * division and remainder operations from both smoothing passes and final
 * block placement.
 */
const _carvedX = new Uint8Array(MAX_CHUNK_VOLUME);
const _carvedY = new Uint8Array(MAX_CHUNK_VOLUME);
const _carvedZ = new Uint8Array(MAX_CHUNK_VOLUME);

/**
 * Per-column seal flag, indexed as localX + localZ * chunkSize.
 * The larger fixed allocation is retained for compatibility with the seal
 * helpers, which may clear or address the supplied scratch buffer directly.
 */
const _sealColumns = new Uint8Array(MAX_CHUNK_VOLUME);

/** Per-column lake cave-seal flag, same layout as `_sealColumns`. */
const _lakeSealColumns = new Uint8Array(MAX_CHUNK_VOLUME);

/**
 * Module-level scratch: caveDensity per localY, filled once per chunk by
 * generate() and consumed by evaluateCaveCarve (precomputed density) and the
 * cell-rejection flags. Replaces per-voxel recomputation of a value that only
 * varies with localY.
 *
 * Float64Array: the original code passed the float64 density straight into
 * evaluateCaveCarve; a Float32Array here would quantize it and could flip a
 * carve decision at a threshold boundary.
 */
const _caveDensityByY = new Float64Array(MAX_CHUNK_EDGE);

/*
 * Cave lava pools.
 *
 * A smooth 2D lava table gives every column a pool surface level. Carved cave
 * voxels at or within LAVA_POOL_MAX_DEPTH below that level fill with lava from
 * the floor up (placement runs bottom-up: a cell fills when the cell below is
 * rock or already-filled lava), so pools have a level surface and never float.
 * The table is a pure function of the world seed and column, so pools agree
 * across chunk boundaries.
 */
const LAVA_POOL_TABLE_BASE_Y = -480;
/**
 * Top edge of the pool table. Pools are eligible from this Y downward, so
 * every cave below the shallow band can hold lava instead of only the deep
 * -480..-320 slice.
 */
const LAVA_POOL_TABLE_TOP_Y = -32;
const LAVA_POOL_TABLE_AMPLITUDE =
	LAVA_POOL_TABLE_TOP_Y - LAVA_POOL_TABLE_BASE_Y;
const LAVA_POOL_TABLE_CELL = 256;
const LAVA_POOL_MAX_DEPTH = 10;
const LAVA_POOL_TABLE_SALT = 0x51a7;

/*
 * Pool encasing. The lava sheet can float over a tunnel that passes beneath
 * it, which reads as lava hanging in mid-air. Carved-air cells touching the
 * pool from below or from the side are filled with a cobble/obsidian shell,
 * leaving deterministic holes so lava can still pour out.
 */
const LAVA_POOL_SHELL_SALT = 0x7a31;
const LAVA_POOL_SHELL_HOLE_CHANCE = 0.03;
const LAVA_POOL_SHELL_OBSIDIAN_CHANCE = 0.3;

/** Per-column pool fill state (index: localX + localZ * size). */
const _lavaPoolLevels = new Int16Array(MAX_CHUNK_EDGE * MAX_CHUNK_EDGE);
// 0 = surface not reached yet, 1 = lava column started, 2 = column blocked
// (water/oil sits in the first eligible cell).
const _lavaPoolStarted = new Uint8Array(MAX_CHUNK_EDGE * MAX_CHUNK_EDGE);

function hashToUnit(hash: number): number {
	return (hash >>> 0) / 4294967296;
}

/**
 * Pool surface Y for a column: value noise in [-480, -32] that is FLAT
 * through the interior of each LAVA_POOL_TABLE_CELL and only ramps in a
 * narrow band around cell borders.
 *
 * Full bilinear interpolation made the surface follow the noise gradient,
 * which (with the wide band needed to reach -32) turns into a block
 * staircase everywhere. Pure nearest-cell sampling is perfectly flat but
 * ends in a clean vertical cut at every cell border. The plateau keeps the
 * interior flat and compresses the difference into a short transition, so a
 * border reads as a steep lava fall instead of an invisible wall.
 */
function plateau(t: number): number {
	const u = (t - 0.45) / 0.1;

	if (u <= 0) return 0;
	if (u >= 1) return 1;

	return u * u * (3 - 2 * u);
}

export function caveLavaPoolLevel(
	worldX: number,
	worldZ: number,
	seed: number,
): number {
	const cell = LAVA_POOL_TABLE_CELL;
	const gx = Math.floor(worldX / cell);
	const gz = Math.floor(worldZ / cell);
	const fx = worldX / cell - gx;
	const fz = worldZ / cell - gz;
	const sx = plateau(fx);
	const sz = plateau(fz);

	const h00 = hashToUnit(getPositionPRNG(gx, gz, seed, LAVA_POOL_TABLE_SALT));
	const h10 = hashToUnit(
		getPositionPRNG(gx + 1, gz, seed, LAVA_POOL_TABLE_SALT),
	);
	const h01 = hashToUnit(
		getPositionPRNG(gx, gz + 1, seed, LAVA_POOL_TABLE_SALT),
	);
	const h11 = hashToUnit(
		getPositionPRNG(gx + 1, gz + 1, seed, LAVA_POOL_TABLE_SALT),
	);

	const top = h00 + (h10 - h00) * sx;
	const bottom = h01 + (h11 - h01) * sx;
	const value = top + (bottom - top) * sz;

	return LAVA_POOL_TABLE_BASE_Y + Math.floor(value * LAVA_POOL_TABLE_AMPLITUDE);
}

export class UndergroundGenerator {
	private readonly params: GenerationParamsType;
	private readonly CHUNK_SIZE: number;
	private readonly LAVA_LEVEL: number;

	/**
	 * Lowest world Y of lava this generator placed during the last generate()
	 * call (Infinity when none). WorldGenerator uses it as the emission floor
	 * for lighting, so lava pools glow instead of staying unlit deep chunks.
	 */
	public lastLavaMinWorldY = Number.POSITIVE_INFINITY;

	/**
	 * Survivor count of the carved list from the last generate() call, read by
	 * applyPoolShell(). The carved arrays are module scratch reused by the next
	 * generate(), so the shell pass must run before that.
	 */
	private lastCarvedCount = 0;

	private readonly caveGrid: CaveNoiseGrid;

	/*
	 * The trilinear cave-noise grid is SHARED with SurfaceGenerator (created
	 * by WorldGenerator). Both passes sample the same three noise instances,
	 * so one grid is consistent with both; reset() no-ops when the chunk
	 * coordinates match, so the surface and underground passes of the same
	 * chunk sample the grid only once.
	 */
	public constructor(params: GenerationParamsType, caveGrid: CaveNoiseGrid) {
		this.params = params;
		this.CHUNK_SIZE = params.CHUNK_SIZE;
		this.LAVA_LEVEL = params.LAVA_LEVEL;
		this.caveGrid = caveGrid;
	}

	public generate(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		topSurfaceYMap: Int16Array,
		placeBlockLocal: (
			lx: number,
			ly: number,
			lz: number,
			id: number,
			ow?: boolean,
		) => void,
		blocks?: Uint8Array,
		seedAsInt?: number,
	): boolean {
		if (blocks === undefined) {
			return false;
		}

		this.lastLavaMinWorldY = Number.POSITIVE_INFINITY;

		const params = this.params;
		const chunkSize = this.CHUNK_SIZE;
		const chunkSizeSq = chunkSize * chunkSize;
		const chunkVolume = chunkSizeSq * chunkSize;

		if (chunkVolume > MAX_CHUNK_VOLUME) {
			throw new Error(
				`UndergroundGenerator chunk volume ${chunkVolume} exceeds ` +
					`scratch capacity ${MAX_CHUNK_VOLUME}.`,
			);
		}

		if (topSurfaceYMap.length < chunkSizeSq) {
			throw new Error(
				`UndergroundGenerator topSurfaceYMap is too small. ` +
					`Expected at least ${chunkSizeSq}, got ${topSurfaceYMap.length}.`,
			);
		}

		if (blocks.length < chunkVolume) {
			throw new Error(
				`UndergroundGenerator block buffer is too small. ` +
					`Expected at least ${chunkVolume}, got ${blocks.length}.`,
			);
		}

		/*
		 * Avoid constructing the cave-noise grid for chunks containing only
		 * fluids (air, water, lava, oil).
		 */
		let hasSolidBlock = false;

		for (let index = 0; index < chunkVolume; index++) {
			const blockId = blocks[index];

			if (blockId !== 0 && !isLiquidBlockId(blockId)) {
				hasSolidBlock = true;
				break;
			}
		}

		if (!hasSolidBlock) {
			return false;
		}

		/*
		 * Build the structure protection mask before evaluating caves.
		 */
		let sealActive = false;
		let sealMinY = 0;
		let sealMaxY = -1;
		let lakeSealActive = false;
		let lakeSealMinY = 0;
		let lakeSealMaxY = -1;

		if (seedAsInt !== undefined) {
			const templeSeal = fillSealColumnMask(
				chunkX,
				chunkZ,
				chunkSize,
				seedAsInt,
				_sealColumns,
			);

			if (templeSeal.hasSeal) {
				sealActive = true;
				sealMinY = templeSeal.minY;
				sealMaxY = templeSeal.maxY;
			}

			const mineshaftSeal = fillMineshaftSealMask(
				chunkX,
				chunkZ,
				chunkSize,
				seedAsInt,
				_sealColumns,
			);

			if (mineshaftSeal.hasSeal) {
				if (!sealActive) {
					sealActive = true;
					sealMinY = mineshaftSeal.minY;
					sealMaxY = mineshaftSeal.maxY;
				} else {
					if (mineshaftSeal.minY < sealMinY) {
						sealMinY = mineshaftSeal.minY;
					}

					if (mineshaftSeal.maxY > sealMaxY) {
						sealMaxY = mineshaftSeal.maxY;
					}
				}
			}

			// Lakes: keep caves from undermining the rim that contains the
			// water/lava. Separate mask + Y range so a lake and a temple in the
			// same chunk don't extend each other's protected band.
			const lakeSeal = fillLakeSealMask(
				chunkX,
				chunkZ,
				chunkY,
				chunkSize,
				_lakeSealColumns,
			);

			if (lakeSeal.hasSeal) {
				lakeSealActive = true;
				lakeSealMinY = lakeSeal.minY;
				lakeSealMaxY = lakeSeal.maxY;
			}
		}

		this.caveGrid.reset(chunkX, chunkY, chunkZ, chunkSize);

		_carve.fill(0, 0, chunkVolume);

		const chunkWorldY = chunkY * chunkSize;

		const caveFullDensityDepth = params.CAVE_FULL_DENSITY_DEPTH;

		const caveDensityMin = params.CAVE_DENSITY_MIN;
		const caveDensityDelta = params.CAVE_DENSITY_MAX - caveDensityMin;

		const fullDepthDenominator = Math.max(
			1,
			params.CAVE_SURFACE_BLEND_UPPER - caveFullDensityDepth,
		);

		const inverseFullDepthDenominator = 1 / fullDepthDenominator;

		/*
		 * Materialize the per-localY caveDensity once (identical expression
		 * and operation order as the previous per-voxel computation, so the
		 * values are bit-identical) and build the 4x4x4 cell rejection flags
		 * for this chunk. chunkSize is a multiple of the grid sample rate
		 * (4) by construction of the CaveNoiseGrid, so cell indices below
		 * (localY >> 2 etc.) are exact.
		 */
		{
			const table = _caveDensityByY;
			for (let localY = 0; localY < chunkSize; localY++) {
				const worldY = chunkWorldY + localY;
				const unclampedDepthT =
					(worldY - caveFullDensityDepth) * inverseFullDepthDenominator;
				const depthT =
					unclampedDepthT <= 0 ? 0 : unclampedDepthT >= 1 ? 1 : unclampedDepthT;
				// HEAD expression, kept bit-for-bit.
				table[localY] = caveDensityMin + caveDensityDelta * depthT;
			}
		}

		const cellRejectFlags = this.caveGrid.ensureCellRejectFlags(
			params,
			_caveDensityByY,
		);
		const cellsPerAxis = this.caveGrid.cellsPerAxis;
		const cellsPerAxisSq = cellsPerAxis * cellsPerAxis;

		let carvedCount = 0;

		/*
		 * Memory layout:
		 *
		 * index = localX
		 *       + localY * chunkSize
		 *       + localZ * chunkSizeSq
		 *
		 * PERF: the innermost X loop is split into 4-voxel cell runs. A 4x4x4
		 * cell flagged in cellRejectFlags is guaranteed carve-free (see
		 * cellCannotCarve), so its X-run is skipped without any get3 or
		 * evaluateCaveCarve work — the dominant per-voxel cost for the
		 * overwhelming majority of non-cave voxels. The outer Y and Z loops
		 * still iterate per voxel exactly as before (only the X axis is
		 * cell-batched), so the Y→Z→X emission order and every per-voxel
		 * decision are unchanged, and the carved list (and therefore the
		 * smoothing passes) see identical input.
		 *
		 * The cell grid is aligned with the voxel grid (sample rate 4 divides
		 * chunkSize), so a cell's X-run is exactly the 4 voxels
		 * [localXBase, localXBase+3].
		 */
		const cellsX = chunkSize >> 2;

		let yBase = 0;

		for (let localY = 0; localY < chunkSize; localY++, yBase += chunkSize) {
			const worldY = chunkWorldY + localY;
			const cellY = localY >> 2;
			const caveDensity = _caveDensityByY[localY]!;

			const ySealed = sealActive && worldY >= sealMinY && worldY <= sealMaxY;
			const yLakeSealed =
				lakeSealActive && worldY >= lakeSealMinY && worldY <= lakeSealMaxY;

			let voxelBase = yBase;
			let surfaceMapBase = 0;

			for (
				let localZ = 0;
				localZ < chunkSize;
				localZ++, voxelBase += chunkSizeSq, surfaceMapBase += chunkSize
			) {
				const cellZ = localZ >> 2;
				// Flag layout (see CaveNoiseGrid): x + y*cpa + z*cpa*cpa
				const cellRowBase = cellY * cellsPerAxis + cellZ * cellsPerAxisSq;

				/*
				 * `index` is the flat block index for the current X position in
				 * this Z row. It starts at `voxelBase` (the row start) and
				 * advances per voxel, EXACTLY like the original loop — so the
				 * carved indices stored below are bit-identical to the
				 * un-restructured version. `voxelBase`/`surfaceMapBase` are
				 * only advanced by the Z-loop increment, never inside the
				 * cell/X loops.
				 */
				let index = voxelBase;

				for (let cellX = 0; cellX < cellsX; cellX++) {
					const localXBase = cellX << 2;

					/*
					 * PERF: whole X-run is carve-free — skip 4 voxels at once.
					 */
					if (cellRejectFlags[cellRowBase + cellX] !== 0) {
						index += 4;
						continue;
					}

					for (let runX = 0; runX < 4; runX++) {
						const localX = localXBase + runX;

						/*
						 * Preserve the existing behavior: water and other
						 * non-air blocks remain eligible for cave evaluation.
						 * Only voxels already carved to air are skipped.
						 */
						if (blocks[index] === 0) {
							index++;
							continue;
						}

						if (
							(ySealed && _sealColumns[surfaceMapBase + localX] !== 0) ||
							(yLakeSealed && _lakeSealColumns[surfaceMapBase + localX] !== 0)
						) {
							index++;
							continue;
						}

						this.caveGrid.get3(localX, localY, localZ, _caveSample);

						const cave = evaluateCaveCarve(
							params,
							worldY,
							topSurfaceYMap[surfaceMapBase + localX],
							_caveSample[0],
							_caveSample[1],
							_caveSample[2],
							undefined,
							caveDensity,
						);

						if (!cave.shouldCarve) {
							index++;
							continue;
						}

						_carve[index] =
							CAVE_FLAG_CARVED | (cave.tunnelCore ? CAVE_FLAG_TUNNEL_CORE : 0);

						_carvedIndices[carvedCount] = index;
						_carvedX[carvedCount] = localX;
						_carvedY[carvedCount] = localY;
						_carvedZ[carvedCount] = localZ;

						carvedCount++;

						index++;
					}
				}
			}
		}

		if (carvedCount === 0) {
			return sealActive;
		}

		const lastLocal = chunkSize - 1;

		/*
		 * Compact surviving carved voxels in place after every smoothing pass.
		 *
		 * The original three non-tunnel-core removal conditions simplify to:
		 *
		 *     carvedNeighbors <= 2
		 *
		 * because solidNeighbors is always 6 - carvedNeighbors.
		 */
		for (let pass = 0; pass < SMOOTHING_PASSES && carvedCount > 0; pass++) {
			let survivorCount = 0;
			let removedAny = false;

			for (let readIndex = 0; readIndex < carvedCount; readIndex++) {
				const voxelIndex = _carvedIndices[readIndex];
				const flags = _carve[voxelIndex];

				if ((flags & CAVE_FLAG_CARVED) === 0) {
					removedAny = true;
					continue;
				}

				const localX = _carvedX[readIndex];
				const localY = _carvedY[readIndex];
				const localZ = _carvedZ[readIndex];

				/*
				 * Boundary voxels must remain untouched because neighboring
				 * chunks are evaluated independently.
				 */
				if (
					localX === 0 ||
					localX === lastLocal ||
					localY === 0 ||
					localY === lastLocal ||
					localZ === 0 ||
					localZ === lastLocal
				) {
					_carvedIndices[survivorCount] = voxelIndex;
					_carvedX[survivorCount] = localX;
					_carvedY[survivorCount] = localY;
					_carvedZ[survivorCount] = localZ;
					survivorCount++;
					continue;
				}

				const carvedNeighbors =
					((_carve[voxelIndex - 1] & CAVE_FLAG_CARVED) !== 0 ? 1 : 0) +
					((_carve[voxelIndex + 1] & CAVE_FLAG_CARVED) !== 0 ? 1 : 0) +
					((_carve[voxelIndex - chunkSize] & CAVE_FLAG_CARVED) !== 0 ? 1 : 0) +
					((_carve[voxelIndex + chunkSize] & CAVE_FLAG_CARVED) !== 0 ? 1 : 0) +
					((_carve[voxelIndex - chunkSizeSq] & CAVE_FLAG_CARVED) !== 0
						? 1
						: 0) +
					((_carve[voxelIndex + chunkSizeSq] & CAVE_FLAG_CARVED) !== 0 ? 1 : 0);

				const tunnelCore = (flags & CAVE_FLAG_TUNNEL_CORE) !== 0;

				if (!tunnelCore && carvedNeighbors <= 2) {
					_carve[voxelIndex] = 0;
					removedAny = true;
					continue;
				}

				_carvedIndices[survivorCount] = voxelIndex;
				_carvedX[survivorCount] = localX;
				_carvedY[survivorCount] = localY;
				_carvedZ[survivorCount] = localZ;
				survivorCount++;
			}

			carvedCount = survivorCount;

			if (!removedAny) {
				break;
			}
		}

		const lavaLevel = this.LAVA_LEVEL;
		const poolSeed = seedAsInt ?? 0;

		/*
		 * Only chunks whose Y span can intersect the pool table need per-column
		 * levels; the table is resolved once per column, not per carved voxel.
		 */
		const chunkTopWorldY = chunkWorldY + chunkSize - 1;
		const poolsPossible =
			chunkTopWorldY >= LAVA_POOL_TABLE_BASE_Y - LAVA_POOL_MAX_DEPTH &&
			chunkWorldY <= LAVA_POOL_TABLE_TOP_Y;

		if (poolsPossible) {
			const chunkWorldX = chunkX * chunkSize;
			const chunkWorldZ = chunkZ * chunkSize;

			_lavaPoolStarted.fill(0, 0, chunkSize * chunkSize);

			for (let localZ = 0; localZ < chunkSize; localZ++) {
				const rowBase = localZ * chunkSize;
				const worldZ = chunkWorldZ + localZ;

				for (let localX = 0; localX < chunkSize; localX++) {
					_lavaPoolLevels[rowBase + localX] = caveLavaPoolLevel(
						chunkWorldX + localX,
						worldZ,
						poolSeed,
					);
				}
			}
		}

		/*
		 * Fill pools from the surface DOWN instead of from the floor up.
		 *
		 * A column starts lava only at its exact pool plane and continues
		 * downward while the cell above was lava (bounded by
		 * LAVA_POOL_MAX_DEPTH). Floor-anchored filling climbed every ledge
		 * that happened to sit within the depth window, which produced tall
		 * lava walls; starting at the plane - and refusing columns whose cave
		 * never crosses it - keeps every surface exactly flat.
		 *
		 * The carved list is Y-ascending, so walk it backwards.
		 */
		for (let i = carvedCount - 1; i >= 0; i--) {
			const localX = _carvedX[i];
			const localY = _carvedY[i];
			const localZ = _carvedZ[i];
			const worldY = chunkWorldY + localY;
			const voxelIndex = _carvedIndices[i];

			let blockId = worldY < lavaLevel ? BlockType.Lava : 0;

			if (blockId === 0 && poolsPossible) {
				const columnIndex = localZ * chunkSize + localX;
				const poolLevel = _lavaPoolLevels[columnIndex];

				if (worldY <= poolLevel && worldY > poolLevel - LAVA_POOL_MAX_DEPTH) {
					const started = _lavaPoolStarted[columnIndex];

					if (started === 0) {
						/*
						 * Start only on the exact pool plane. The carved list
						 * is walked top-down, so reaching a lower cell first
						 * means the cave does not cross the plane here;
						 * leaving the column dry keeps every pool surface
						 * flat instead of hugging the cave ceiling.
						 */
						if (worldY === poolLevel) {
							const existingId = blocks[voxelIndex];

							if (
								existingId === BlockType.Water ||
								existingId === BlockType.Oil
							) {
								_lavaPoolStarted[columnIndex] = 2;
							} else {
								_lavaPoolStarted[columnIndex] = 1;
								blockId = BlockType.Lava;
							}
						}
					} else if (
						started === 1 &&
						blocks[voxelIndex + chunkSize] === BlockType.Lava
					) {
						const existingId = blocks[voxelIndex];

						if (
							existingId === BlockType.Water ||
							existingId === BlockType.Oil
						) {
							_lavaPoolStarted[columnIndex] = 2;
						} else {
							blockId = BlockType.Lava;
						}
					}
				}
			}

			placeBlockLocal(localX, localY, localZ, blockId, true);

			if (blockId === BlockType.Lava && worldY < this.lastLavaMinWorldY) {
				this.lastLavaMinWorldY = worldY;
			}
		}

		this.lastCarvedCount = carvedCount;

		return sealActive;
	}

	/**
	 * Encases the lava pools of the most recent generate() call in cobble /
	 * obsidian with occasional pour holes.
	 *
	 * Deliberately separate from generate() so the caller can run it AFTER the
	 * underground-biome pass: that pass retextures plain cobble (id 1) into the
	 * biome's stone, which would erase the shell. Every carved-air cell touching
	 * lava from below or from the side is encased; the cell directly ABOVE lava
	 * is the open pool surface and stays clear.
	 *
	 * Must be called for the same chunk, before the next generate().
	 */
	public applyPoolShell(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		blocks: Uint8Array,
		placeBlockLocal: (
			lx: number,
			ly: number,
			lz: number,
			id: number,
			ow?: boolean,
		) => void,
		seedAsInt?: number,
	): void {
		const chunkSize = this.CHUNK_SIZE;
		const chunkWorldY = chunkY * chunkSize;
		const chunkTopWorldY = chunkWorldY + chunkSize - 1;

		if (
			chunkTopWorldY < LAVA_POOL_TABLE_BASE_Y - LAVA_POOL_MAX_DEPTH ||
			chunkWorldY > LAVA_POOL_TABLE_TOP_Y
		) {
			return;
		}

		const poolSeed = seedAsInt ?? 0;
		const chunkWorldX = chunkX * chunkSize;
		const chunkWorldZ = chunkZ * chunkSize;
		const chunkSizeSq = chunkSize * chunkSize;

		for (let i = 0; i < this.lastCarvedCount; i++) {
			const voxelIndex = _carvedIndices[i];
			const localX = _carvedX[i];
			const localY = _carvedY[i];
			const localZ = _carvedZ[i];

			const isLava = blocks[voxelIndex] === BlockType.Lava;

			if (!isLava && blocks[voxelIndex] !== 0) {
				continue;
			}

			/*
			 * Lava above means this cell is the underside of the pool; lava
			 * beside means an open pool side. The cell under lava is always
			 * encased - a leaking underside just re-covers the shell with
			 * lava. Pour holes are therefore only cut in the sides.
			 */
			const underPool =
				localY + 1 < chunkSize &&
				blocks[voxelIndex + chunkSize] === BlockType.Lava;

			const besidePool =
				(localX > 0 && blocks[voxelIndex - 1] === BlockType.Lava) ||
				(localX + 1 < chunkSize && blocks[voxelIndex + 1] === BlockType.Lava) ||
				(localZ > 0 && blocks[voxelIndex - chunkSizeSq] === BlockType.Lava) ||
				(localZ + 1 < chunkSize &&
					blocks[voxelIndex + chunkSizeSq] === BlockType.Lava);

			if (isLava) {
				/*
				 * Bottom layer of the chunk: the shell cell would live in the
				 * neighbouring chunk, so cap the lava itself with the wall (no
				 * hole) instead of leaving an exposed cut edge.
				 */
				if (localY !== 0 || !underPool) {
					continue;
				}
			} else if (!underPool && !besidePool) {
				continue;
			}

			const hash = hashToUnit(
				getPositionPRNG3D(
					chunkWorldX + localX,
					chunkWorldY + localY,
					chunkWorldZ + localZ,
					poolSeed,
					LAVA_POOL_SHELL_SALT,
				),
			);

			if (!isLava && !underPool && hash < LAVA_POOL_SHELL_HOLE_CHANCE) {
				continue;
			}

			const material =
				hash < LAVA_POOL_SHELL_HOLE_CHANCE + LAVA_POOL_SHELL_OBSIDIAN_CHANCE
					? BlockType.Obsidian
					: BlockType.Cobble;

			placeBlockLocal(localX, localY, localZ, material, true);
		}
	}
}

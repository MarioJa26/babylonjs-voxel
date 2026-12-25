import { CHUNK_SIZE } from "../../Lib/VoxelMath";
import { BlockType } from "../../World/Texture/BlockType";
import { BIOME_ID, type Biome } from "../Biome/BiomeTypes";
import {
	NO_SURFACE_Y as CAVE_NO_SURFACE_Y,
	evaluateCaveCarve,
	getSurfaceCarveBlend,
} from "../Caves/CaveCarver";
import type { CaveNoiseGrid } from "../Caves/CaveNoiseGrid";
import type { NoiseInstance } from "../NoiseAndParameters/FastNoise/FastNoiseFactory";
import {
	GenerationParams,
	type GenerationParamsType,
} from "../NoiseAndParameters/GenerationParams";
import type { IWorldFeature } from "../Structure/IWorldFeature";
import { createWorldFeatures } from "../WorldFeatures";
import {
	configureLakeGeneration,
	getLakeShoreLevelAt,
	getLakeWaterLevelAt,
	isLakeShoreGuarded,
} from "./LakeGeneration";
import { RiverGenerator } from "./RiverGeneration";
import { generateStructures } from "./StructurePlacer";
import {
	resolveSolidBlockId,
	SURFACE_RESET_AIR_GAP,
} from "./SurfaceBlockResolver";
import {
	fillTerrainNoiseGrid,
	fillTerrainNoiseGridRect,
	getBiome,
	getCachedRiverNoise,
	getFinalTerrainHeight,
	getFinalTerrainHeightFromGrid,
	prefetchChunkCorners,
	type TerrainNoiseGrid,
} from "./TerrainHeightMap";

export type PlaceBlockFn = (
	x: number,
	y: number,
	z: number,
	blockId: number,
	overwrite?: boolean,
) => void;

export const SURFACE_DENSITY_INFLUENCE_RANGE = 32;

export type SurfaceGenerationResult = {
	topSunlightMask: Uint8Array;
	topSurfaceYMap: Int16Array;
	minSurfaceY: number;
	maxSurfaceY: number;
};

export type ColumnPrepassCacheEntry = {
	terrainHeightMap: Int16Array;
	riverNoise: number;
	yFreqMap: number;
	topSurfaceYMap: Int16Array;
	isBeachMap: Uint8Array;
	cliffNoiseMap: Float32Array;
	lakeLevelMap: Int16Array;
	lakeSealMap: Int16Array;
	minSurfaceY: number;
	maxSurfaceY: number;
};

type XZCacheKey = number | string;

const FLORA_SCAN_RADIUS = 6;

const _findlingeWx = new Float32Array(23);
const _findlingeWz = new Float32Array(23);
const _findlingeWy = new Float32Array(25);

const _GRID_HALO = 1;
const _GRID_EDGE = 32 + _GRID_HALO * 2;
const _gridArea = _GRID_EDGE * _GRID_EDGE;
const _gridRiver = new Float32Array(_gridArea);
const _gridErosion = new Float32Array(_gridArea);
const _gridPv = new Float32Array(_gridArea);
const _gridContinental = new Float32Array(_gridArea);
const _terrainNoiseGrid: TerrainNoiseGrid = {
	river: _gridRiver,
	erosion: _gridErosion,
	pv: _gridPv,
	continentalness: _gridContinental,
	width: _GRID_EDGE,
	height: _GRID_EDGE,
	offsetX: 0,
	offsetZ: 0,
};

const _stripGridRiver = new Float32Array(_gridArea);
const _stripGridErosion = new Float32Array(_gridArea);
const _stripGridPv = new Float32Array(_gridArea);
const _stripGridContinental = new Float32Array(_gridArea);
const _floraTerrainNoiseGrid: TerrainNoiseGrid = {
	river: _stripGridRiver,
	erosion: _stripGridErosion,
	pv: _stripGridPv,
	continentalness: _stripGridContinental,
	width: _GRID_EDGE,
	height: _GRID_EDGE,
	offsetX: 0,
	offsetZ: 0,
};

const FLORA_SCAN_WINDOW = 32 + FLORA_SCAN_RADIUS * 2;
const _floraTreeNoise = new Float32Array(FLORA_SCAN_WINDOW * FLORA_SCAN_WINDOW);

const _floraPrepasses = new Array<ColumnPrepassCacheEntry>(9);
const _floraOwnerBiomes = new Array<Biome>(9);
const _floraOwnerRiverNoise = new Float64Array(9);

function allocPrepassArrays(
	area: number,
	full: boolean,
): {
	terrainHeightMap: Int16Array;
	topSurfaceYMap: Int16Array;
	isBeachMap: Uint8Array;
	cliffNoiseMap: Float32Array;
	lakeLevelMap: Int16Array;
	lakeSealMap: Int16Array;
} {
	const terrainBytes = full ? area * 2 : 0;
	const topBytes = area * 2;
	const beachBytes = area;
	const cliffBytes = full ? area * 4 : 0;
	const buffer = new ArrayBuffer(
		terrainBytes + topBytes + beachBytes + cliffBytes,
	);
	let offset = 0;
	const terrainHeightMap = new Int16Array(buffer, offset, full ? area : 0);
	offset += terrainBytes;
	const topSurfaceYMap = new Int16Array(buffer, offset, area);
	offset += topBytes;
	const isBeachMap = new Uint8Array(buffer, offset, area);
	offset += beachBytes;
	const cliffNoiseMap = new Float32Array(buffer, offset, full ? area : 0);
	const lakeLevelMap = new Int16Array(full ? area : 0);
	const lakeSealMap = new Int16Array(full ? area : 0);
	return {
		terrainHeightMap,
		topSurfaceYMap,
		isBeachMap,
		cliffNoiseMap,
		lakeLevelMap,
		lakeSealMap,
	};
}

const _scratchArea = GenerationParams.CHUNK_SIZE * GenerationParams.CHUNK_SIZE;
const _scratchSunlightMask = new Uint8Array(_scratchArea);
const _scratchTopSurfaceYMap = new Int16Array(_scratchArea);
_scratchTopSurfaceYMap.fill(CAVE_NO_SURFACE_Y);

const _caveDensityByY = new Float32Array(CHUNK_SIZE);

export type ColumnPrepassQuery = {
	entry: ColumnPrepassCacheEntry;
	localX: number;
	localZ: number;
};
const _columnQueryScratch: ColumnPrepassQuery = {
	entry: null as unknown as ColumnPrepassCacheEntry,
	localX: 0,
	localZ: 0,
};

export class SurfaceGenerator {
	private params: GenerationParamsType;

	private static treeNoise: (x: number, z: number) => number;
	private static treeNoiseInstance: NoiseInstance;
	private static densityNoise: (x: number, y: number, z: number) => number;

	public static getTreeNoiseValue(worldX: number, worldZ: number): number {
		return (SurfaceGenerator.treeNoise(worldX, worldZ) + 1) * 0.5;
	}

	public static getSeedAsInt(): number {
		return SurfaceGenerator.seedAsInt;
	}

	private static readonly DENSITY_BASE_AMPLITUDE = 32;
	private static readonly DENSITY_OVERHANG_AMPLITUDE = 64;
	private static readonly DENSITY_CLIFF_AMPLITUDE = 32;
	private static readonly DENSITY_INFLUENCE_RANGE =
		SURFACE_DENSITY_INFLUENCE_RANGE;

	private static readonly DENSITY_VERTICAL_SCAN_RANGE =
		SurfaceGenerator.DENSITY_INFLUENCE_RANGE;

	private static readonly DENSITY_COARSE_STEP = 4;

	private static readonly MAX_TREE_HEIGHT = GenerationParams.CHUNK_SIZE;
	private static readonly MAX_STRUCTURE_ABOVE_SURFACE =
		GenerationParams.CHUNK_SIZE * 2;

	private static readonly MAX_STRUCTURE_BELOW_SURFACE = 56;

	private static readonly FLORA_SCAN_RADIUS = FLORA_SCAN_RADIUS;

	private readonly maxStructureAboveSurface: number;

	private static seedAsInt: number;

	private readonly densityInstance: NoiseInstance;

	private readonly densityColumnBand = new Float32Array(33);

	private readonly caveSampleScratch = new Float32Array(3);

	private static readonly columnCache = new Map<
		XZCacheKey,
		ColumnPrepassCacheEntry
	>();

	private static readonly floraStripCaches: Map<
		XZCacheKey,
		ColumnPrepassCacheEntry
	>[] = Array.from(
		{ length: 9 },
		() => new Map<XZCacheKey, ColumnPrepassCacheEntry>(),
	);
	private static readonly FLORA_STRIP_CACHE_PER_SHAPE_MAX = 64;

	private static readonly COLUMN_CACHE_MAX = 4096;

	private static readonly KEY_AXIS_BITS = 26;
	private static readonly KEY_AXIS_SIZE = 1 << SurfaceGenerator.KEY_AXIS_BITS;
	private static readonly KEY_AXIS_BIAS = SurfaceGenerator.KEY_AXIS_SIZE >>> 1;
	private static readonly KEY_AXIS_MIN = -SurfaceGenerator.KEY_AXIS_BIAS;
	private static readonly KEY_AXIS_MAX = SurfaceGenerator.KEY_AXIS_BIAS - 1;

	private static evictCacheIfFull<K>(
		cache: Map<K, unknown>,
		maxSize: number,
	): void {
		if (cache.size <= maxSize) return;
		const targetEvict = Math.max(1, maxSize >> 2);
		let evicted = 0;
		for (const key of cache.keys()) {
			cache.delete(key);
			evicted++;
			if (evicted >= targetEvict || cache.size <= maxSize) break;
		}
	}

	private chunk_size: number;
	private riverGenerator: RiverGenerator;
	private features: IWorldFeature[];

	private readonly caveGrid: CaveNoiseGrid;
	private caveGridReady = false;
	private caveGridFlags: Uint8Array | null = null;
	private caveGridChunkX = 0;
	private caveGridChunkY = 0;
	private caveGridChunkZ = 0;
	private curChunkWorldX = 0;
	private curChunkWorldY = 0;
	private curChunkWorldZ = 0;

	constructor(
		params: GenerationParamsType,
		treeNoise: (x: number, z: number) => number,
		densityNoise: (x: number, y: number, z: number) => number,
		densityInstance: NoiseInstance,
		seedAsInt: number,
		caveGrid: CaveNoiseGrid,
		treeNoiseInstance: NoiseInstance,
	) {
		this.params = params;
		SurfaceGenerator.treeNoise = treeNoise;
		SurfaceGenerator.treeNoiseInstance = treeNoiseInstance;
		SurfaceGenerator.densityNoise = densityNoise;
		this.densityInstance = densityInstance;
		SurfaceGenerator.seedAsInt = seedAsInt;

		this.chunk_size = this.params.CHUNK_SIZE;
		this.riverGenerator = new RiverGenerator(params);

		this.caveGrid = caveGrid;

		this.features = createWorldFeatures();

		this.maxStructureAboveSurface = Math.max(
			...this.features.map(
				(f) =>
					f.maxAboveSurface ?? SurfaceGenerator.MAX_STRUCTURE_ABOVE_SURFACE,
			),
		);

		configureLakeGeneration(
			(x, z) => this.sampleTrueSurface(x, z),
			SurfaceGenerator.DENSITY_INFLUENCE_RANGE,
		);
	}

	private sampleTrueSurface(x: number, z: number): number {
		const chunkX = Math.floor(x / CHUNK_SIZE);
		const chunkZ = Math.floor(z / CHUNK_SIZE);
		const yFreq =
			0.04 +
			SurfaceGenerator.treeNoise(
				chunkX * CHUNK_SIZE * 0.00001,
				chunkZ * CHUNK_SIZE * 0.00001,
			) *
				0.02;
		const base = getFinalTerrainHeight(x, z);
		const top = this.findTopSurfaceY(x, z, base, yFreq);
		return top === CAVE_NO_SURFACE_Y
			? base - SurfaceGenerator.DENSITY_INFLUENCE_RANGE
			: top;
	}

	private packXZKey(x: number, z: number): XZCacheKey {
		if (
			x >= SurfaceGenerator.KEY_AXIS_MIN &&
			x <= SurfaceGenerator.KEY_AXIS_MAX &&
			z >= SurfaceGenerator.KEY_AXIS_MIN &&
			z <= SurfaceGenerator.KEY_AXIS_MAX
		) {
			return (
				(x + SurfaceGenerator.KEY_AXIS_BIAS) * SurfaceGenerator.KEY_AXIS_SIZE +
				(z + SurfaceGenerator.KEY_AXIS_BIAS)
			);
		}

		return `${x},${z}`;
	}

	private getColumnPrepassKey(chunkX: number, chunkZ: number): XZCacheKey {
		return this.packXZKey(chunkX, chunkZ);
	}

	private resolveColumnPrepassForWorldToRef(
		worldX: number,
		worldZ: number,
		out: ColumnPrepassQuery,
	): ColumnPrepassQuery {
		const chunkX = Math.floor(worldX / CHUNK_SIZE);
		const chunkZ = Math.floor(worldZ / CHUNK_SIZE);
		out.entry = this.getOrBuildColumnPrepass(chunkX, chunkZ);
		out.localX = worldX - chunkX * CHUNK_SIZE;
		out.localZ = worldZ - chunkZ * CHUNK_SIZE;
		return out;
	}

	private getOrBuildColumnPrepass(
		chunkX: number,
		chunkZ: number,
	): ColumnPrepassCacheEntry {
		const key = this.getColumnPrepassKey(chunkX, chunkZ);

		const cached = SurfaceGenerator.columnCache.get(key);
		if (cached) {
			return cached;
		}

		const SEA_LEVEL = this.params.SEA_LEVEL;
		const chunkWorldX = chunkX * CHUNK_SIZE;
		const chunkWorldZ = chunkZ * CHUNK_SIZE;
		const area = CHUNK_SIZE * CHUNK_SIZE;
		const NO_SURFACE_Y = CAVE_NO_SURFACE_Y;

		prefetchChunkCorners(chunkWorldX, chunkWorldZ);

		const useNoiseGrid = CHUNK_SIZE <= _GRID_EDGE - _GRID_HALO * 2;
		if (useNoiseGrid) {
			fillTerrainNoiseGrid(
				chunkWorldX,
				chunkWorldZ,
				_GRID_HALO,
				CHUNK_SIZE,
				_terrainNoiseGrid,
			);
		}

		const {
			terrainHeightMap,
			topSurfaceYMap,
			isBeachMap,
			cliffNoiseMap,
			lakeLevelMap,
			lakeSealMap,
		} = allocPrepassArrays(area, true);
		const riverNoise = getCachedRiverNoise(chunkWorldX, chunkWorldZ);
		topSurfaceYMap.fill(NO_SURFACE_Y);

		let minSurfaceY = Number.POSITIVE_INFINITY;
		let maxSurfaceY = Number.NEGATIVE_INFINITY;

		const treeMod = SurfaceGenerator.treeNoise(
			chunkWorldX * 0.00001,
			chunkWorldZ * 0.00001,
		);
		const yFreqMap = 0.04 + treeMod * 0.02;

		for (let localX = 0; localX < CHUNK_SIZE; localX++) {
			const worldX = chunkWorldX + localX;

			for (let localZ = 0; localZ < CHUNK_SIZE; localZ++) {
				const worldZ = chunkWorldZ + localZ;
				const columnIndex = localX + localZ * CHUNK_SIZE;

				const terrainHeight = useNoiseGrid
					? getFinalTerrainHeightFromGrid(worldX, worldZ, _terrainNoiseGrid)
					: getFinalTerrainHeight(worldX, worldZ);

				const cliffNoise = this.sampleCliffNoise(worldX, terrainHeight, worldZ);

				const topSurfaceY = this.findTopSurfaceY(
					worldX,
					worldZ,
					terrainHeight,
					yFreqMap,
					cliffNoise,
				);

				terrainHeightMap[columnIndex] = terrainHeight;
				cliffNoiseMap[columnIndex] = cliffNoise;
				topSurfaceYMap[columnIndex] = topSurfaceY;
				lakeLevelMap[columnIndex] = getLakeWaterLevelAt(worldX, worldZ);
				lakeSealMap[columnIndex] = getLakeShoreLevelAt(worldX, worldZ);

				if (topSurfaceY !== NO_SURFACE_Y) {
					if (topSurfaceY < minSurfaceY) minSurfaceY = topSurfaceY;
					if (topSurfaceY > maxSurfaceY) maxSurfaceY = topSurfaceY;
				}
			}
		}

		if (minSurfaceY === Number.POSITIVE_INFINITY) {
			minSurfaceY = NO_SURFACE_Y;
			maxSurfaceY = NO_SURFACE_Y;
		}

		for (let localX = 0; localX < CHUNK_SIZE; localX++) {
			const worldX = chunkWorldX + localX;

			for (let localZ = 0; localZ < CHUNK_SIZE; localZ++) {
				const worldZ = chunkWorldZ + localZ;
				const columnIndex = localX + localZ * CHUNK_SIZE;
				const topSurfaceY = topSurfaceYMap[columnIndex];

				if (
					topSurfaceY === NO_SURFACE_Y ||
					topSurfaceY < SEA_LEVEL - 2 ||
					topSurfaceY > SEA_LEVEL + 2
				) {
					continue;
				}

				const left =
					localX > 0
						? terrainHeightMap[columnIndex - 1]
						: useNoiseGrid
							? getFinalTerrainHeightFromGrid(
									worldX - 1,
									worldZ,
									_terrainNoiseGrid,
								)
							: getFinalTerrainHeight(worldX - 1, worldZ);

				const right =
					localX < CHUNK_SIZE - 1
						? terrainHeightMap[columnIndex + 1]
						: useNoiseGrid
							? getFinalTerrainHeightFromGrid(
									worldX + 1,
									worldZ,
									_terrainNoiseGrid,
								)
							: getFinalTerrainHeight(worldX + 1, worldZ);

				const down =
					localZ > 0
						? terrainHeightMap[columnIndex - CHUNK_SIZE]
						: useNoiseGrid
							? getFinalTerrainHeightFromGrid(
									worldX,
									worldZ - 1,
									_terrainNoiseGrid,
								)
							: getFinalTerrainHeight(worldX, worldZ - 1);

				const up =
					localZ < CHUNK_SIZE - 1
						? terrainHeightMap[columnIndex + CHUNK_SIZE]
						: useNoiseGrid
							? getFinalTerrainHeightFromGrid(
									worldX,
									worldZ + 1,
									_terrainNoiseGrid,
								)
							: getFinalTerrainHeight(worldX, worldZ + 1);

				if (
					left <= SEA_LEVEL ||
					right <= SEA_LEVEL ||
					down <= SEA_LEVEL ||
					up <= SEA_LEVEL
				) {
					isBeachMap[columnIndex] = 1;
				}
			}
		}

		const built: ColumnPrepassCacheEntry = {
			terrainHeightMap,
			riverNoise,
			yFreqMap,
			topSurfaceYMap,
			isBeachMap,
			cliffNoiseMap,
			lakeLevelMap,
			lakeSealMap,
			minSurfaceY,
			maxSurfaceY,
		};

		SurfaceGenerator.columnCache.set(key, built);
		SurfaceGenerator.evictCacheIfFull(
			SurfaceGenerator.columnCache,
			SurfaceGenerator.COLUMN_CACHE_MAX,
		);

		return built;
	}

	private getOrBuildFloraStripPrepass(
		chunkX: number,
		chunkZ: number,
		relOffsetX: number,
		relOffsetZ: number,
	): ColumnPrepassCacheEntry {
		const key = this.getColumnPrepassKey(chunkX, chunkZ);

		const full = SurfaceGenerator.columnCache.get(key);
		if (full) return full;

		const shape = relOffsetX + 1 + (relOffsetZ + 1) * 3;
		const cache = SurfaceGenerator.floraStripCaches[shape];
		const cached = cache.get(key);
		if (cached) return cached;

		const SEA_LEVEL = this.params.SEA_LEVEL;
		const chunkWorldX = chunkX * CHUNK_SIZE;
		const chunkWorldZ = chunkZ * CHUNK_SIZE;
		const area = CHUNK_SIZE * CHUNK_SIZE;
		const NO_SURFACE_Y = CAVE_NO_SURFACE_Y;

		const stripMinX =
			relOffsetX === -1 ? CHUNK_SIZE - SurfaceGenerator.FLORA_SCAN_RADIUS : 0;
		const stripMaxX =
			relOffsetX === 1 ? SurfaceGenerator.FLORA_SCAN_RADIUS : CHUNK_SIZE;
		const stripMinZ =
			relOffsetZ === -1 ? CHUNK_SIZE - SurfaceGenerator.FLORA_SCAN_RADIUS : 0;
		const stripMaxZ =
			relOffsetZ === 1 ? SurfaceGenerator.FLORA_SCAN_RADIUS : CHUNK_SIZE;

		prefetchChunkCorners(chunkWorldX, chunkWorldZ);

		const useNoiseGrid = CHUNK_SIZE <= _GRID_EDGE - _GRID_HALO * 2;
		if (useNoiseGrid) {
			fillTerrainNoiseGridRect(
				chunkWorldX,
				chunkWorldZ,
				_GRID_HALO,
				CHUNK_SIZE,
				stripMinX,
				stripMinZ,
				stripMaxX - 1,
				stripMaxZ - 1,
				_floraTerrainNoiseGrid,
			);
		}

		const {
			terrainHeightMap,
			topSurfaceYMap,
			isBeachMap,
			cliffNoiseMap,
			lakeLevelMap,
			lakeSealMap,
		} = allocPrepassArrays(area, false);
		const riverNoise = 0;
		topSurfaceYMap.fill(NO_SURFACE_Y);

		let minSurfaceY = Number.POSITIVE_INFINITY;
		let maxSurfaceY = Number.NEGATIVE_INFINITY;

		const treeMod = SurfaceGenerator.treeNoise(
			chunkWorldX * 0.00001,
			chunkWorldZ * 0.00001,
		);
		const yFreqMap = 0.04 + treeMod * 0.02;

		for (let localX = stripMinX; localX < stripMaxX; localX++) {
			const worldX = chunkWorldX + localX;

			for (let localZ = stripMinZ; localZ < stripMaxZ; localZ++) {
				const worldZ = chunkWorldZ + localZ;
				const columnIndex = localX + localZ * CHUNK_SIZE;

				const terrainHeight = useNoiseGrid
					? getFinalTerrainHeightFromGrid(
							worldX,
							worldZ,
							_floraTerrainNoiseGrid,
						)
					: getFinalTerrainHeight(worldX, worldZ);
				const cliffNoise = this.sampleCliffNoise(worldX, terrainHeight, worldZ);

				const topSurfaceY = this.findTopSurfaceY(
					worldX,
					worldZ,
					terrainHeight,
					yFreqMap,
					cliffNoise,
				);

				topSurfaceYMap[columnIndex] = topSurfaceY;

				if (topSurfaceY !== NO_SURFACE_Y) {
					if (topSurfaceY < minSurfaceY) minSurfaceY = topSurfaceY;
					if (topSurfaceY > maxSurfaceY) maxSurfaceY = topSurfaceY;
				}
			}
		}

		if (minSurfaceY === Number.POSITIVE_INFINITY) {
			minSurfaceY = NO_SURFACE_Y;
			maxSurfaceY = NO_SURFACE_Y;
		}

		for (let localX = stripMinX; localX < stripMaxX; localX++) {
			const worldX = chunkWorldX + localX;

			for (let localZ = stripMinZ; localZ < stripMaxZ; localZ++) {
				const columnIndex = localX + localZ * CHUNK_SIZE;
				const topSurfaceY = topSurfaceYMap[columnIndex];

				if (
					topSurfaceY === NO_SURFACE_Y ||
					topSurfaceY < SEA_LEVEL - 2 ||
					topSurfaceY > SEA_LEVEL + 2
				) {
					continue;
				}

				const worldZ = chunkWorldZ + localZ;
				const left = this.heightAt(
					worldX - 1,
					worldZ,
					useNoiseGrid,
					_floraTerrainNoiseGrid,
				);
				const right = this.heightAt(
					worldX + 1,
					worldZ,
					useNoiseGrid,
					_floraTerrainNoiseGrid,
				);
				const down = this.heightAt(
					worldX,
					worldZ - 1,
					useNoiseGrid,
					_floraTerrainNoiseGrid,
				);
				const up = this.heightAt(
					worldX,
					worldZ + 1,
					useNoiseGrid,
					_floraTerrainNoiseGrid,
				);

				if (
					left <= SEA_LEVEL ||
					right <= SEA_LEVEL ||
					down <= SEA_LEVEL ||
					up <= SEA_LEVEL
				) {
					isBeachMap[columnIndex] = 1;
				}
			}
		}

		const built: ColumnPrepassCacheEntry = {
			terrainHeightMap,
			riverNoise,
			yFreqMap,
			topSurfaceYMap,
			isBeachMap,
			cliffNoiseMap,
			lakeLevelMap,
			lakeSealMap,
			minSurfaceY,
			maxSurfaceY,
		};

		cache.set(key, built);
		SurfaceGenerator.evictCacheIfFull(
			cache,
			SurfaceGenerator.FLORA_STRIP_CACHE_PER_SHAPE_MAX,
		);

		return built;
	}

	private heightAt(
		worldX: number,
		worldZ: number,
		useNoiseGrid: boolean,
		grid: TerrainNoiseGrid,
	): number {
		return useNoiseGrid
			? getFinalTerrainHeightFromGrid(worldX, worldZ, grid)
			: getFinalTerrainHeight(worldX, worldZ);
	}

	private chunkIntersectsVerticalBand(
		chunkMinY: number,
		chunkMaxY: number,
		bandMinY: number,
		bandMaxY: number,
	): boolean {
		return !(chunkMaxY < bandMinY || chunkMinY > bandMaxY);
	}

	public generate(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		biome: Biome,
		placeBlock: PlaceBlockFn,

		columnBaseLocal: (lx: number, lz: number) => number,
		placeColumnLocal: (
			columnBase: number,
			ly: number,
			id: number,
			ow?: boolean,
		) => void,
		fillChunk: (blockId: number) => void,
	): SurfaceGenerationResult {
		const generationResult = this.generateTerrain(
			chunkX,
			chunkY,
			chunkZ,
			biome,
			columnBaseLocal,
			placeColumnLocal,
			fillChunk,
		);

		const chunkMinY = chunkY * this.chunk_size;
		const chunkMaxY = chunkMinY + this.chunk_size - 1;
		const hasAnySurface = generationResult.maxSurfaceY !== CAVE_NO_SURFACE_Y;

		const canContainFlora =
			hasAnySurface &&
			this.chunkIntersectsVerticalBand(
				chunkMinY,
				chunkMaxY,
				generationResult.minSurfaceY,
				generationResult.maxSurfaceY + SurfaceGenerator.MAX_TREE_HEIGHT,
			);

		if (canContainFlora) {
			this.generateFlora(chunkX, chunkY, chunkZ, biome, placeBlock);
		}

		const canContainStructures =
			hasAnySurface &&
			this.chunkIntersectsVerticalBand(
				chunkMinY,
				chunkMaxY,
				generationResult.minSurfaceY -
					SurfaceGenerator.MAX_STRUCTURE_BELOW_SURFACE,
				generationResult.maxSurfaceY + this.maxStructureAboveSurface,
			);

		if (canContainStructures) {
			this.generateStructures(chunkX, chunkY, chunkZ, biome, placeBlock);
		}

		return generationResult;
	}

	private generateTerrain(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		currentBiome: Biome,

		columnBaseLocal: (lx: number, lz: number) => number,
		placeColumnLocal: (
			columnBase: number,
			ly: number,
			id: number,
			ow?: boolean,
		) => void,
		fillChunk: (blockId: number) => void,
	): SurfaceGenerationResult {
		const SEA_LEVEL = this.params.SEA_LEVEL;
		const NO_SURFACE_Y = CAVE_NO_SURFACE_Y;
		const INFLUENCE = SurfaceGenerator.DENSITY_INFLUENCE_RANGE;

		const chunkWorldX = chunkX * CHUNK_SIZE;
		const chunkWorldY = chunkY * CHUNK_SIZE;
		const chunkWorldZ = chunkZ * CHUNK_SIZE;
		const topWorldY = chunkWorldY + CHUNK_SIZE - 1;

		this.caveGridChunkX = chunkX;
		this.caveGridChunkY = chunkY;
		this.caveGridChunkZ = chunkZ;
		this.curChunkWorldX = chunkWorldX;
		this.curChunkWorldY = chunkWorldY;
		this.curChunkWorldZ = chunkWorldZ;
		this.caveGridReady = false;

		{
			const params = this.params;
			const fullDepthDenom = Math.max(
				1,
				params.CAVE_SURFACE_BLEND_UPPER - params.CAVE_FULL_DENSITY_DEPTH,
			);
			const table = _caveDensityByY;
			for (let ly = 0; ly < CHUNK_SIZE; ly++) {
				const worldY = chunkWorldY + ly;
				const t = (worldY - params.CAVE_FULL_DENSITY_DEPTH) / fullDepthDenom;
				const depthT = t < 0 ? 0 : t > 1 ? 1 : t;
				table[ly] =
					params.CAVE_DENSITY_MIN * (1 - depthT) +
					params.CAVE_DENSITY_MAX * depthT;
			}
		}

		const topSunlightMask = _scratchSunlightMask;
		const topSurfaceYMap = _scratchTopSurfaceYMap;
		topSurfaceYMap.fill(NO_SURFACE_Y);

		const riversEnabled = this.riverGenerator.isEnabled;

		const volcanicLiquidId =
			currentBiome.id === BIOME_ID.VOLCANIC_WASTELAND
				? BlockType.Lava
				: BlockType.Water;

		if (topWorldY < -128) {
			fillChunk(29);
			topSunlightMask.fill(0);
			return {
				topSunlightMask,
				topSurfaceYMap,
				minSurfaceY: NO_SURFACE_Y,
				maxSurfaceY: NO_SURFACE_Y,
			};
		}

		const columnPrepass = this.getOrBuildColumnPrepass(chunkX, chunkZ);
		const minSurfaceY = columnPrepass.minSurfaceY;
		const maxSurfaceY = columnPrepass.maxSurfaceY;
		const isBeachMap = columnPrepass.isBeachMap;
		const yFreq = columnPrepass.yFreqMap;
		for (let localX = 0; localX < CHUNK_SIZE; localX++) {
			const worldX = chunkWorldX + localX;

			for (let localZ = 0; localZ < CHUNK_SIZE; localZ++) {
				const worldZ = chunkWorldZ + localZ;
				const columnIndex = localX + localZ * CHUNK_SIZE;
				const columnBase = columnBaseLocal(localX, localZ);

				const terrainHeight = columnPrepass.terrainHeightMap[columnIndex];
				const riverNoise = columnPrepass.riverNoise;
				const lakeLevel = columnPrepass.lakeLevelMap[columnIndex];
				const lakeSealLevel = columnPrepass.lakeSealMap[columnIndex];
				const waterLevel = lakeLevel > SEA_LEVEL ? lakeLevel : SEA_LEVEL;

				const topSurfaceY = columnPrepass.topSurfaceYMap[columnIndex];

				const hasSurface = topSurfaceY !== NO_SURFACE_Y;
				const columnTopSurfaceY = hasSurface ? topSurfaceY : NO_SURFACE_Y;

				if (hasSurface) {
					topSurfaceYMap[columnIndex] = topSurfaceY;
				}

				topSunlightMask[columnIndex] =
					!hasSurface || topSurfaceY <= topWorldY ? 1 : 0;

				const chunkEntirelyAboveInfluence =
					chunkWorldY > terrainHeight + INFLUENCE;

				const chunkEntirelyBelowInfluence =
					topWorldY < terrainHeight - INFLUENCE;

				if (chunkEntirelyAboveInfluence && chunkWorldY > waterLevel) {
					continue;
				}

				if (
					chunkEntirelyAboveInfluence &&
					chunkWorldY >= 0 &&
					topWorldY <= waterLevel
				) {
					for (let localY = 0; localY < CHUNK_SIZE; localY++) {
						placeColumnLocal(columnBase, localY, volcanicLiquidId, false);
					}
					continue;
				}

				if (chunkEntirelyAboveInfluence && topWorldY < 0) {
					for (let localY = 0; localY < CHUNK_SIZE; localY++) {
						placeColumnLocal(columnBase, localY, 29, false);
					}
					continue;
				}

				if (chunkEntirelyAboveInfluence) {
					for (let localY = CHUNK_SIZE - 1; localY >= 0; localY--) {
						const worldY = chunkWorldY + localY;
						if (worldY <= waterLevel) {
							if (worldY >= 0) {
								placeColumnLocal(columnBase, localY, volcanicLiquidId, false);
							} else {
								placeColumnLocal(columnBase, localY, 29, false);
							}
						}
					}
					continue;
				}

				if (chunkEntirelyBelowInfluence && chunkWorldY >= SEA_LEVEL + 16) {
					for (let localY = 0; localY < CHUNK_SIZE; localY++) {
						placeColumnLocal(columnBase, localY, currentBiome.stoneBlock, true);
					}
					continue;
				}

				if (chunkEntirelyBelowInfluence) {
					let depthAnchorY = columnTopSurfaceY;

					const aboveY = topWorldY + 1;
					const isTunnelAboveChunk =
						riversEnabled &&
						aboveY < GenerationParams.SEA_LEVEL + 16 &&
						this.riverGenerator.isRiver(worldX, aboveY, worldZ, riverNoise);

					let airGapSinceLastSolid = isTunnelAboveChunk ? 1 : 0;

					for (let localY = CHUNK_SIZE - 1; localY >= 0; localY--) {
						const worldY = chunkWorldY + localY;

						if (riversEnabled && worldY < GenerationParams.SEA_LEVEL + 16) {
							const isTunnel = this.riverGenerator.isRiver(
								worldX,
								worldY,
								worldZ,
								riverNoise,
							);
							if (isTunnel) {
								placeColumnLocal(
									columnBase,
									localY,
									worldY <= SEA_LEVEL ? 30 : 0,
									true,
								);
								airGapSinceLastSolid++;
								continue;
							}
						}

						if (airGapSinceLastSolid >= SURFACE_RESET_AIR_GAP) {
							depthAnchorY = worldY;
						}

						const depthBelowSurface =
							depthAnchorY !== NO_SURFACE_Y
								? depthAnchorY - worldY
								: Number.POSITIVE_INFINITY;

						const blockId = resolveSolidBlockId(
							currentBiome,
							worldY,
							depthBelowSurface,
							isBeachMap[columnIndex] === 1,
							this.params.SEA_LEVEL,
						);
						placeColumnLocal(columnBase, localY, blockId, true);
						airGapSinceLastSolid = 0;
					}

					continue;
				}

				const cliffNoise = columnPrepass.cliffNoiseMap[columnIndex];

				const densityColumn = this.densityColumnBand;
				this.densityInstance.SurfaceDensity(
					densityColumn,
					CHUNK_SIZE + 1,
					chunkWorldY,
					1,
					worldX * 0.002,
					worldZ * 0.01,
					worldX * 0.008,
					worldZ * 0.008,
					terrainHeight,
					yFreq,
					cliffNoise * SurfaceGenerator.DENSITY_CLIFF_AMPLITUDE,
					SurfaceGenerator.DENSITY_BASE_AMPLITUDE,
					SurfaceGenerator.DENSITY_OVERHANG_AMPLITUDE,
					SurfaceGenerator.DENSITY_INFLUENCE_RANGE,
				);

				let depthAnchorY = columnTopSurfaceY;

				const densityAboveChunk = densityColumn[CHUNK_SIZE];
				let caveModAbove =
					densityAboveChunk > 0
						? this.computeCaveModifier(
								worldX,
								topWorldY + 1,
								worldZ,
								columnTopSurfaceY,
							)
						: 0;
				if (
					caveModAbove > 0 &&
					isLakeShoreGuarded(lakeSealLevel, topWorldY + 1)
				) {
					caveModAbove = 0;
				}
				const effectiveDensityAbove = densityAboveChunk - caveModAbove;

				const isTunnelAboveChunk =
					riversEnabled &&
					topWorldY + 1 < GenerationParams.SEA_LEVEL + 16 &&
					this.riverGenerator.isRiver(
						worldX,
						topWorldY + 1,
						worldZ,
						riverNoise,
					);

				let airGapSinceLastSolid =
					!isTunnelAboveChunk && effectiveDensityAbove > 0 ? 0 : 1;

				for (let localY = CHUNK_SIZE - 1; localY >= 0; localY--) {
					const worldY = chunkWorldY + localY;

					if (riversEnabled && worldY < GenerationParams.SEA_LEVEL + 16) {
						const isTunnel = this.riverGenerator.isRiver(
							worldX,
							worldY,
							worldZ,
							riverNoise,
						);
						if (isTunnel) {
							placeColumnLocal(
								columnBase,
								localY,
								worldY <= SEA_LEVEL ? 30 : 0,
								true,
							);
							airGapSinceLastSolid++;
							continue;
						}
					}

					const density = densityColumn[localY];
					let caveMod =
						density > 0
							? this.computeCaveModifier(
									worldX,
									worldY,
									worldZ,
									columnTopSurfaceY,
								)
							: 0;
					if (caveMod > 0 && isLakeShoreGuarded(lakeSealLevel, worldY)) {
						caveMod = 0;
					}
					const effectiveDensity = density - caveMod;

					if (effectiveDensity > 0) {
						if (airGapSinceLastSolid >= SURFACE_RESET_AIR_GAP) {
							depthAnchorY = worldY;
						}
						const depthBelowSurface =
							depthAnchorY !== NO_SURFACE_Y
								? depthAnchorY - worldY
								: Number.POSITIVE_INFINITY;

						const blockId = resolveSolidBlockId(
							currentBiome,
							worldY,
							depthBelowSurface,
							isBeachMap[columnIndex] === 1,
							this.params.SEA_LEVEL,
						);
						placeColumnLocal(columnBase, localY, blockId, true);
						airGapSinceLastSolid = 0;
					} else {
						const isWater =
							worldY <= SEA_LEVEL ||
							(lakeLevel > SEA_LEVEL &&
								worldY <= lakeLevel &&
								worldY > columnTopSurfaceY);
						if (isWater) {
							if (worldY >= 0) {
								placeColumnLocal(columnBase, localY, volcanicLiquidId, false);
							} else {
								placeColumnLocal(columnBase, localY, 29, false);
							}
						}
						airGapSinceLastSolid++;
					}
				}
			}
		}

		return {
			topSunlightMask,
			topSurfaceYMap,
			minSurfaceY,
			maxSurfaceY,
		};
	}

	private generateFlora(
		chunkX: number,
		_chunkY: number,
		chunkZ: number,
		_biome: Biome,
		placeBlock: PlaceBlockFn,
	): void {
		const SCAN_RADIUS = SurfaceGenerator.FLORA_SCAN_RADIUS;
		const chunkSize = this.chunk_size;
		const chunkWorldX = chunkX * chunkSize;
		const chunkWorldZ = chunkZ * chunkSize;
		const seaLevel = this.params.SEA_LEVEL;
		const NO_SURFACE_Y = CAVE_NO_SURFACE_Y;

		const centerPrepass = this.getOrBuildColumnPrepass(chunkX, chunkZ);

		const prepasses = _floraPrepasses;
		const ownerBiomes = _floraOwnerBiomes;
		const ownerRiverNoise = _floraOwnerRiverNoise;

		for (let oz = -1; oz <= 1; oz++) {
			for (let ox = -1; ox <= 1; ox++) {
				const prepassIndex = ox + 1 + (oz + 1) * 3;
				prepasses[prepassIndex] =
					ox === 0 && oz === 0
						? centerPrepass
						: this.getOrBuildFloraStripPrepass(
								chunkX + ox,
								chunkZ + oz,
								ox,
								oz,
							);

				const ownerWorldX = (chunkX + ox) * chunkSize;
				const ownerWorldZ = (chunkZ + oz) * chunkSize;
				ownerBiomes[prepassIndex] = getBiome(ownerWorldX, ownerWorldZ);
				ownerRiverNoise[prepassIndex] = getCachedRiverNoise(
					ownerWorldX,
					ownerWorldZ,
				);
			}
		}

		SurfaceGenerator.treeNoiseInstance.FillNoise2D(
			_floraTreeNoise,
			FLORA_SCAN_WINDOW,
			FLORA_SCAN_WINDOW,
			chunkWorldX - SCAN_RADIUS,
			chunkWorldZ - SCAN_RADIUS,
		);

		const scanMin = -SCAN_RADIUS;
		const scanMax = chunkSize + SCAN_RADIUS;

		for (let localX = scanMin; localX < scanMax; localX++) {
			const worldX = chunkWorldX + localX;

			const ownerOffsetX = localX < 0 ? -1 : localX >= chunkSize ? 1 : 0;
			const ownerIndexX = ownerOffsetX + 1;
			const colLocalX = localX - ownerOffsetX * chunkSize;
			const insideX = ownerOffsetX === 0;

			for (let localZ = scanMin; localZ < scanMax; localZ++) {
				const worldZ = chunkWorldZ + localZ;

				const ownerOffsetZ = localZ < 0 ? -1 : localZ >= chunkSize ? 1 : 0;
				const ownerIndexZ = ownerOffsetZ + 1;
				const colLocalZ = localZ - ownerOffsetZ * chunkSize;
				const isInsideChunkColumn = insideX && ownerOffsetZ === 0;

				const prepassEntry = prepasses[ownerIndexX + ownerIndexZ * 3];

				const columnIndex = colLocalX + colLocalZ * chunkSize;
				const surfaceYFromPrepass = prepassEntry.topSurfaceYMap[columnIndex];

				if (
					surfaceYFromPrepass === NO_SURFACE_Y ||
					surfaceYFromPrepass < seaLevel
				) {
					continue;
				}

				const ownerIndex = ownerIndexX + ownerIndexZ * 3;
				const colBiome = ownerBiomes[ownerIndex]!;
				const surfaceY = surfaceYFromPrepass;
				const treeNoiseValue =
					(_floraTreeNoise[
						localX + SCAN_RADIUS + (localZ + SCAN_RADIUS) * FLORA_SCAN_WINDOW
					]! +
						1) *
					0.5;

				if (
					this.riverGenerator.isRiver(
						worldX,
						surfaceY,
						worldZ,
						ownerRiverNoise[ownerIndex]!,
					)
				) {
					continue;
				}

				const isBeach = prepassEntry.isBeachMap[columnIndex] === 1;

				const topBlockId =
					isBeach && surfaceY >= seaLevel - 2 && surfaceY <= seaLevel + 2
						? colBiome.beachBlock
						: colBiome.topBlock;

				if (colBiome.canSpawnTrees) {
					if (treeNoiseValue < colBiome.treeDensity) {
						const treeDefinition = colBiome.getTreeForBlock(
							topBlockId,
							treeNoiseValue,
						);

						treeDefinition?.generate(
							worldX,
							surfaceY + 1,
							worldZ,
							placeBlock,
							SurfaceGenerator.seedAsInt,
						);

						continue;
					}
				}

				if (!isInsideChunkColumn) {
					continue;
				}

				if (treeNoiseValue < _biome.grassDensity) {
					if (
						topBlockId === BlockType.Grass001 ||
						topBlockId === BlockType.RockyTerrain02 ||
						topBlockId === BlockType.ConcreteMoss
					) {
						placeBlock(worldX, surfaceY + 1, worldZ, BlockType.Grass006Cross);
					} else if (topBlockId === 65) {
						placeBlock(worldX, surfaceY + 1, worldZ, 66);
					}
				}

				const findlingeChance = colBiome.findlingChance ?? 0.00005;
				if (
					findlingeChance > 0 &&
					this.hashColumn(worldX, worldZ, SurfaceGenerator.seedAsInt) <
						findlingeChance
				) {
					this.generateFindlinge(
						worldX,
						worldZ,
						surfaceY,
						colBiome,
						placeBlock,
					);
				}
			}
		}
	}

	private generateFindlinge(
		worldX: number,
		worldZ: number,
		surfaceY: number,
		colBiome: Biome,
		placeBlock: PlaceBlockFn,
	): void {
		const MAX_HALF = 6;
		const localX = worldX & 31;
		const localZ = worldZ & 31;
		if (
			localX < MAX_HALF ||
			localX > 31 - MAX_HALF ||
			localZ < MAX_HALF ||
			localZ > 31 - MAX_HALF
		)
			return;

		const wHash = this.hashColumn(
			worldX + 1000,
			worldZ,
			SurfaceGenerator.seedAsInt,
		);
		const dHash = this.hashColumn(
			worldX,
			worldZ + 1000,
			SurfaceGenerator.seedAsInt,
		);
		const hHash = this.hashColumn(
			worldX + 1000,
			worldZ + 1000,
			SurfaceGenerator.seedAsInt,
		);
		const tHash = this.hashColumn(
			worldX + 2000,
			worldZ + 2000,
			SurfaceGenerator.seedAsInt,
		);

		const halfW = 3 + Math.floor(wHash * 8);
		const halfD = 3 + Math.floor(dHash * 8);
		const halfH = 3 + Math.floor(hHash * 9);
		const tiltX = (tHash - 0.5) * 0.8;
		const tiltZ =
			(this.hashColumn(worldX + 3000, worldZ, SurfaceGenerator.seedAsInt) -
				0.5) *
			0.8;

		const burialDepth = Math.floor(halfH * 0.15);
		const cx = worldX;
		const cy = surfaceY - burialDepth;
		const cz = worldZ;

		const warpAmt = 1.2 + tHash * 0.8;
		const invW = 1 / halfW;
		const invD = 1 / halfD;
		const invH = 1 / halfH;

		const dxRange = halfW + 1;
		const dzRange = halfD + 1;
		const dyMin = -(halfH + 1);
		const dyMax = halfH + 1;

		const dxCount = 2 * dxRange + 1;
		const dzCount = 2 * dzRange + 1;
		const dyCount = dyMax - dyMin + 1;

		const warpW = warpAmt * invW;
		const warpD = warpAmt * invD;
		const warpH = warpAmt * 0.5 * invH;

		const wxArr = _findlingeWx;
		for (let i = 0; i < dxCount; i++) {
			const dx = i - dxRange;
			wxArr[i] = SurfaceGenerator.densityNoise(
				(cx + dx) * 0.18,
				cy * 0.22,
				cz * 0.18,
			);
		}

		const wzArr = _findlingeWz;
		for (let i = 0; i < dzCount; i++) {
			const dz = i - dzRange;
			wzArr[i] = SurfaceGenerator.densityNoise(
				cx * 0.22,
				cy * 0.18,
				(cz + dz) * 0.22 + 17.3,
			);
		}

		const wyArr = _findlingeWy;
		for (let i = 0; i < dyCount; i++) {
			const dy = dyMin + i;
			wyArr[i] = SurfaceGenerator.densityNoise(
				cx * 0.2 + 7.1,
				(cy + dy) * 0.2,
				cz * 0.2,
			);
		}

		const blockId = colBiome.findlingBlockId ?? 1;

		for (let dy = dyMin; dy <= dyMax; dy++) {
			const ny = dy * invH;
			const wny = ny + wyArr[dy - dyMin] * warpH;
			const wny2 = wny * wny;
			const flatBase = wny < 0 ? wny2 * 0.5 : 0;
			if (wny2 + flatBase >= 1.0) continue;
			const budgetAfterY = 1.0 - (wny2 + flatBase);

			for (let dx = -dxRange; dx <= dxRange; dx++) {
				const nx = dx * invW;
				const wnx = nx + wxArr[dx + dxRange] * warpW + tiltX * ny;
				const wnx2 = wnx * wnx;
				if (wnx2 >= budgetAfterY) continue;
				const budgetAfterXY = budgetAfterY - wnx2;

				for (let dz = -dzRange; dz <= dzRange; dz++) {
					const nz = dz * invD;
					const wnz = nz + wzArr[dz + dzRange] * warpD + tiltZ * ny;
					if (wnz * wnz < budgetAfterXY) {
						placeBlock(cx + dx, cy + dy, cz + dz, blockId);
					}
				}
			}
		}
	}

	private generateStructures(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		biome: Biome,
		placeBlock: PlaceBlockFn,
	): void {
		generateStructures(
			chunkX,
			chunkY,
			chunkZ,
			this.chunk_size,
			biome,
			this.features,
			SurfaceGenerator.seedAsInt,
			placeBlock,
			(worldX: number, worldZ: number) =>
				this.resolveColumnPrepassForWorldToRef(
					worldX,
					worldZ,
					_columnQueryScratch,
				),
		);
	}


	private computeCaveModifier(
		x: number,
		y: number,
		z: number,
		surfaceY: number,
	): number {
		const chunkSize = this.chunk_size;
		const ly = y - this.curChunkWorldY;
		const lx = x - this.curChunkWorldX;
		const lz = z - this.curChunkWorldZ;

		if (ly >= 0 && ly < chunkSize) {
			if (!this.caveGridReady) {
				this.caveGrid.reset(
					this.caveGridChunkX,
					this.caveGridChunkY,
					this.caveGridChunkZ,
					chunkSize,
				);
				this.caveGridFlags = this.caveGrid.ensureCellRejectFlags(
					this.params,
					_caveDensityByY,
				);
				this.caveGridReady = true;
			}
			const flags = this.caveGridFlags!;
			if (flags[this.caveGrid.cellRejectFlagIndex(lx, ly, lz)] !== 0) {
				return 0;
			}

			const s = this.caveSampleScratch;
			this.caveGrid.get3(lx, ly, lz, s);

			const cave = evaluateCaveCarve(
				this.params,
				y,
				surfaceY,
				s[0]!,
				s[1]!,
				s[2]!,
				undefined,
				_caveDensityByY[ly]!,
			);
			if (!cave.shouldCarve) return 0;

			return (
				cave.carveStrength * getSurfaceCarveBlend(cave.depthBelowSurface) * 40
			);
		}

		const s = this.caveSampleScratch;
		this.caveGrid.sampleRaw(x, y, z, s);

		const cave = evaluateCaveCarve(
			this.params,
			y,
			surfaceY,
			s[0]!,
			s[1]!,
			s[2]!,
		);
		if (!cave.shouldCarve) return 0;

		return (
			cave.carveStrength * getSurfaceCarveBlend(cave.depthBelowSurface) * 40
		);
	}

	private sampleCliffNoise(x: number, baseHeight: number, z: number): number {
		return SurfaceGenerator.densityNoise(
			x * 0.0035,
			baseHeight * 0.004,
			z * 0.0035,
		);
	}

	private findTopSurfaceY(
		worldX: number,
		worldZ: number,
		baseHeight: number,
		yFreq: number,
		cliffNoise?: number,
	): number {
		const range = SurfaceGenerator.DENSITY_VERTICAL_SCAN_RANGE;
		const cliff =
			cliffNoise !== undefined
				? cliffNoise
				: this.sampleCliffNoise(worldX, baseHeight, worldZ);

		return this.densityInstance.SurfaceTop(
			baseHeight + range,
			baseHeight - range,
			SurfaceGenerator.DENSITY_COARSE_STEP,
			CAVE_NO_SURFACE_Y,
			worldX * 0.002,
			yFreq,
			worldZ * 0.01,
			baseHeight,
			worldX * 0.008,
			worldZ * 0.008,
			SurfaceGenerator.DENSITY_BASE_AMPLITUDE,
			SurfaceGenerator.DENSITY_OVERHANG_AMPLITUDE,
			cliff * SurfaceGenerator.DENSITY_CLIFF_AMPLITUDE,
		);
	}

	private hashColumn(x: number, z: number, seed: number): number {
		let h = (x * 374761393 + z * 668265263 + seed) | 0;
		h = ((h ^ (h >> 13)) * 1274126177) | 0;
		h = (h ^ (h >> 16)) >>> 0;
		return h / 4294967296;
	}
}

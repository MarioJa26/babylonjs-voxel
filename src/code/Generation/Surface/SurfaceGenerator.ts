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

/**
 * Max vertical deviation of the TRUE generated surface (the 3D density sign
 * flip found by findTopSurfaceY) from the 2D heightmap estimate. Outside this
 * window getDensity early-returns the plain baseHeight-y term, so no sign
 * transition can occur. Consumers that reason about burial from the cheap 2D
 * heightmap alone (e.g. streaming-time cave culling) must allow for this lift.
 */
export const SURFACE_DENSITY_INFLUENCE_RANGE = 32;

export type SurfaceGenerationResult = {
	topSunlightMask: Uint8Array;
	topSurfaceYMap: Int16Array;
	minSurfaceY: number;
	maxSurfaceY: number;
};

export type ColumnPrepassCacheEntry = {
	terrainHeightMap: Int16Array;
	/** River noise is chunk-cache data: one value for the whole chunk. */
	riverNoise: number;
	yFreqMap: number;
	topSurfaceYMap: Int16Array;
	// Bit-packed beach flag per column (1 = is beach) — computed once in the
	// prepass so resolveSolidBlockId never calls isBeachLocation per voxel.
	isBeachMap: Uint8Array;
	// Per-column cliff noise (surface-level 3D density sample). Computed once
	// in the prepass and reused by every chunkY layer's slow path, which
	// otherwise re-samples it per layer.
	cliffNoiseMap: Float32Array;
	// Per-column lake water surface (0 = dry land). Resolved once per column
	// so the 32 chunkY layers of a chunk don't each query the lake regions.
	lakeLevelMap: Int16Array;
	// Per-column lake cave-seal level (0 = unsealed). Caves are suppressed in
	// a band around it so they can't undermine the rim containing the lake.
	lakeSealMap: Int16Array;
	minSurfaceY: number;
	maxSurfaceY: number;
};

type XZCacheKey = number | string;

// How far outside the chunk the flora scan looks for overflowing trees. Also
// sizes the batched tree-noise fill below.
const FLORA_SCAN_RADIUS = 6;

// Reusable scratch buffers for findlinge generation (max counts: 23/23/25).
const _findlingeWx = new Float32Array(23);
const _findlingeWz = new Float32Array(23);
const _findlingeWy = new Float32Array(25);

// Module-level scratch for the batch 2D column prepass. Sized for a 32-wide
// chunk + 1-block halo on each side (34 columns) so PASS 2's border neighbor
// lookups (worldX±1 / worldZ±1) also hit the grid. Shared across all prepass
// builds — generateChunkData is synchronous per thread.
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

// PERF (#3): flora-neighbor prepasses only consume a narrow border strip, so
// they fill a rectangular grid (<=8 x 34) instead of the full 34x34 grid.
// Separate scratch from the full grid because both may be live in one call.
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

// PERF (#3): tree noise for the whole 44x44 flora scan window is filled once
// per chunk instead of ~1,900 scalar crossings. Layout is
// (localX + SCAN_RADIUS) + (localZ + SCAN_RADIUS) * width.
const FLORA_SCAN_WINDOW = 32 + FLORA_SCAN_RADIUS * 2;
const _floraTreeNoise = new Float32Array(FLORA_SCAN_WINDOW * FLORA_SCAN_WINDOW);

// Reused synchronously by generateFlora — one chunk at a time per worker.
const _floraPrepasses = new Array<ColumnPrepassCacheEntry>(9);
const _floraOwnerBiomes = new Array<Biome>(9);
const _floraOwnerRiverNoise = new Float64Array(9);

/**
 * PERF (#7): one backing ArrayBuffer per prepass entry instead of five
 * separately allocated typed arrays. Entries are never recycled on eviction
 * (generateFlora may hold nine of them while later lookups evict others), so
 * the views are safe to keep for the entry's whole lifetime.
 */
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
	// Separate allocation: keeps the shared prepass buffer layout untouched.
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

// PERF: Module-level scratch for generateTerrain's per-chunk result arrays.
// All downstream consumers (underground pass, flora, light seeding) read them
// synchronously within the same generateChunkData call, so a shared buffer
// eliminates the ~8KB of typed-array garbage per chunk.
const _scratchArea = GenerationParams.CHUNK_SIZE * GenerationParams.CHUNK_SIZE;
const _scratchSunlightMask = new Uint8Array(_scratchArea);
const _scratchTopSurfaceYMap = new Int16Array(_scratchArea);
_scratchTopSurfaceYMap.fill(CAVE_NO_SURFACE_Y);

// Module-level scratch: caveDensity per localY, filled once per chunk by
// generateTerrain and consumed by computeCaveModifier and the cell-rejection
// flags. Replaces the per-instance array (saves one allocation per
// worker-held generator) and is safe to share — generation is synchronous.
//
// Float32Array to match the original per-instance type: the original code
// quantized these values to float32 before passing them to evaluateCaveCarve,
// so changing the type would change carve decisions.
const _caveDensityByY = new Float32Array(CHUNK_SIZE);

export type ColumnPrepassQuery = {
	entry: ColumnPrepassCacheEntry;
	localX: number;
	localZ: number;
};
// Reused by ColumnPrepassResolver (structure ground sampling) — every
// ground() call would otherwise allocate {entry,localX,localZ}. Safe because
// SurfaceGenerator is single-threaded and callers consume synchronously.
const _columnQueryScratch: ColumnPrepassQuery = {
	entry: null as unknown as ColumnPrepassCacheEntry,
	localX: 0,
	localZ: 0,
};

export class SurfaceGenerator {
	private params: GenerationParamsType;

	private static treeNoise: (x: number, z: number) => number;
	// Batch backend for the flora scan window (FillNoise2D).
	private static treeNoiseInstance: NoiseInstance;
	private static densityNoise: (x: number, y: number, z: number) => number;

	/**
	 * Public flora-noise accessors for the far-tile LOD system: they expose
	 * the exact per-column tree probability used by real generation
	 * (getOrBuildFloraColumnInfo), so distant tiles can stamp trees at the
	 * same world positions without duplicating noise setup.
	 */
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

	/**
	 * Important:
	 * getDensity(...) already early-returns plain relativeHeight whenever
	 * the sample is outside +/- DENSITY_INFLUENCE_RANGE from the base height.
	 *
	 * That means the actual density sign transition can only happen inside
	 * [baseHeight - DENSITY_INFLUENCE_RANGE, baseHeight + DENSITY_INFLUENCE_RANGE].
	 *
	 * So scanning farther than that in findTopSurfaceY(...) is wasted work.
	 */
	private static readonly DENSITY_VERTICAL_SCAN_RANGE =
		SurfaceGenerator.DENSITY_INFLUENCE_RANGE;

	/**
	 * Coarse scan stride used by findTopSurfaceY. The coarse pass steps down by
	 * this amount to bracket the surface; the fine pass then walks the upward
	 * gap [coarseHigh, coarseHigh + DENSITY_COARSE_STEP - 1] at step 1 to resolve
	 * the exact surface (the previous coarse sample was air, so the true top
	 * surface must lie in that gap).
	 */
	private static readonly DENSITY_COARSE_STEP = 4;

	/**
	 * Conservative vertical budgets used to decide whether a chunkY slice
	 * can possibly contain any flora / structure blocks.
	 *
	 * You can tighten these later once you know the exact max extents of
	 * your tallest trees / largest structures.
	 */
	private static readonly MAX_TREE_HEIGHT = GenerationParams.CHUNK_SIZE;
	private static readonly MAX_STRUCTURE_ABOVE_SURFACE =
		GenerationParams.CHUNK_SIZE * 2;

	/**
	 * Structures that reach deep underground (MayaTempleFeature) need a band
	 * wide enough to cover a multi-level dungeon. 56 keeps the deepest
	 * generated dungeon floor around Y = -38 against the typical Y = 10..30
	 * surface band, and costs at most one extra eligible chunk-Y slice.
	 */
	private static readonly MAX_STRUCTURE_BELOW_SURFACE = 56;

	// How far outside the chunk the flora scan looks for trees that overflow
	// the border. Drives both the scan window and the width of the neighbor
	// strip prepasses (must stay < CHUNK_SIZE for the owner-offset math).
	private static readonly FLORA_SCAN_RADIUS = FLORA_SCAN_RADIUS;

	/**
	 * Per-construction cached maximum of all features' maxAboveSurface
	 * values.  Falls back to MAX_STRUCTURE_ABOVE_SURFACE for features
	 * that don't declare one.
	 */
	private readonly maxStructureAboveSurface: number;

	private static seedAsInt: number;

	// Batch backend for the density-band evals used by findTopSurfaceY and the
	// per-column density fill (see SurfaceDensity on NoiseInstance).
	private readonly densityInstance: NoiseInstance;

	// Scratch buffer reused per column band call to avoid allocating.
	// One chunk column (32 voxels) + the probe above the chunk.
	private readonly densityColumnBand = new Float32Array(33);

	// PERF: reused [cheese, tunnel, detail] scratch for computeCaveModifier's
	// get3() — avoids 2 extra getCellParams per voxel vs separate getters.
	private readonly caveSampleScratch = new Float32Array(3);

	/**
	 * Direct-mapped cache of expensive horizontal column prepass data.
	 *
	 * Keyed by (chunkX, chunkZ) packed into a collision-safe number.
	 */
	// PERF: column prepasses are a pure function of (chunkX, chunkZ) and cost
	// ~2.8ms to build (findTopSurfaceY). Storing them in a persistent Map
	// (built at most once per footprint) eliminates LRU thrash during bulk
	// generation, where row-major order + flora's wide scan window previously
	// evicted and rebuilt the same prepasses many times.
	private static readonly columnCache = new Map<
		XZCacheKey,
		ColumnPrepassCacheEntry
	>();

	// PERF: flora only ever consumes a ±SCAN_RADIUS border strip of each
	// neighbor's prepass, but resolving one used to build the neighbor's FULL
	// 32x32 prepass (~2.8ms of findTopSurfaceY work) — 8 of them per chunk in
	// the worst case (~22ms spike on frontier chunks whose neighbors aren't
	// cached yet). Strip prepasses compute only the consumed band. They are
	// keyed by relative offset (9 canonical shapes: W/E/N/S strips and 4
	// corners), stored separately from full prepasses, and never promoted into
	// columnCache — the neighbor's own generateTerrain still builds the full
	// entry exactly once when it generates.
	private static readonly floraStripCaches: Map<
		XZCacheKey,
		ColumnPrepassCacheEntry
	>[] = Array.from(
		{ length: 9 },
		() => new Map<XZCacheKey, ColumnPrepassCacheEntry>(),
	);
	private static readonly FLORA_STRIP_CACHE_PER_SHAPE_MAX = 64;

	// PERF: Cap the column-prepass cache to prevent unbounded memory growth
	// during long play sessions. FIFO eviction preserves the bulk-generation
	// locality that makes caching effective while bounding peak memory.
	// PERF (#7): entries are now ~9KB (one slab) instead of ~15KB. Keep 4096
	// until a hit-rate log confirms a smaller cap does not thrash large render
	// areas; the reduced entry size already saves ~25MB per worker.
	private static readonly COLUMN_CACHE_MAX = 4096;

	// Collision-safe XZ cache key packing. Fast path packs two signed 26-bit
	// integers into one exact JS number (max value 2^52-1 < MAX_SAFE_INTEGER);
	// coordinates beyond that range fall back to a unique string key.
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
		// FIFO eviction: delete oldest 25% of entries. Map iteration order
		// is insertion order, so this evicts the oldest entries first.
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

	// PERF (#1): Trilinear cave-noise grid, SHARED with UndergroundGenerator
	// (created by WorldGenerator). Both passes interpolate from the same
	// coarse grid, so surface and underground carving stay consistent, and
	// the grid is sampled once per chunk instead of twice.
	private readonly caveGrid: CaveNoiseGrid;
	// Lazy reset bookkeeping: the grid is only sampled for chunks that
	// actually run the slow surface path. Deep (topWorldY < -128) and
	// all-air chunks return before any computeCaveModifier call, so they
	// must not trigger the 3x729 resample — hence the reset happens on the
	// first computeCaveModifier call per chunk, not in generateTerrain.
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

		// Shared with the streaming controller's structure-height query — see
		// WorldFeatures.ts for why the list must not be duplicated.
		this.features = createWorldFeatures();

		this.maxStructureAboveSurface = Math.max(
			...this.features.map(
				(f) =>
					f.maxAboveSurface ?? SurfaceGenerator.MAX_STRUCTURE_ABOVE_SURFACE,
			),
		);

		// Lakes are basins of the TRUE surface (3D density sign flip), which
		// only this class can sample. The guard on the main thread uses a
		// conservative bound instead (see LakeGeneration).
		configureLakeGeneration(
			(x, z) => this.sampleTrueSurface(x, z),
			SurfaceGenerator.DENSITY_INFLUENCE_RANGE,
		);
	}

	/**
	 * Top solid Y of the generated surface at (x, z): the same value the
	 * column prepass stores in topSurfaceYMap. Used only by lake extraction.
	 */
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
		// No sign flip inside the influence band: the column is open through
		// the whole scan, so its floor is at most base - influence.
		return top === CAVE_NO_SURFACE_Y
			? base - SurfaceGenerator.DENSITY_INFLUENCE_RANGE
			: top;
	}

	private packXZKey(x: number, z: number): XZCacheKey {
		// Fast path: bijective packing of two signed 26-bit ints into one
		// exact number (max 2^52-1 < Number.MAX_SAFE_INTEGER).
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

		// Slow path: unique string key for extremely large coordinates.
		return `${x},${z}`;
	}

	private getColumnPrepassKey(chunkX: number, chunkZ: number): XZCacheKey {
		return this.packXZKey(chunkX, chunkZ);
	}

	/** Zero-alloc variant — writes into `out` instead of allocating. */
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

	/**
	 * Build or reuse the expensive horizontal column prepass for a given
	 * (chunkX, chunkZ) column.
	 */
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

		// Pre-fill the biome-corner cache for this chunk so the per-column
		// loop never hits a cache miss on fillCorner.
		prefetchChunkCorners(chunkWorldX, chunkWorldZ);

		// Batch-prepopulate the 2D height fields (river/erosion/pv/continentalness)
		// for the whole chunk + 1-block halo in a single FillNoise2D call each,
		// so PASS 1 below reads terrain heights from the grid instead of making
		// 4 scalar noise crossings per column (1024 crossings saved per chunk).
		// The biome-scaled height noise stays per-column scalar (its scale blends
		// per column inside computeFinalTerrainHeight), as do density/cliff 3D.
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
		// All 1024 columns share the chunk-cache slot, so resolve river noise
		// once at the chunk origin instead of once per column.
		const riverNoise = getCachedRiverNoise(chunkWorldX, chunkWorldZ);
		topSurfaceYMap.fill(NO_SURFACE_Y);

		let minSurfaceY = Number.POSITIVE_INFINITY;
		let maxSurfaceY = Number.NEGATIVE_INFINITY;

		const treeMod = SurfaceGenerator.treeNoise(
			chunkWorldX * 0.00001,
			chunkWorldZ * 0.00001,
		);
		const yFreqMap = 0.04 + treeMod * 0.02;

		// ------------------------------------------------------------------
		// PASS 1: build terrain/rivers/top-surface maps
		// ------------------------------------------------------------------
		for (let localX = 0; localX < CHUNK_SIZE; localX++) {
			const worldX = chunkWorldX + localX;

			for (let localZ = 0; localZ < CHUNK_SIZE; localZ++) {
				const worldZ = chunkWorldZ + localZ;
				const columnIndex = localX + localZ * CHUNK_SIZE;

				const terrainHeight = useNoiseGrid
					? getFinalTerrainHeightFromGrid(worldX, worldZ, _terrainNoiseGrid)
					: getFinalTerrainHeight(worldX, worldZ);

				// Cliff noise is a pure function of the column (sampled once at
				// surface level) — computed here and reused by findTopSurfaceY and
				// every chunkY layer's slow path below.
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

		// ------------------------------------------------------------------
		// PASS 2: compute beach map
		//
		// This uses already-built terrainHeightMap for in-chunk neighbors,
		// and only falls back to getFinalTerrainHeight on chunk borders.
		// ------------------------------------------------------------------
		for (let localX = 0; localX < CHUNK_SIZE; localX++) {
			const worldX = chunkWorldX + localX;

			for (let localZ = 0; localZ < CHUNK_SIZE; localZ++) {
				const worldZ = chunkWorldZ + localZ;
				const columnIndex = localX + localZ * CHUNK_SIZE;
				const topSurfaceY = topSurfaceYMap[columnIndex];

				// Beach check — only meaningful when the surface is near sea level.
				// Uses topSurfaceY (actual surface height from findTopSurfaceY),
				// not terrainHeight (base heightmap value), so columns whose
				// surface is eroded/raised to water height are correctly flagged.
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

	/**
	 * Flora-scoped neighbor prepass: returns the neighbor's FULL cached prepass
	 * when present, otherwise builds (and caches) only the border strip the
	 * flora scan can actually reach — a SCAN_RADIUS-wide band on the side
	 * facing the generating chunk (or a SCAN_RADIUS x SCAN_RADIUS corner for
	 * diagonals). Unconsumed fields (terrainHeightMap / cliffNoiseMap) are
	 * zero-length: generateFlora reads topSurfaceYMap and
	 * isBeachMap exclusively, and every other consumer goes through
	 * getOrBuildColumnPrepass, which always yields a full entry.
	 *
	 * Output values are bit-identical to what the full build produces for the
	 * same columns (same noise paths, same yFreqMap derived from the NEIGHBOR
	 * chunk origin, same beach halo fallbacks).
	 */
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

		// Canonical consumed region in neighbor-local coordinates.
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
			// Only the consumed strip (+ halo) needs sampling, not the full
			// 34x34 chunk grid. Keep the same world-coordinate arithmetic as
			// the full grid so every value is bit-identical.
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

		// Only the two maps generateFlora consumes are materialized at full
		// width; everything else stays zero-length.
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

		// PASS 1 (strip): terrain/rivers/top-surface maps.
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

		// PASS 2 (strip): beach map. Strips store no terrain-height map, so
		// all four halo lookups resolve through the noise grid (chunk +
		// 1-block halo coverage) or the scalar fallback.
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
				// Strips store no terrain-height map, so all four halo lookups
				// resolve through the noise grid (chunk + 1-block halo
				// coverage) or the scalar fallback.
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

	/**
	 * Grid-or-scalar terrain height used by the strip beach pass.
	 */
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

		// PERF (#1): Prepare the cave-noise grid context for this chunk. The grid
		// is sampled lazily on the first computeCaveModifier call (slow path only),
		// so fast-path chunks never pay the sampling cost.
		this.caveGridChunkX = chunkX;
		this.caveGridChunkY = chunkY;
		this.caveGridChunkZ = chunkZ;
		this.curChunkWorldX = chunkWorldX;
		this.curChunkWorldY = chunkWorldY;
		this.curChunkWorldZ = chunkWorldZ;
		this.caveGridReady = false;

		// PERF: caveDensity depends only on worldY, so a chunk has exactly
		// CHUNK_SIZE distinct values. evaluateCaveCarve can take it precomputed
		// (UndergroundGenerator already does); without this every surface voxel
		// recomputed a Math.max + clamp01 + division + lerp for a value that only
		// varies with localY.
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

		// PERF: isRiver() is currently a stubbed `return false`, so hoisting the
		// check lets the per-voxel river tests compile away entirely. Re-reading
		// it per voxel cost a property load + call + branch on every column.
		const riversEnabled = this.riverGenerator.isEnabled;

		const volcanicLiquidId =
			currentBiome.id === BIOME_ID.VOLCANIC_WASTELAND
				? BlockType.Lava
				: BlockType.Water;

		// Fast-path: if entire chunk is well below any possible surface, skip expensive prepass
		// Minimum surface Y: SEA_LEVEL + continentalnessSpline(-1.0) - INFLUENCE ≈ -90
		// Use -128 for a safe margin — only affects very deep chunks
		if (topWorldY < -128) {
			// Every worldY in this chunk is < 0, so every column previously
			// wrote block 29 with overwrite=true. One bulk fill is identical.
			fillChunk(29);
			// No sky reaches this chunk. The scratch mask is reused across
			// calls, so it must be cleared instead of leaking the previous
			// chunk's columns (light seeding reads it as "sky above").
			topSunlightMask.fill(0);
			return {
				topSunlightMask,
				topSurfaceYMap,
				minSurfaceY: NO_SURFACE_Y,
				maxSurfaceY: NO_SURFACE_Y,
			};
		}

		// Reuse expensive per-column data for all chunkY in the same (chunkX, chunkZ)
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
				// PERF: localX/localZ fixed for this column — hoist the index
				// term once instead of per-voxel inside the Y loops below.
				const columnBase = columnBaseLocal(localX, localZ);

				const terrainHeight = columnPrepass.terrainHeightMap[columnIndex];
				const riverNoise = columnPrepass.riverNoise;
				// Inland lakes sit above the ocean; the column's water surface is
				// whichever is higher. 0 in the map means "dry land".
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

				// ------------------------------------------------------------
				// FAST PATH 1A: Entire chunk band is above influence, and the whole
				// chunk is above sea level => guaranteed all air.
				// ------------------------------------------------------------
				if (chunkEntirelyAboveInfluence && chunkWorldY > waterLevel) {
					continue;
				}

				// ------------------------------------------------------------
				// FAST PATH 1B: Entire chunk band is above influence, and the whole
				// chunk lies inside [0, SEA_LEVEL] => guaranteed all liquid.
				// River-tunnel checks do not change the final result here because
				// below sea level tunnel cells also become water.
				// ------------------------------------------------------------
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

				// ------------------------------------------------------------
				// FAST PATH 1C: Entire chunk band is above influence, and the whole
				// chunk lies below 0 => guaranteed block 29 fill.
				// ------------------------------------------------------------
				if (chunkEntirelyAboveInfluence && topWorldY < 0) {
					for (let localY = 0; localY < CHUNK_SIZE; localY++) {
						placeColumnLocal(columnBase, localY, 29, false);
					}
					continue;
				}

				// ------------------------------------------------------------
				// FAST PATH 1D: Entire chunk band is above the density influence band
				// but spans mixed Y ranges. Keep the original water/bedrock logic.
				// ------------------------------------------------------------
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

				// ------------------------------------------------------------
				// FAST PATH 2A: Entire chunk band is below the density influence band,
				// and entirely above the river-carving band => guaranteed uniform solid.
				// No tunnels, no air gaps, no depth-reset logic needed.
				// ------------------------------------------------------------
				if (chunkEntirelyBelowInfluence && chunkWorldY >= SEA_LEVEL + 16) {
					for (let localY = 0; localY < CHUNK_SIZE; localY++) {
						placeColumnLocal(columnBase, localY, currentBiome.stoneBlock, true);
					}
					continue;
				}

				// ------------------------------------------------------------
				// FAST PATH 2B: Entire chunk band is below the density influence band
				// => terrain density is positive everywhere in this chunk band,
				// except river tunnels can still carve through it.
				//
				// We preserve your original depthAnchor / surface reset logic so
				// top/subsurface material assignment still behaves correctly.
				// ------------------------------------------------------------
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

				// SLOW PATH — cliffNoise sampled once per column in the prepass
				// (reused across every chunkY layer). y * 0.004 shifts by only
				// 0.256 across the entire 64-block influence range so this is
				// visually identical to per-voxel sampling.
				const cliffNoise = columnPrepass.cliffNoiseMap[columnIndex];

				// Batch the whole density column (CHUNK_SIZE voxels + the probe
				// one block above the chunk) in a single SurfaceDensity call. The
				// band matches this.getDensity exactly, including the |rel| >
				// influence early-out, and is reused for the probe + voxel reads.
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
				// Keep caves out of the lake's containing rim and bed.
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
						// Ocean water follows sea level down into caves (existing
						// behaviour); lake water only fills above the column's true
						// surface so a high lake can't pour into the caves beneath
						// it. The 2D height is NOT a safe floor: the real surface
						// can sit tens of blocks above it.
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

		// generateTerrain already built this entry.
		const centerPrepass = this.getOrBuildColumnPrepass(chunkX, chunkZ);

		// Flora scan radius is smaller than a chunk, so this scan can only touch
		// the current chunk plus its 8 direct neighbors. Pre-resolve those once.
		// Neighbors resolve to full prepasses when already cached; otherwise only
		// the consumed border strip is built instead of the whole 32x32 prepass.
		const prepasses = _floraPrepasses;
		// Biome and river noise are chunk-cache values: constant for every
		// column in an owner chunk. Resolve each of the 9 owners once instead
		// of re-reading the cache for ~1,900 columns.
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

		// PERF (#3): one batched fill for the entire scan window. The layout
		// matches the X-outer/Z-inner scan below; on the wasm backend the fill
		// values are bit-identical to scalar treeNoise. (The JS fallback stores
		// f32 values in the batch buffer, the same quantization the terrain
		// noise grid already uses.)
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

			// Since SCAN_RADIUS < chunkSize, ownership can be resolved with two
			// comparisons instead of Math.floor(worldX / chunkSize).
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

				// Beach flag comes from the owning chunk prepass.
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

						// Preserve original behavior: tree columns skip grass/findlinge.
						continue;
					}
				}

				// Grass and findlinge only spawn from columns inside this chunk,
				// while trees may be scanned outside the chunk to avoid border cuts.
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

				// PERF: inline the cheap first hash gate so generateFindlinge
				// is only called for the handful of columns that can spawn one.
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
			// Remaining budget after Y — shared across all (dx, dz) in this dy slice.
			const budgetAfterY = 1.0 - (wny2 + flatBase);

			for (let dx = -dxRange; dx <= dxRange; dx++) {
				const nx = dx * invW;
				const wnx = nx + wxArr[dx + dxRange] * warpW + tiltX * ny;
				const wnx2 = wnx * wnx;
				// Early-out: X+Y contribution alone fills or exceeds the ellipsoid —
				// skip the entire dz row without entering the inner loop.
				if (wnx2 >= budgetAfterY) continue;
				// Remaining budget for the Z axis on this (dy, dx) pair.
				const budgetAfterXY = budgetAfterY - wnx2;

				for (let dz = -dzRange; dz <= dzRange; dz++) {
					const nz = dz * invD;
					const wnz = nz + wzArr[dz + dzRange] * warpD + tiltZ * ny;
					// Single multiply + compare — no addition needed since
					// budgetAfterXY already accounts for the X and Y terms.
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

	// ---------------------------------------------------------------------------
	// computeCaveModifier
	//
	// Evaluates the cave carving influence at a surface-terrain voxel using the
	// same world-space noise functions as UndergroundGenerator and
	// WorldGenerator.processCombinedUndergroundPass.
	//
	// CROSS-CHUNK CONTINUITY: x/y/z are world coordinates — the noise functions
	// are purely positional, so caves generated here are automatically continuous
	// with those generated in the underground pass of adjacent chunks.  No
	// extra seaming is needed.
	//
	// V8 NOTES:
	//   - All params are hoisted to locals to avoid repeated property-chain
	//     lookups inside the hot surface-terrain loop that calls this method.
	//   - The early-out on caveBlend ≤ 0 is kept to skip the three noise calls
	//     entirely for the majority of above-ground voxels.
	// ---------------------------------------------------------------------------

	// Cached primitive constants — set once in the ctor to avoid re-reading
	// `this.params` on every call inside the per-voxel hot loop.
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

		// PERF (#1): Use the pre-sampled trilinear grid for voxels inside the
		// chunk (local Y in [0, 31]). The single per-column probe at topWorldY+1
		// (ly === chunkSize) falls outside the grid's valid range, so it keeps
		// sampling raw noise — negligible cost and behaviour-preserving.
		// PERF: get3() computes cell/fraction once for all three fields
		// instead of 3x getCellParams via separate getters.
		if (ly >= 0 && ly < chunkSize) {
			// PERF: 4x4x4 cell rejection — when the corner-extreme bound proves
			// the whole cell cannot carve, the per-voxel path is skipped.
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
				// PERF: precomputed per-localY by generateTerrain.
				_caveDensityByY[ly]!,
			);
			if (!cave.shouldCarve) return 0;

			return (
				cave.carveStrength * getSurfaceCarveBlend(cave.depthBelowSurface) * 40
			);
		}

		// Probe voxel above the chunk: raw noise through the shared grid's
		// underlying functions (identical values to the old per-generator
		// closures — the grid is built from the same three noise instances).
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
			baseHeight * 0.004, // sampled at surface level, reused for all Y
			z * 0.0035,
		);
	}

	/**
	 * Coarse-then-fine surface search. The scan loop now lives inside the noise
	 * backend (`SurfaceTop`), so each column costs one call instead of ~10
	 * scalar crossings; the early-out and the exact density formula (including
	 * the f64 operation order used by the old JS loop) are preserved.
	 */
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

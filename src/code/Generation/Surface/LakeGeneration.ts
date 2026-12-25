
import { BIOME_ID } from "../Biome/BiomeTypes";
import { GenerationParams } from "../NoiseAndParameters/GenerationParams";
import {
	getBiome,
	getFinalTerrainHeight,
	getTerrainSeedAsInt,
} from "./TerrainHeightMap";

export type HeightSampler = (x: number, z: number) => number;


const REGION_SIZE = 128;
const MARGIN = 64;
const PADDED = REGION_SIZE + MARGIN * 2;
const PADDED_AREA = PADDED * PADDED;

const SEEDS_PER_REGION = 6;
const SEED_CHANCE = 85;
const MAX_DEPTH = 8;
const MIN_DEPTH = 2;
const MIN_AREA = 16;
const MAX_AREA = 512;
const MAX_EXPLORED = 8192;
const MAX_LAKES_PER_REGION = 2;
const SEA_MARGIN = 3;
const LAKE_RADIUS = 40;
const SEAL_RADIUS = 2;
export const LAKE_SHORE_GUARD_DEPTH = 32;

export function isLakeShoreGuarded(lakeLevel: number, worldY: number): boolean {
	return (
		lakeLevel > 0 &&
		worldY >= lakeLevel - LAKE_SHORE_GUARD_DEPTH &&
		worldY <= lakeLevel + 1
	);
}

const REGION_CACHE_MAX = 48;

const SEA_LEVEL = GenerationParams.SEA_LEVEL;

const BOG_EXTRA_LAKES = 2;

function isBogBiome(biomeId: number): boolean {
	return biomeId === BIOME_ID.PEAT_BOG || biomeId === BIOME_ID.PERMAFROST_BOG;
}


let _trueSurface: HeightSampler | null = null;
let _influenceRange = 32;

export function configureLakeGeneration(
	sampler: HeightSampler | null,
	influenceRange: number,
): void {
	_trueSurface = sampler;
	_influenceRange = influenceRange;
	resetLakeCache();
}


const _reach = new Int32Array(PADDED_AREA);
const _reachStamp = new Uint32Array(PADDED_AREA);
const _heightScratch = new Int32Array(PADDED_AREA);
const _heightStamp = new Uint32Array(PADDED_AREA);
const _popped = new Int32Array(MAX_EXPLORED);
const _buckets: number[][] = [];
let _stamp = 0;

const NEIGHBOUR_DX = [-1, 1, 0, 0];
const NEIGHBOUR_DZ = [0, 0, -1, 1];


export type LakeBasin = {
	level: number;
	cells: Int32Array;
	cellCount: number;
};

export function extractLakeBasin(
	sample: HeightSampler,
	baseX: number,
	baseZ: number,
	seedX: number,
	seedZ: number,
	centerX: number,
	centerZ: number,
	maxDepth: number,
	maxArea: number,
	maxExplored: number,
	minDepth: number = MIN_DEPTH,
	seaMargin: number = SEA_MARGIN,
	minArea: number = MIN_AREA,
): LakeBasin | null {
	const h0 = sample(seedX, seedZ);
	const cap = h0 + maxDepth;

	const startLx = seedX - baseX;
	const startLz = seedZ - baseZ;
	if (startLx < 0 || startLz < 0 || startLx >= PADDED || startLz >= PADDED) {
		return null;
	}

	while (_buckets.length < maxDepth + 2) _buckets.push([]);
	const bucketCount = maxDepth + 2;

	_stamp = (_stamp + 1) >>> 0;
	if (_stamp === 0) {
		_reachStamp.fill(0);
		_heightStamp.fill(0);
		_stamp = 1;
	}
	const stamp = _stamp;

	const startIdx = startLx + startLz * PADDED;
	_heightScratch[startIdx] = h0;
	_heightStamp[startIdx] = stamp;
	_reach[startIdx] = h0;
	_reachStamp[startIdx] = stamp;
	_buckets[0].push(startIdx);

	let poppedCount = 0;
	let spill = Number.POSITIVE_INFINITY;
	let rejected = false;
	let escapeAboveCap = false;

	outer: for (let k = 0; k < bucketCount; k++) {
		const bucket = _buckets[k];
		for (let bi = 0; bi < bucket.length; bi++) {
			const idx = bucket[bi];
			if (_reachStamp[idx] !== stamp || _reach[idx] !== h0 + k) continue;

			if (poppedCount >= maxExplored) {
				rejected = true;
				break outer;
			}
			_popped[poppedCount++] = idx;

			if (k > maxDepth) {
				spill = h0 + k;
				break outer;
			}

			const lx = idx % PADDED;
			const lz = (idx / PADDED) | 0;

			if (Math.abs(lx + baseX - centerX) >= LAKE_RADIUS) {
				spill = h0 + k;
				break outer;
			}
			if (Math.abs(lz + baseZ - centerZ) >= LAKE_RADIUS) {
				spill = h0 + k;
				break outer;
			}
			if (lx === 0 || lz === 0 || lx === PADDED - 1 || lz === PADDED - 1) {
				spill = h0 + k;
				break outer;
			}

			for (let n = 0; n < 4; n++) {
				const nx = lx + NEIGHBOUR_DX[n];
				const nz = lz + NEIGHBOUR_DZ[n];
				const ni = nx + nz * PADDED;

				let nh: number;
				if (_heightStamp[ni] === stamp) {
					nh = _heightScratch[ni];
				} else {
					nh = sample(baseX + nx, baseZ + nz);
					_heightScratch[ni] = nh;
					_heightStamp[ni] = stamp;
				}

				const nr = nh > h0 + k ? nh : h0 + k;
				if (_reachStamp[ni] !== stamp || nr < _reach[ni]) {
					_reach[ni] = nr;
					_reachStamp[ni] = stamp;
					const bk = nr - h0;
					if (bk <= maxDepth + 1) {
						_buckets[bk].push(ni);
					} else {
						escapeAboveCap = true;
					}
				}
			}
		}
		bucket.length = 0;
	}

	for (let k = 0; k < bucketCount; k++) _buckets[k].length = 0;

	if (escapeAboveCap && spill > cap + 1) spill = cap + 1;

	if (rejected || spill === Number.POSITIVE_INFINITY) return null;

	let level = Math.min(spill - 1, cap);
	if (level - h0 < minDepth) return null;
	if (level <= SEA_LEVEL + seaMargin) return null;

	let count = 0;
	while (count < poppedCount && _reach[_popped[count]] <= level) count++;
	if (count < minArea) return null;
	if (count > maxArea) {
		level = _reach[_popped[maxArea - 1]];
		count = maxArea;
		while (count < poppedCount && _reach[_popped[count]] <= level) count++;
		if (level - h0 < minDepth) return null;
	}

	return { level, cells: _popped, cellCount: count };
}

export function descendToLocalMin(
	sample: HeightSampler,
	x: number,
	z: number,
	minX: number,
	maxX: number,
	minZ: number,
	maxZ: number,
	stopBelow = Number.NEGATIVE_INFINITY,
): { x: number; z: number; height: number } {
	let cx = x;
	let cz = z;
	let ch = sample(cx, cz);

	for (let steps = 0; steps < 8192 && ch > stopBelow; steps++) {
		let bestX = cx;
		let bestZ = cz;
		let bestH = ch;
		for (let dz = -1; dz <= 1; dz++) {
			for (let dx = -1; dx <= 1; dx++) {
				if (dx === 0 && dz === 0) continue;
				const nx = cx + dx;
				const nz = cz + dz;
				if (nx < minX || nx > maxX || nz < minZ || nz > maxZ) continue;
				const nh = sample(nx, nz);
				if (nh < bestH) {
					bestH = nh;
					bestX = nx;
					bestZ = nz;
				}
			}
		}
		if (bestH >= ch) break;
		cx = bestX;
		cz = bestZ;
		ch = bestH;
	}

	return { x: cx, z: cz, height: ch };
}


type LakeSeed = { x: number; z: number; h2d: number };

function seedHash(regionX: number, regionZ: number, k: number, seed: number) {
	let h =
		Math.imul(regionX, 0x27d4eb2d) ^
		Math.imul(regionZ, 0x165667b1) ^
		Math.imul(k + 1, 0x9e3779b1) ^
		seed;
	h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
	h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
	return (h ^ (h >>> 16)) >>> 0;
}

function regionKey(regionX: number, regionZ: number): number {
	return regionX * 4194304 + (regionZ + 2097152);
}

let _cachedSeed = -1;
const _seedPointCache = new Map<number, LakeSeed[]>();
const _regionCache = new Map<number, LakeRegion>();

function ensureLakeSeed(): void {
	const seed = getTerrainSeedAsInt();
	if (seed !== _cachedSeed) {
		_cachedSeed = seed;
		_seedPointCache.clear();
		_regionCache.clear();
	}
}

function evictIfFull<K, V>(map: Map<K, V>, limit: number): void {
	if (map.size < limit) return;
	const oldest = map.keys().next();
	if (!oldest.done) map.delete(oldest.value);
}

function getSeedPoints(regionX: number, regionZ: number): LakeSeed[] {
	ensureLakeSeed();
	const key = regionKey(regionX, regionZ);
	const cached = _seedPointCache.get(key);
	if (cached !== undefined) return cached;

	const coreMinX = regionX * REGION_SIZE;
	const coreMinZ = regionZ * REGION_SIZE;
	const seeds: LakeSeed[] = [];
	for (let k = 0; k < SEEDS_PER_REGION; k++) {
		const hash = seedHash(regionX, regionZ, k, _cachedSeed);
		if (hash % 100 >= SEED_CHANCE) continue;
		seeds.push({
			x: coreMinX + ((hash >>> 8) % REGION_SIZE),
			z: coreMinZ + ((hash >>> 16) % REGION_SIZE),
			h2d: Number.NaN,
		});
	}

	evictIfFull(_seedPointCache, REGION_CACHE_MAX * 4);
	_seedPointCache.set(key, seeds);
	return seeds;
}


type LakeRegion = {
	map: Uint8Array;
	levels: Int32Array;
	lakeCount: number;
	bounds: Int32Array;
};

function buildRegion(regionX: number, regionZ: number): LakeRegion {
	const empty: LakeRegion = {
		map: new Uint8Array(0),
		levels: new Int32Array(0),
		lakeCount: 0,
		bounds: new Int32Array(0),
	};
	const sample = _trueSurface;
	if (sample === null) return empty;

	const baseX = regionX * REGION_SIZE - MARGIN;
	const baseZ = regionZ * REGION_SIZE - MARGIN;

	const map = new Uint8Array(PADDED_AREA);
	const levels: number[] = [];
	const bounds: number[] = [];
	const candidates: { level: number; cells: Int32Array; bog: boolean }[] = [];

	for (const seed of getSeedPoints(regionX, regionZ)) {
		const minX = Math.max(baseX, seed.x - LAKE_RADIUS);
		const maxX = Math.min(baseX + PADDED - 1, seed.x + LAKE_RADIUS);
		const minZ = Math.max(baseZ, seed.z - LAKE_RADIUS);
		const maxZ = Math.min(baseZ + PADDED - 1, seed.z + LAKE_RADIUS);

		const bog = isBogBiome(getBiome(seed.x, seed.z).id);

		const min = descendToLocalMin(
			sample,
			seed.x,
			seed.z,
			minX,
			maxX,
			minZ,
			maxZ,
			bog ? SEA_LEVEL : SEA_LEVEL + SEA_MARGIN,
		);
		const minFloor = bog ? SEA_LEVEL : SEA_LEVEL + SEA_MARGIN + 1;
		if (min.height < minFloor) continue;

		const basin = extractLakeBasin(
			sample,
			baseX,
			baseZ,
			min.x,
			min.z,
			seed.x,
			seed.z,
			MAX_DEPTH,
			MAX_AREA,
			MAX_EXPLORED,
			bog ? 1 : MIN_DEPTH,
			bog ? 0 : SEA_MARGIN,
			bog ? 8 : MIN_AREA,
		);
		if (!basin) continue;
		candidates.push({
			level: basin.level,
			cells: basin.cells.slice(0, basin.cellCount),
			bog,
		});
	}

	candidates.sort((a, b) => b.level - a.level);

	let maxLakes = MAX_LAKES_PER_REGION;
	for (let i = 0; i < candidates.length; i++) {
		if (candidates[i].bog) {
			maxLakes = MAX_LAKES_PER_REGION + BOG_EXTRA_LAKES;
			break;
		}
	}

	for (const candidate of candidates) {
		if (levels.length >= maxLakes) break;
		let overlaps = false;
		for (let i = 0; i < candidate.cells.length; i++) {
			if (map[candidate.cells[i]] !== 0) {
				overlaps = true;
				break;
			}
		}
		if (overlaps) continue;

		const id = levels.length + 1;
		levels.push(candidate.level);
		let minX = Number.POSITIVE_INFINITY;
		let maxX = Number.NEGATIVE_INFINITY;
		let minZ = Number.POSITIVE_INFINITY;
		let maxZ = Number.NEGATIVE_INFINITY;
		for (let i = 0; i < candidate.cells.length; i++) {
			const idx = candidate.cells[i];
			map[idx] = id;
			const lx = baseX + (idx % PADDED);
			const lz = baseZ + ((idx / PADDED) | 0);
			if (lx < minX) minX = lx;
			if (lx > maxX) maxX = lx;
			if (lz < minZ) minZ = lz;
			if (lz > maxZ) maxZ = lz;
		}
		bounds.push(
			minX - SEAL_RADIUS,
			maxX + SEAL_RADIUS,
			minZ - SEAL_RADIUS,
			maxZ + SEAL_RADIUS,
		);
	}

	for (let lz = 0; lz < PADDED; lz++) {
		for (let lx = 0; lx < PADDED; lx++) {
			const idx = lx + lz * PADDED;
			const id = map[idx];
			if (id === 0 || id > 127) continue;
			const sealId = id + 128;
			const x0 = Math.max(0, lx - SEAL_RADIUS);
			const x1 = Math.min(PADDED - 1, lx + SEAL_RADIUS);
			const z0 = Math.max(0, lz - SEAL_RADIUS);
			const z1 = Math.min(PADDED - 1, lz + SEAL_RADIUS);
			for (let sz = z0; sz <= z1; sz++) {
				for (let sx = x0; sx <= x1; sx++) {
					const si = sx + sz * PADDED;
					if (map[si] === 0) map[si] = sealId;
				}
			}
		}
	}

	return {
		map: levels.length > 0 ? map : new Uint8Array(0),
		levels: Int32Array.from(levels),
		lakeCount: levels.length,
		bounds: Int32Array.from(bounds),
	};
}

function getRegion(regionX: number, regionZ: number): LakeRegion {
	ensureLakeSeed();
	const key = regionKey(regionX, regionZ);
	const cached = _regionCache.get(key);
	if (cached) return cached;

	const built = buildRegion(regionX, regionZ);
	evictIfFull(_regionCache, REGION_CACHE_MAX);
	_regionCache.set(key, built);
	return built;
}


export function getLakeWaterLevelAt(x: number, z: number): number {
	const regionX = Math.floor(x / REGION_SIZE);
	const regionZ = Math.floor(z / REGION_SIZE);

	let best = 0;
	for (let dz = -1; dz <= 1; dz++) {
		for (let dx = -1; dx <= 1; dx++) {
			const region = getRegion(regionX + dx, regionZ + dz);
			if (region.lakeCount === 0) continue;

			const lx = x - ((regionX + dx) * REGION_SIZE - MARGIN);
			const lz = z - ((regionZ + dz) * REGION_SIZE - MARGIN);
			if (lx < 0 || lz < 0 || lx >= PADDED || lz >= PADDED) continue;

			const id = region.map[lx + lz * PADDED];
			if (id === 0 || id > 127) continue;
			const level = region.levels[id - 1];
			if (level > best) best = level;
		}
	}
	return best;
}

export function getLakeShoreLevelAt(x: number, z: number): number {
	const regionX = Math.floor(x / REGION_SIZE);
	const regionZ = Math.floor(z / REGION_SIZE);

	let best = 0;
	for (let dz = -1; dz <= 1; dz++) {
		for (let dx = -1; dx <= 1; dx++) {
			const region = getRegion(regionX + dx, regionZ + dz);
			if (region.lakeCount === 0) continue;

			const lx = x - ((regionX + dx) * REGION_SIZE - MARGIN);
			const lz = z - ((regionZ + dz) * REGION_SIZE - MARGIN);
			if (lx < 0 || lz < 0 || lx >= PADDED || lz >= PADDED) continue;

			const id = region.map[lx + lz * PADDED];
			if (id === 0) continue;
			const level = region.levels[(id & 127) - 1];
			if (level > best) best = level;
		}
	}
	return best;
}

export function getLakeColumnTopY(x: number, z: number): number {
	const regionX = Math.floor(x / REGION_SIZE);
	const regionZ = Math.floor(z / REGION_SIZE);

	let best = -1;
	for (let dz = -1; dz <= 1; dz++) {
		for (let dx = -1; dx <= 1; dx++) {
			const seeds = getSeedPoints(regionX + dx, regionZ + dz);
			for (let i = 0; i < seeds.length; i++) {
				const seed = seeds[i];
				if (
					Math.abs(x - seed.x) > LAKE_RADIUS ||
					Math.abs(z - seed.z) > LAKE_RADIUS
				) {
					continue;
				}
				if (Number.isNaN(seed.h2d)) {
					seed.h2d = getFinalTerrainHeight(seed.x, seed.z);
				}
				const top = seed.h2d + _influenceRange + MAX_DEPTH;
				if (top > best) best = top;
			}
		}
	}
	return best;
}

export function fillLakeSealMask(
	chunkX: number,
	chunkZ: number,
	chunkY: number,
	chunkSize: number,
	out: Uint8Array,
): { hasSeal: boolean; minY: number; maxY: number } {
	const chunkMinX = chunkX * chunkSize;
	const chunkMaxX = chunkMinX + chunkSize - 1;
	const chunkMinZ = chunkZ * chunkSize;
	const chunkMaxZ = chunkMinZ + chunkSize - 1;
	const chunkMinY = chunkY * chunkSize;
	const chunkMaxY = chunkMinY + chunkSize - 1;

	const regionX0 = Math.floor(chunkMinX / REGION_SIZE) - 1;
	const regionX1 = Math.floor(chunkMaxX / REGION_SIZE) + 1;
	const regionZ0 = Math.floor(chunkMinZ / REGION_SIZE) - 1;
	const regionZ1 = Math.floor(chunkMaxZ / REGION_SIZE) + 1;

	let minY = Number.POSITIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;

	for (let rz = regionZ0; rz <= regionZ1; rz++) {
		for (let rx = regionX0; rx <= regionX1; rx++) {
			const region = getRegion(rx, rz);
			for (let i = 0; i < region.lakeCount; i++) {
				const b = i * 4;
				if (
					region.bounds[b] > chunkMaxX ||
					region.bounds[b + 1] < chunkMinX ||
					region.bounds[b + 2] > chunkMaxZ ||
					region.bounds[b + 3] < chunkMinZ
				) {
					continue;
				}
				const level = region.levels[i];
				if (level - LAKE_SHORE_GUARD_DEPTH < minY) {
					minY = level - LAKE_SHORE_GUARD_DEPTH;
				}
				if (level + 1 > maxY) maxY = level + 1;
			}
		}
	}

	if (minY > maxY) return { hasSeal: false, minY: 0, maxY: -1 };
	if (maxY < chunkMinY || minY > chunkMaxY) {
		return { hasSeal: false, minY: 0, maxY: -1 };
	}

	for (let lz = 0; lz < chunkSize; lz++) {
		for (let lx = 0; lx < chunkSize; lx++) {
			if (getLakeShoreLevelAt(chunkMinX + lx, chunkMinZ + lz) > 0) {
				out[lx + lz * chunkSize] = 1;
			}
		}
	}

	return { hasSeal: true, minY, maxY };
}

export function resetLakeCache(): void {
	_cachedSeed = -1;
	_seedPointCache.clear();
	_regionCache.clear();
}

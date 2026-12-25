import { getFinalTerrainHeight } from "../Surface/TerrainHeightMap";
import {
	buildMineshaftLayout,
	computeMineshaftSealBox,
	MINESHAFT_GRID_SPAN,
	MINESHAFT_SEAL_HALF_EXTENT,
	type MineshaftLayout,
	type MineshaftSealBox,
} from "./MineshaftLayout";
import { computeRegion, type RegionConfig } from "./RegionFeature";


export const MINESHAFT_REGION: RegionConfig = {
	regionSize: 6,
	magicA: 472348763,
	magicB: 891234567,
	spawnChance: 62,
	earlyReturn: true,
	offsetSeedX: 1,
	offsetSeedZ: 2,
};

export { MINESHAFT_SEAL_HALF_EXTENT };

const SEAL_SEARCH_RADIUS = 5;

export type ResolvedMineshaft = {
	shaftId: number;
	centerX: number;
	centerZ: number;
};

export function resolveMineshaftInRegion(
	chunkX: number,
	chunkZ: number,
	chunkSize: number,
	seed: number,
): ResolvedMineshaft | null {
	const region = computeRegion(
		chunkX,
		chunkZ,
		chunkSize,
		seed,
		MINESHAFT_REGION,
	);
	if (!region) return null;

	return {
		shaftId: region.regionHash,
		centerX: region.centerX,
		centerZ: region.centerZ,
	};
}

export function buildMineshaftLayoutAt(
	resolved: ResolvedMineshaft,
	seed: number,
): MineshaftLayout | null {
	return buildMineshaftLayout(
		resolved.shaftId,
		seed,
		resolved.centerX,
		resolved.centerZ,
		getFinalTerrainHeight,
	);
}

export function mineshaftSealOverlaps(
	seal: MineshaftSealBox,
	minX: number,
	minY: number,
	minZ: number,
	maxX: number,
	maxY: number,
	maxZ: number,
): boolean {
	return (
		seal.maxX >= minX &&
		seal.minX <= maxX &&
		seal.maxZ >= minZ &&
		seal.minZ <= maxZ &&
		seal.maxY >= minY &&
		seal.minY <= maxY
	);
}

export type MineshaftSealMask = {
	hasSeal: boolean;
	minY: number;
	maxY: number;
};

export function fillMineshaftSealMask(
	chunkX: number,
	chunkZ: number,
	chunkSize: number,
	seed: number,
	out: Uint8Array,
): MineshaftSealMask {
	const chunkMinX = chunkX * chunkSize;
	const chunkMaxX = chunkMinX + chunkSize - 1;
	const chunkMinZ = chunkZ * chunkSize;
	const chunkMaxZ = chunkMinZ + chunkSize - 1;

	const regionSize = MINESHAFT_REGION.regionSize;
	const minRegionX = Math.floor((chunkX - SEAL_SEARCH_RADIUS) / regionSize);
	const maxRegionX = Math.floor((chunkX + SEAL_SEARCH_RADIUS) / regionSize);
	const minRegionZ = Math.floor((chunkZ - SEAL_SEARCH_RADIUS) / regionSize);
	const maxRegionZ = Math.floor((chunkZ + SEAL_SEARCH_RADIUS) / regionSize);

	let minY = Number.POSITIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;

	for (let rx = minRegionX; rx <= maxRegionX; rx++) {
		for (let rz = minRegionZ; rz <= maxRegionZ; rz++) {
			const resolved = resolveMineshaftInRegion(
				rx * regionSize,
				rz * regionSize,
				chunkSize,
				seed,
			);
			if (!resolved) continue;

			if (
				Math.abs(resolved.centerX - (chunkMinX + chunkMaxX) / 2) >
					MINESHAFT_SEAL_HALF_EXTENT + chunkSize ||
				Math.abs(resolved.centerZ - (chunkMinZ + chunkMaxZ) / 2) >
					MINESHAFT_SEAL_HALF_EXTENT + chunkSize
			) {
				continue;
			}

			const seal = computeMineshaftSealBox(
				resolved.centerX,
				resolved.centerZ,
				getFinalTerrainHeight,
			);
			if (!seal) continue;

			if (
				seal.maxX < chunkMinX ||
				seal.minX > chunkMaxX ||
				seal.maxZ < chunkMinZ ||
				seal.minZ > chunkMaxZ
			) {
				continue;
			}

			const x0 = Math.max(seal.minX, chunkMinX);
			const x1 = Math.min(seal.maxX, chunkMaxX);
			const z0 = Math.max(seal.minZ, chunkMinZ);
			const z1 = Math.min(seal.maxZ, chunkMaxZ);

			for (let wz = z0; wz <= z1; wz++) {
				const localZ = wz - chunkMinZ;
				for (let wx = x0; wx <= x1; wx++) {
					out[wx - chunkMinX + localZ * chunkSize] = 1;
				}
			}

			if (seal.minY < minY) minY = seal.minY;
			if (seal.maxY > maxY) maxY = seal.maxY;
		}
	}

	if (minY > maxY) return { hasSeal: false, minY: 0, maxY: -1 };

	return { hasSeal: true, minY, maxY };
}

export { MINESHAFT_GRID_SPAN };

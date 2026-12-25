import { getFinalTerrainHeight } from "../Surface/TerrainHeightMap";
import {
	buildMayaTempleLayout,
	computeMayaSealBox,
	MAYA_TEMPLE_HALF_EXTENT,
	type MayaSealBox,
	type MayaTempleLayout,
} from "./MayaTempleLayout";
import { computeRegion, type RegionConfig } from "./RegionFeature";


export const MAYA_TEMPLE_REGION: RegionConfig = {
	regionSize: 8,
	magicA: 582394117,
	magicB: 296746381,
	spawnChance: 62,
	earlyReturn: false,
	offsetSeedX: 11,
	offsetSeedZ: 23,
};

const SEAL_SEARCH_RADIUS = 2;

export type ResolvedTemple = {
	templeId: number;
	centerX: number;
	centerZ: number;
};

export function resolveTempleInRegion(
	chunkX: number,
	chunkZ: number,
	chunkSize: number,
	seed: number,
): ResolvedTemple | null {
	const region = computeRegion(
		chunkX,
		chunkZ,
		chunkSize,
		seed,
		MAYA_TEMPLE_REGION,
	);
	if (!region) return null;

	return {
		templeId: region.regionHash,
		centerX: region.centerX,
		centerZ: region.centerZ,
	};
}

export function buildTempleLayout(
	resolved: ResolvedTemple,
	seed: number,
): MayaTempleLayout {
	return buildMayaTempleLayout(
		resolved.templeId,
		seed,
		resolved.centerX,
		resolved.centerZ,
		getFinalTerrainHeight,
	);
}

export function sealOverlaps(
	seal: MayaSealBox,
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

export { MAYA_TEMPLE_HALF_EXTENT };

export type SealColumnMask = {
	hasSeal: boolean;
	mask: Uint8Array;
	minY: number;
	maxY: number;
};

export function fillSealColumnMask(
	chunkX: number,
	chunkZ: number,
	chunkSize: number,
	seed: number,
	out: Uint8Array,
): SealColumnMask {
	out.fill(0, 0, chunkSize * chunkSize);

	const chunkMinX = chunkX * chunkSize;
	const chunkMaxX = chunkMinX + chunkSize - 1;
	const chunkMinZ = chunkZ * chunkSize;
	const chunkMaxZ = chunkMinZ + chunkSize - 1;

	let minY = Number.POSITIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;

	const regionSize = MAYA_TEMPLE_REGION.regionSize;
	const minRegionX = Math.floor((chunkX - SEAL_SEARCH_RADIUS) / regionSize);
	const maxRegionX = Math.floor((chunkX + SEAL_SEARCH_RADIUS) / regionSize);
	const minRegionZ = Math.floor((chunkZ - SEAL_SEARCH_RADIUS) / regionSize);
	const maxRegionZ = Math.floor((chunkZ + SEAL_SEARCH_RADIUS) / regionSize);

	for (let rx = minRegionX; rx <= maxRegionX; rx++) {
		for (let rz = minRegionZ; rz <= maxRegionZ; rz++) {
			const resolved = resolveTempleInRegion(
				rx * regionSize,
				rz * regionSize,
				chunkSize,
				seed,
			);
			if (!resolved) continue;

			const s = computeMayaSealBox(
				resolved.centerX,
				resolved.centerZ,
				getFinalTerrainHeight,
			);

			if (
				s.maxX < chunkMinX ||
				s.minX > chunkMaxX ||
				s.maxZ < chunkMinZ ||
				s.minZ > chunkMaxZ
			) {
				continue;
			}

			const x0 = Math.max(s.minX, chunkMinX);
			const x1 = Math.min(s.maxX, chunkMaxX);
			const z0 = Math.max(s.minZ, chunkMinZ);
			const z1 = Math.min(s.maxZ, chunkMaxZ);

			for (let wz = z0; wz <= z1; wz++) {
				const localZ = wz - chunkMinZ;
				out.fill(
					1,
					x0 - chunkMinX + localZ * chunkSize,
					x1 - chunkMinX + localZ * chunkSize + 1,
				);
			}

			if (s.minY < minY) minY = s.minY;
			if (s.maxY > maxY) maxY = s.maxY;
		}
	}

	if (minY > maxY) return sealMaskScratch(false, 0, -1, out);

	return sealMaskScratch(true, minY, maxY, out);
}

const _sealResult: SealColumnMask = {
	hasSeal: false,
	mask: new Uint8Array(0),
	minY: 0,
	maxY: -1,
};

function sealMaskScratch(
	hasSeal: boolean,
	minY: number,
	maxY: number,
	mask: Uint8Array,
): SealColumnMask {
	_sealResult.hasSeal = hasSeal;
	_sealResult.mask = mask;
	_sealResult.minY = minY;
	_sealResult.maxY = maxY;
	return _sealResult;
}

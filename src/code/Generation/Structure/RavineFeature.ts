import type { Biome } from "../Biome/BiomeTypes";
import { getPRNGBySeed } from "../NoiseAndParameters/Squirrel13";
import type { PlaceBlockFn } from "../Surface/SurfaceGenerator";
import type { IWorldFeature } from "./IWorldFeature";
import {
	aabbOverlaps,
	chunkWorldBounds,
	computeRegion,
	type RegionConfig,
} from "./RegionFeature";

export const RAVINE_REGION: RegionConfig = {
	regionSize: 8,
	magicA: 571384937,
	magicB: 314159267,
	spawnChance: 12,
	earlyReturn: true,
};

export class RavineFeature implements IWorldFeature {
	public readonly verticalBounds = {
		minWorldY: -300,
		maxWorldY: 400,
	};

	public generate(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		_biome: Biome,
		placeBlock: PlaceBlockFn,
		seed: number,
		chunkSize: number,
		generatingChunkX: number,
		generatingChunkZ: number,
	) {
		const regionSize = RAVINE_REGION.regionSize;
		const minRegionX = Math.floor((chunkX - 2) / regionSize);
		const maxRegionX = Math.floor((chunkX + 2) / regionSize);
		const minRegionZ = Math.floor((chunkZ - 2) / regionSize);
		const maxRegionZ = Math.floor((chunkZ + 2) / regionSize);

		const bounds = chunkWorldBounds(
			generatingChunkX,
			generatingChunkZ,
			chunkSize,
		);

		const chunkMinY = chunkY * chunkSize;
		const chunkMaxY = chunkMinY + chunkSize - 1;

		for (let rx = minRegionX; rx <= maxRegionX; rx++) {
			for (let rz = minRegionZ; rz <= maxRegionZ; rz++) {
				const region = computeRegion(
					rx * regionSize,
					rz * regionSize,
					chunkSize,
					seed,
					RAVINE_REGION,
				);
				if (!region) continue;

				this.generateInRegion(
					region.regionHash,
					region.centerX,
					region.centerZ,
					bounds.minX,
					bounds.maxX,
					bounds.minZ,
					bounds.maxZ,
					chunkMinY,
					chunkMaxY,
					placeBlock,
					seed,
				);
			}
		}
	}

	private generateInRegion(
		regionHash: number,
		ravineCenterX: number,
		ravineCenterZ: number,
		boundsMinX: number,
		boundsMaxX: number,
		boundsMinZ: number,
		boundsMaxZ: number,
		chunkMinY: number,
		chunkMaxY: number,
		placeBlock: PlaceBlockFn,
		seed: number,
	) {
		const angle = (Math.abs(getPRNGBySeed(regionHash + 2, seed)) % 628) / 100;
		const length = 40 + (Math.abs(getPRNGBySeed(regionHash + 3, seed)) % 60);
		const width = 3 + (Math.abs(getPRNGBySeed(regionHash + 4, seed)) % 4);
		const depth = 30 + (Math.abs(getPRNGBySeed(regionHash + 5, seed)) % 50);

		const dxDir = Math.cos(angle);
		const dzDir = Math.sin(angle);

		const halfLen = length / 2;
		const margin = Math.max(width, depth) + 10;
		const minX = Math.floor(
			ravineCenterX - halfLen * Math.abs(dxDir) - width - margin,
		);
		const maxX = Math.floor(
			ravineCenterX + halfLen * Math.abs(dxDir) + width + margin,
		);
		const minZ = Math.floor(
			ravineCenterZ - halfLen * Math.abs(dzDir) - width - margin,
		);
		const maxZ = Math.floor(
			ravineCenterZ + halfLen * Math.abs(dzDir) + width + margin,
		);

		if (
			!aabbOverlaps(
				minX,
				maxX,
				minZ,
				maxZ,
				boundsMinX,
				boundsMaxX,
				boundsMinZ,
				boundsMaxZ,
			)
		)
			return;

		for (let x = boundsMinX; x < boundsMaxX; x++) {
			for (let z = boundsMinZ; z < boundsMaxZ; z++) {
				const dx = x - ravineCenterX;
				const dz = z - ravineCenterZ;
				const projection = dx * dxDir + dz * dzDir;
				const perpendicular = Math.abs(-dx * dzDir + dz * dxDir);

				if (projection < -halfLen || projection > halfLen) continue;

				const projFrac = Math.abs(projection) / length;
				const localWidth = width * (1 - projFrac);
				if (perpendicular > localWidth) continue;

				const wallJitter =
					(getPRNGBySeed(
						Math.floor(x * 0.5) * 7919 + Math.floor(z * 0.5) * 6271,
						seed,
					) %
						100) /
					1000;

				const ravineDepth = depth * (1 - projFrac) + wallJitter;
				const floorY = (ravineCenterZ - ravineDepth * 0.3) | 0;

				let yLo = Math.max(floorY, -1600, chunkMinY);
				const yHi = Math.min(floorY + ravineDepth, chunkMaxY);
				if (yLo > yHi) continue;

				const seaSplit = yHi < 42 ? yHi + 1 : 42;

				for (; yLo < seaSplit; yLo++) {
					const distFromFloor = yLo - floorY;
					if (distFromFloor > ravineDepth) break;
					if (
						perpendicular >
						localWidth * (1 - distFromFloor / ravineDepth) + 0.5
					)
						break;
					placeBlock(x, yLo, z, 30, true);
				}
				for (; yLo <= yHi; yLo++) {
					const distFromFloor = yLo - floorY;
					if (distFromFloor > ravineDepth) break;
					if (
						perpendicular >
						localWidth * (1 - distFromFloor / ravineDepth) + 0.5
					)
						break;
					placeBlock(x, yLo, z, 0, true);
				}
			}
		}
	}
}

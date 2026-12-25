import { BlockType } from "../../World/Texture/BlockType";
import { BIOME_ID, type Biome } from "../Biome/BiomeTypes";
import { GenerationParams } from "../NoiseAndParameters/GenerationParams";
import { getPRNGBySeed } from "../NoiseAndParameters/Squirrel13";
import { SUBSURFACE_LAYER_DEPTH } from "../Surface/SurfaceBlockResolver";
import type { PlaceBlockFn } from "../Surface/SurfaceGenerator";
import { getBiome } from "../Surface/TerrainHeightMap";
import type { ColumnPrepassResolver, IWorldFeature } from "./IWorldFeature";
import {
	aabbOverlaps,
	chunkWorldBounds,
	computeRegion,
	type RegionConfig,
} from "./RegionFeature";
import { StructureBuilder } from "./StructureBuilder";

const POND_UNSUITABLE = new Set<number>([
	BIOME_ID.OCEAN,
	BIOME_ID.RIVER,
	BIOME_ID.SANDY_SHORE,
	BIOME_ID.ROCKY_SHORE,
	BIOME_ID.FROZEN_OCEAN,
	BIOME_ID.CORAL_REEF,
	BIOME_ID.KELP_FOREST,
	BIOME_ID.TIDAL_FLATS,
	BIOME_ID.ARCHIPELAGO,
	BIOME_ID.DEEP_OCEAN_TRENCH,
	BIOME_ID.BIOLUMINESCENT_BAY,
	BIOME_ID.DESERT,
	BIOME_ID.DUNE_SEA,
	BIOME_ID.SALT_FLATS,
	BIOME_ID.OASIS,
	BIOME_ID.CRACKED_EARTH,
	BIOME_ID.DUST_BOWL,
	BIOME_ID.SCORCHED_SAVANNAH,
	BIOME_ID.PETRIFIED_FOREST,
	BIOME_ID.VOLCANIC_WASTELAND,
	BIOME_ID.BASALT_DELTAS,
	BIOME_ID.VOLCANIC_CALDERA,
	BIOME_ID.GEOTHERMAL_FIELD,
	BIOME_ID.OBSIDIAN_FLATS,
	BIOME_ID.ASHEN_WASTELAND,
	BIOME_ID.GLACIER,
	BIOME_ID.ICE_SPIKES,
]);

export const POND_REGION: RegionConfig = {
	regionSize: 9,
	magicA: 778899331,
	magicB: 445566227,
	spawnChance: 22,
	earlyReturn: false,
};

export class PondFeature implements IWorldFeature {
	public readonly verticalBounds = { minWorldY: -40, maxWorldY: 400 };
	public readonly maxAboveSurface = 2;

	public generate(
		chunkX: number,
		_chunkY: number,
		chunkZ: number,
		_biome: Biome,
		placeBlock: PlaceBlockFn,
		seed: number,
		chunkSize: number,
		generatingChunkX: number,
		generatingChunkZ: number,
		columnPrepassResolver?: ColumnPrepassResolver,
	) {
		const region = computeRegion(chunkX, chunkZ, chunkSize, seed, POND_REGION);
		if (!region) return;

		const { centerX: cx, centerZ: cz, regionHash } = region;

		const centerBiome = getBiome(cx, cz);
		if (POND_UNSUITABLE.has(centerBiome.id)) return;

		const radius = 5 + (Math.abs(getPRNGBySeed(regionHash, seed)) % 5);
		const maxDepth = 3 + (Math.abs(getPRNGBySeed(regionHash + 1, seed)) % 3);
		const stretch =
			0.85 + (Math.abs(getPRNGBySeed(regionHash + 2, seed)) % 13) / 10;
		const rx = Math.max(3, radius);
		const rz = Math.max(3, radius * stretch);

		const MAX_RADIUS = Math.max(rx, rz) + 3;
		const bounds = chunkWorldBounds(
			generatingChunkX,
			generatingChunkZ,
			chunkSize,
		);
		if (
			!aabbOverlaps(
				cx - MAX_RADIUS,
				cx + MAX_RADIUS,
				cz - MAX_RADIUS,
				cz + MAX_RADIUS,
				bounds.minX,
				bounds.maxX,
				bounds.minZ,
				bounds.maxZ,
			)
		)
			return;

		const b = new StructureBuilder(placeBlock, columnPrepassResolver, seed);

		const sea = GenerationParams.SEA_LEVEL;
		const centerGround = b.ground(cx, cz);
		if (centerGround <= sea - 8) return;

		const rims = 8;
		let minRim = Infinity;
		for (let k = 0; k < rims; k++) {
			const a = (k / rims) * Math.PI * 2;
			const h = b.ground(
				Math.round(cx + Math.cos(a) * (rx - 0.5)),
				Math.round(cz + Math.sin(a) * (rz - 0.5)),
			);
			if (h < minRim) minRim = h;
		}
		const waterTop = minRim - 1;
		if (waterTop <= sea - 8) return;

		this.generatePond(
			cx,
			cz,
			waterTop,
			rx,
			rz,
			maxDepth,
			centerBiome.topBlock,
			centerBiome.undergroundBlock,
			centerBiome.stoneBlock,
			centerBiome.beachBlock,
			(x, z) => b.ground(x, z),
			placeBlock,
		);
	}

	private generatePond(
		centerX: number,
		centerZ: number,
		waterTop: number,
		radiusX: number,
		radiusZ: number,
		maxDepth: number,
		topBlockId: number,
		undergroundBlockId: number,
		stoneBlockId: number,
		beachBlockId: number,
		groundAt: (x: number, z: number) => number,
		placeBlock: PlaceBlockFn,
	) {
		const floorY = waterTop - maxDepth;
		if (waterTop <= floorY) return;

		const ext = Math.max(radiusX, radiusZ);
		const nCore = 1 - 2.5 / ext;
		const nRim = 1 + 1.2 / ext;
		const loop = Math.ceil(ext) + 2;

		for (let dx = -loop; dx <= loop; dx++) {
			for (let dz = -loop; dz <= loop; dz++) {
				const nx = dx / radiusX;
				const nz = dz / radiusZ;
				const n = Math.sqrt(nx * nx + nz * nz);
				const wx = centerX + dx;
				const wz = centerZ + dz;

				if (n <= 1) {
					const t = Math.min(1, Math.max(0, (n - nCore) / (1 - nCore)));
					const solidTop = floorY + Math.round(maxDepth * t);

					const base = solidTop - (SUBSURFACE_LAYER_DEPTH + 2);
					for (let y = base; y <= solidTop; y++) {
						const depthBelow = solidTop - y;
						const id =
							depthBelow === 0
								? beachBlockId
								: depthBelow <= SUBSURFACE_LAYER_DEPTH
									? undergroundBlockId
									: stoneBlockId;
						placeBlock(wx, y, wz, id, true);
					}
					for (let y = solidTop + 1; y <= waterTop; y++) {
						placeBlock(wx, y, wz, BlockType.Water, true);
					}
					const g = groundAt(wx, wz);
					for (let y = waterTop + 1; y <= g; y++) {
						placeBlock(wx, y, wz, 0, true);
					}
					continue;
				}

				if (n > nRim) continue;

				const g = groundAt(wx, wz);
				const rimTop = waterTop;

				if (g <= rimTop) {
					const base = rimTop - (SUBSURFACE_LAYER_DEPTH + 2);
					for (let y = base; y <= rimTop; y++) {
						const depthBelow = rimTop - y;
						const id =
							depthBelow === 0
								? beachBlockId
								: depthBelow <= SUBSURFACE_LAYER_DEPTH
									? undergroundBlockId
									: stoneBlockId;
						placeBlock(wx, y, wz, id, true);
					}
				} else {
					placeBlock(wx, rimTop - 3, wz, undergroundBlockId, false);
					placeBlock(wx, rimTop - 2, wz, undergroundBlockId, false);
					placeBlock(wx, rimTop - 1, wz, undergroundBlockId, false);
					placeBlock(wx, rimTop, wz, undergroundBlockId, true);
					placeBlock(wx, rimTop + 1, wz, beachBlockId, true);
				}
			}
		}
	}
}

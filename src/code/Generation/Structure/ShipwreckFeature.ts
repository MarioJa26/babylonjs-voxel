import { BlockType } from "../../World/Texture/BlockType";
import { BIOME_ID, type Biome } from "../Biome/BiomeTypes";
import { getPRNGBySeed } from "../NoiseAndParameters/Squirrel13";
import type { PlaceBlockFn } from "../Surface/SurfaceGenerator";
import type { ColumnPrepassResolver, IWorldFeature } from "./IWorldFeature";
import {
	aabbOverlaps,
	chunkWorldBounds,
	computeRegion,
	type RegionConfig,
} from "./RegionFeature";
import { StructureBuilder } from "./StructureBuilder";

const COASTAL_BIOMES = new Set([
	BIOME_ID.OCEAN,
	BIOME_ID.SANDY_SHORE,
	BIOME_ID.ROCKY_SHORE,
	BIOME_ID.CORAL_REEF,
	BIOME_ID.KELP_FOREST,
	BIOME_ID.ARCHIPELAGO,
	BIOME_ID.TIDAL_FLATS,
]);

/**
 * Region grid for this feature's placement, hoisted so /locate can resolve
 * it without duplicating these constants. A structure exists in region
 * `floor(chunk / regionSize)` when the hash passes the spawn chance.
 */
export const SHIPWRECK_REGION: RegionConfig = {
	regionSize: 16,
	magicA: 343434434,
	magicB: 565656845,
	spawnChance: 90,
	earlyReturn: false,
};

export class ShipwreckFeature implements IWorldFeature {
	public readonly verticalBounds = { minWorldY: -20, maxWorldY: 200 };
	public readonly maxAboveSurface = 10;

	public generate(
		chunkX: number,
		_chunkY: number,
		chunkZ: number,
		biome: Biome,
		placeBlock: PlaceBlockFn,
		seed: number,
		chunkSize: number,
		generatingChunkX: number,
		generatingChunkZ: number,
		columnPrepassResolver?: ColumnPrepassResolver,
	) {
		if (!COASTAL_BIOMES.has(biome.id)) return;

		const region = computeRegion(
			chunkX,
			chunkZ,
			chunkSize,
			seed,
			SHIPWRECK_REGION,
		);
		if (!region) return;

		const { centerX: cx, centerZ: cz } = region;
		const hx = 4;
		const hz = 2;
		const bounds = chunkWorldBounds(
			generatingChunkX,
			generatingChunkZ,
			chunkSize,
		);
		if (
			!aabbOverlaps(
				cx - hx,
				cx + hx,
				cz - hz,
				cz + hz,
				bounds.minX,
				bounds.maxX,
				bounds.minZ,
				bounds.maxZ,
			)
		)
			return;

		const b = new StructureBuilder(placeBlock, columnPrepassResolver, seed);
		const baseY = b.footprintGround(cx, cz, hx, hz).min;
		const rot = Math.abs(getPRNGBySeed(region.regionHash, seed)) % 4;

		// hull sides (skip the very bow/stern for a tapered look)
		for (let dx = -hx + 1; dx <= hx - 1; dx++) {
			for (let dy = 0; dy <= 2; dy++) {
				b.set(cx + dx, baseY + dy, cz - hz, BlockType.WoodPlankWall);
				b.set(cx + dx, baseY + dy, cz + hz, BlockType.WoodPlankWall);
			}
		}
		// deck
		b.box(
			cx - hx + 1,
			baseY + 3,
			cz - hz,
			cx + hx - 1,
			baseY + 3,
			cz + hz,
			BlockType.WoodPlanks,
		);
		// broken hull bottom
		b.box(
			cx - hx + 1,
			baseY - 1,
			cz - hz + 1,
			cx + hx - 1,
			baseY - 1,
			cz + hz - 1,
			BlockType.WoodPlankWall,
		);

		// mast + crossbeam
		const mastX = cx + (rot % 2 === 0 ? 0 : hx - 2);
		b.column(mastX, baseY + 4, cz, 6, BlockType.RoughWood);
		b.box(
			mastX - 3,
			baseY + 8,
			cz,
			mastX + 3,
			baseY + 8,
			cz,
			BlockType.RoughWood,
		);

		// a couple of broken ribs poking out
		for (const off of [-2, 2]) {
			b.set(cx + off, baseY + 4, cz - hz, BlockType.RoughWood);
			b.set(cx + off, baseY + 4, cz + hz, BlockType.RoughWood);
		}
	}
}

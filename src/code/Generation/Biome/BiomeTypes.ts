import type { PlaceBlockFn } from "../Surface/SurfaceGenerator";

export type TreeDefinition = {
	woodId: number;
	leavesId: number;
	baseHeight: number;
	heightVariance: number;

	generate(
		worldX: number,
		worldY: number,
		worldZ: number,
		placeBlock: PlaceBlockFn,
		seedAsInt: number,
	): void;
};

export type RawTreeGenerator = (
	worldX: number,
	worldY: number,
	worldZ: number,
	placeBlock: PlaceBlockFn,
	seedAsInt: number,
	woodId: number,
	leavesId: number,
	baseHeight: number,
	heightVariance: number,
) => void;

export function createTreeDefinition(
	woodId: number,
	leavesId: number,
	baseHeight: number,
	heightVariance: number,
	generator: RawTreeGenerator,
): TreeDefinition {
	return {
		woodId,
		leavesId,
		baseHeight,
		heightVariance,
		generate(worldX, worldY, worldZ, placeBlock, seedAsInt): void {
			generator(
				worldX,
				worldY,
				worldZ,
				placeBlock,
				seedAsInt,
				woodId,
				leavesId,
				baseHeight,
				heightVariance,
			);
		},
	};
}

export interface Biome {
	id: BIOME_ID;
	name: string;
	topBlock: number;
	undergroundBlock: number;
	stoneBlock: number;
	canSpawnTrees: boolean;
	treeDensity: number;
	grassDensity: number;
	beachBlock: number;
	seafloorBlock: number;
	terrainHeightBase?: number;
	terrainHeightAmplitude?: number;
	terrainScale?: number;
	octaves?: number;
	persistence?: number;
	lacunarity?: number;
	heightExponent?: number;
	pvNoiseScale?: number;
	erosionNoiseScale?: number;
	continentalNoiseScale?: number;
	findlingChance?: number;
	findlingBlockId?: number;
	heightAboveSeaBase?: number;
	getTreeForBlock(blockId?: number, noiseValue?: number): TreeDefinition | null;
}
export const enum BIOME_ID {
	FOREST,
	TUNDRA,
	TUNDRA_MOUNTAINS,
	DESERT,
	JUNGLE,
	PLAINS,
	SWAMP,
	GROVE,
	SANDY_SHORE,
	ROCKY_SHORE,
	OCEAN,
	RIVER,
	GRASS_LAND,
	VOLCANIC_WASTELAND,
	BASALT_DELTAS,
	SAVANNAH,

	FROZEN_OCEAN,
	ICE_SPIKES,
	SNOWY_PLAINS,
	PERMAFROST_BOG,
	GLACIER,

	TEMPERATE_RAINFOREST,
	MAPLE_FOREST,
	BIRCH_FOREST,
	MEADOW,
	HEDGEROW,
	PEAT_BOG,
	WETLANDS,

	BADLANDS,
	RED_ROCK_CANYON,
	OASIS,
	SALT_FLATS,
	DUNE_SEA,
	SCORCHED_SAVANNAH,

	MANGROVE,
	BAMBOO_FOREST,
	TROPICAL_ISLAND,
	CLOUD_FOREST,

	MUSHROOM_FIELDS,
	CRYSTAL_CAVES,
	OBSIDIAN_FLATS,
	GEOTHERMAL_FIELD,

	CORAL_REEF,
	KELP_FOREST,
	TIDAL_FLATS,
	ARCHIPELAGO,

	ANCIENT_RUINS_BIOME,
	PETRIFIED_FOREST,

	ALPINE_MEADOW,
	ROCKY_HIGHLANDS,
	MESA_PLATEAU,
	CLOUD_PEAKS,
	VOLCANIC_CALDERA,

	FROZEN_TUNDRA_PLAINS,
	AURORA_TUNDRA,

	CHERRY_BLOSSOM_FOREST,
	AUTUMN_FOREST,
	PINE_FOREST,
	FERN_GULLY,

	CRACKED_EARTH,
	DUST_BOWL,

	DEEP_OCEAN_TRENCH,
	BIOLUMINESCENT_BAY,

	ASHEN_WASTELAND,
}

import { GenerationParams } from "../../../NoiseAndParameters/GenerationParams";
import { BIOME_ID, type Biome, type TreeDefinition } from "../../BiomeTypes";
import { OAK_TREE } from "../TemperateBiomes/TemperateTrees";
import { PALM_TREE } from "../TropicalBiomes/TropicalTrees";


export const OCEAN: Biome = {
	id: BIOME_ID.OCEAN,
	name: "Ocean",
	topBlock: 15,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.1,
	grassDensity: 0.33,
	beachBlock: 3,
	seafloorBlock: 46,

	terrainScale: GenerationParams.TERRAIN_SCALE,
	persistence: 0.2,
	heightExponent: 0.04,
	terrainHeightBase: 0,
	terrainHeightAmplitude: 0.1,

	findlingChance: 0.0008,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return OAK_TREE;
		return null;
	},
};

export const RIVER: Biome = {
	id: BIOME_ID.RIVER,
	name: "River",
	topBlock: 8,
	undergroundBlock: 8,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.5,
	beachBlock: 8,
	seafloorBlock: 8,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.7,
	persistence: 0.16,
	heightExponent: 1.0,
	terrainHeightBase: GenerationParams.SEA_LEVEL - 6,
	terrainHeightAmplitude: 4,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const SANDY_SHORE: Biome = {
	id: BIOME_ID.SANDY_SHORE,
	name: "Sandy_Shore",
	topBlock: 3,
	undergroundBlock: 3,
	stoneBlock: 59,
	canSpawnTrees: true,
	treeDensity: 0.12,
	grassDensity: 0.05,
	beachBlock: 3,
	seafloorBlock: 3,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.7,
	persistence: 0.16,
	heightExponent: 1.2,
	terrainHeightBase: GenerationParams.SEA_LEVEL - 22,
	terrainHeightAmplitude: 1,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return PALM_TREE;
		return null;
	},
};

export const ROCKY_SHORE: Biome = {
	id: BIOME_ID.ROCKY_SHORE,
	name: "Rocky_Shore",
	topBlock: 8,
	undergroundBlock: 8,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.0,
	grassDensity: 0.05,
	beachBlock: 8,
	seafloorBlock: 8,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.55,
	persistence: 0.22,
	heightExponent: 1.5,
	terrainHeightBase: GenerationParams.SEA_LEVEL - 25,
	terrainHeightAmplitude: 2,

	findlingChance: 0.0006,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const CORAL_REEF: Biome = {
	id: BIOME_ID.CORAL_REEF,
	name: "Coral_Reef",
	topBlock: 3,
	undergroundBlock: 3,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.3,
	beachBlock: 3,
	seafloorBlock: 84,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.8,
	persistence: 0.21,
	heightExponent: 0.06,
	terrainHeightBase: 0,
	terrainHeightAmplitude: 0.4,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const KELP_FOREST: Biome = {
	id: BIOME_ID.KELP_FOREST,
	name: "Kelp_Forest",
	topBlock: 71,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.7,
	beachBlock: 8,
	seafloorBlock: 8,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.85,
	persistence: 0.18,
	heightExponent: 0.05,
	terrainHeightBase: 0,
	terrainHeightAmplitude: 0.3,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const TIDAL_FLATS: Biome = {
	id: BIOME_ID.TIDAL_FLATS,
	name: "Tidal_Flats",
	topBlock: 8,
	undergroundBlock: 8,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.15,
	beachBlock: 8,
	seafloorBlock: 8,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.9,
	persistence: 0.13,
	heightExponent: 1.02,
	terrainHeightBase: GenerationParams.SEA_LEVEL,
	terrainHeightAmplitude: 3,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const ARCHIPELAGO: Biome = {
	id: BIOME_ID.ARCHIPELAGO,
	name: "Archipelago",
	topBlock: 15,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.1,
	grassDensity: 0.35,
	beachBlock: 2,
	seafloorBlock: 2,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.6,
	persistence: 0.28,
	heightExponent: 1.6,
	terrainHeightBase: GenerationParams.SEA_LEVEL - 10,
	terrainHeightAmplitude: 45,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return OAK_TREE;
		return null;
	},
};

export const DEEP_OCEAN_TRENCH: Biome = {
	id: BIOME_ID.DEEP_OCEAN_TRENCH,
	name: "Deep_Ocean_Trench",
	topBlock: 8,
	undergroundBlock: 1,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.1,
	beachBlock: 8,
	seafloorBlock: 8,

	terrainScale: GenerationParams.TERRAIN_SCALE,
	persistence: 0.3,
	heightExponent: 0.03,
	terrainHeightBase: 0,
	terrainHeightAmplitude: 0.2,
	pvNoiseScale: 0.05,
	erosionNoiseScale: 0.1,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const BIOLUMINESCENT_BAY: Biome = {
	id: BIOME_ID.BIOLUMINESCENT_BAY,
	name: "Bioluminescent_Bay",
	topBlock: 30,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.5,
	beachBlock: 3,
	seafloorBlock: 46,

	terrainScale: GenerationParams.TERRAIN_SCALE,
	persistence: 0.15,
	heightExponent: 0.05,
	terrainHeightBase: 0,
	terrainHeightAmplitude: 0.3,
	pvNoiseScale: 0.1,
	erosionNoiseScale: 0.15,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

import { BlockType } from "@/code/World/Texture/BlockType";
import { GenerationParams } from "../../../NoiseAndParameters/GenerationParams";
import { BIOME_ID, type Biome, type TreeDefinition } from "../../BiomeTypes";
import { PALM_TREE } from "../TropicalBiomes/TropicalTrees";
import { BAOBAB_TREE, CACTUS, DEAD_TREE } from "./HotTrees";


export const DESERT: Biome = {
	id: BIOME_ID.DESERT,
	name: "Desert",
	topBlock: 3,
	undergroundBlock: 3,
	stoneBlock: 59,
	canSpawnTrees: true,
	treeDensity: 0.075,
	grassDensity: 0.1,
	beachBlock: 3,
	seafloorBlock: 3,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.75,
	persistence: 0.22,
	heightExponent: 1.35,
	terrainHeightBase: 43,
	terrainHeightAmplitude: 55,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return CACTUS;
		return null;
	},
};

export const SAVANNAH: Biome = {
	id: BIOME_ID.SAVANNAH,
	name: "Savannah",
	topBlock: 65,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.05,
	grassDensity: 0.41,
	beachBlock: 3,
	seafloorBlock: 3,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.75,
	persistence: 0.2,
	heightExponent: 1.15,
	terrainHeightBase: 45,
	terrainHeightAmplitude: 42,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return BAOBAB_TREE;
		return null;
	},
};

export const VOLCANIC_WASTELAND: Biome = {
	id: BIOME_ID.VOLCANIC_WASTELAND,
	name: "Volcanic_Wasteland",
	topBlock: 1,
	undergroundBlock: 1,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.01,
	beachBlock: 8,
	seafloorBlock: 1,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.55,
	persistence: 0.3,
	heightExponent: 1.15,
	terrainHeightBase: 55,
	terrainHeightAmplitude: 95,

	getTreeForBlock(): TreeDefinition | null {
		return DEAD_TREE;
	},
};

export const BASALT_DELTAS: Biome = {
	id: BIOME_ID.BASALT_DELTAS,
	name: "Basalt_Deltas",
	topBlock: 1,
	undergroundBlock: 1,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.0,
	beachBlock: 8,
	seafloorBlock: 1,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.6,
	persistence: 0.28,
	heightExponent: 1.1,
	terrainHeightBase: 52,
	terrainHeightAmplitude: 75,

	getTreeForBlock(): TreeDefinition | null {
		return DEAD_TREE;
	},
};


export const BADLANDS: Biome = {
	id: BIOME_ID.BADLANDS,
	name: "Badlands",
	topBlock: BlockType.TerracottaBlock,
	undergroundBlock: BlockType.TerracottaBlock,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.05,
	beachBlock: 3,
	seafloorBlock: 3,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.6,
	persistence: 0.3,
	heightExponent: 1.5,
	terrainHeightBase: 52,
	terrainHeightAmplitude: 80,

	getTreeForBlock(): TreeDefinition | null {
		return DEAD_TREE;
	},
};

export const RED_ROCK_CANYON: Biome = {
	id: BIOME_ID.RED_ROCK_CANYON,
	name: "Red_Rock_Canyon",
	topBlock: BlockType.TerracottaBlock,
	undergroundBlock: BlockType.TerracottaBlock,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.03,
	beachBlock: 3,
	seafloorBlock: 3,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.5,
	persistence: 0.32,
	heightExponent: 2.2,
	terrainHeightBase: 48,
	terrainHeightAmplitude: 110,

	getTreeForBlock(): TreeDefinition | null {
		return DEAD_TREE;
	},
};

export const OASIS: Biome = {
	id: BIOME_ID.OASIS,
	name: "Oasis",
	topBlock: 15,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.12,
	grassDensity: 0.5,
	beachBlock: 3,
	seafloorBlock: 46,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.9,
	persistence: 0.14,
	heightExponent: 1.05,
	terrainHeightBase: GenerationParams.SEA_LEVEL + 1,
	terrainHeightAmplitude: 5,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return PALM_TREE;
		return null;
	},
};

export const SALT_FLATS: Biome = {
	id: BIOME_ID.SALT_FLATS,
	name: "Salt_Flats",
	topBlock: BlockType.SaltBlock,
	undergroundBlock: 1,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.0,
	beachBlock: BlockType.SaltBlock,
	seafloorBlock: 8,

	terrainScale: GenerationParams.TERRAIN_SCALE,
	persistence: 0.12,
	heightExponent: 1.02,
	terrainHeightBase: 42,
	terrainHeightAmplitude: 1,
	pvNoiseScale: 0.05,
	erosionNoiseScale: 0.1,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const DUNE_SEA: Biome = {
	id: BIOME_ID.DUNE_SEA,
	name: "Dune_Sea",
	topBlock: 3,
	undergroundBlock: 3,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.02,
	beachBlock: 3,
	seafloorBlock: 3,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.7,
	persistence: 0.26,
	heightExponent: 1.45,
	terrainHeightBase: 46,
	terrainHeightAmplitude: 1,

	getTreeForBlock(): TreeDefinition | null {
		return CACTUS;
	},
};

export const SCORCHED_SAVANNAH: Biome = {
	id: BIOME_ID.SCORCHED_SAVANNAH,
	name: "Scorched_Savannah",
	topBlock: 72,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.03,
	grassDensity: 0.15,
	beachBlock: 3,
	seafloorBlock: 3,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.75,
	persistence: 0.21,
	heightExponent: 1.2,
	terrainHeightBase: 46,
	terrainHeightAmplitude: 48,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return BAOBAB_TREE;
		return null;
	},
};

export const CRACKED_EARTH: Biome = {
	id: BIOME_ID.CRACKED_EARTH,
	name: "Cracked_Earth",
	topBlock: 1,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.02,
	beachBlock: 8,
	seafloorBlock: 8,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.9,
	persistence: 0.12,
	heightExponent: 1.01,
	terrainHeightBase: 44,
	terrainHeightAmplitude: 3,
	pvNoiseScale: 0.1,
	erosionNoiseScale: 0.15,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const DUST_BOWL: Biome = {
	id: BIOME_ID.DUST_BOWL,
	name: "Dust_Bowl",
	topBlock: 3,
	undergroundBlock: 3,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.0,
	beachBlock: 3,
	seafloorBlock: 8,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.85,
	persistence: 0.13,
	heightExponent: 1.01,
	terrainHeightBase: 43,
	terrainHeightAmplitude: 3,
	pvNoiseScale: 0.08,
	erosionNoiseScale: 0.1,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

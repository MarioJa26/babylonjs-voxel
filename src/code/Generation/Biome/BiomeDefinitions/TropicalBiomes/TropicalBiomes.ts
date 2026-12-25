import { GenerationParams } from "../../../NoiseAndParameters/GenerationParams";
import { BIOME_ID, type Biome, type TreeDefinition } from "../../BiomeTypes";
import { JUNGLE_TREE, MANGROVE_TREE, PALM_TREE } from "./TropicalTrees";


export const JUNGLE: Biome = {
	id: BIOME_ID.JUNGLE,
	name: "Jungle",
	topBlock: 51,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.2,
	grassDensity: 0.6,
	beachBlock: 3,
	seafloorBlock: 3,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.6,
	persistence: 0.25,
	heightExponent: 1.05,
	terrainHeightBase: 46,
	terrainHeightAmplitude: 95,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return JUNGLE_TREE;
		return null;
	},
};


export const MANGROVE: Biome = {
	id: BIOME_ID.MANGROVE,
	name: "Mangrove",
	topBlock: 51,
	undergroundBlock: 8,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.18,
	grassDensity: 0.5,
	beachBlock: 8,
	seafloorBlock: 8,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.75,
	persistence: 0.17,
	heightExponent: 1.1,
	terrainHeightBase: GenerationParams.SEA_LEVEL + 1,
	terrainHeightAmplitude: 6,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return MANGROVE_TREE;
		return null;
	},
};

export const BAMBOO_FOREST: Biome = {
	id: BIOME_ID.BAMBOO_FOREST,
	name: "Bamboo_Forest",
	topBlock: 51,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.3,
	grassDensity: 0.55,
	beachBlock: 3,
	seafloorBlock: 46,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.65,
	persistence: 0.22,
	heightExponent: 1.08,
	terrainHeightBase: 46,
	terrainHeightAmplitude: 50,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return JUNGLE_TREE;
		return null;
	},
};

export const TROPICAL_ISLAND: Biome = {
	id: BIOME_ID.TROPICAL_ISLAND,
	name: "Tropical_Island",
	topBlock: 15,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.14,
	grassDensity: 0.45,
	beachBlock: 3,
	seafloorBlock: 84,

	terrainScale: GenerationParams.TERRAIN_SCALE * 10,
	persistence: 0.19,
	heightExponent: 2.0,
	terrainHeightBase: -67,
	terrainHeightAmplitude: 33,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return PALM_TREE;
		return null;
	},
};

export const CLOUD_FOREST: Biome = {
	id: BIOME_ID.CLOUD_FOREST,
	name: "Cloud_Forest",
	topBlock: 14,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.22,
	grassDensity: 0.65,
	beachBlock: 8,
	seafloorBlock: 46,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.5,
	persistence: 0.27,
	heightExponent: 1.35,
	terrainHeightBase: 65,
	terrainHeightAmplitude: 90,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return JUNGLE_TREE;
		return null;
	},
};

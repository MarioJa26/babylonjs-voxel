import { BlockType } from "@/code/World/Texture/BlockType";
import { GenerationParams } from "../../../NoiseAndParameters/GenerationParams";
import { BIOME_ID, type Biome, type TreeDefinition } from "../../BiomeTypes";
import { BIG_OAK_TREE } from "../TemperateBiomes/TemperateTrees";
import { PETRIFIED_TREE } from "./ExoticTrees";

export const ANCIENT_RUINS_BIOME: Biome = {
	id: BIOME_ID.ANCIENT_RUINS_BIOME,
	name: "Ancient_Ruins",
	topBlock: BlockType.AncientCrackedStone,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.08,
	grassDensity: 0.35,
	beachBlock: 3,
	seafloorBlock: BlockType.AncientCrackedStone,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.65,
	persistence: 0.26,
	heightExponent: 1.15,
	terrainHeightBase: 46,
	terrainHeightAmplitude: 45,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return BIG_OAK_TREE;
		return null;
	},
};

export const PETRIFIED_FOREST: Biome = {
	id: BIOME_ID.PETRIFIED_FOREST,
	name: "Petrified_Forest",
	topBlock: 1,
	undergroundBlock: 1,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.1,
	grassDensity: 0.05,
	beachBlock: 8,
	seafloorBlock: 1,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.7,
	persistence: 0.23,
	heightExponent: 1.1,
	terrainHeightBase: 47,
	terrainHeightAmplitude: 38,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return PETRIFIED_TREE;
		return null;
	},
};

export const ASHEN_WASTELAND: Biome = {
	id: BIOME_ID.ASHEN_WASTELAND,
	name: "Ashen_Wasteland",
	topBlock: 1,
	undergroundBlock: 1,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.0,
	beachBlock: 8,
	seafloorBlock: 1,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.65,
	persistence: 0.25,
	heightExponent: 1.2,
	terrainHeightBase: 50,
	terrainHeightAmplitude: 60,
	pvNoiseScale: 0.8,
	erosionNoiseScale: 0.7,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

import { BlockType } from "@/code/World/Texture/BlockType";
import { GenerationParams } from "../../../NoiseAndParameters/GenerationParams";
import { BIOME_ID, type Biome, type TreeDefinition } from "../../BiomeTypes";
import { CONIFER_TREE } from "./MountainTrees";


export const ALPINE_MEADOW: Biome = {
	id: BIOME_ID.ALPINE_MEADOW,
	name: "Alpine_Meadow",
	topBlock: BlockType.Grass001,
	undergroundBlock: 46,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.08,
	grassDensity: 0.3,
	beachBlock: 46,
	seafloorBlock: 46,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.5,
	persistence: 0.25,
	heightExponent: 1.9,
	terrainHeightBase: GenerationParams.SEA_LEVEL + 55,
	terrainHeightAmplitude: 67,
	pvNoiseScale: 0.6,
	erosionNoiseScale: 0.5,

	getTreeForBlock(blockId: number): TreeDefinition | null {
		if (blockId === this.topBlock) return CONIFER_TREE;
		return null;
	},
};

export const ROCKY_HIGHLANDS: Biome = {
	id: BIOME_ID.ROCKY_HIGHLANDS,
	name: "Rocky_Highlands",
	topBlock: BlockType.RockyTerrain02,
	undergroundBlock: 1,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.01,
	grassDensity: 0.05,
	beachBlock: BlockType.GrayRocks,
	seafloorBlock: BlockType.GrayRocks,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.4,
	persistence: 0.4,
	heightExponent: 3.4,
	terrainHeightBase: GenerationParams.SEA_LEVEL + 60,
	terrainHeightAmplitude: 90,
	pvNoiseScale: 1.9,
	erosionNoiseScale: 0.8,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const MESA_PLATEAU: Biome = {
	id: BIOME_ID.MESA_PLATEAU,
	name: "Mesa_Plateau",
	topBlock: BlockType.TerracottaBlock,
	undergroundBlock: BlockType.TerracottaBlock,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.03,
	beachBlock: BlockType.GravellySand,
	seafloorBlock: BlockType.TerracottaBlock,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.45,
	persistence: 0.28,
	heightExponent: 2.3,
	terrainHeightBase: GenerationParams.SEA_LEVEL + 50,
	terrainHeightAmplitude: 70,
	pvNoiseScale: 0.3,
	erosionNoiseScale: 1.2,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const CLOUD_PEAKS: Biome = {
	id: BIOME_ID.CLOUD_PEAKS,
	name: "Cloud_Peaks",
	topBlock: BlockType.MossyCobble,
	undergroundBlock: 1,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.0,
	beachBlock: BlockType.MossyCobble,
	seafloorBlock: BlockType.StoneTiles02,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.3,
	persistence: 0.4,
	heightExponent: 3.2,
	terrainHeightBase: GenerationParams.SEA_LEVEL + 80,
	terrainHeightAmplitude: 120,
	pvNoiseScale: 1.8,
	erosionNoiseScale: 1.0,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const VOLCANIC_CALDERA: Biome = {
	id: BIOME_ID.VOLCANIC_CALDERA,
	name: "Volcanic_Caldera",
	topBlock: BlockType.BasaltBlock,
	undergroundBlock: BlockType.BasaltBlock,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.0,
	beachBlock: BlockType.Obsidian,
	seafloorBlock: BlockType.BasaltBlock,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.35,
	persistence: 0.38,
	heightExponent: 2.9,
	terrainHeightBase: GenerationParams.SEA_LEVEL + 70,
	terrainHeightAmplitude: 110,
	pvNoiseScale: 1.3,
	erosionNoiseScale: 0.9,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

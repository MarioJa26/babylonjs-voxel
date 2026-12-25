import { BlockType } from "@/code/World/Texture/BlockType";
import { GenerationParams } from "../../../NoiseAndParameters/GenerationParams";
import { BIOME_ID, type Biome, type TreeDefinition } from "../../BiomeTypes";
import {
	CRYSTAL_SPIRE,
	GIANT_MUSHROOM,
	MEDIUM_MUSHROOM,
	MINI_MUSHROOM,
	SMALL_MUSHROOM,
	SPHERE_MUSHROOM,
	TINY_MUSHROOM,
} from "./GeologicalTrees";

export const MUSHROOM_FIELDS: Biome = {
	id: BIOME_ID.MUSHROOM_FIELDS,
	name: "Mushroom_Fields",
	topBlock: BlockType.Grass001,
	undergroundBlock: BlockType.Mycelium,
	stoneBlock: 1,
	canSpawnTrees: true,
	treeDensity: 0.2,
	grassDensity: 0.5,
	beachBlock: 110,
	seafloorBlock: 46,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.7,
	persistence: 0.24,
	heightExponent: 1.1,
	terrainHeightBase: 46,
	terrainHeightAmplitude: 40,

	getTreeForBlock(
		blockId: number,
		noiseValue: number = 0.0,
	): TreeDefinition | null {
		if (blockId !== this.topBlock) return null;

		const MAX_NOISE = this.treeDensity;

		if (noiseValue < MAX_NOISE * 0.7) return MINI_MUSHROOM;

		if (noiseValue < MAX_NOISE * 0.8)
			return TINY_MUSHROOM;
		if (noiseValue < MAX_NOISE * 0.85)
			return SMALL_MUSHROOM;
		if (noiseValue < MAX_NOISE * 0.9)
			return MEDIUM_MUSHROOM;
		if (noiseValue < MAX_NOISE * 0.96)
			return SPHERE_MUSHROOM;

		return GIANT_MUSHROOM;
	},
};

export const CRYSTAL_CAVES: Biome = {
	id: BIOME_ID.CRYSTAL_CAVES,
	name: "Crystal_Caves",
	topBlock: BlockType.ExposedCrystalBlock,
	undergroundBlock: BlockType.CrystalBlock,
	stoneBlock: BlockType.Cobble,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.2,
	beachBlock: BlockType.Cobble,
	seafloorBlock: BlockType.CrystalBlock,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.5,
	persistence: 0.32,
	heightExponent: 1.55,
	terrainHeightBase: 50,
	terrainHeightAmplitude: 85,

	getTreeForBlock(): TreeDefinition | null {
		return CRYSTAL_SPIRE;
	},
};

export const OBSIDIAN_FLATS: Biome = {
	id: BIOME_ID.OBSIDIAN_FLATS,
	name: "Obsidian_Flats",
	topBlock: BlockType.Obsidian,
	undergroundBlock: 1,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.0,
	beachBlock: BlockType.Obsidian,
	seafloorBlock: BlockType.Obsidian,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.65,
	persistence: 0.25,
	heightExponent: 1.08,
	terrainHeightBase: 50,
	terrainHeightAmplitude: 20,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

export const GEOTHERMAL_FIELD: Biome = {
	id: BIOME_ID.GEOTHERMAL_FIELD,
	name: "Geothermal_Field",
	topBlock: 1,
	undergroundBlock: BlockType.Sulphur,
	stoneBlock: 1,
	canSpawnTrees: false,
	treeDensity: 0.0,
	grassDensity: 0.08,
	beachBlock: 113,
	seafloorBlock: 113,

	terrainScale: GenerationParams.TERRAIN_SCALE * 0.6,
	persistence: 0.29,
	heightExponent: 1.2,
	terrainHeightBase: 52,
	terrainHeightAmplitude: 55,

	getTreeForBlock(): TreeDefinition | null {
		return null;
	},
};

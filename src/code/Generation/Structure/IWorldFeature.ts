import type { Biome } from "../Biome/BiomeTypes";
import type {
	ColumnPrepassQuery,
	PlaceBlockFn,
} from "../Surface/SurfaceGenerator";

export type FeatureVerticalBounds = {
	minWorldY: number;
	maxWorldY: number;
};

export type ColumnPrepassResolver = (
	worldX: number,
	worldZ: number,
) => ColumnPrepassQuery;

export interface IWorldFeature {
	readonly verticalBounds?: FeatureVerticalBounds;

	readonly maxAboveSurface?: number;

	columnTopHeight?(worldX: number, worldZ: number, seed: number): number;

	generate(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		_chunkBiome: Biome,
		placeBlock: PlaceBlockFn,
		seed: number,
		chunkSize: number,
		generatingChunkX: number,
		generatingChunkZ: number,
		columnPrepassResolver?: ColumnPrepassResolver,
		emitContext?: StructureEmitContext,
	): void;
}

export interface StructureEmitContext {
	tryClaim(feature: IWorldFeature, key: string): boolean;
}


import { isLiquidSourceId } from "../Liquid/LiquidRegistry";

export const VIRTUAL_BLOCK_ID_START = 500;
export const VIRTUAL_SHAPE_COUNT = 5;

export const BLOCK_ID_LIMIT = 1024;

const BLOCK_BUDGET_SOURCE_MAX =
	Math.floor(
		(BLOCK_ID_LIMIT - 1 - VIRTUAL_BLOCK_ID_START - (VIRTUAL_SHAPE_COUNT - 1)) /
			VIRTUAL_SHAPE_COUNT,
	) + 1;

export const MAX_SHAPE_VARIANT_SOURCE_ID = Math.min(
	100,
	BLOCK_BUDGET_SOURCE_MAX,
);

export const VIRTUAL_BLOCK_ID_COUNT =
	MAX_SHAPE_VARIANT_SOURCE_ID * VIRTUAL_SHAPE_COUNT;

export const VIRTUAL_BLOCK_ID_END =
	VIRTUAL_BLOCK_ID_START + VIRTUAL_BLOCK_ID_COUNT;

export const GLASS_01_BLOCK_ID = 60;
export const GLASS_02_BLOCK_ID = 61;
export const WATER_SOURCE_BLOCK_ID = 30;
export const FIRE_BLOCK_ID = 165;

export function isVirtualBlockId(blockId: number): boolean {
	return (
		Number.isInteger(blockId) &&
		blockId >= VIRTUAL_BLOCK_ID_START &&
		blockId < VIRTUAL_BLOCK_ID_END
	);
}

export function getSourceBlockId(blockId: number): number {
	if (!isVirtualBlockId(blockId)) {
		return blockId;
	}

	return (
		Math.floor((blockId - VIRTUAL_BLOCK_ID_START) / VIRTUAL_SHAPE_COUNT) + 1
	);
}

export function getVirtualBlockIdsForSource(sourceBlockId: number): number[] {
	if (
		!Number.isInteger(sourceBlockId) ||
		sourceBlockId < 1 ||
		sourceBlockId > MAX_SHAPE_VARIANT_SOURCE_ID
	) {
		return [];
	}

	const base =
		VIRTUAL_BLOCK_ID_START + (sourceBlockId - 1) * VIRTUAL_SHAPE_COUNT;

	return [base, base + 1, base + 2, base + 3, base + 4];
}

export function isGlassSourceId(sourceId: number): boolean {
	return sourceId === GLASS_01_BLOCK_ID || sourceId === GLASS_02_BLOCK_ID;
}

export function isWaterSourceId(sourceId: number): boolean {
	return sourceId === WATER_SOURCE_BLOCK_ID;
}

export function isTransparentSourceId(sourceId: number): boolean {
	switch (sourceId) {
		case GLASS_01_BLOCK_ID:
		case GLASS_02_BLOCK_ID:
		case 64:
		case 66:
		case FIRE_BLOCK_ID:
			return true;

		default:
			return isLiquidSourceId(sourceId);
	}
}

export function isGlassBlockId(blockId: number): boolean {
	return (
		Number.isInteger(blockId) && isGlassSourceId(getSourceBlockId(blockId))
	);
}

export function isWaterBlockId(blockId: number): boolean {
	return (
		Number.isInteger(blockId) && isWaterSourceId(getSourceBlockId(blockId))
	);
}

export function isTransparentBlockId(blockId: number): boolean {
	return (
		Number.isInteger(blockId) &&
		isTransparentSourceId(getSourceBlockId(blockId))
	);
}

export function isFullSunFilterBlockId(blockId: number): boolean {
	return (
		Number.isInteger(blockId) && isWaterSourceId(getSourceBlockId(blockId))
	);
}


import { BlockType } from "../Texture/BlockType";

export type LiquidRenderBucket =
	| "water"
	| "cutout";

export interface LiquidReaction {
	readonly with: LiquidDefinition;
	readonly sourceResult: number;
	readonly flowingResult: number;
}

export interface LiquidDefinition {
	readonly key: string;
	readonly name: string;
	readonly blockId: number;
	readonly bucketItemId: number;
	readonly renderBucket: LiquidRenderBucket;
	readonly lightEmission: number;
	readonly flowDelay: number;
	readonly infiniteSourceFromTwo: boolean;
	readonly damagePerSecond: number;
	readonly overlayCss: string;
	readonly shimmerCss: readonly [string, string, string];
	readonly fogColor: readonly [number, number, number];
	readonly fogStart: number;
	readonly fogEnd: number;
	readonly reaction?: LiquidReaction;
}


export const WATER_LIQUID: LiquidDefinition = {
	key: "water",
	name: "Water",
	blockId: BlockType.Water,
	bucketItemId: 1052,
	renderBucket: "water",
	lightEmission: 0,
	flowDelay: 10,
	infiniteSourceFromTwo: true,
	damagePerSecond: 0,
	overlayCss:
		"radial-gradient(" +
		"ellipse at center, " +
		"rgba(20,90,140,0.18) 0%, " +
		"rgba(10,50,90,0.42) 70%, " +
		"rgba(5,30,60,0.6) 100%" +
		")",
	shimmerCss: [
		"rgba(180,230,255,0.12)",
		"rgba(180,230,255,0.10)",
		"rgba(200,240,255,0.08)",
	],
	fogColor: [0.6, 0.7, 0.9],
	fogStart: 1,
	fogEnd: 100,
};

export const LAVA_LIQUID: LiquidDefinition = {
	key: "lava",
	name: "Lava",
	blockId: BlockType.Lava,
	bucketItemId: 1053,
	renderBucket: "cutout",
	lightEmission: 15,
	flowDelay: 20,
	infiniteSourceFromTwo: false,
	damagePerSecond: 4,
	overlayCss:
		"radial-gradient(" +
		"ellipse at center, " +
		"rgba(255,140,30,0.22) 0%, " +
		"rgba(200,60,10,0.5) 70%, " +
		"rgba(90,15,0,0.72) 100%" +
		")",
	shimmerCss: [
		"rgba(255,220,140,0.14)",
		"rgba(255,180,90,0.12)",
		"rgba(255,240,190,0.10)",
	],
	fogColor: [0.55, 0.14, 0.04],
	fogStart: 0.5,
	fogEnd: 32,
	reaction: {
		with: WATER_LIQUID,
		sourceResult: BlockType.Obsidian,
		flowingResult: BlockType.Cobble,
	},
};

export const OIL_LIQUID: LiquidDefinition = {
	key: "oil",
	name: "Oil",
	blockId: BlockType.Oil,
	bucketItemId: 1054,
	renderBucket: "cutout",
	lightEmission: 0,
	flowDelay: 15,
	infiniteSourceFromTwo: false,
	damagePerSecond: 0,
	overlayCss:
		"radial-gradient(" +
		"ellipse at center, " +
		"rgba(40,34,28,0.3) 0%, " +
		"rgba(20,16,12,0.58) 70%, " +
		"rgba(8,6,4,0.76) 100%" +
		")",
	shimmerCss: [
		"rgba(120,110,95,0.08)",
		"rgba(100,92,80,0.07)",
		"rgba(140,130,110,0.06)",
	],
	fogColor: [0.07, 0.06, 0.05],
	fogStart: 0.5,
	fogEnd: 48,
};

export const LIQUIDS: readonly LiquidDefinition[] = [
	WATER_LIQUID,
	LAVA_LIQUID,
	OIL_LIQUID,
];


const MAX_SOURCE_ID = 1024;
const VIRTUAL_BLOCK_ID_START = 500;
const VIRTUAL_SHAPE_COUNT = 5;
const VIRTUAL_BLOCK_ID_END = VIRTUAL_BLOCK_ID_START + 100 * VIRTUAL_SHAPE_COUNT;

const SOURCE_TO_LIQUID = new Uint8Array(MAX_SOURCE_ID);

for (let index = 0; index < LIQUIDS.length; index++) {
	const blockId = LIQUIDS[index]!.blockId;

	if (!Number.isInteger(blockId) || blockId < 0 || blockId >= MAX_SOURCE_ID) {
		throw new RangeError(
			`Liquid "${LIQUIDS[index]!.key}" has invalid block id ${blockId}`,
		);
	}

	if (SOURCE_TO_LIQUID[blockId] !== 0) {
		throw new Error(`Duplicate liquid block id ${blockId}`);
	}

	SOURCE_TO_LIQUID[blockId] = index + 1;
}

function resolveSourceId(blockId: number): number {
	if (blockId >= VIRTUAL_BLOCK_ID_START && blockId < VIRTUAL_BLOCK_ID_END) {
		return (((blockId - VIRTUAL_BLOCK_ID_START) / VIRTUAL_SHAPE_COUNT) | 0) + 1;
	}

	return blockId;
}

export function isLiquidSourceId(sourceId: number): boolean {
	return (
		Number.isInteger(sourceId) &&
		sourceId >= 0 &&
		sourceId < MAX_SOURCE_ID &&
		SOURCE_TO_LIQUID[sourceId]! !== 0
	);
}

export function isLiquidBlockId(blockId: number): boolean {
	if (!Number.isInteger(blockId)) {
		return false;
	}

	const sourceId = resolveSourceId(blockId);

	return (
		sourceId >= 0 &&
		sourceId < MAX_SOURCE_ID &&
		SOURCE_TO_LIQUID[sourceId]! !== 0
	);
}

export const LIQUID_BLOCK_LUT = new Uint8Array(2048);
for (let id = 0; id < LIQUID_BLOCK_LUT.length; id++) {
	LIQUID_BLOCK_LUT[id] = isLiquidBlockId(id) ? 1 : 0;
}

export function getLiquidDefinitionBySourceId(
	sourceId: number,
): LiquidDefinition | null {
	if (
		!Number.isInteger(sourceId) ||
		sourceId < 0 ||
		sourceId >= MAX_SOURCE_ID
	) {
		return null;
	}

	const encodedIndex = SOURCE_TO_LIQUID[sourceId]!;

	return encodedIndex === 0 ? null : (LIQUIDS[encodedIndex - 1] ?? null);
}

export function getLiquidDefinitionByBlockId(
	blockId: number,
): LiquidDefinition | null {
	if (!Number.isInteger(blockId)) {
		return null;
	}

	const sourceId = resolveSourceId(blockId);

	if (sourceId < 0 || sourceId >= MAX_SOURCE_ID) {
		return null;
	}

	const encodedIndex = SOURCE_TO_LIQUID[sourceId]!;

	return encodedIndex === 0 ? null : (LIQUIDS[encodedIndex - 1] ?? null);
}

export function getLiquidLevel(blockId: number, state: number): number {
	if (!Number.isInteger(blockId)) {
		return 0;
	}

	const sourceId = resolveSourceId(blockId);

	return sourceId >= 0 &&
		sourceId < MAX_SOURCE_ID &&
		SOURCE_TO_LIQUID[sourceId]! !== 0
		? state & 0xf
		: 0;
}

export function isLiquidSourceBlock(blockId: number, state: number): boolean {
	if (!Number.isInteger(blockId) || (state & 0xf) !== 0) {
		return false;
	}

	const sourceId = resolveSourceId(blockId);

	return (
		sourceId >= 0 &&
		sourceId < MAX_SOURCE_ID &&
		SOURCE_TO_LIQUID[sourceId]! !== 0
	);
}

export const CAULDRON_AMOUNT_MASK = 0x7;
export const CAULDRON_LIQUID_TYPE_SHIFT = 3;
export const CAULDRON_LIQUID_TYPE_MASK = 0x3;

export const CAULDRON_BUCKET_AMOUNT = 4;
export const CAULDRON_MAX_AMOUNT = 4;

export const CAULDRON_SURFACE_EIGHTHS: readonly number[] = [2, 3, 4, 5, 7];

export function getCauldronAmount(state: number): number {
	return state & CAULDRON_AMOUNT_MASK;
}

export function getCauldronLiquidType(state: number): number {
	return (state >>> CAULDRON_LIQUID_TYPE_SHIFT) & CAULDRON_LIQUID_TYPE_MASK;
}

export function makeCauldronState(liquidType: number, amount: number): number {
	return (
		((liquidType & CAULDRON_LIQUID_TYPE_MASK) << CAULDRON_LIQUID_TYPE_SHIFT) |
		(amount & CAULDRON_AMOUNT_MASK)
	);
}

export function getCauldronLiquid(state: number): LiquidDefinition | null {
	const type = getCauldronLiquidType(state);
	if (type === 0) {
		return null;
	}

	return LIQUIDS[type - 1] ?? null;
}

export function getCauldronLiquidTypeFor(liquid: LiquidDefinition): number {
	const index = LIQUIDS.indexOf(liquid);
	return index >= 0 ? index + 1 : 0;
}

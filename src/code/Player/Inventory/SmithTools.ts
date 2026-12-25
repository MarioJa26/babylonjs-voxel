
import { MaterialTier } from "@/code/Player/Inventory/Materials/MaterialTier";
import { BlockType } from "@/code/World/Texture/BlockType";

export const TOOL_WEAR_MASK = 7;
export const TOOL_SPENT_WEAR = 7;

export type SmithToolKind =
	| "hammer"
	| "tongs"
	| "chisel"
	| "graver"
	| "burin"
	| "rune_engraver"
	| "underworldbrand";

export const SMITH_TOOL_KINDS: readonly SmithToolKind[] = [
	"hammer",
	"tongs",
	"chisel",
	"graver",
	"burin",
	"rune_engraver",
	"underworldbrand",
];

export const SMITH_TOOL_BLOCK_BASE = BlockType.SmithToolHammer;
export const SMITH_TOOL_TIER_COUNT = 6;

export const SMITH_TOOL_TIERS: readonly MaterialTier[] = [
	MaterialTier.Stone,
	MaterialTier.Bronze,
	MaterialTier.Iron,
	MaterialTier.ReinforcedIron,
	MaterialTier.ReinforcedSilver,
	MaterialTier.UnderworldIron,
];

export interface SmithToolDef {
	kind: SmithToolKind;
	tier: MaterialTier;
	blockId: BlockType;
	itemId: number;
}

const BY_BLOCK = new Map<number, SmithToolDef>();
const BY_ITEM = new Map<number, SmithToolDef>();
const BLOCKS_BY_KIND = new Map<SmithToolKind, number[]>();

function register(def: SmithToolDef): void {
	BY_BLOCK.set(def.blockId, def);
	BY_ITEM.set(def.itemId, def);
	const list = BLOCKS_BY_KIND.get(def.kind);
	if (list === undefined) BLOCKS_BY_KIND.set(def.kind, [def.blockId]);
	else list.push(def.blockId);
}

for (let kindIndex = 0; kindIndex < SMITH_TOOL_KINDS.length; kindIndex++) {
	const kind = SMITH_TOOL_KINDS[kindIndex]!;
	for (let tierIndex = 0; tierIndex < SMITH_TOOL_TIERS.length; tierIndex++) {
		const offset = kindIndex * SMITH_TOOL_TIER_COUNT + tierIndex;
		register({
			kind,
			tier: SMITH_TOOL_TIERS[tierIndex]!,
			blockId: (SMITH_TOOL_BLOCK_BASE + offset) as BlockType,
			itemId: SMITH_TOOL_BLOCK_BASE + offset,
		});
	}
}

export function smithToolForBlock(blockId: number): SmithToolDef | undefined {
	return BY_BLOCK.get(blockId);
}

export function smithToolForItem(itemId: number): SmithToolDef | undefined {
	return BY_ITEM.get(itemId);
}

export function isSmithToolBlock(blockId: number): boolean {
	return BY_BLOCK.has(blockId);
}

export function smithToolBlocksForKind(kind: SmithToolKind): readonly number[] {
	return BLOCKS_BY_KIND.get(kind) ?? [];
}


export function wearFromBlockState(blockState: number): number {
	return blockState & TOOL_WEAR_MASK;
}

export function isBlockStateSpent(blockState: number): boolean {
	return wearFromBlockState(blockState) >= TOOL_SPENT_WEAR;
}

export function freshBlockState(): number {
	return 0;
}

export function advanceBlockState(blockState: number): number {
	const wear = wearFromBlockState(blockState);
	if (wear >= TOOL_SPENT_WEAR) return blockState;
	return (blockState & ~TOOL_WEAR_MASK) | (wear + 1);
}

export function wearFraction(blockState: number): number {
	return 1 - wearFromBlockState(blockState) / TOOL_SPENT_WEAR;
}

export function durabilityFromWear(
	blockState: number,
	maxDurability: number,
): number {
	return Math.round(wearFraction(blockState) * maxDurability);
}

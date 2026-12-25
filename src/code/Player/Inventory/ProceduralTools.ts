import { Recipes } from "../Crafting/CraftingManager";
import { MaterialTier, materialTierName } from "./Materials/MaterialTier";
import type { ItemDefinition } from "./Types/InventoryTypes";


export const TOOL_STICK_ITEM_ID = 1016;

const NO_INGOT = -1;

export interface ToolMaterial {
	name: string;
	tier: MaterialTier;
	ingotItemId: number;
	baseToolItemId: number;
	miningLevel: number;
	speedMultiplier: number;
	durability: number;
	runeSlots: number;
	enchantability: number;
}

export interface ToolKind {
	name: string;
	ingotCount: number;
	stickCount: number;
	description: string;
}

export enum ToolKindId {
	Pickaxe = 0,
	Sword = 1,
	Axe = 2,
	Shovel = 3,
	Hoe = 4,
}

export const TOOL_KINDS: ToolKind[] = [
	{
		name: "Pickaxe",
		ingotCount: 3,
		stickCount: 2,
		description: "Mines stone and ores quickly.",
	},
	{
		name: "Sword",
		ingotCount: 2,
		stickCount: 1,
		description: "Deals strong melee damage.",
	},
	{
		name: "Axe",
		ingotCount: 3,
		stickCount: 2,
		description: "Fells trees with ease.",
	},
	{
		name: "Shovel",
		ingotCount: 1,
		stickCount: 2,
		description: "Digs dirt and sand faster.",
	},
	{
		name: "Hoe",
		ingotCount: 2,
		stickCount: 2,
		description: "Tills soil for farming.",
	},
];

const LEGACY_TOOL_MATERIALS: ToolMaterial[] = [
	{
		name: "Wooden",
		tier: MaterialTier.Leather,
		ingotItemId: NO_INGOT,
		baseToolItemId: 1000,
		miningLevel: 0,
		speedMultiplier: 1.8,
		durability: 40,
		runeSlots: 0,
		enchantability: 0,
	},
	{
		name: "Stone",
		tier: MaterialTier.Stone,
		ingotItemId: NO_INGOT,
		baseToolItemId: 1005,
		miningLevel: 2,
		speedMultiplier: 2.2,
		durability: 130,
		runeSlots: 0,
		enchantability: 0,
	},
];

export const TOOL_MATERIALS: ToolMaterial[] = [
	{
		name: "Iron",
		tier: MaterialTier.Iron,
		ingotItemId: 1021,
		baseToolItemId: 1010,
		miningLevel: 4,
		speedMultiplier: 2.5,
		durability: 550,
		runeSlots: 1,
		enchantability: 2,
	},
	{
		name: "Gold",
		tier: MaterialTier.Iron,
		ingotItemId: 1025,
		baseToolItemId: 1027,
		miningLevel: 4,
		speedMultiplier: 3.0,
		durability: 150,
		runeSlots: 1,
		enchantability: 4,
	},
	{
		name: "Copper",
		tier: MaterialTier.Bronze,
		ingotItemId: 1026,
		baseToolItemId: 1032,
		miningLevel: 3,
		speedMultiplier: 2.0,
		durability: 200,
		runeSlots: 0,
		enchantability: 1,
	},
];

export interface ToolFacts {
	material: ToolMaterial;
	kind: ToolKindId;
}

const toolIndex = new Map<number, ToolFacts>();

function indexMaterials(rows: readonly ToolMaterial[]): void {
	for (const material of rows) {
		for (let i = 0; i < TOOL_KINDS.length; i++) {
			toolIndex.set(material.baseToolItemId + i, {
				material,
				kind: i as ToolKindId,
			});
		}
	}
}

indexMaterials(LEGACY_TOOL_MATERIALS);
indexMaterials(TOOL_MATERIALS);

export function registerProceduralTools(
	registerItem: (def: ItemDefinition) => void,
): void {
	for (const material of TOOL_MATERIALS) {
		for (let i = 0; i < TOOL_KINDS.length; i++) {
			const kind = TOOL_KINDS[i]!;
			const itemId = material.baseToolItemId + i;

			registerItem({
				id: itemId,
				name: `${material.name} ${kind.name}`,
				description: `A ${kind.name.toLowerCase()} made of ${material.name}.\n${kind.description}`,
				icon: `/texture/items/${material.name.toLowerCase()}/${kind.name.toLowerCase()}.png`,
				maxStack: 1,
				useAction: "use_tool",
			});

			Recipes.push({
				resultId: itemId,
				resultCount: 1,
				ingredients: [
					{ itemId: material.ingotItemId, count: kind.ingotCount },
					{ itemId: 35, count: kind.stickCount },
				],
			});
		}
	}
}

export function getToolFacts(toolItemId: number): ToolFacts | undefined {
	return toolIndex.get(toolItemId);
}

export function getToolKind(toolItemId: number): ToolKindId | undefined {
	return toolIndex.get(toolItemId)?.kind;
}

export function getToolSpeedMultiplier(toolItemId: number): number | undefined {
	return toolIndex.get(toolItemId)?.material.speedMultiplier;
}

export function getToolMiningLevel(toolItemId?: number): number {
	if (!toolItemId) return 0;
	return toolIndex.get(toolItemId)?.material.miningLevel ?? 0;
}

export function getToolMaterialTier(
	toolItemId?: number,
): MaterialTier | undefined {
	if (!toolItemId) return undefined;
	return toolIndex.get(toolItemId)?.material.tier;
}

export function getToolMaxDurability(toolItemId?: number): number {
	if (!toolItemId) return 0;
	return toolIndex.get(toolItemId)?.material.durability ?? 0;
}

export function getToolTooltipStats(itemId: number): string | null {
	const facts = getToolFacts(itemId);
	if (facts === undefined) return null;

	const kindName = TOOL_KINDS[facts.kind]!.name;
	const material = facts.material;
	const speed = getToolSpeedMultiplier(itemId);
	const speedText = speed !== undefined ? `${speed}x` : "—";

	const lines = [
		`Kind: ${kindName}`,
		`Material: ${material.name}`,
		`Harvest tier: ${materialTierName(material.tier)} (level ${material.miningLevel})`,
		`Mining speed: ${speedText}`,
		`Durability: ${material.durability}`,
	];

	if (material.runeSlots > 0) {
		lines.push(`Rune slots: ${material.runeSlots}`);
		lines.push(`Enchantability: ${material.enchantability}`);
	}

	return lines.join("\n");
}

export function getDurabilityTooltip(item: {
	durability: number;
	maxDurability: number;
}): string | null {
	const { durability, maxDurability } = item;
	if (maxDurability <= 0) return null;

	if (durability <= 0) {
		return "Durability: SPENT - this tool needs repair before it works";
	}

	const label = durability / maxDurability <= 0.34 ? " (worn)" : "";
	return `Durability: ${durability} / ${maxDurability}${label}`;
}

export function parseToolKind(value: unknown): ToolKindId | undefined {
	if (typeof value === "number" && Number.isInteger(value)) {
		if (value >= 0 && value < TOOL_KINDS.length) return value as ToolKindId;
		return undefined;
	}
	if (typeof value === "string") {
		const lower = value.toLowerCase();
		for (let i = 0; i < TOOL_KINDS.length; i++) {
			if (TOOL_KINDS[i]!.name.toLowerCase() === lower) return i as ToolKindId;
		}
	}
	return undefined;
}

import type { AttributeKey } from "./PlayerAttributes";

export const enum ModRarity {
	Copper = 0,
	Iron = 1,
	Gold = 2,
}

export const MOD_RARITY_NAMES: Record<ModRarity, string> = {
	[ModRarity.Copper]: "Copper",
	[ModRarity.Iron]: "Iron",
	[ModRarity.Gold]: "Gold",
};

export type ModEffect =
	| "moveSpeed"
	| "jumpHeight"
	| "meleeDamage"
	| "damageResistance"
	| "maxHealth"
	| "attackSpeed";

export type ModDefinition = {
	id: string;
	name: string;
	rarity: ModRarity;
	effect: ModEffect;
	unit: "multiplier" | "flat";
	magnitudePerRank: number;
	cost: number;
	maxRank: number;
	utility: boolean;
};

export const ModDefinitions: readonly ModDefinition[] = [
	{
		id: "swift",
		name: "Swift",
		rarity: ModRarity.Copper,
		effect: "moveSpeed",
		unit: "multiplier",
		magnitudePerRank: 0.03,
		cost: 2,
		maxRank: 5,
		utility: true,
	},
	{
		id: "spring",
		name: "Spring",
		rarity: ModRarity.Iron,
		effect: "jumpHeight",
		unit: "multiplier",
		magnitudePerRank: 0.04,
		cost: 3,
		maxRank: 3,
		utility: true,
	},
	{
		id: "edge",
		name: "Edge",
		rarity: ModRarity.Copper,
		effect: "meleeDamage",
		unit: "flat",
		magnitudePerRank: 2,
		cost: 2,
		maxRank: 5,
		utility: false,
	},
	{
		id: "aegis",
		name: "Aegis",
		rarity: ModRarity.Iron,
		effect: "damageResistance",
		unit: "flat",
		magnitudePerRank: 0.02,
		cost: 4,
		maxRank: 5,
		utility: false,
	},
	{
		id: "vigor",
		name: "Vigor",
		rarity: ModRarity.Gold,
		effect: "maxHealth",
		unit: "flat",
		magnitudePerRank: 10,
		cost: 6,
		maxRank: 5,
		utility: false,
	},
	{
		id: "tempo",
		name: "Tempo",
		rarity: ModRarity.Gold,
		effect: "attackSpeed",
		unit: "multiplier",
		magnitudePerRank: 0.04,
		cost: 6,
		maxRank: 5,
		utility: false,
	},
];

const modById = new Map(ModDefinitions.map((def) => [def.id, def]));

export function getModDefinition(defId: string): ModDefinition | undefined {
	return modById.get(defId);
}

export const MOD_RARITY_DROP_WEIGHTS: Record<ModRarity, number> = {
	[ModRarity.Copper]: 6,
	[ModRarity.Iron]: 3,
	[ModRarity.Gold]: 1,
};

export const MOD_DROP_CHANCE = 0.15;

export function rollModDrop(
	random: () => number = Math.random,
): ModInstance | null {
	const weighted: ModDefinition[] = [];
	for (const def of ModDefinitions) {
		const weight = MOD_RARITY_DROP_WEIGHTS[def.rarity];
		for (let i = 0; i < weight; i++) weighted.push(def);
	}
	if (weighted.length === 0) return null;

	const index = Math.min(
		weighted.length - 1,
		Math.floor(random() * weighted.length),
	);
	return { defId: weighted[index].id, rank: 0 };
}

export type ModInstance = {
	defId: string;
	rank: number;
};

export function clampModRank(def: ModDefinition, rank: number): number {
	if (!Number.isFinite(rank)) return 0;
	return Math.max(0, Math.min(def.maxRank, Math.floor(rank)));
}

export function getModMagnitude(mod: ModInstance): number {
	const def = getModDefinition(mod.defId);
	if (!def) return 0;
	return def.magnitudePerRank * (clampModRank(def, mod.rank) + 1);
}

export function getModCost(mod: ModInstance): number {
	const def = getModDefinition(mod.defId);
	if (!def) return 0;
	return def.cost + clampModRank(def, mod.rank);
}

export function getModAttributeMultiplier(
	mod: ModInstance,
): { key: AttributeKey; multiplier: number } | null {
	const def = getModDefinition(mod.defId);
	if (def?.unit !== "multiplier") return null;
	if (def.effect !== "moveSpeed" && def.effect !== "jumpHeight") return null;
	return { key: def.effect, multiplier: 1 + getModMagnitude(mod) };
}

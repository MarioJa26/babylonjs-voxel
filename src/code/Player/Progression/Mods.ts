/**
 * Mod definitions and instances (Warframe-style).
 *
 * Mods are identified by a stable string id (not a numeric item id) so the
 * data model stays readable and savable independently of the item registry.
 * An instance is just a definition id plus a rank; all numbers are derived.
 *
 * Rarity sets the cost band and the drop tier, but each mod authors its own
 * cost - the numbers are decided per mod.
 */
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

/**
 * What a mod affects. Attribute-backed effects (moveSpeed, jumpHeight) are
 * live today; the others land when their hook exists.
 */
export type ModEffect =
	| "moveSpeed"
	| "jumpHeight"
	| "meleeDamage"
	| "damageResistance"
	| "maxHealth"
	| "attackSpeed";

export type ModDefinition = {
	/** Stable string id, e.g. "swift". */
	id: string;
	name: string;
	rarity: ModRarity;
	effect: ModEffect;
	/**
	 * How the effect is applied: multiplier effects feed PlayerAttributes as
	 * 1 + magnitude; flat effects add to a stat once its hook exists.
	 */
	unit: "multiplier" | "flat";
	/** Magnitude at rank 0; every rank adds this again. */
	magnitudePerRank: number;
	/** Capacity cost at rank 0; every rank adds one. */
	cost: number;
	maxRank: number;
	/** May be socketed in one of the 4 QoL slots (utility effects only). */
	utility: boolean;
};

/**
 * v1 mod table. Costs are placeholders inside the rarity band
 * (Copper 2-4, Iron 4-7, Gold 6-10) - decide the final value per mod.
 */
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

/** Relative drop weight per rarity (higher = more common). */
export const MOD_RARITY_DROP_WEIGHTS: Record<ModRarity, number> = {
	[ModRarity.Copper]: 6,
	[ModRarity.Iron]: 3,
	[ModRarity.Gold]: 1,
};

/** Chance a zombie or skeleton death also drops a mod orb. */
export const MOD_DROP_CHANCE = 0.15;

/**
 * Pick a random rank-0 mod weighted by rarity, or null when the table is
 * empty. `random` is injectable so tests stay deterministic.
 */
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

/** A mod the player owns: definition id plus current rank. */
export type ModInstance = {
	defId: string;
	rank: number;
};

/** Clamp a rank into the definition's range (unknown defs clamp to 0). */
export function clampModRank(def: ModDefinition, rank: number): number {
	if (!Number.isFinite(rank)) return 0;
	return Math.max(0, Math.min(def.maxRank, Math.floor(rank)));
}

/** Total effect magnitude at the instance's rank (rank 0 = base). */
export function getModMagnitude(mod: ModInstance): number {
	const def = getModDefinition(mod.defId);
	if (!def) return 0;
	return def.magnitudePerRank * (clampModRank(def, mod.rank) + 1);
}

/** Capacity cost at the instance's rank. */
export function getModCost(mod: ModInstance): number {
	const def = getModDefinition(mod.defId);
	if (!def) return 0;
	return def.cost + clampModRank(def, mod.rank);
}

/**
 * Attribute contribution for attribute-backed mods, or null when the mod
 * targets a stat without an attribute hook. Feed into PlayerAttributes:
 * `attributes.set(source, key, multiplier)`.
 */
export function getModAttributeMultiplier(
	mod: ModInstance,
): { key: AttributeKey; multiplier: number } | null {
	const def = getModDefinition(mod.defId);
	if (def?.unit !== "multiplier") return null;
	if (def.effect !== "moveSpeed" && def.effect !== "jumpHeight") return null;
	return { key: def.effect, multiplier: 1 + getModMagnitude(mod) };
}

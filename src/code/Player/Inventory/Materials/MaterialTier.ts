
export const enum MaterialTier {
	Leather = 0,
	Flint = 1,
	Stone = 2,
	Bronze = 3,
	Iron = 4,
	ReinforcedIron = 5,
	Silver = 6,
	ReinforcedSilver = 7,
	UnderworldIron = 8,
	StarSilver = 9,
}

export const MATERIAL_TIER_COUNT = 10;

export const MATERIAL_TIER_NAMES: readonly string[] = [
	"Leather",
	"Flint",
	"Stone",
	"Bronze",
	"Iron",
	"Reinforced Iron",
	"Silver",
	"Reinforced Silver",
	"Underworld Iron",
	"Star Silver",
];

export function clampMaterialTier(value: unknown): MaterialTier | undefined {
	if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
	if (value < 0 || value >= MATERIAL_TIER_COUNT) return undefined;
	return value as MaterialTier;
}

export function materialTierName(tier: MaterialTier): string {
	return MATERIAL_TIER_NAMES[tier] ?? "Unknown";
}

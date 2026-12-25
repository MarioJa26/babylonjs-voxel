
export const HARVEST_DURABILITY_COST = 1;

export const MELEE_DURABILITY_COST = 1;

export const DEPLETED_ARMOR_MULTIPLIER = 0.5;

export function isDepleted(durability: number, maxDurability: number): boolean {
	return maxDurability > 0 && durability <= 0;
}

export function toolLookupId(
	itemId: number,
	durability: number,
	maxDurability: number,
): number {
	return isDepleted(durability, maxDurability) ? 0 : itemId;
}

export function canStackTogether(
	a: { itemId: number; durability: number },
	b: { itemId: number; durability: number },
): boolean {
	if (a.itemId !== b.itemId) return false;
	return a.durability === b.durability;
}

export function repairAmount(
	current: number,
	max: number,
	amount: number,
): number {
	if (max <= 0 || amount <= 0) return 0;
	const restored = Math.min(current + amount, max) - current;
	return restored > 0 ? restored : 0;
}

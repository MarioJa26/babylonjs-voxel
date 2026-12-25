
export const ARMOR_MITIGATION_CAP = 0.6;

export function mitigationForArmorValue(armorValue: number): number {
	if (armorValue <= 0) return 0;
	return (
		(ARMOR_MITIGATION_CAP * armorValue) / (armorValue + ARMOR_MITIGATION_CAP)
	);
}

export function effectiveArmorValue(
	armorValue: number,
	spent: boolean,
	depletedMultiplier: number,
): number {
	if (armorValue <= 0) return 0;
	return spent ? armorValue * depletedMultiplier : armorValue;
}

export interface CubeIconOptions {
	radius?: number;
	ry?: number;
	heightRatio?: number;
	size?: number;
	topShade?: number;
	leftShade?: number;
	rightShade?: number;
}
export type ItemDefinition = {
	id: number;
	name: string;
	description?: string;
	icon?: string;
	maxStack?: number;
	useAction?: string;
	blockId?: number;
	blockState?: number;
	shape?: string;
	fluidBlockId?: number;
	spawnMobType?: string;
	hunger?: number;
	maxDurability?: number;
	armorSlot?: ArmorSlot;
	armorValue?: number;
};

export type SavedInventoryItem = {
	itemId: number;
	stackSize: number;
	durability?: number;
};

export type SavedInventoryState = {
	width: number;
	height: number;
	slots: (SavedInventoryItem | null)[][];
};

export type ArmorSlot =
	| ArmorSlotId
	| "underhead"
	| "underchest"
	| "underlegs"
	| "underfeet"
	| "chain"
	| "necklace"
	| "ring";

export type ArmorSlotId = "head" | "chest" | "legs" | "feet";

export type SavedEquipmentState = {
	slots: { id: string; itemId: number; durability?: number }[];
};

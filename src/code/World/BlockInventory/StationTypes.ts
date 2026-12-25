import { BlockType } from "@/code/World/Texture/BlockType";


export type StationKind =
	| "kiln"
	| "whetstone"
	| "furnace"
	| "crucible"
	| "anvil"
	| "smeltery";

export const STATION_KINDS: readonly StationKind[] = [
	"kiln",
	"whetstone",
	"furnace",
	"crucible",
	"anvil",
	"smeltery",
];

export const PHASE_3A_STATION_KINDS: readonly StationKind[] = STATION_KINDS;

export const STATION_TICKS_PER_SECOND = 20;

export type ItemStack = { itemId: number; stackSize: number };

export interface StationRecipe {
	kind: StationKind;
	inputId: number;
	resultId: number;
	resultCount: number;
	smeltTicks: number;
	usesFuel: boolean;
	fuelIsMaterial?: boolean;
	repairAmount?: number;
	minTier?: number;
}

export const FUELS: Readonly<Record<number, number>> = {
	35: 240,
	10: 240,
	19: 240,
	14: 240,
	1016: 100,
	1124: 800,
	1019: 1600,
};

export function fuelValueFor(itemId: number): number {
	return FUELS[itemId] ?? 0;
}

export function isFuel(itemId: number): boolean {
	return fuelValueFor(itemId) > 0;
}

export const MAX_STATION_OUTPUT_STACK = 64;

export function canAcceptStationOutput(
	output: ItemStack | null,
	itemId: number,
	count: number,
	maxStack: number = MAX_STATION_OUTPUT_STACK,
): boolean {
	if (output === null) return true;
	if (output.itemId !== itemId) return false;
	return output.stackSize + count <= maxStack;
}

export const ITEM_PLANKS = 35;
export const ITEM_COAL = 1019;
export const ITEM_CHARCOAL = 1124;
export const ITEM_IRON_INGOT = 1021;
export const ITEM_GOLD_INGOT = 1025;
export const ITEM_COPPER_INGOT = 1026;

export const ORE_COAL = 96;
export const ORE_COPPER = 97;
export const ORE_GOLD = 98;
export const ORE_IRON = 99;

export const ITEM_TIN_INGOT = 1125;
export const ITEM_BRONZE_INGOT = 1126;
export const ITEM_IRON_WIRE = 1127;
export const ITEM_LEATHER_CHAIN = 1128;
export const ITEM_BRONZE_CHAIN = 1129;
export const ITEM_IRON_CHAIN = 1130;
export const ITEM_UNDERWORLD_CHAIN = 1131;

export const STATION_RECIPES: readonly StationRecipe[] = [
	{
		kind: "kiln",
		inputId: 0,
		resultId: ITEM_CHARCOAL,
		resultCount: 1,
		smeltTicks: 160,
		usesFuel: true,
		fuelIsMaterial: true,
	},
	{
		kind: "furnace",
		inputId: ORE_COAL,
		resultId: ITEM_COAL,
		resultCount: 1,
		smeltTicks: 200,
		usesFuel: true,
	},
	{
		kind: "furnace",
		inputId: ORE_IRON,
		resultId: ITEM_IRON_INGOT,
		resultCount: 1,
		smeltTicks: 240,
		usesFuel: true,
	},
	{
		kind: "furnace",
		inputId: ORE_COPPER,
		resultId: ITEM_COPPER_INGOT,
		resultCount: 1,
		smeltTicks: 200,
		usesFuel: true,
	},
	{
		kind: "furnace",
		inputId: ORE_GOLD,
		resultId: ITEM_GOLD_INGOT,
		resultCount: 1,
		smeltTicks: 280,
		usesFuel: true,
	},
	{
		kind: "furnace",
		inputId: BlockType.TinOre,
		resultId: ITEM_TIN_INGOT,
		resultCount: 1,
		smeltTicks: 220,
		usesFuel: true,
	},
	{
		kind: "whetstone",
		inputId: 0,
		resultId: 0,
		resultCount: 0,
		smeltTicks: 60,
		usesFuel: false,
		repairAmount: 25,
	},
	{
		kind: "crucible",
		inputId: ITEM_IRON_INGOT,
		resultId: ORE_IRON,
		resultCount: 1,
		smeltTicks: 120,
		usesFuel: true,
		minTier: 3,
	},
	{
		kind: "crucible",
		inputId: ITEM_COPPER_INGOT,
		resultId: ORE_COPPER,
		resultCount: 1,
		smeltTicks: 120,
		usesFuel: true,
		minTier: 3,
	},
	{
		kind: "crucible",
		inputId: ITEM_GOLD_INGOT,
		resultId: ORE_GOLD,
		resultCount: 1,
		smeltTicks: 160,
		usesFuel: true,
		minTier: 3,
	},
	{
		kind: "crucible",
		inputId: ITEM_BRONZE_INGOT,
		resultId: ITEM_BRONZE_INGOT,
		resultCount: 1,
		smeltTicks: 90,
		usesFuel: true,
		minTier: 3,
	},
	{
		kind: "crucible",
		inputId: 0,
		resultId: 0,
		resultCount: 0,
		smeltTicks: 100,
		usesFuel: false,
		repairAmount: 100,
	},
	{
		kind: "anvil",
		inputId: ITEM_IRON_INGOT,
		resultId: ITEM_IRON_WIRE,
		resultCount: 2,
		smeltTicks: 120,
		usesFuel: false,
		minTier: 4,
	},
	{
		kind: "anvil",
		inputId: ITEM_IRON_WIRE,
		resultId: ITEM_IRON_CHAIN,
		resultCount: 1,
		smeltTicks: 160,
		usesFuel: false,
		minTier: 4,
	},
	{
		kind: "anvil",
		inputId: ITEM_BRONZE_INGOT,
		resultId: ITEM_BRONZE_CHAIN,
		resultCount: 1,
		smeltTicks: 200,
		usesFuel: false,
		minTier: 3,
	},
	{
		kind: "anvil",
		inputId: 1119,
		resultId: ITEM_LEATHER_CHAIN,
		resultCount: 1,
		smeltTicks: 100,
		usesFuel: false,
		minTier: 2,
	},
	{
		kind: "smeltery",
		inputId: 0,
		resultId: 0,
		resultCount: 0,
		smeltTicks: 200,
		usesFuel: false,
		repairAmount: 65535,
		minTier: 6,
	},
];

const RECIPES_BY_KIND = new Map<StationKind, Map<number, StationRecipe>>();

for (const recipe of STATION_RECIPES) {
	let byInput = RECIPES_BY_KIND.get(recipe.kind);
	if (byInput === undefined) {
		byInput = new Map<number, StationRecipe>();
		RECIPES_BY_KIND.set(recipe.kind, byInput);
	}
	if (byInput.has(recipe.inputId)) {
		throw new Error(
			`StationTypes: duplicate recipe key ${recipe.kind}/${recipe.inputId}`,
		);
	}
	byInput.set(recipe.inputId, recipe);
}

export function findStationRecipe(
	kind: StationKind,
	inputItemId: number,
): StationRecipe | undefined {
	const byInput = RECIPES_BY_KIND.get(kind);
	if (byInput === undefined) return undefined;

	const exact = byInput.get(inputItemId);
	if (exact !== undefined) return exact;

	const catchAll = byInput.get(0);
	if (catchAll === undefined) return undefined;

	if (inputItemId === 0) return catchAll;
	return catchAll.resultId === 0 ? catchAll : undefined;
}

export function canProcess(kind: StationKind, itemId: number): boolean {
	const byInput = RECIPES_BY_KIND.get(kind);
	if (byInput === undefined) return false;
	if (byInput.has(itemId)) return true;
	const catchAll = byInput.get(0);
	return catchAll !== undefined && catchAll.resultId === 0;
}


export interface StationState {
	kind: StationKind;
	capTier: number;
	input: ItemStack | null;
	fuel: ItemStack | null;
	output: ItemStack | null;
	smeltProgress: number;
	burnRemaining: number;
}

export function createStationState(kind: StationKind): StationState {
	return {
		kind,
		capTier: 0,
		input: null,
		fuel: null,
		output: null,
		smeltProgress: 0,
		burnRemaining: 0,
	};
}

export interface StationTickResult {
	completed: boolean;
	burnedFuel: boolean;
	changed: boolean;
}

const NO_CHANGE: StationTickResult = {
	completed: false,
	burnedFuel: false,
	changed: false,
};

export function isLit(state: StationState): boolean {
	return state.burnRemaining > 0;
}

export function tickStation(
	state: StationState,
	ticks = 1,
	toolTier = Number.POSITIVE_INFINITY,
	maxOutputStack = MAX_STATION_OUTPUT_STACK,
): StationTickResult {
	const recipe = findStationRecipe(state.kind, state.input?.itemId ?? 0);

	if (recipe === undefined) {
		if (state.smeltProgress > 0) {
			state.smeltProgress = 0;
			return { completed: false, burnedFuel: false, changed: true };
		}
		return NO_CHANGE;
	}

	if (recipe.minTier !== undefined && toolTier < recipe.minTier) {
		return NO_CHANGE;
	}

	const isRepair = recipe.resultId === 0;
	const fuelIsMaterial = recipe.fuelIsMaterial === true;

	if (
		!isRepair &&
		!canAcceptStationOutput(
			state.output,
			recipe.resultId,
			recipe.resultCount,
			maxOutputStack,
		)
	) {
		return NO_CHANGE;
	}

	if (isRepair && state.input === null) return NO_CHANGE;

	if (recipe.usesFuel && !fuelIsMaterial && state.burnRemaining <= 0) {
		if (state.fuel === null) return NO_CHANGE;

		const value = fuelValueFor(state.fuel.itemId);
		if (value <= 0) return NO_CHANGE;

		state.fuel.stackSize -= 1;
		if (state.fuel.stackSize <= 0) state.fuel = null;
		state.burnRemaining = value;

		return { completed: false, burnedFuel: true, changed: true };
	}

	if (state.burnRemaining > 0) {
		state.burnRemaining = Math.max(0, state.burnRemaining - ticks);
	}

	state.smeltProgress += ticks;
	if (state.smeltProgress < recipe.smeltTicks) {
		return { completed: false, burnedFuel: false, changed: true };
	}

	state.smeltProgress = 0;

	if (isRepair) {
		return { completed: true, burnedFuel: false, changed: true };
	}

	if (fuelIsMaterial) {
		if (state.fuel === null) return NO_CHANGE;
		state.fuel.stackSize -= 1;
		if (state.fuel.stackSize <= 0) state.fuel = null;
		state.burnRemaining = Math.max(state.burnRemaining, 1);
	} else if (state.input !== null) {
		state.input.stackSize -= 1;
		if (state.input.stackSize <= 0) state.input = null;
	}

	if (state.output === null) {
		state.output = { itemId: recipe.resultId, stackSize: recipe.resultCount };
	} else {
		state.output.stackSize += recipe.resultCount;
	}
	return { completed: true, burnedFuel: false, changed: true };
}

export function stationProgress(state: StationState): number {
	const recipe = findStationRecipe(state.kind, state.input?.itemId ?? 0);
	if (recipe === undefined || recipe.smeltTicks <= 0) return 0;
	const frac = state.smeltProgress / recipe.smeltTicks;
	return frac > 1 ? 1 : frac < 0 ? 0 : frac;
}

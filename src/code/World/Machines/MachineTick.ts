
import { type Recipe, Recipes } from "@/code/Player/Crafting/CraftingManager";
import {
	getDroppedBlockId,
	getOnBlockBroken,
} from "@/code/Player/Hud/BlockHighlight/BreakingBlockHandler";
import { getItemMaxStack } from "@/code/Player/Inventory/ItemRegistry";
import { fuelValueFor } from "@/code/World/BlockInventory/StationTypes";
import {
	deleteBlock,
	getBlockByWorldCoords,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import { getBlockRequiredLevel } from "@/code/World/Texture/TextureDefinitions";
import { DRILL_SPECS } from "./MachineManager";
import type { TrackedMachine } from "./MachineState";
import { tryExtractFrom, tryInsertInto } from "./MachineTransfer";
import { facingDelta, MachineKind } from "./MachineTypes";

const recipeByResult = new Map<number, Recipe>();
for (const recipe of Recipes) {
	if (!recipeByResult.has(recipe.resultId)) {
		recipeByResult.set(recipe.resultId, recipe);
	}
}

const ASSEMBLER_TICKS_PER_CRAFT = 60;

const IDLE_SLEEP_DRILL = 10;
const IDLE_SLEEP_ASSEMBLER = 10;
const IDLE_SLEEP_LOADER = 2;
const IDLE_SLEEP_UNPOWERED = 10;

export function tickMachine(
	machine: TrackedMachine,
	ticks: number,
	networkFactor: number,
): number {
	const record = machine.record;
	const fueled =
		record.kind === MachineKind.Drill ||
		record.kind === MachineKind.Assembler ||
		record.kind === MachineKind.Generator;

	if (
		fueled &&
		networkFactor <= 0 &&
		record.burnRemaining <= 0 &&
		record.fuel !== null
	) {
		const value = fuelValueFor(record.fuel.itemId);
		if (value > 0) {
			record.burnRemaining += value;
			record.fuel.stackSize--;
			if (record.fuel.stackSize <= 0) record.fuel = null;
		}
	}

	const speed =
		record.kind === MachineKind.Belt || record.kind === MachineKind.Loader
			? 1
			: networkFactor > 0
				? networkFactor
				: record.burnRemaining > 0
					? 1
					: 0;

	if (speed <= 0) return IDLE_SLEEP_UNPOWERED;

	let worked = false;
	switch (record.kind) {
		case MachineKind.Drill:
			worked = tickDrill(machine, ticks * speed);
			break;
		case MachineKind.Loader:
			worked = tickLoader(machine);
			break;
		case MachineKind.Assembler:
			worked = tickAssembler(machine, ticks * speed);
			break;
		case MachineKind.Generator:
			worked = true;
			break;
		default:
			break;
	}

	if (fueled && worked && networkFactor <= 0 && record.burnRemaining > 0) {
		record.burnRemaining -= ticks;
	}

	if (worked) return 0;
	switch (record.kind) {
		case MachineKind.Drill:
			return IDLE_SLEEP_DRILL;
		case MachineKind.Assembler:
			return IDLE_SLEEP_ASSEMBLER;
		case MachineKind.Loader:
			return IDLE_SLEEP_LOADER;
		default:
			return 0;
	}
}

function flushDrillOutput(machine: TrackedMachine): boolean {
	const record = machine.record;
	if (record.output === null) return false;
	const [bx, bz] = facingDelta(
		((record.facing + 2) & 3) as typeof record.facing,
	);
	const accepted = tryInsertInto(
		machine.x + bx,
		machine.y,
		machine.z + bz,
		record.output,
	);
	if (accepted <= 0) return false;
	if (accepted >= record.output.stackSize) record.output = null;
	else record.output.stackSize -= accepted;
	return true;
}

function tickDrill(machine: TrackedMachine, ticks: number): boolean {
	const record = machine.record;
	const spec = DRILL_SPECS[machine.blockId as keyof typeof DRILL_SPECS];
	if (spec === undefined) return false;

	const [dx, dz] = facingDelta(record.facing);
	const tx = machine.x + dx;
	const ty = machine.y;
	const tz = machine.z + dz;

	const targetId = getBlockByWorldCoords(tx, ty, tz);
	if (!targetId) {
		record.progress = 0;
		return false;
	}
	const requiredLevel = getBlockRequiredLevel(targetId);
	if (requiredLevel !== undefined && requiredLevel > spec.level) {
		record.progress = 0;
		return false;
	}

	const dropId = getDroppedBlockId(targetId, 0);
	if (dropId === 0) {
		record.progress = 0;
		return false;
	}
	const maxStack = getItemMaxStack(dropId);
	if (
		record.output !== null &&
		(record.output.itemId !== dropId || record.output.stackSize >= maxStack)
	) {
		return flushDrillOutput(machine);
	}

	record.progress += ticks;
	if (record.progress < spec.ticksPerOre) return true;

	record.progress -= spec.ticksPerOre;
	if (record.output === null) {
		record.output = { itemId: dropId, stackSize: 1 };
	} else {
		record.output.stackSize++;
	}

	getOnBlockBroken()?.(tx, ty, tz, targetId);
	deleteBlock(tx, ty, tz);

	flushDrillOutput(machine);
	return true;
}

function tickLoader(machine: TrackedMachine): boolean {
	const record = machine.record;
	let moved = false;
	const [dx, dz] = facingDelta(record.facing);

	if (record.carried === null) {
		const pulled = tryExtractFrom(machine.x - dx, machine.y, machine.z - dz);
		if (pulled !== null) {
			record.carried = pulled;
			moved = true;
		}
	}

	if (record.carried !== null) {
		const accepted = tryInsertInto(
			machine.x + dx,
			machine.y,
			machine.z + dz,
			record.carried,
		);
		if (accepted >= record.carried.stackSize) {
			record.carried = null;
			moved = true;
		} else if (accepted > 0) {
			record.carried.stackSize -= accepted;
			moved = true;
		}
	}
	return moved;
}

function tickAssembler(machine: TrackedMachine, ticks: number): boolean {
	const record = machine.record;
	if (record.targetId === 0) return false;

	const recipe = recipeByResult.get(record.targetId);
	if (recipe === undefined) return false;

	const maxStack = getItemMaxStack(recipe.resultId);
	if (
		record.output !== null &&
		(record.output.itemId !== recipe.resultId ||
			record.output.stackSize + recipe.resultCount > maxStack)
	) {
		return false;
	}

	for (const ingredient of recipe.ingredients) {
		let available = 0;
		for (const stack of record.inputs) {
			if (stack !== null && stack.itemId === ingredient.itemId) {
				available += stack.stackSize;
			}
		}
		if (available < ingredient.count) return false;
	}

	record.progress += ticks;
	if (record.progress < ASSEMBLER_TICKS_PER_CRAFT) return true;
	record.progress -= ASSEMBLER_TICKS_PER_CRAFT;

	for (const ingredient of recipe.ingredients) {
		let left = ingredient.count;
		for (let i = 0; i < record.inputs.length && left > 0; i++) {
			const stack = record.inputs[i];
			if (stack === null || stack.itemId !== ingredient.itemId) continue;
			const take = Math.min(left, stack.stackSize);
			stack.stackSize -= take;
			left -= take;
			if (stack.stackSize <= 0) record.inputs[i] = null;
		}
	}

	if (record.output === null) {
		record.output = { itemId: recipe.resultId, stackSize: recipe.resultCount };
	} else {
		record.output.stackSize += recipe.resultCount;
	}
	return true;
}

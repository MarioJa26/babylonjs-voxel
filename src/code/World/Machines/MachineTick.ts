/**
 * Per-machine tick logic: drills mine, loaders move items, assemblers craft.
 * Belts run through BeltSimulation instead; generators only burn fuel.
 */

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

/**
 * Assembler recipe lookup by result id.
 *
 * `Recipes.find` scans the table per assembler per tick; first match wins
 * here too, so behaviour is identical at O(1) average.
 */
const recipeByResult = new Map<number, Recipe>();
for (const recipe of Recipes) {
	if (!recipeByResult.has(recipe.resultId)) {
		recipeByResult.set(recipe.resultId, recipe);
	}
}

const ASSEMBLER_TICKS_PER_CRAFT = 60;

export function tickMachine(
	machine: TrackedMachine,
	ticks: number,
	networkFactor: number,
): void {
	const record = machine.record;
	const fueled =
		record.kind === MachineKind.Drill ||
		record.kind === MachineKind.Assembler ||
		record.kind === MachineKind.Generator;

	// Ignite fuel only when the network is not powering this machine. The burn
	// itself is spent after the work below, so an idle machine never eats its
	// coal (the bug phase 3a's furnace tests caught).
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

	if (speed <= 0) return;

	let worked = false;
	switch (record.kind) {
		case MachineKind.Drill:
			worked = tickDrill(machine, ticks * speed);
			break;
		case MachineKind.Loader:
			tickLoader(machine);
			worked = true;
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
}

/** Returns true when the drill advanced work (so fuel is spent). */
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
		return false; // output full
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

	// Push finished ore out of the back so a drill can feed a belt directly.
	const [bx, bz] = facingDelta(
		((record.facing + 2) & 3) as typeof record.facing,
	);
	if (record.output !== null) {
		const accepted = tryInsertInto(
			machine.x + bx,
			machine.y,
			machine.z + bz,
			record.output,
		);
		if (accepted > 0) {
			record.output.stackSize -= accepted;
			if (record.output.stackSize <= 0) record.output = null;
		}
	}
	return true;
}

function tickLoader(machine: TrackedMachine): void {
	const record = machine.record;
	const [dx, dz] = facingDelta(record.facing);

	// Pull from behind when empty.
	if (record.carried === null) {
		const pulled = tryExtractFrom(machine.x - dx, machine.y, machine.z - dz);
		if (pulled !== null) record.carried = pulled;
	}

	// Push ahead.
	if (record.carried !== null) {
		const accepted = tryInsertInto(
			machine.x + dx,
			machine.y,
			machine.z + dz,
			record.carried,
		);
		if (accepted >= record.carried.stackSize) {
			record.carried = null;
		} else if (accepted > 0) {
			record.carried.stackSize -= accepted;
		}
	}
}

function tickAssembler(machine: TrackedMachine, ticks: number): boolean {
	const record = machine.record;
	if (record.targetId === 0) return false;

	const recipe = recipeByResult.get(record.targetId);
	if (recipe === undefined) return false;

	// Output room?
	const maxStack = getItemMaxStack(recipe.resultId);
	if (
		record.output !== null &&
		(record.output.itemId !== recipe.resultId ||
			record.output.stackSize + recipe.resultCount > maxStack)
	) {
		return false;
	}

	// Inputs present?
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

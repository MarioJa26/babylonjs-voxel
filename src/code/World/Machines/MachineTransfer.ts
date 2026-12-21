/**
 * Item transfer between machines and their neighbours: belts, machine
 * buffers, station inputs and crates.
 *
 * Every helper resolves the live record of a position (the tracked instance
 * when one exists, a store copy otherwise) and commits it back before the
 * next lookup, so a partial transfer can never delete items.
 */

import { getItemMaxStack } from "@/code/Player/Inventory/ItemRegistry";
import {
	getBlockInventory,
	saveBlockInventory,
} from "@/code/World/BlockInventory/BlockInventoryManager";
import {
	getStationState,
	saveStationState,
	stationKindForBlock,
} from "@/code/World/BlockInventory/StationManager";
import { fuelValueFor } from "@/code/World/BlockInventory/StationTypes";
import { getBlockByWorldCoords } from "@/code/World/Chunk/ChunkLoadingSystem";
import { BlockType } from "@/code/World/Texture/BlockType";
import {
	getMachineRecord,
	machineKindForBlock,
	saveMachineRecord,
} from "./MachineManager";
import { key, tracked } from "./MachineState";
import {
	type ItemStack,
	MachineKind,
	type MachineRecord,
} from "./MachineTypes";

/** Whether the record last returned by getLiveRecord came from the store. */
let liveFromStore = false;

/**
 * Live record for a position: the tracked instance when one exists (it owns
 * the in-memory truth and is persisted on the runtime cadence), otherwise a
 * store copy that commitLive writes back immediately.
 *
 * Returns the record directly (no wrapper object or closure per call: this is
 * on the per-hop belt path). Always pair with commitLive before the next
 * getLiveRecord call.
 */
function getLiveRecord(
	x: number,
	y: number,
	z: number,
	kind: MachineKind,
): MachineRecord {
	const entry = tracked.get(key(x, y, z));
	if (entry !== undefined) {
		liveFromStore = false;
		// Something is being put into or taken out of this machine: whatever
		// it was blocked on may be gone, so it must re-evaluate next tick.
		entry.sleep = 0;
		return entry.record;
	}
	liveFromStore = true;
	return getMachineRecord(x, y, z, kind);
}

function commitLive(
	x: number,
	y: number,
	z: number,
	record: MachineRecord,
): void {
	if (liveFromStore) saveMachineRecord(x, y, z, record);
}

/**
 * Try to insert `stack` into whatever block is at (x, y, z): a belt, a machine
 * input/fuel, a station input, or a crate.
 *
 * Returns how many items were accepted - a belt takes the whole stack, the
 * other sinks take one per call. Callers subtract exactly what was accepted,
 * so a partial transfer can never delete items.
 */
export function tryInsertInto(
	x: number,
	y: number,
	z: number,
	stack: ItemStack,
): number {
	const blockId = getBlockByWorldCoords(x, y, z);
	if (blockId === 0 || blockId === undefined) return 0;

	// Belt: one stack per block.
	const kind = machineKindForBlock(blockId);
	if (kind === MachineKind.Belt) {
		const target = getLiveRecord(x, y, z, kind);
		if (target.carried !== null) return 0;
		target.carried = { itemId: stack.itemId, stackSize: stack.stackSize };
		// A fresh item always enters at the back, whatever progress the belt
		// had left over from its previous item.
		target.carriedProgress = 0;
		commitLive(x, y, z, target);
		return stack.stackSize;
	}

	if (
		kind === MachineKind.Assembler ||
		kind === MachineKind.Drill ||
		kind === MachineKind.Generator
	) {
		const target = getLiveRecord(x, y, z, kind);
		const maxStack = getItemMaxStack(stack.itemId);

		// Fuel first for fuel-burning blocks.
		if (
			(kind === MachineKind.Drill || kind === MachineKind.Generator) &&
			fuelValueFor(stack.itemId) > 0 &&
			(target.fuel === null ||
				(target.fuel.itemId === stack.itemId &&
					target.fuel.stackSize < maxStack))
		) {
			if (target.fuel === null) {
				target.fuel = { itemId: stack.itemId, stackSize: 0 };
			}
			target.fuel.stackSize++;
			commitLive(x, y, z, target);
			return 1;
		}

		if (kind === MachineKind.Assembler) {
			for (let i = 0; i < target.inputs.length; i++) {
				const slot = target.inputs[i];
				if (slot === null) {
					target.inputs[i] = { itemId: stack.itemId, stackSize: 1 };
					commitLive(x, y, z, target);
					return 1;
				}
				if (slot.itemId === stack.itemId && slot.stackSize < maxStack) {
					slot.stackSize++;
					commitLive(x, y, z, target);
					return 1;
				}
			}
		}
		return 0;
	}

	// Station: feed its input slot.
	const stationKind = stationKindForBlock(blockId);
	if (stationKind !== undefined) {
		const state = getStationState(x, y, z, stationKind);
		const maxStack = getItemMaxStack(stack.itemId);
		if (
			state.input === null ||
			(state.input.itemId === stack.itemId && state.input.stackSize < maxStack)
		) {
			if (state.input === null) {
				state.input = { itemId: stack.itemId, stackSize: 0 };
			}
			state.input.stackSize++;
			saveStationState(x, y, z, state);
			return 1;
		}
		return 0;
	}

	// Crate / container: first free slot.
	if (blockId === BlockType.WoodCrate) {
		const inv = getBlockInventory(x, y, z);
		for (const row of inv.slots) {
			for (const slot of row) {
				if (slot === null) continue;
				if (slot.itemId !== stack.itemId) continue;
				const maxStack = getItemMaxStack(stack.itemId);
				if (slot.stackSize < maxStack) {
					slot.stackSize++;
					saveBlockInventory(x, y, z, inv);
					return 1;
				}
			}
		}
		for (const row of inv.slots) {
			for (let i = 0; i < row.length; i++) {
				if (row[i] !== null) continue;
				row[i] = { itemId: stack.itemId, stackSize: 1 };
				saveBlockInventory(x, y, z, inv);
				return 1;
			}
		}
	}

	return 0;
}

/** Pull one item from a belt or machine output into a loader. */
export function tryExtractFrom(
	x: number,
	y: number,
	z: number,
): ItemStack | null {
	const blockId = getBlockByWorldCoords(x, y, z);
	if (blockId === 0 || blockId === undefined) return null;

	const kind = machineKindForBlock(blockId);
	if (kind === undefined) return null;

	const record = getLiveRecord(x, y, z, kind);
	const source = kind === MachineKind.Belt ? record.carried : record.output;
	if (source === null) return null;

	const taken: ItemStack = { itemId: source.itemId, stackSize: 1 };
	source.stackSize--;
	if (source.stackSize <= 0) {
		if (kind === MachineKind.Belt) record.carried = null;
		else record.output = null;
	}
	commitLive(x, y, z, record);
	return taken;
}

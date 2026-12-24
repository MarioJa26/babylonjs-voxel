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
	type MachineAddress,
	type MachineHost,
	resolveMachineAddress,
} from "./MachineHost";
import {
	getMachineRecord,
	isSplitterBlock,
	machineKindForBlock,
	saveMachineRecord,
	splitterAnchorPos,
} from "./MachineManager";
import { key, tracked } from "./MachineState";
import {
	type ItemStack,
	MachineKind,
	type MachineRecord,
} from "./MachineTypes";

/**
 * Multiplayer insert sink for server-owned blocks (crates), installed by
 * NetworkManager while connected and cleared on disconnect. The machine
 * runtime is client-owned in every mode, but crate contents are
 * server-owned in multiplayer: inserting into the local block-inventory
 * store there accepted the item off the belt into a store the server
 * never reads — the item simply vanished. When a handler is installed,
 * crate inserts go through it (one item per call, like the local path)
 * and station inserts refuse outright (no server insert message yet),
 * so nothing is ever silently swallowed. Null in singleplayer.
 */
export type RemoteCrateInsertHandler = (
	x: number,
	y: number,
	z: number,
	itemId: number,
) => boolean;

let remoteCrateInsertHandler: RemoteCrateInsertHandler | null = null;

export function setRemoteCrateInsertHandler(
	handler: RemoteCrateInsertHandler | null,
): void {
	remoteCrateInsertHandler = handler;
}

/** Whether the record last returned by getLiveRecord came from the store. */
let liveFromStore = false;
/** Host of that store record (null = the world store). */
let liveHost: MachineHost | null = null;
let liveLx = 0;
let liveLy = 0;
let liveLz = 0;

/**
 * Live record for an address: the tracked instance when one exists (it owns
 * the in-memory truth and is persisted on the runtime cadence), otherwise a
 * store copy that commitLive writes back immediately. Host machines fall back
 * to the host's own record map, world machines to the global store.
 *
 * Returns the record directly (no wrapper object or closure per call: this is
 * on the per-hop belt path). Always pair with commitLive before the next
 * getLiveRecord call.
 */
function getLiveRecord(
	address: MachineAddress,
	kind: MachineKind,
): MachineRecord {
	const entry = tracked.get(key(address.x, address.y, address.z));
	if (entry !== undefined) {
		liveFromStore = false;
		// Something is being put into or taken out of this machine: whatever
		// it was blocked on may be gone, so it must re-evaluate next tick.
		entry.sleep = 0;
		return entry.record;
	}
	liveFromStore = true;
	if (address.host !== null) {
		liveHost = address.host;
		liveLx = address.lx;
		liveLy = address.ly;
		liveLz = address.lz;
		return address.host.getHostMachineRecord(
			address.lx,
			address.ly,
			address.lz,
			kind,
		);
	}
	liveHost = null;
	return getMachineRecord(address.x, address.y, address.z, kind);
}

function commitLive(address: MachineAddress, record: MachineRecord): void {
	if (!liveFromStore) return;
	if (liveHost !== null) {
		liveHost.saveHostMachineRecord(liveLx, liveLy, liveLz, record);
		return;
	}
	saveMachineRecord(address.x, address.y, address.z, record);
}

/**
 * Splitter partner cells share the anchor's record (one logical belt), so
 * inserts/extraction addressed at the partner redirect to the anchor when
 * the anchor is tracked. Non-splitter positions pass through unchanged.
 */
function resolveSplitterAnchor(
	x: number,
	y: number,
	z: number,
	blockId: number,
): { x: number; y: number; z: number } {
	if (!isSplitterBlock(blockId)) return { x, y, z };
	return splitterAnchorPos(
		x,
		y,
		z,
		blockId,
		(ax, ay, az) => tracked.get(key(ax, ay, az))?.blockId,
	);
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
	const address = resolveMachineAddress(x, y, z);
	const blockId =
		address.host !== null
			? address.host.getBlockLocal(address.lx, address.ly, address.lz)
			: getBlockByWorldCoords(x, y, z);
	if (blockId === 0 || blockId === undefined) return 0;

	// Belt: one stack per block.
	const kind = machineKindForBlock(blockId);
	if (kind === MachineKind.Belt) {
		const anchor = resolveSplitterAnchor(x, y, z, blockId);
		const anchorAddress = resolveMachineAddress(anchor.x, anchor.y, anchor.z);
		const target = getLiveRecord(anchorAddress, kind);
		if (target.carried !== null) return 0;
		// Hand the stack object itself to the belt (see ItemStack ownership):
		// a belt takes the whole stack or nothing, so acceptance always
		// transfers ownership and callers must null their field afterwards
		// without decrementing the stack. Belt markers key on the object's
		// identity - cloning here would recreate their mesh at every entry.
		target.carried = stack;
		// A fresh item always enters at the back, whatever progress the belt
		// had left over from its previous item.
		target.carriedProgress = 0;
		// Splitter: stamp the entry lane (partner cell = lane 1) so its
		// per-lane alternation parity applies to this stack.
		if (isSplitterBlock(blockId)) {
			target.targetId = anchor.x !== x || anchor.z !== z ? 1 : 0;
		}
		commitLive(anchorAddress, target);
		return stack.stackSize;
	}

	if (
		kind === MachineKind.Assembler ||
		kind === MachineKind.Drill ||
		kind === MachineKind.Generator
	) {
		const target = getLiveRecord(address, kind);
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
			commitLive(address, target);
			return 1;
		}

		if (kind === MachineKind.Assembler) {
			for (let i = 0; i < target.inputs.length; i++) {
				const slot = target.inputs[i];
				if (slot === null) {
					target.inputs[i] = { itemId: stack.itemId, stackSize: 1 };
					commitLive(address, target);
					return 1;
				}
				if (slot.itemId === stack.itemId && slot.stackSize < maxStack) {
					slot.stackSize++;
					commitLive(address, target);
					return 1;
				}
			}
		}
		return 0;
	}

	// Stations and crates are world structures keyed by world position: a
	// moving host has no stable key for their inventories yet.
	if (address.host !== null) return 0;

	// Station: feed its input slot.
	const stationKind = stationKindForBlock(blockId);
	if (stationKind !== undefined) {
		// Multiplayer stations are server-owned too (see the crate branch
		// below), and there is no server insert message for them yet —
		// refuse rather than write the local store the server never sees.
		// The item stays on its belt, visibly jammed, instead of vanishing.
		if (remoteCrateInsertHandler !== null) return 0;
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

	// Crate / container: one row-major pass. Stack into a matching slot or
	// take the first empty one, whichever comes first - never scan the whole
	// crate looking for a stack while an earlier slot could accept the item.
	if (blockId === BlockType.WoodCrate) {
		// Multiplayer: the crate is server-owned, so the item must land
		// there — writing the local store here took it off the belt into
		// storage the server never reads (the reported "item disappears
		// on a server" bug). The handler sends one ContainerInsert per
		// item and reports false while disconnected, in which case the
		// item stays on the belt.
		if (remoteCrateInsertHandler !== null) {
			return remoteCrateInsertHandler(x, y, z, stack.itemId) ? 1 : 0;
		}
		const inv = getBlockInventory(x, y, z);
		const maxStack = getItemMaxStack(stack.itemId);
		for (const row of inv.slots) {
			for (let i = 0; i < row.length; i++) {
				const slot = row[i];
				if (slot === null) {
					row[i] = { itemId: stack.itemId, stackSize: 1 };
					saveBlockInventory(x, y, z, inv);
					return 1;
				}
				if (slot.itemId === stack.itemId && slot.stackSize < maxStack) {
					slot.stackSize++;
					saveBlockInventory(x, y, z, inv);
					return 1;
				}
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

	const anchor =
		kind === MachineKind.Belt
			? resolveSplitterAnchor(x, y, z, blockId)
			: { x, y, z };
	const anchorAddress = resolveMachineAddress(anchor.x, anchor.y, anchor.z);
	const record = getLiveRecord(anchorAddress, kind);
	const source = kind === MachineKind.Belt ? record.carried : record.output;
	if (source === null) return null;

	// Whole-stack pull: hand the object itself to the loader
	// (see ItemStack ownership) - the loader, and the belt it next pushes
	// onto, keep its identity so a belt marker handed over with it is
	// rebound instead of recreated.
	if (source.stackSize <= 1) {
		if (kind === MachineKind.Belt) record.carried = null;
		else record.output = null;
		commitLive(anchorAddress, record);
		return source;
	}

	const taken: ItemStack = { itemId: source.itemId, stackSize: 1 };
	source.stackSize--;
	if (source.stackSize <= 0) {
		if (kind === MachineKind.Belt) record.carried = null;
		else record.output = null;
	}
	commitLive(anchorAddress, record);
	return taken;
}

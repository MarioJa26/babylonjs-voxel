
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

let liveFromStore = false;
let liveHost: MachineHost | null = null;
let liveLx = 0;
let liveLy = 0;
let liveLz = 0;

function getLiveRecord(
	address: MachineAddress,
	kind: MachineKind,
): MachineRecord {
	const entry = tracked.get(key(address.x, address.y, address.z));
	if (entry !== undefined) {
		liveFromStore = false;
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

	const kind = machineKindForBlock(blockId);
	if (kind === MachineKind.Belt) {
		const anchor = resolveSplitterAnchor(x, y, z, blockId);
		const anchorAddress = resolveMachineAddress(anchor.x, anchor.y, anchor.z);
		const target = getLiveRecord(anchorAddress, kind);
		if (target.carried !== null) return 0;
		target.carried = stack;
		target.carriedProgress = 0;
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

	if (address.host !== null) return 0;

	const stationKind = stationKindForBlock(blockId);
	if (stationKind !== undefined) {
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

	if (blockId === BlockType.WoodCrate) {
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


import type { MachineKind, MachineRecord } from "./MachineTypes";

export type MachinePoint = { x: number; y: number; z: number };

export interface MachineHost {
	getBlockLocal(x: number, y: number, z: number): number;
	getBlockStateLocal(x: number, y: number, z: number): number;
	isInsideLocalBounds(x: number, y: number, z: number): boolean;
	localToWorldCenterToRef(
		x: number,
		y: number,
		z: number,
		ref: MachinePoint,
	): void;
	subscribeBlockChanges(
		listener: (
			localX: number,
			localY: number,
			localZ: number,
			blockId: number,
			blockState: number,
		) => void,
	): () => void;
	getHostMachineRecord(
		x: number,
		y: number,
		z: number,
		kind: MachineKind,
	): MachineRecord;
	saveHostMachineRecord(
		x: number,
		y: number,
		z: number,
		record: MachineRecord,
	): void;
	forgetHostMachineRecord(x: number, y: number, z: number): void;
	setBlockLocal(
		x: number,
		y: number,
		z: number,
		blockId: number,
		blockState?: number,
	): void;
}

export type MachineAddress = {
	host: MachineHost | null;
	x: number;
	y: number;
	z: number;
	lx: number;
	ly: number;
	lz: number;
};


const HOST_BASE_Y = 8000;
const HOST_STRIDE = 32;

const hostsBySlot: (MachineHost | null)[] = [];
const slotByHost = new WeakMap<MachineHost, number>();
let nextSlot = 0;

export function registerMachineHost(host: MachineHost): void {
	if (slotByHost.has(host)) return;
	const slot = nextSlot++;
	hostsBySlot[slot] = host;
	slotByHost.set(host, slot);
}

export function unregisterMachineHost(host: MachineHost): void {
	const slot = slotByHost.get(host);
	if (slot === undefined) return;
	hostsBySlot[slot] = null;
	slotByHost.delete(host);
}

export function getMachineHosts(): readonly MachineHost[] {
	const result: MachineHost[] = [];
	for (const host of hostsBySlot) if (host !== null) result.push(host);
	return result;
}

export function isMachineHostRegistered(host: MachineHost): boolean {
	return slotByHost.has(host);
}

export function isHostRuntimeY(y: number): boolean {
	return y >= HOST_BASE_Y;
}

export function hostRuntimeCoords(
	host: MachineHost,
	lx: number,
	ly: number,
	lz: number,
	out: MachineAddress,
): MachineAddress {
	const slot = slotByHost.get(host) ?? 0;
	out.host = host;
	out.x = lx;
	out.y = HOST_BASE_Y + slot * HOST_STRIDE + ly;
	out.z = lz;
	out.lx = lx;
	out.ly = ly;
	out.lz = lz;
	return out;
}

export function worldMachineAddress(
	x: number,
	y: number,
	z: number,
	out: MachineAddress,
): MachineAddress {
	out.host = null;
	out.x = x;
	out.y = y;
	out.z = z;
	out.lx = x;
	out.ly = y;
	out.lz = z;
	return out;
}

const scratchAddress: MachineAddress = {
	host: null,
	x: 0,
	y: 0,
	z: 0,
	lx: 0,
	ly: 0,
	lz: 0,
};

export function resolveMachineAddress(
	x: number,
	y: number,
	z: number,
): MachineAddress {
	if (y >= HOST_BASE_Y) {
		const dy = y - HOST_BASE_Y;
		const slot = Math.floor(dy / HOST_STRIDE);
		const host = hostsBySlot[slot];
		if (host) {
			const ly = dy - slot * HOST_STRIDE;
			if (host.isInsideLocalBounds(x, ly, z)) {
				scratchAddress.host = host;
				scratchAddress.x = x;
				scratchAddress.y = y;
				scratchAddress.z = z;
				scratchAddress.lx = x;
				scratchAddress.ly = ly;
				scratchAddress.lz = z;
				return scratchAddress;
			}
		}
	}
	return worldMachineAddress(x, y, z, scratchAddress);
}

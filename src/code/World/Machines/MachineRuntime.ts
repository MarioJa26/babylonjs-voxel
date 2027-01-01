import type { Vec3 } from "@/code/Engine";
import {
	noteBeltHop,
	syncBeltItemVisuals,
	updateBeltItemPositions,
} from "./BeltItemVisuals";
import {
	type BeltNode,
	compileBelts,
	stepBeltsCompiled,
} from "./BeltSimulation";
import { isHostRuntimeY, resolveMachineAddress } from "./MachineHost";
import {
	BELT_HOP_TICKS,
	beltFacingForBlock,
	flushMachineStore,
	forgetMachine,
	getMachineRecord,
	isSplitterBlock,
	loadMachineIndex,
	machineKindForBlock,
	peekMachineRecord,
	saveMachineIndex,
	splitterAnchorPos,
	splitterFacingForBlock,
	updateMachineRecord,
} from "./MachineManager";
import { clearPowerState, refreshPower } from "./MachinePower";
import { clearScanState, markerRadius, updateMachineScan } from "./MachineScan";
import {
	activeMachines,
	clearBeltTopologyDirty,
	clearMachineState,
	createTracked,
	getTrackedVersion,
	isBeltTopologyDirty,
	key,
	markBeltTopologyDirty,
	markTrackedSetChanged,
	type TrackedMachine,
	tracked,
} from "./MachineState";
import { tickMachine } from "./MachineTick";
import { tryInsertInto } from "./MachineTransfer";
import {
	createFingerprint,
	facingDelta,
	type ItemStack,
	MACHINE_TICKS_PER_SECOND,
	MachineKind,
	type MachineRecord,
	syncFingerprint,
} from "./MachineTypes";

const SAVE_INTERVAL_SEC = 2;

let beltOrder: BeltNode[] = [];
const beltNodeScratch: BeltNode[] = [];

const trackedBelts: TrackedMachine[] = [];
const markerScratch: TrackedMachine[] = [];
const hiddenCarrierScratch: TrackedMachine[] = [];
const markerWorldPoint = { x: 0, y: 0, z: 0 };

function withinMarkerRadius(
	machine: TrackedMachine,
	px: number,
	py: number,
	pz: number,
	markerRadiusSq: number,
): boolean {
	let mx = machine.x;
	let my = machine.y;
	let mz = machine.z;
	if (machine.host !== null) {
		machine.host.localToWorldCenterToRef(
			machine.lx,
			machine.ly,
			machine.lz,
			markerWorldPoint,
		);
		mx = markerWorldPoint.x;
		my = markerWorldPoint.y;
		mz = markerWorldPoint.z;
	}
	const dx = mx - px;
	const dy = my - py;
	const dz = mz - pz;
	return dx * dx + dy * dy + dz * dz <= markerRadiusSq;
}

let saveAccumulator = 0;
let savedIndexVersion = -1;
let flushScheduled = false;

const TICK_STEP_SEC = 1 / MACHINE_TICKS_PER_SECOND;
const MAX_STEPS_PER_FRAME = 4;
const POWER_CACHE_SEC = 1;
const VISUAL_SYNC_SEC = 0.1;

let tickAccumulator = 0;
let powerCacheTimer = 0;
let visualSyncTimer = 0;
let indexRestored = false;

function rebuildTopology(): void {
	clearBeltTopologyDirty();
	beltNodeScratch.length = 0;
	trackedBelts.length = 0;
	activeMachines.length = 0;
	for (const machine of tracked.values()) {
		if (machine.kind === MachineKind.Cable) continue;
		if (machine.kind !== MachineKind.Belt) {
			activeMachines.push(machine);
			continue;
		}
		const facing =
			beltFacingForBlock(machine.blockId) ??
			splitterFacingForBlock(machine.blockId) ??
			machine.record.facing;
		let altOffset: readonly [number, number] | undefined;
		let aliasPos: readonly [number, number] | undefined;
		if (isSplitterBlock(machine.blockId)) {
			const trackedBlockAt = (
				x: number,
				y: number,
				z: number,
			): number | undefined => tracked.get(key(x, y, z))?.blockId;
			const anchor = splitterAnchorPos(
				machine.x,
				machine.y,
				machine.z,
				machine.blockId,
				trackedBlockAt,
			);
			if (anchor.x !== machine.x || anchor.z !== machine.z) continue;
			const [rdx, rdz] = facingDelta(((facing + 1) & 3) as typeof facing);
			const partnerId = trackedBlockAt(
				machine.x + rdx,
				machine.y,
				machine.z + rdz,
			);
			if (
				partnerId !== undefined &&
				splitterFacingForBlock(partnerId) === facing
			) {
				const [fdx, fdz] = facingDelta(facing);
				altOffset = [rdx + fdx, rdz + fdz];
				aliasPos = [rdx, rdz];
			}
		}
		trackedBelts.push(machine);
		beltNodeScratch.push({
			x: machine.x,
			y: machine.y,
			z: machine.z,
			blockId: machine.blockId,
			facing,
			record: machine.record,
			next: null,
			nextAlt: null,
			altOffset,
			aliasPos,
			progressPerTick: 0,
			owner: machine,
		});
	}
	beltOrder = compileBelts(beltNodeScratch, beltHopTicks);
	beltNodeScratch.length = 0;
}

export function clearMachineTracking(): void {
	clearMachineState();
	clearPowerState();
	beltNodeScratch.length = 0;
	beltOrder = [];
	trackedBelts.length = 0;
	markerScratch.length = 0;
	hiddenCarrierScratch.length = 0;
	clearScanState();
	saveAccumulator = 0;
	indexRestored = false;
	tickAccumulator = 0;
	powerCacheTimer = 0;
	visualSyncTimer = 0;
	savedIndexVersion = -1;
}

export function getTrackedMachines(): readonly TrackedMachine[] {
	return [...tracked.values()];
}

function restoreMachineIndex(): void {
	if (indexRestored) return;
	indexRestored = true;

	for (const entry of loadMachineIndex()) {
		if (isHostRuntimeY(entry.y)) continue;
		const k = key(entry.x, entry.y, entry.z);
		if (tracked.has(k)) continue;
		const kind = machineKindForBlock(entry.blockId);
		if (kind === undefined) continue;
		const record = peekMachineRecord(entry.x, entry.y, entry.z);
		if (record === undefined) continue;
		tracked.set(
			k,
			createTracked(entry.x, entry.y, entry.z, entry.blockId, kind, record),
		);
	}
	markTrackedSetChanged();
}

export type MachineTickOptions = {
	skipWorldEdits?: boolean;
};

export function tickMachineRuntime(
	dtSec: number,
	position: Vec3,
	options?: MachineTickOptions,
): void {
	if (dtSec <= 0) return;

	restoreMachineIndex();

	const px = Math.floor(position.x);
	const py = Math.floor(position.y);
	const pz = Math.floor(position.z);

	updateMachineScan(px, py, pz, dtSec);

	const skipWorldEdits = options?.skipWorldEdits === true;

	tickAccumulator = Math.min(
		tickAccumulator + dtSec,
		TICK_STEP_SEC * MAX_STEPS_PER_FRAME,
	);
	while (tickAccumulator >= TICK_STEP_SEC) {
		tickAccumulator -= TICK_STEP_SEC;
		runTickStep(skipWorldEdits);
	}

	visualSyncTimer += dtSec;
	if (visualSyncTimer >= VISUAL_SYNC_SEC) {
		visualSyncTimer = 0;

		if (isBeltTopologyDirty()) rebuildTopology();

		markerScratch.length = 0;
		hiddenCarrierScratch.length = 0;
		const radius = markerRadius();
		if (radius > 0) {
			const markerRadiusSq = radius * radius;
			for (let i = 0; i < trackedBelts.length; i++) {
				const machine = trackedBelts[i];
				if (machine.record.carried === null) continue;
				if (!withinMarkerRadius(machine, px, py, pz, markerRadiusSq)) {
					continue;
				}
				markerScratch.push(machine);
			}
			for (let i = 0; i < activeMachines.length; i++) {
				const machine = activeMachines[i];
				if (machine.kind !== MachineKind.Loader) continue;
				if (machine.record.carried === null) continue;
				if (!withinMarkerRadius(machine, px, py, pz, markerRadiusSq)) {
					continue;
				}
				hiddenCarrierScratch.push(machine);
			}
		}
		syncBeltItemVisuals(markerScratch, hiddenCarrierScratch);
	}

	const glidePhase = Math.min(1, Math.max(0, tickAccumulator / TICK_STEP_SEC));
	updateBeltItemPositions(glidePhase, dtSec);

	saveAccumulator += dtSec;
	if (saveAccumulator >= SAVE_INTERVAL_SEC) {
		saveAccumulator = 0;
		persistChangedMachines();
	}
}

function persistChangedMachines(): void {
	recordChangedMachines();
	scheduleFlush();
}

function recordChangedMachines(): void {
	for (const machine of tracked.values()) {
		if (machine.host !== null) continue;
		let saved = machine.saved;
		if (saved === null) {
			saved = createFingerprint();
			machine.saved = saved;
		}
		if (!syncFingerprint(machine.record, saved)) continue;
		updateMachineRecord(machine.x, machine.y, machine.z, machine.record);
	}
}

function writeIndexIfChanged(): void {
	const version = getTrackedVersion();
	if (version === savedIndexVersion) return;
	savedIndexVersion = version;
	saveMachineIndex(
		(function* () {
			for (const machine of tracked.values()) {
				if (machine.host !== null) continue;
				yield {
					x: machine.x,
					y: machine.y,
					z: machine.z,
					blockId: machine.blockId,
				};
			}
		})(),
	);
}

function runScheduledFlush(): void {
	flushScheduled = false;
	flushMachineStore();
	writeIndexIfChanged();
}

function scheduleFlush(): void {
	if (flushScheduled) return;
	flushScheduled = true;
	if (typeof requestIdleCallback === "function") {
		requestIdleCallback(runScheduledFlush, { timeout: 1000 });
	} else {
		setTimeout(runScheduledFlush, 0);
	}
}

const beltHopTicks = (blockId: number): number =>
	BELT_HOP_TICKS[blockId as keyof typeof BELT_HOP_TICKS] ?? 10;

function beltHop(
	stack: ItemStack,
	target: BeltNode,
	source: BeltNode,
	outputIndex: number,
): void {
	const owner = target.owner;
	if (owner === undefined) return;
	const targetMachine = owner as TrackedMachine;
	const sourceMachine = source.owner as TrackedMachine | undefined;
	let entryOx: number | undefined;
	let entryOz: number | undefined;
	if (sourceMachine !== undefined) {
		const [offX, offZ] =
			outputIndex === 1 && source.altOffset !== undefined
				? source.altOffset
				: facingDelta(source.facing);
		let relX: number | undefined;
		let relZ: number | undefined;
		if (sourceMachine.host !== null || targetMachine.host !== null) {
			if (sourceMachine.host === targetMachine.host) {
				relX = sourceMachine.lx + offX - targetMachine.lx;
				relZ = sourceMachine.lz + offZ - targetMachine.lz;
			}
		} else {
			relX = sourceMachine.x + offX - targetMachine.x;
			relZ = sourceMachine.z + offZ - targetMachine.z;
		}
		if (relX !== undefined && relZ !== undefined) {
			const [tdx, tdz] = facingDelta(target.facing);
			if (relX === 0 && relZ === 0 && offX === -tdx && offZ === -tdz) {
				entryOx = -tdx * 0.5;
				entryOz = -tdz * 0.5;
			} else {
				entryOx = relX - offX * 0.5;
				entryOz = relZ - offZ * 0.5;
			}
		}
	}
	noteBeltHop(stack, targetMachine, entryOx, entryOz);
}

function beltInsert(
	node: BeltNode,
	stack: ItemStack,
	outputIndex: number,
): number {
	if (outputIndex === 1 && node.altOffset !== undefined) {
		return tryInsertInto(
			node.x + node.altOffset[0],
			node.y,
			node.z + node.altOffset[1],
			stack,
		);
	}
	const delta = facingDelta(node.facing);
	return tryInsertInto(node.x + delta[0], node.y, node.z + delta[1], stack);
}

function runTickStep(skipWorldEdits: boolean): void {
	if (isBeltTopologyDirty()) rebuildTopology();

	powerCacheTimer -= TICK_STEP_SEC;
	if (powerCacheTimer <= 0) {
		powerCacheTimer = POWER_CACHE_SEC;
		refreshPower();
	}

	stepBeltsCompiled(beltOrder, 1, beltInsert, beltHop);

	for (let i = 0; i < activeMachines.length; i++) {
		const machine = activeMachines[i];
		if (skipWorldEdits && machine.kind === MachineKind.Drill) continue;
		if (machine.sleep > 0) {
			machine.sleep--;
			continue;
		}
		if (isBeltTopologyDirty() && tracked.get(machine.key) !== machine) continue;
		machine.sleep = tickMachine(machine, 1, machine.power);
	}
}

export function flushMachineRuntime(): void {
	recordChangedMachines();
	runScheduledFlush();
}

if (typeof window !== "undefined") {
	window.addEventListener("pagehide", flushMachineRuntime);
}

export function notifyMachineBlockBroken(
	x: number,
	y: number,
	z: number,
): void {
	tracked.delete(key(x, y, z));
	markTrackedSetChanged();
	forgetMachine(x, y, z);
}

export { invalidateMachineChunkAt } from "./MachineScan";

export function refreshTrackedMachine(
	x: number,
	y: number,
	z: number,
	blockId?: number,
): void {
	const entry = tracked.get(key(x, y, z));
	if (entry === undefined) return;
	if (blockId !== undefined) entry.blockId = blockId;
	entry.record =
		entry.host !== null
			? entry.host.getHostMachineRecord(
					entry.lx,
					entry.ly,
					entry.lz,
					entry.kind,
				)
			: getMachineRecord(x, y, z, entry.kind);
	entry.sleep = 0;
	markBeltTopologyDirty();
}

export function getLiveMachineRecord(
	x: number,
	y: number,
	z: number,
	kind: MachineKind,
): MachineRecord {
	const entry = tracked.get(key(x, y, z));
	if (entry !== undefined) {
		if (isSplitterBlock(entry.blockId)) {
			const anchor = splitterAnchorPos(
				x,
				y,
				z,
				entry.blockId,
				(ax, ay, az) => tracked.get(key(ax, ay, az))?.blockId,
			);
			if (anchor.x !== x || anchor.z !== z) {
				const anchorEntry = tracked.get(key(anchor.x, anchor.y, anchor.z));
				if (anchorEntry !== undefined) return anchorEntry.record;
			}
		}
		return entry.record;
	}
	const address = resolveMachineAddress(x, y, z);
	if (address.host !== null) {
		return address.host.getHostMachineRecord(
			address.lx,
			address.ly,
			address.lz,
			kind,
		);
	}
	return getMachineRecord(x, y, z, kind);
}

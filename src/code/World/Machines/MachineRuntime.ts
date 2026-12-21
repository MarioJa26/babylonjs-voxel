import type { Vec3 } from "@/code/Engine";
import {
	syncBeltItemVisuals,
	updateBeltItemPositions,
} from "./BeltItemVisuals";
import {
	type BeltNode,
	compileBelts,
	stepBeltsCompiled,
} from "./BeltSimulation";
import {
	BELT_HOP_TICKS,
	beltFacingForBlock,
	flushMachineStore,
	forgetMachine,
	getMachineRecord,
	loadMachineIndex,
	machineKindForBlock,
	peekMachineRecord,
	saveMachineIndex,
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

/**
 * Orchestrates the machine runtime: discovery (MachineScan), power
 * (MachinePower), per-machine work (MachineTick) and item transfer
 * (MachineTransfer), all sharing the tracked set in MachineState.
 *
 * Singleplayer-first, like `StationRuntime`: there is no server-side machine
 * simulation yet, so the client owns the state. Once discovered, machines
 * tick wherever they are - a factory keeps running while the player is away.
 */

const SAVE_INTERVAL_SEC = 2;

// ─── Topology cache ───
// The belt graph and the belt/machine lists are derived from the tracked set.
// Rebuilding them every 20 Hz tick is pure waste: they change only when a
// machine is added/removed/rotated.
/** Belts linked and ordered downstream-first (see compileBelts). */
let beltOrder: BeltNode[] = [];
/** Reused per rebuild so collecting the belts allocates only the nodes. */
const beltNodeScratch: BeltNode[] = [];

/** Every tracked belt (marker pass iterates this, not every machine kind). */
const trackedBelts: TrackedMachine[] = [];
/** Reused per marker sync so it allocates nothing. */
const markerScratch: TrackedMachine[] = [];

let saveAccumulator = 0;
/** Tracked-set version the saved machine index reflects (-1 = never). */
let savedIndexVersion = -1;
let flushScheduled = false;

/**
 * Fixed simulation step. Machines run at 20 Hz regardless of frame rate:
 * per-frame precision buys nothing for a belt or drill, and the step makes
 * the cost independent of refresh rate.
 */
const TICK_STEP_SEC = 1 / MACHINE_TICKS_PER_SECOND;
/** Bound catch-up work so a long frame cannot spiral. */
const MAX_STEPS_PER_FRAME = 4;
/** Power graph rebuild cadence (seconds). */
const POWER_CACHE_SEC = 1;
/** Belt marker reconcile cadence (seconds). */
const VISUAL_SYNC_SEC = 0.1;

let tickAccumulator = 0;
let powerCacheTimer = 0;
let visualSyncTimer = 0;
/** The persisted machine index is restored at most once per session. */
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
		trackedBelts.push(machine);
		// Every tracked belt is simulated, wherever it is: a factory keeps
		// running while the player is away. Only marker RENDERING is
		// radius-filtered (see the visual sync).
		beltNodeScratch.push({
			x: machine.x,
			y: machine.y,
			z: machine.z,
			blockId: machine.blockId,
			facing: beltFacingForBlock(machine.blockId) ?? machine.record.facing,
			record: machine.record,
			// Filled in by compileBelts; declared here so every node has the
			// same shape.
			next: null,
			progressPerTick: 0,
		});
	}
	beltOrder = compileBelts(beltNodeScratch, beltHopTicks);
	beltNodeScratch.length = 0;
}

/** Forget every tracked machine. Test/teardown helper. */
export function clearMachineTracking(): void {
	clearMachineState();
	clearPowerState();
	beltNodeScratch.length = 0;
	beltOrder = [];
	trackedBelts.length = 0;
	markerScratch.length = 0;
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

/**
 * Rebuild the tracked set from the persisted index.
 *
 * Runs once per session: a factory comes back instantly instead of waiting
 * for its chunks to be scanned. Records are the source of truth - an index
 * entry without a record (or with a no-longer-machine block) is dropped.
 */
function restoreMachineIndex(): void {
	if (indexRestored) return;
	indexRestored = true;

	for (const entry of loadMachineIndex()) {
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

export function tickMachineRuntime(dtSec: number, position: Vec3): void {
	if (dtSec <= 0) return;

	restoreMachineIndex();

	const px = Math.floor(position.x);
	const py = Math.floor(position.y);
	const pz = Math.floor(position.z);

	updateMachineScan(px, py, pz, dtSec);

	tickAccumulator = Math.min(
		tickAccumulator + dtSec,
		TICK_STEP_SEC * MAX_STEPS_PER_FRAME,
	);
	while (tickAccumulator >= TICK_STEP_SEC) {
		tickAccumulator -= TICK_STEP_SEC;
		runTickStep();
	}

	// Cheap 2D markers above belts that are carrying something. Reconciled at
	// 10 Hz, not per frame - nothing here needs frame precision. The marker
	// radius is its own setting: 0 hides markers without stopping the belts.
	visualSyncTimer += dtSec;
	if (visualSyncTimer >= VISUAL_SYNC_SEC) {
		visualSyncTimer = 0;

		// Lists are rebuilt lazily by the tick step; make sure they are current.
		if (isBeltTopologyDirty()) rebuildTopology();

		markerScratch.length = 0;
		const radius = markerRadius();
		if (radius > 0) {
			const markerRadiusSq = radius * radius;
			for (let i = 0; i < trackedBelts.length; i++) {
				const machine = trackedBelts[i];
				// Empty belts have no marker; the reconcile only needs carriers.
				if (machine.record.carried === null) continue;
				const dx = machine.x - px;
				const dy = machine.y - py;
				const dz = machine.z - pz;
				if (dx * dx + dy * dy + dz * dz > markerRadiusSq) continue;
				markerScratch.push(machine);
			}
		}
		syncBeltItemVisuals(markerScratch);
	}

	// Glide: positions follow the belt progress every frame; the (more
	// expensive) marker reconcile above stays at 10 Hz.
	updateBeltItemPositions();

	saveAccumulator += dtSec;
	if (saveAccumulator >= SAVE_INTERVAL_SEC) {
		saveAccumulator = 0;
		persistChangedMachines();
	}
}

/**
 * Persist only machines whose state changed since the last write.
 *
 * Change detection compares numbers into a per-machine fingerprint (no string
 * building). The localStorage write itself - one synchronous setItem of the
 * whole store - is deferred to an idle slot so it does not land in a frame;
 * pagehide still flushes synchronously.
 */
function persistChangedMachines(): void {
	recordChangedMachines();
	scheduleFlush();
}

/** Copy every machine whose fingerprint changed into the in-memory store. */
function recordChangedMachines(): void {
	for (const machine of tracked.values()) {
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
	// The index is what makes the next load instant: every tracked machine's
	// position and block id, restored without any chunk scan. It only changes
	// when the tracked set does, so most saves skip it.
	const version = getTrackedVersion();
	if (version === savedIndexVersion) return;
	savedIndexVersion = version;
	saveMachineIndex(
		(function* () {
			for (const machine of tracked.values()) {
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

/** Hoisted so the tick step allocates no closures. */
function beltInsert(node: BeltNode, stack: ItemStack): number {
	const delta = facingDelta(node.facing);
	return tryInsertInto(node.x + delta[0], node.y, node.z + delta[1], stack);
}

/** One 20 Hz simulation step over every tracked machine. */
function runTickStep(): void {
	// Lists and belt graph are derived from the tracked set: refresh first.
	if (isBeltTopologyDirty()) rebuildTopology();

	// Power supply is re-evaluated once a second; the component layout itself
	// only changes with the tracked set (see refreshPower).
	powerCacheTimer -= TICK_STEP_SEC;
	if (powerCacheTimer <= 0) {
		powerCacheTimer = POWER_CACHE_SEC;
		refreshPower();
	}

	// Belts move as one queue, downstream-first: a full line advances together
	// and extending or removing a belt reorders on the next step.
	stepBeltsCompiled(beltOrder, 1, beltInsert);

	for (let i = 0; i < activeMachines.length; i++) {
		const machine = activeMachines[i];
		// Blocked machines skip ticks until something wakes them (see
		// tickMachine); counting down is all they cost.
		if (machine.sleep > 0) {
			machine.sleep--;
			continue;
		}
		// A machine broken mid-step (a drill mined it) must not tick again.
		if (isBeltTopologyDirty() && tracked.get(machine.key) !== machine) continue;
		machine.sleep = tickMachine(machine, 1, machine.power);
	}
}

/** Synchronous save (pagehide / teardown): no idle deferral. */
export function flushMachineRuntime(): void {
	recordChangedMachines();
	runScheduledFlush();
}

if (typeof window !== "undefined") {
	window.addEventListener("pagehide", flushMachineRuntime);
}

/** Called when a machine block is broken, so no stale record lingers. */
export function notifyMachineBlockBroken(
	x: number,
	y: number,
	z: number,
): void {
	tracked.delete(key(x, y, z));
	markTrackedSetChanged();
	forgetMachine(x, y, z);
}

/** Force a chunk to be rescanned (a machine was just placed in it). */
export { invalidateMachineChunkAt } from "./MachineScan";

/** Reload a tracked machine after an external write to the store. */
export function refreshTrackedMachine(
	x: number,
	y: number,
	z: number,
	blockId?: number,
): void {
	const entry = tracked.get(key(x, y, z));
	if (entry === undefined) return;
	// A belt rotation replaces the block id; without this the entry keeps
	// ticking the old direction until a rescan re-adds it.
	if (blockId !== undefined) entry.blockId = blockId;
	entry.record = getMachineRecord(x, y, z, entry.kind);
	entry.sleep = 0;
	markBeltTopologyDirty();
}

/**
 * Live record for a position: the tracked instance (in-memory truth, saved on
 * the runtime cadence) when tracked, otherwise the stored copy.
 */
export function getLiveMachineRecord(
	x: number,
	y: number,
	z: number,
	kind: MachineKind,
): MachineRecord {
	return tracked.get(key(x, y, z))?.record ?? getMachineRecord(x, y, z, kind);
}

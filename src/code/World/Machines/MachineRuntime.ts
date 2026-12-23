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
/**
 * Loaders currently holding a stack, handed to the marker sync so a marker
 * transfers belt -> loader -> belt instead of being recreated at each belt.
 */
const hiddenCarrierScratch: TrackedMachine[] = [];
/** Scratch for host-local -> world conversion in the marker radius check. */
const markerWorldPoint = { x: 0, y: 0, z: 0 };

/** Host-aware marker-radius check shared by the belt and loader passes. */
function withinMarkerRadius(
	machine: TrackedMachine,
	px: number,
	py: number,
	pz: number,
	markerRadiusSq: number,
): boolean {
	// Host machines use runtime coordinates far outside the world: compare
	// against where the host actually is.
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
		const facing =
			beltFacingForBlock(machine.blockId) ??
			splitterFacingForBlock(machine.blockId) ??
			machine.record.facing;
		// Splitter pairing: the partner cell (a same-facing splitter to
		// the anchor's right) is not a node of its own — the anchor node
		// aliases it and gains a second output. An unpaired splitter
		// (partner missing or untracked) simulates as a plain belt.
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
		// Every tracked belt is simulated, wherever it is: a factory keeps
		// running while the player is away. Only marker RENDERING is
		// radius-filtered (see the visual sync).
		beltNodeScratch.push({
			x: machine.x,
			y: machine.y,
			z: machine.z,
			blockId: machine.blockId,
			facing,
			record: machine.record,
			// Filled in by compileBelts; declared here so every node has the
			// same shape.
			next: null,
			nextAlt: null,
			altOffset,
			aliasPos,
			progressPerTick: 0,
			// Opaque to the sim; forwarded by the hop callback so markers
			// rebind to the exact machine that received the stack.
			owner: machine,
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
		// Host machines are restored with their host, never from the world index.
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
	/**
	 * Multiplayer: the server owns the world blocks, so drills (the only
	 * machine that edits the world) are not ticked client-side. Everything
	 * else runs from records and keeps belts moving.
	 */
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

	// Cheap 2D markers above belts that are carrying something. Reconciled at
	// 10 Hz, not per frame - nothing here needs frame precision. The marker
	// radius is its own setting: 0 hides markers without stopping the belts.
	visualSyncTimer += dtSec;
	if (visualSyncTimer >= VISUAL_SYNC_SEC) {
		visualSyncTimer = 0;

		// Lists are rebuilt lazily by the tick step; make sure they are current.
		if (isBeltTopologyDirty()) rebuildTopology();

		markerScratch.length = 0;
		hiddenCarrierScratch.length = 0;
		const radius = markerRadius();
		if (radius > 0) {
			const markerRadiusSq = radius * radius;
			for (let i = 0; i < trackedBelts.length; i++) {
				const machine = trackedBelts[i];
				// Empty belts have no marker; the reconcile only needs carriers.
				if (machine.record.carried === null) continue;
				if (!withinMarkerRadius(machine, px, py, pz, markerRadiusSq)) {
					continue;
				}
				markerScratch.push(machine);
			}
			// Loaders between belts hand their stack (and its marker)
			// over: present them so the marker hides in transit instead
			// of being disposed and recreated at the next belt.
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

	// Glide: positions follow the belt progress every frame, extrapolated
	// by the fraction of a sim tick elapsed since the last step so the
	// 20 Hz sim does not step the visuals; the (more expensive) marker
	// reconcile above stays at 10 Hz.
	const glidePhase = Math.min(1, Math.max(0, tickAccumulator / TICK_STEP_SEC));
	updateBeltItemPositions(glidePhase, dtSec);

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
		// Host-owned records live (and save) with their host, not the store.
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
	// The index is what makes the next load instant: every tracked machine's
	// position and block id, restored without any chunk scan. It only changes
	// when the tracked set does, so most saves skip it.
	const version = getTrackedVersion();
	if (version === savedIndexVersion) return;
	savedIndexVersion = version;
	saveMachineIndex(
		(function* () {
			for (const machine of tracked.values()) {
				// Host machines are restored with their host, not from the index.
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

/**
 * Hoisted so the tick step allocates no closures. A belt-to-belt hop hands
 * the stack's marker the exact machine that received it (see noteBeltHop).
 */
function beltHop(stack: ItemStack, target: BeltNode): void {
	const owner = target.owner;
	if (owner !== undefined) noteBeltHop(stack, owner as TrackedMachine);
}

/** Hoisted so the tick step allocates no closures. */
function beltInsert(
	node: BeltNode,
	stack: ItemStack,
	outputIndex: number,
): number {
	// A splitter's alt output cell is the partner cell pushed forward;
	// altOffset is relative to the anchor, so it gives that cell directly.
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

/** One 20 Hz simulation step over every tracked machine. */
function runTickStep(skipWorldEdits: boolean): void {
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
	stepBeltsCompiled(beltOrder, 1, beltInsert, beltHop);

	for (let i = 0; i < activeMachines.length; i++) {
		const machine = activeMachines[i];
		// Multiplayer: mining edits server-owned blocks, so drills wait for a
		// server-side machine simulation (the rest only moves records).
		if (skipWorldEdits && machine.kind === MachineKind.Drill) continue;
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
	const entry = tracked.get(key(x, y, z));
	if (entry !== undefined) {
		// A splitter's partner cell shares the anchor's record (the pair
		// is one logical belt); resolve so UI/interactions on either cell
		// see the carried stack and parity.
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
	// Not tracked: boat machines read from their host's record map.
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

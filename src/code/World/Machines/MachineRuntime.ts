import type { Vec3 } from "@/code/Engine";
import { type Recipe, Recipes } from "@/code/Player/Crafting/CraftingManager";
import {
	getDroppedBlockId,
	getOnBlockBroken,
} from "@/code/Player/Hud/BlockHighlight/BreakingBlockHandler";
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
import {
	deleteBlock,
	getBlockByWorldCoords,
	getBlockStateByWorldCoords,
} from "@/code/World/Chunk/ChunkLoadingSystem";
import { SETTING_PARAMS } from "@/code/World/Settings/SETTINGS_PARAMS";
import { BlockType } from "@/code/World/Texture/BlockType";
import { getBlockRequiredLevel } from "@/code/World/Texture/TextureDefinitions";
import { syncBeltItemVisuals } from "./BeltItemVisuals";
import {
	type BeltNode,
	beltKey,
	downstreamFirstOrder,
	stepBelts,
} from "./BeltSimulation";
import {
	BELT_HOP_TICKS,
	beltFacingForBlock,
	DRILL_SPECS,
	flushMachineStore,
	forgetMachine,
	getMachineRecord,
	isMachineBlock,
	machineKindForBlock,
	saveMachineRecord,
	updateMachineRecord,
} from "./MachineManager";
import {
	facingDelta,
	GENERATOR_POWER,
	type ItemStack,
	MACHINE_POWER_DEMAND,
	MACHINE_TICKS_PER_SECOND,
	MachineKind,
	type MachineRecord,
	powerFactor,
} from "./MachineTypes";

/**
 * Drives every loaded factory machine: drills mine, belts carry, loaders move,
 * assemblers craft and generators feed the cable network.
 *
 * Singleplayer-first, like `StationRuntime`: there is no server-side machine
 * simulation yet, so the client owns the state. Only machines near the player
 * tick; a factory on the other side of the world costs nothing.
 */

/** Largest scan radius the setting allows; the sweep cursor wraps within it. */
const MAX_SCAN_RADIUS = 48;
const SAVE_INTERVAL_SEC = 2;

/**
 * Active scan radius from the persisted setting (8..48 blocks). This is the
 * range in which machines tick AND their belt item markers render.
 */
function scanRadius(): number {
	const value = SETTING_PARAMS.MACHINE_SCAN_RADIUS;
	if (!Number.isFinite(value)) return 32;
	return Math.max(8, Math.min(MAX_SCAN_RADIUS, Math.round(value)));
}

export interface TrackedMachine {
	x: number;
	y: number;
	z: number;
	blockId: number;
	kind: MachineKind;
	record: MachineRecord;
	/** Signature of the record as last persisted ("" = never). */
	savedSignature: string;
}

/**
 * Cheap fingerprint of the persisted parts of a record.
 *
 * Progress fractions and carried progress are excluded on purpose: they
 * change every tick but are not worth a localStorage write. Anything that
 * changes what a save would restore is included.
 */
function machineSignature(record: MachineRecord): string {
	const stack = (value: ItemStack | null): string =>
		value === null ? "-" : `${value.itemId}x${value.stackSize}`;
	return [
		record.facing,
		record.burnRemaining,
		record.progress,
		record.targetId,
		stack(record.carried),
		stack(record.output),
		stack(record.fuel),
		record.inputs.map(stack).join(","),
	].join("|");
}

const tracked = new Map<string, TrackedMachine>();
let saveAccumulator = 0;
/** Rolling Y-layer cursor for the incremental scan (see rescan). */
let scanLayerY = -MAX_SCAN_RADIUS;
/** Frames between scan layers (see rescan). */
const SCAN_FRAMES_PER_LAYER = 3;
let scanFrameCounter = 0;
/** Block-presence re-validation cadence for tracked machines (seconds). */
const VALIDATE_INTERVAL_SEC = 1;
let validationTimer = 0;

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

// ─── Belt topology cache ───
// Rebuilding the belt map and re-sorting the downstream order every 20 Hz
// tick is pure waste: topology only changes when a belt is added, removed,
// rotated, or enters/leaves the tracked area.
const beltNodes = new Map<string, BeltNode>();
let beltOrder: string[] = [];
let beltTopologyDirty = true;

function markBeltTopologyDirty(): void {
	beltTopologyDirty = true;
}

function rebuildBeltGraph(): void {
	beltTopologyDirty = false;
	beltNodes.clear();
	for (const machine of tracked.values()) {
		if (machine.kind !== MachineKind.Belt) continue;
		beltNodes.set(beltKey(machine.x, machine.y, machine.z), {
			x: machine.x,
			y: machine.y,
			z: machine.z,
			blockId: machine.blockId,
			facing: beltFacingForBlock(machine.blockId) ?? machine.record.facing,
			record: machine.record,
		});
	}
	beltOrder = downstreamFirstOrder(beltNodes);
}

function key(x: number, y: number, z: number): string {
	return `${x},${y},${z}`;
}

/** Forget every tracked machine. Test/teardown helper. */
export function clearMachineTracking(): void {
	tracked.clear();
	beltNodes.clear();
	beltOrder = [];
	beltTopologyDirty = true;
	validationTimer = 0;
	saveAccumulator = 0;
	scanLayerY = -MAX_SCAN_RADIUS;
	tickAccumulator = 0;
	powerCacheTimer = 0;
	powerCache = new Map();
	visualSyncTimer = 0;
}

export function getTrackedMachines(): readonly TrackedMachine[] {
	return [...tracked.values()];
}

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
let powerCache = new Map<string, number>();
let visualSyncTimer = 0;

export function tickMachineRuntime(dtSec: number, position: Vec3): void {
	if (dtSec <= 0) return;

	const px = Math.floor(position.x);
	const py = Math.floor(position.y);
	const pz = Math.floor(position.z);

	rescan(px, py, pz);
	prune(px, py, pz, dtSec);

	tickAccumulator = Math.min(
		tickAccumulator + dtSec,
		TICK_STEP_SEC * MAX_STEPS_PER_FRAME,
	);
	while (tickAccumulator >= TICK_STEP_SEC) {
		tickAccumulator -= TICK_STEP_SEC;
		runTickStep();
	}

	// Cheap 2D markers above belts that are carrying something. Reconciled at
	// 10 Hz, not per frame - nothing here needs frame precision.
	visualSyncTimer += dtSec;
	if (visualSyncTimer >= VISUAL_SYNC_SEC) {
		visualSyncTimer = 0;
		syncBeltItemVisuals(
			(function* () {
				for (const machine of tracked.values()) {
					if (machine.kind !== MachineKind.Belt) continue;
					yield {
						x: machine.x,
						y: machine.y,
						z: machine.z,
						carried: machine.record.carried,
					};
				}
			})(),
		);
	}

	saveAccumulator += dtSec;
	if (saveAccumulator >= SAVE_INTERVAL_SEC) {
		saveAccumulator = 0;
		persistChangedMachines();
	}
}

/** Persist only machines whose state changed since the last write. */
function persistChangedMachines(): void {
	for (const machine of tracked.values()) {
		const signature = machineSignature(machine.record);
		if (signature === machine.savedSignature) continue;
		machine.savedSignature = signature;
		updateMachineRecord(machine.x, machine.y, machine.z, machine.record);
	}
	flushMachineStore();
}

/** One 20 Hz simulation step over every tracked machine. */
function runTickStep(): void {
	// The power graph is a connected-component flood fill over cables; it only
	// changes when blocks are placed or broken, so rebuild it once per second.
	powerCacheTimer -= TICK_STEP_SEC;
	if (powerCacheTimer <= 0) {
		powerCacheTimer = POWER_CACHE_SEC;
		powerCache = computePowerNetworks();
	}

	// Belts move as one queue, downstream-first: a full line advances together
	// and extending or removing a belt reorders on the next step. The graph and
	// order are cached and only rebuilt when the topology changed.
	if (beltTopologyDirty) rebuildBeltGraph();
	stepBelts(
		beltNodes,
		1,
		(blockId) => BELT_HOP_TICKS[blockId as keyof typeof BELT_HOP_TICKS] ?? 10,
		(node, stack) => {
			const [dx, dz] = facingDelta(node.facing);
			return tryInsertInto(node.x + dx, node.y, node.z + dz, stack);
		},
		beltOrder,
	);

	for (const machine of tracked.values()) {
		if (machine.kind === MachineKind.Cable) continue;
		// Belts are advanced together above.
		if (machine.kind === MachineKind.Belt) continue;
		tickMachine(
			machine,
			1,
			powerCache.get(key(machine.x, machine.y, machine.z)) ?? 0,
		);
	}
}

export function flushMachineRuntime(): void {
	persistChangedMachines();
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
	markBeltTopologyDirty();
	forgetMachine(x, y, z);
}

// ─── Scanning ───

/**
 * Find machine blocks near the player, one Y layer per frame.
 *
 * A full 33^3 scan is ~36k block lookups - far too much for one frame (it
 * showed up as ~19 ms in the blockTicks profile). Sweeping one layer per
 * frame costs ~1k lookups and still covers the whole volume every ~33
 * frames, faster than the player can walk out of it.
 */
function rescan(px: number, py: number, pz: number): void {
	// A layer costs (2r+1)^2 block lookups - 4.2k at the default radius 32.
	// Scanning every third frame still covers the volume in under two
	// seconds, far faster than the player can build or walk out of it.
	scanFrameCounter++;
	if (scanFrameCounter < SCAN_FRAMES_PER_LAYER) return;
	scanFrameCounter = 0;

	const r = scanRadius();

	// Cursor sweeps one Y layer per frame; re-anchor if the radius changed.
	if (scanLayerY < -r || scanLayerY > r) scanLayerY = -r;

	const y = py + scanLayerY;
	scanLayerY = scanLayerY >= r ? -r : scanLayerY + 1;

	for (let dz = -r; dz <= r; dz++) {
		for (let dx = -r; dx <= r; dx++) {
			const x = px + dx;
			const z = pz + dz;

			const blockId = getBlockByWorldCoords(x, y, z);
			if (blockId === 0 || blockId === undefined) continue;
			if (!isMachineBlock(blockId)) continue;

			const kind = machineKindForBlock(blockId);
			if (kind === undefined) continue;

			const k = key(x, y, z);
			if (tracked.has(k)) continue;

			// Facing comes from the block: directional belts encode it in the
			// id (arrow baked per direction), everything else in block state
			// (the machine shape rotates with it).
			const record = getMachineRecord(x, y, z, kind);
			record.facing = (beltFacingForBlock(blockId) ??
				getBlockStateByWorldCoords(x, y, z) & 3) as typeof record.facing;

			markBeltTopologyDirty();
			tracked.set(k, {
				x,
				y,
				z,
				blockId,
				kind,
				record,
				savedSignature: "",
			});
		}
	}
}

function prune(px: number, py: number, pz: number, dtSec: number): void {
	if (tracked.size === 0) return;
	const r = scanRadius() + 2;

	// Block-presence re-validation is a world lookup per machine. Broken
	// machines are rare, so check once a second instead of every frame;
	// distance pruning below stays per frame (pure arithmetic).
	validationTimer -= dtSec;
	const validate = validationTimer <= 0;
	if (validate) validationTimer = VALIDATE_INTERVAL_SEC;

	for (const [k, machine] of tracked) {
		// A broken machine must stop ticking even when still in range.
		if (
			validate &&
			getBlockByWorldCoords(machine.x, machine.y, machine.z) !== machine.blockId
		) {
			updateMachineRecord(machine.x, machine.y, machine.z, machine.record);
			forgetMachine(machine.x, machine.y, machine.z);
			tracked.delete(k);
			markBeltTopologyDirty();
			continue;
		}
		const dx = machine.x - px;
		const dy = machine.y - py;
		const dz = machine.z - pz;
		if (Math.abs(dx) <= r && Math.abs(dy) <= r && Math.abs(dz) <= r) continue;
		updateMachineRecord(machine.x, machine.y, machine.z, machine.record);
		tracked.delete(k);
		markBeltTopologyDirty();
	}
}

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

// ─── Power ───

/**
 * Factor per machine position from the cable network it touches.
 *
 * Cables form connected components; a component's supply is the output of
 * burning generators adjacent to it, its demand the draw of adjacent machines.
 * Machines not touching a cable get 0 and fall back to their own fuel.
 */
function computePowerNetworks(): Map<string, number> {
	const result = new Map<string, number>();

	const cablePositions = new Map<string, TrackedMachine>();
	for (const machine of tracked.values()) {
		if (machine.kind === MachineKind.Cable) {
			cablePositions.set(key(machine.x, machine.y, machine.z), machine);
		}
	}
	if (cablePositions.size === 0) return result;

	const visited = new Set<string>();
	const neighbors: ReadonlyArray<readonly [number, number, number]> = [
		[0, 0, 1],
		[1, 0, 0],
		[0, 0, -1],
		[-1, 0, 0],
		[0, 1, 0],
		[0, -1, 0],
	];

	for (const [startKey, start] of cablePositions) {
		if (visited.has(startKey)) continue;

		// Flood the cable component.
		const component: TrackedMachine[] = [];
		const queue = [start];
		visited.add(startKey);
		while (queue.length > 0) {
			const cable = queue.pop() as TrackedMachine;
			component.push(cable);
			for (const [ox, oy, oz] of neighbors) {
				const nk = key(cable.x + ox, cable.y + oy, cable.z + oz);
				const next = cablePositions.get(nk);
				if (next === undefined || visited.has(nk)) continue;
				visited.add(nk);
				queue.push(next);
			}
		}

		// Machines and generators touching this component.
		const members = new Map<string, TrackedMachine>();
		for (const cable of component) {
			for (const [ox, oy, oz] of neighbors) {
				const nk = key(cable.x + ox, cable.y + oy, cable.z + oz);
				const machine = tracked.get(nk);
				if (machine !== undefined) members.set(nk, machine);
			}
		}

		let supply = 0;
		let demand = 0;
		for (const machine of members.values()) {
			if (machine.kind === MachineKind.Generator) {
				if (machine.record.burnRemaining > 0) supply += GENERATOR_POWER;
			} else {
				demand += MACHINE_POWER_DEMAND[machine.kind];
			}
		}

		const factor = powerFactor(supply, demand);
		for (const [k, machine] of members) {
			if (
				machine.kind === MachineKind.Generator ||
				machine.kind === MachineKind.Cable
			)
				continue;
			result.set(k, factor);
		}
	}

	return result;
}

// ─── Per-machine tick ───

function tickMachine(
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

const ASSEMBLER_TICKS_PER_CRAFT = 60;

// ─── Transfer helpers ───

/**
 * Live record for a position: the tracked instance when one exists (it owns
 * the in-memory truth and is persisted on the runtime cadence), otherwise a
 * store copy committed immediately.
 */
function getLiveRecord(
	x: number,
	y: number,
	z: number,
	kind: MachineKind,
): { record: MachineRecord; commit: () => void } {
	const entry = tracked.get(key(x, y, z));
	if (entry !== undefined) {
		return { record: entry.record, commit: () => {} };
	}
	const record = getMachineRecord(x, y, z, kind);
	return { record, commit: () => saveMachineRecord(x, y, z, record) };
}

/**
 * Try to insert `stack` into whatever block is at (x, y, z): a belt, a machine
 * input/fuel, a station input, or a crate.
 *
 * Returns how many items were accepted - a belt takes the whole stack, the
 * other sinks take one per call. Callers subtract exactly what was accepted,
 * so a partial transfer can never delete items.
 */
function tryInsertInto(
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
		const { record: target, commit } = getLiveRecord(x, y, z, kind);
		if (target.carried !== null) return 0;
		target.carried = { ...stack };
		commit();
		return stack.stackSize;
	}

	if (
		kind === MachineKind.Assembler ||
		kind === MachineKind.Drill ||
		kind === MachineKind.Generator
	) {
		const { record: target, commit } = getLiveRecord(x, y, z, kind);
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
			commit();
			return 1;
		}

		if (kind === MachineKind.Assembler) {
			for (let i = 0; i < target.inputs.length; i++) {
				const slot = target.inputs[i];
				if (slot === null) {
					target.inputs[i] = { itemId: stack.itemId, stackSize: 1 };
					commit();
					return 1;
				}
				if (slot.itemId === stack.itemId && slot.stackSize < maxStack) {
					slot.stackSize++;
					commit();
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
function tryExtractFrom(x: number, y: number, z: number): ItemStack | null {
	const blockId = getBlockByWorldCoords(x, y, z);
	if (blockId === 0 || blockId === undefined) return null;

	const kind = machineKindForBlock(blockId);
	if (kind === undefined) return null;

	const { record, commit } = getLiveRecord(x, y, z, kind);
	const source = kind === MachineKind.Belt ? record.carried : record.output;
	if (source === null) return null;

	const taken: ItemStack = { itemId: source.itemId, stackSize: 1 };
	source.stackSize--;
	if (source.stackSize <= 0) {
		if (kind === MachineKind.Belt) record.carried = null;
		else record.output = null;
	}
	commit();
	return taken;
}

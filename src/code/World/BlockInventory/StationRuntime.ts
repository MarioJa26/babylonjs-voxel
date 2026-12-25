import type { Vec3 } from "@/code/Engine";
import { getItemMaxStack } from "@/code/Player/Inventory/ItemRegistry";
import { getBlockByWorldCoords } from "@/code/World/Chunk/ChunkLoadingSystem";
import {
	forgetStation,
	getStationState,
	isStationBlock,
	saveStationState,
	stationKindForBlock,
} from "./StationManager";
import type { StationKind, StationState } from "./StationTypes";
import { findStationRecipe, isLit, tickStation } from "./StationTypes";


const SCAN_RADIUS = 6;
const SAVE_INTERVAL_SEC = 2;

export interface TrackedStation {
	x: number;
	y: number;
	z: number;
	kind: StationKind;
	state: StationState;
}

const tracked = new Map<string, TrackedStation>();
let saveAccumulator = 0;
let onChanged: (() => void) | null = null;
let onWhetstoneRepair: (() => void) | null = null;

function key(x: number, y: number, z: number): string {
	return `${x},${y},${z}`;
}

export function setStationChangeHandler(handler: (() => void) | null): void {
	onChanged = handler;
}

export function clearStationTracking(): void {
	tracked.clear();
	saveAccumulator = 0;
	onChanged = null;
	onWhetstoneRepair = null;
	lastScanX = Number.NaN;
	lastScanY = Number.NaN;
	lastScanZ = Number.NaN;
	lastScanTime = 0;
}

export function getTrackedStations(): readonly TrackedStation[] {
	return [...tracked.values()];
}

export function tickStationRuntime(dtSec: number, position: Vec3): void {
	if (dtSec <= 0) return;

	const px = Math.floor(position.x);
	const py = Math.floor(position.y);
	const pz = Math.floor(position.z);

	rescan(px, py, pz);
	prune(px, py, pz);

	const ticks = dtSec * 20;
	let anyChanged = false;

	for (const station of tracked.values()) {
		const recipe = findStationRecipe(
			station.kind,
			station.state.input?.itemId ?? 0,
		);
		const maxOutputStack =
			recipe === undefined ? undefined : getItemMaxStack(recipe.resultId);

		const result = tickStation(
			station.state,
			ticks,
			Number.POSITIVE_INFINITY,
			maxOutputStack,
		);
		if (result.completed && station.kind === "whetstone") {
			onWhetstoneRepair?.();
		}
		if (result.changed) anyChanged = true;
	}

	saveAccumulator += dtSec;
	if (saveAccumulator >= SAVE_INTERVAL_SEC) {
		saveAccumulator = 0;
		for (const station of tracked.values()) {
			saveStationState(station.x, station.y, station.z, station.state);
		}
	}

	if (anyChanged) onChanged?.();
}

export function setWhetstoneRepairHandler(handler: (() => void) | null): void {
	onWhetstoneRepair = handler;
}

const RESCAN_INTERVAL_MS = 1000;
let lastScanX = Number.NaN;
let lastScanY = Number.NaN;
let lastScanZ = Number.NaN;
let lastScanTime = 0;

function rescan(px: number, py: number, pz: number): void {
	const now = Date.now();
	if (
		px === lastScanX &&
		py === lastScanY &&
		pz === lastScanZ &&
		now - lastScanTime < RESCAN_INTERVAL_MS
	) {
		return;
	}
	lastScanX = px;
	lastScanY = py;
	lastScanZ = pz;
	lastScanTime = now;

	const r = SCAN_RADIUS;
	for (let dy = -r; dy <= r; dy++) {
		const y = py + dy;
		for (let dz = -r; dz <= r; dz++) {
			for (let dx = -r; dx <= r; dx++) {
				const x = px + dx;
				const z = pz + dz;

				const blockId = getBlockByWorldCoords(x, y, z);
				if (blockId === 0 || blockId === undefined) continue;
				if (!isStationBlock(blockId)) continue;

				const kind = stationKindForBlock(blockId);
				if (kind === undefined) continue;

				const k = key(x, y, z);
				if (tracked.has(k)) continue;

				tracked.set(k, {
					x,
					y,
					z,
					kind,
					state: getStationState(x, y, z, kind),
				});
			}
		}
	}
}

function prune(px: number, py: number, pz: number): void {
	if (tracked.size === 0) return;
	const r = SCAN_RADIUS + 2;
	for (const [k, station] of tracked) {
		const dx = station.x - px;
		const dy = station.y - py;
		const dz = station.z - pz;
		if (Math.abs(dx) <= r && Math.abs(dy) <= r && Math.abs(dz) <= r) continue;
		saveStationState(station.x, station.y, station.z, station.state);
		tracked.delete(k);
	}
}

export function flushStationRuntime(): void {
	for (const station of tracked.values()) {
		saveStationState(station.x, station.y, station.z, station.state);
	}
}

if (typeof window !== "undefined") {
	window.addEventListener("pagehide", flushStationRuntime);
}

export function notifyStationBlockBroken(
	x: number,
	y: number,
	z: number,
): void {
	const k = key(x, y, z);
	const station = tracked.get(k);
	if (station !== undefined) {
		tracked.delete(k);
	}
	forgetStation(x, y, z);
}

export { isLit };

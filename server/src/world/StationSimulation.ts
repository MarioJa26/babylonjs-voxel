
import {
	findStationRecipe,
	type ItemStack,
	isLit,
	MAX_STATION_OUTPUT_STACK,
	PHASE_3A_STATION_KINDS,
	type StationKind,
	type StationState,
	tickStation,
} from "@/code/World/BlockInventory/StationTypes.ts";
import type {
	PersistedStation,
	ServerWorldStorage,
} from "./ServerWorldStorage.ts";

export const MAX_STATION_ITEM_ID = 65535;
export const MAX_STATION_STACK = 1024;

export const SLOT_INPUT = 0;
export const SLOT_FUEL = 1;
export const SLOT_RESULT = 2;

export const STATION_TICK_MS = 50;

const STATION_SAVE_INTERVAL_TICKS = 40;

export interface ServerStation {
	x: number;
	y: number;
	z: number;
	version: number;
	kind: StationKind;
	capTier: number;
	input: ItemStack | null;
	fuel: ItemStack | null;
	output: ItemStack | null;
	smeltProgress: number;
	burnRemaining: number;
}

export function stationKey(x: number, y: number, z: number): string {
	return `${x},${y},${z}`;
}

function normalizeStack(itemId: number, stackSize: number): ItemStack | null {
	if (
		!Number.isInteger(itemId) ||
		itemId < 0 ||
		itemId > MAX_STATION_ITEM_ID ||
		!Number.isInteger(stackSize) ||
		stackSize < 0 ||
		stackSize > MAX_STATION_STACK ||
		itemId === 0 ||
		stackSize === 0
	) {
		return null;
	}
	return { itemId, stackSize };
}

function restoreStack(
	value: { itemId: number; stackSize: number } | undefined,
): ItemStack | null {
	if (value === undefined) return null;
	return normalizeStack(value.itemId, value.stackSize);
}

export class ServerStationStore {
	private readonly stations = new Map<string, ServerStation>();
	private readonly active = new Set<string>();
	private readonly dirty = new Set<string>();
	private saveCountdown = STATION_SAVE_INTERVAL_TICKS;

	constructor(
		private readonly storage: ServerWorldStorage,
		private readonly maxStackForItem: (itemId: number) => number = () =>
			MAX_STATION_OUTPUT_STACK,
	) {}

	async open(
		x: number,
		y: number,
		z: number,
		kind: StationKind,
	): Promise<ServerStation> {
		const key = stationKey(x, y, z);
		const live = this.stations.get(key);
		if (live !== undefined) return live;

		let restored: PersistedStation | null = null;
		try {
			restored = await this.storage.loadStation(x, y, z);
		} catch (error) {
			console.error(`[StationStore] load failed for ${key}:`, error);
		}

		const station: ServerStation = {
			x,
			y,
			z,
			version: restored?.version ?? 0,
			kind,
			capTier: restored?.capTier ?? 0,
			input: restoreStack(restored?.input),
			fuel: restoreStack(restored?.fuel),
			output: restoreStack(restored?.output),
			smeltProgress: restored?.smeltProgress ?? 0,
			burnRemaining: restored?.burnRemaining ?? 0,
		};

		this.stations.set(key, station);
		this.refreshActivity(key, station);
		return station;
	}

	get(x: number, y: number, z: number): ServerStation | undefined {
		return this.stations.get(stationKey(x, y, z));
	}

	setSlot(
		x: number,
		y: number,
		z: number,
		slot: number,
		itemId: number,
		stackSize: number,
	): {
		station: ServerStation | null;
		rejected: "notfound" | "badslot" | "readonly" | null;
	} {
		const key = stationKey(x, y, z);
		const station = this.stations.get(key);
		if (station === undefined) return { station: null, rejected: "notfound" };
		if (!Number.isInteger(slot) || slot < SLOT_INPUT || slot > SLOT_RESULT) {
			return { station: null, rejected: "badslot" };
		}
		if (slot === SLOT_RESULT) return { station: null, rejected: "readonly" };

		const stack = normalizeStack(itemId, stackSize);
		if (slot === SLOT_INPUT) station.input = stack;
		else station.fuel = stack;

		station.smeltProgress = 0;

		station.version = (station.version + 1) >>> 0;
		this.refreshActivity(key, station);
		this.dirty.delete(key);
		void this.persist(station);
		return { station, rejected: null };
	}

	claimResult(
		x: number,
		y: number,
		z: number,
	): {
		station: ServerStation | null;
		claimed: ItemStack | null;
		rejected: "notfound" | null;
	} {
		const key = stationKey(x, y, z);
		const station = this.stations.get(key);
		if (station === undefined)
			return { station: null, claimed: null, rejected: "notfound" };

		const output = station.output;
		if (output === null || output.stackSize <= 0) {
			return { station, claimed: null, rejected: null };
		}

		station.output = null;
		station.version = (station.version + 1) >>> 0;
		this.refreshActivity(key, station);
		this.dirty.delete(key);
		void this.persist(station);
		return { station, claimed: output, rejected: null };
	}

	upgradeCap(
		x: number,
		y: number,
		z: number,
		capTier: number,
	): {
		station: ServerStation | null;
		rejected: "notfound" | "badupgrade" | null;
	} {
		const station = this.stations.get(stationKey(x, y, z));
		if (station === undefined) return { station: null, rejected: "notfound" };

		if (
			!Number.isInteger(capTier) ||
			capTier <= station.capTier ||
			capTier > MAX_STATION_CAP_TIER
		) {
			return { station: null, rejected: "badupgrade" };
		}

		station.capTier = capTier;
		station.version = (station.version + 1) >>> 0;
		this.dirty.delete(stationKey(x, y, z));
		void this.persist(station);
		return { station, rejected: null };
	}

	tick(): ServerStation[] {
		const changed: ServerStation[] = [];

		for (const key of this.active) {
			const station = this.stations.get(key);
			if (station === undefined) {
				this.active.delete(key);
				continue;
			}

			const before =
				`${station.input?.itemId ?? 0}:${station.input?.stackSize ?? 0}|` +
				`${station.output?.itemId ?? 0}:${station.output?.stackSize ?? 0}|` +
				`${station.smeltProgress}|${station.burnRemaining}`;

			const recipe = findStationRecipe(
				station.kind,
				station.input?.itemId ?? 0,
			);
			const maxOutputStack =
				recipe === undefined
					? MAX_STATION_OUTPUT_STACK
					: this.maxStackForItem(recipe.resultId);

			tickStation(
				station as unknown as StationState,
				1,
				Number.POSITIVE_INFINITY,
				maxOutputStack,
			);

			const after =
				`${station.input?.itemId ?? 0}:${station.input?.stackSize ?? 0}|` +
				`${station.output?.itemId ?? 0}:${station.output?.stackSize ?? 0}|` +
				`${station.smeltProgress}|${station.burnRemaining}`;

			if (before !== after) {
				station.version = (station.version + 1) >>> 0;
				changed.push(station);
				this.dirty.add(key);
			}

			this.refreshActivity(key, station);
		}

		this.saveCountdown -= 1;
		if (this.saveCountdown <= 0) {
			this.saveCountdown = STATION_SAVE_INTERVAL_TICKS;
			this.persistDirty();
		}

		return changed;
	}

	takeAll(x: number, y: number, z: number): ItemStack[] {
		const key = stationKey(x, y, z);
		const station = this.stations.get(key);
		this.stations.delete(key);
		this.active.delete(key);
		this.dirty.delete(key);
		void this.storage.deleteStation(x, y, z).catch((error) => {
			console.error(`[StationStore] delete failed for ${key}:`, error);
		});
		if (station === undefined) return [];
		return [station.input, station.fuel].filter(
			(s): s is ItemStack => s !== null && s.stackSize > 0,
		);
	}

	all(): readonly ServerStation[] {
		return [...this.stations.values()];
	}

	clear(): void {
		this.stations.clear();
		this.active.clear();
		this.dirty.clear();
		this.saveCountdown = STATION_SAVE_INTERVAL_TICKS;
	}

	async flush(): Promise<void> {
		const writes: Promise<void>[] = [];

		for (const station of this.stations.values()) {
			writes.push(this.persist(station));
		}

		this.dirty.clear();
		await Promise.all(writes);
	}

	isStationLit(station: ServerStation): boolean {
		return isLit(station as unknown as StationState);
	}

	private refreshActivity(key: string, station: ServerStation): void {
		const busy =
			station.smeltProgress > 0 ||
			station.burnRemaining > 0 ||
			station.input !== null ||
			station.fuel !== null;

		if (busy) this.active.add(key);
		else this.active.delete(key);
	}

	private persistDirty(): void {
		for (const key of this.dirty) {
			const station = this.stations.get(key);
			if (station !== undefined) void this.persist(station);
		}
		this.dirty.clear();
	}

	private persist(station: ServerStation): Promise<void> {
		const snapshot: PersistedStation = {
			version: station.version,
			kind: STATION_KIND_IDS.indexOf(station.kind),
			capTier: station.capTier,
			input: station.input ?? { itemId: 0, stackSize: 0 },
			fuel: station.fuel ?? { itemId: 0, stackSize: 0 },
			output: station.output ?? { itemId: 0, stackSize: 0 },
			smeltProgress: station.smeltProgress,
			burnRemaining: station.burnRemaining,
		};

		return this.storage
			.saveStation(station.x, station.y, station.z, snapshot)
			.catch((error) => {
				console.error(
					`[StationStore] save failed for ${stationKey(station.x, station.y, station.z)}:`,
					error,
				);
			});
	}
}

export const STATION_KIND_IDS: readonly StationKind[] = [
	"kiln",
	"whetstone",
	"furnace",
	"crucible",
	"anvil",
	"smeltery",
];

export { PHASE_3A_STATION_KINDS };

export const MAX_STATION_CAP_TIER = 9;

export function stationKindFromId(id: number): StationKind | undefined {
	return STATION_KIND_IDS[id];
}

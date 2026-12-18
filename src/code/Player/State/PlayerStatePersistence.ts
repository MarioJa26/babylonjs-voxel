import { onSceneDispose, type SceneContext } from "@/code/Engine";
import {
	flushChunkBoundEntities,
	flushModifiedChunks,
} from "../../World/Chunk/ChunkLoadingSystem";
import { worldLocalStorageKey } from "../../World/Core/WorldContext";
import { WorldStorage } from "../../World/Core/WorldStorage";
import type { SavedInventoryState } from "../Inventory/Types/InventoryTypes";
import type { Player } from "../Player";
import type { SavedPlayerStats } from "./PlayerStats";

export interface PlayerPersistenceOptions {
	/**
	 * Save/restore the player position from localStorage. Enabled unless
	 * explicitly disabled - multiplayer passes false, where the server is
	 * position-authoritative (the inventory is still persisted client-side).
	 */
	readonly persistPosition?: boolean;
}

export class PlayerStatePersistence {
	private static readonly PLAYER_POSITION_STORAGE_KEY =
		"b102.playerPosition.v1";
	private static readonly PLAYER_INVENTORY_STORAGE_KEY =
		"b102.playerInventory.v1";
	private static readonly PLAYER_STATS_STORAGE_KEY = "b102.playerStats.v1";
	private static readonly PLAYER_EQUIPMENT_STORAGE_KEY =
		"b102.playerEquipment.v1";
	private static readonly PLAYER_MODS_STORAGE_KEY = "b102.playerMods.v1";
	private static readonly PLAYER_SECURE_STORAGE_KEY = "b102.playerSecure.v1";
	private static readonly PLAYER_STATE_SAVE_INTERVAL_MS = 15000;
	private static readonly CHUNK_SAVE_BATCH_SIZE = 32;
	private static readonly CHUNK_SAVE_NOW_BATCH_SIZE = 64;

	private lastPositionSaveMs = 0;
	// PERF: update() runs every frame but only saves every 15 s — gate the
	// Date.now() check to ~4 Hz instead of per-frame.
	private lastCheckMs = 0;
	private inventoryObserver: any = null;
	private sceneDisposeObserver: any = null;
	private isDisposed = false;

	private readonly onBeforeUnload = () => {
		this.saveNow();
	};
	private readonly onVisibilityChange = () => {
		if (document.visibilityState === "hidden") {
			void this.saveNow();
		}
	};

	constructor(
		private readonly scene: SceneContext,
		private readonly player: Player,
		private readonly worldName: string,
		private readonly options: PlayerPersistenceOptions = {},
	) {
		this.restoreFromLocalStorage();
		this.setupPersistence();
	}

	/** Per-world storage key, e.g. `b102.world.My World.playerPosition.v1`. */
	private storageKey(baseKey: string): string {
		return worldLocalStorageKey(this.worldName, baseKey);
	}

	public update(): void {
		if (this.isDisposed) return;

		const now = Date.now();
		if (now - this.lastCheckMs < 250) return;
		this.lastCheckMs = now;

		if (
			now - this.lastPositionSaveMs <
			PlayerStatePersistence.PLAYER_STATE_SAVE_INTERVAL_MS
		) {
			return;
		}
		this.savePosition();
		this.saveStats();
		this.requestChunkSave(PlayerStatePersistence.CHUNK_SAVE_BATCH_SIZE);
		this.lastPositionSaveMs = now;
	}

	public async saveNow(): Promise<void> {
		if (this.isDisposed || typeof window === "undefined") return;

		this.savePosition();
		this.saveInventory();
		this.saveStats();

		try {
			await flushModifiedChunks(
				PlayerStatePersistence.CHUNK_SAVE_NOW_BATCH_SIZE,
			);
			await flushChunkBoundEntities();
			await WorldStorage.flush();
		} catch (err) {
			console.warn("Failed to persist chunks on save-now.", err);
		}

		this.lastPositionSaveMs = Date.now();
	}

	public dispose(): void {
		if (this.isDisposed) return;
		this.isDisposed = true;

		this.saveNow();

		if (this.inventoryObserver) {
			this.player.playerInventory.onInventoryChangedObservable.remove(
				this.inventoryObserver,
			);
			this.inventoryObserver = null;
		}

		if (this.sceneDisposeObserver) {
			this.sceneDisposeObserver = null;
		}

		if (typeof window !== "undefined") {
			window.removeEventListener("beforeunload", this.onBeforeUnload);
			document.removeEventListener(
				"visibilitychange",
				this.onVisibilityChange,
				{
					capture: true,
				},
			);
		}
	}

	private setupPersistence(): void {
		if (typeof window === "undefined") return;

		this.inventoryObserver =
			this.player.playerInventory.onInventoryChangedObservable.add(() => {
				this.saveInventory();
			});

		window.addEventListener("beforeunload", this.onBeforeUnload);
		document.addEventListener("visibilitychange", this.onVisibilityChange, {
			capture: true,
		});

		this.sceneDisposeObserver = onSceneDispose(this.scene, () => {
			this.dispose();
		});
	}

	private requestChunkSave(batchSize: number): void {
		void flushModifiedChunks(batchSize).catch((err: unknown) => {
			console.warn("Failed to persist modified chunks.", err);
		});
		void flushChunkBoundEntities().catch((err: unknown) => {
			console.warn("Failed to persist chunk-bound entities.", err);
		});
	}

	private savePosition(): void {
		// Undefined means enabled; only an explicit false disables it.
		if (this.options.persistPosition === false) return;
		if (this.isDisposed || typeof window === "undefined") return;
		if (this.player.playerVehicle.isMovementLocked) return;

		try {
			const positionState = this.player.playerVehicle.getSavedViewState();
			window.localStorage.setItem(
				this.storageKey(PlayerStatePersistence.PLAYER_POSITION_STORAGE_KEY),
				JSON.stringify(positionState),
			);
		} catch (error) {
			console.warn("Failed to save player position to localStorage.", error);
		}
	}

	private saveInventory(): void {
		if (this.isDisposed || typeof window === "undefined") return;

		try {
			const inventoryState =
				this.player.playerInventory.getSavedInventoryState();
			window.localStorage.setItem(
				this.storageKey(PlayerStatePersistence.PLAYER_INVENTORY_STORAGE_KEY),
				JSON.stringify(inventoryState),
			);

			// Equipment lives outside the grid, so it needs its own record. Written
			// alongside the inventory to keep it on the same undebounced path.
			window.localStorage.setItem(
				this.storageKey(PlayerStatePersistence.PLAYER_EQUIPMENT_STORAGE_KEY),
				JSON.stringify(this.player.playerHud.equipment.getSavedState()),
			);

			// Mod loadout is player state too: same record style, same path.
			window.localStorage.setItem(
				this.storageKey(PlayerStatePersistence.PLAYER_MODS_STORAGE_KEY),
				JSON.stringify(this.player.mods.getSavedState()),
			);

			// Secure container: the items that survive death.
			window.localStorage.setItem(
				this.storageKey(PlayerStatePersistence.PLAYER_SECURE_STORAGE_KEY),
				JSON.stringify(this.player.playerHud.secureContainer.getSavedState()),
			);
		} catch (error) {
			console.warn("Failed to save player inventory to localStorage.", error);
		}
	}

	private saveStats(): void {
		if (this.isDisposed || typeof window === "undefined") return;

		try {
			const statsState = this.player.stats.getSavedStatsState();
			window.localStorage.setItem(
				this.storageKey(PlayerStatePersistence.PLAYER_STATS_STORAGE_KEY),
				JSON.stringify(statsState),
			);
		} catch (error) {
			console.warn("Failed to save player stats to localStorage.", error);
		}
	}

	private restoreFromLocalStorage(): void {
		if (typeof window === "undefined") return;
		this.restorePosition();
		this.restoreInventory();
		this.restoreEquipment();
		this.restoreMods();
		this.restoreSecure();
		this.restoreStats();
	}

	private restorePosition(): void {
		if (this.options.persistPosition === false) return;
		try {
			const raw = window.localStorage.getItem(
				this.storageKey(PlayerStatePersistence.PLAYER_POSITION_STORAGE_KEY),
			);
			if (!raw) return;

			const savedPosition = JSON.parse(raw) satisfies {
				x: number;
				y: number;
				z: number;
				yaw?: number;
				pitch?: number;
			};
			if (this.player.playerVehicle.restoreSavedPosition(savedPosition)) {
				this.player.playerVehicle.updateCameraAndVisuals();
			} else {
				console.warn(
					"Saved player position data was invalid. Defaults were kept.",
				);
			}
		} catch (error) {
			console.warn(
				"Failed to restore player position from localStorage.",
				error,
			);
		}
	}

	private restoreInventory(): void {
		try {
			const raw = window.localStorage.getItem(
				this.storageKey(PlayerStatePersistence.PLAYER_INVENTORY_STORAGE_KEY),
			);
			if (!raw) return;

			const savedInventory = JSON.parse(raw) satisfies SavedInventoryState;
			if (
				!this.player.playerInventory.restoreSavedInventoryState(savedInventory)
			) {
				console.warn(
					"Saved player inventory data was invalid. Defaults were kept.",
				);
			}
		} catch (error) {
			console.warn(
				"Failed to restore player inventory from localStorage.",
				error,
			);
		}
	}

	private restoreEquipment(): void {
		try {
			const raw = window.localStorage.getItem(
				this.storageKey(PlayerStatePersistence.PLAYER_EQUIPMENT_STORAGE_KEY),
			);
			// Absent is the normal case for a pre-armour save, not an error.
			if (!raw) return;

			this.player.playerHud.equipment.restoreSavedState(JSON.parse(raw));
		} catch (error) {
			console.warn(
				"Failed to restore player equipment from localStorage.",
				error,
			);
		}
	}

	private restoreMods(): void {
		try {
			const raw = window.localStorage.getItem(
				this.storageKey(PlayerStatePersistence.PLAYER_MODS_STORAGE_KEY),
			);
			// Absent is the normal case for a first run (starter mods remain).
			if (!raw) return;

			if (!this.player.mods.restoreSavedState(JSON.parse(raw))) {
				console.warn("Saved mod loadout data was invalid. Defaults were kept.");
			}
		} catch (error) {
			console.warn("Failed to restore mod loadout from localStorage.", error);
		}
	}

	private restoreSecure(): void {
		try {
			const raw = window.localStorage.getItem(
				this.storageKey(PlayerStatePersistence.PLAYER_SECURE_STORAGE_KEY),
			);
			if (!raw) return;

			if (
				!this.player.playerHud.secureContainer.restoreSavedState(
					JSON.parse(raw),
				)
			) {
				console.warn(
					"Saved secure container data was invalid. Defaults were kept.",
				);
			}
		} catch (error) {
			console.warn(
				"Failed to restore secure container from localStorage.",
				error,
			);
		}
	}

	private restoreStats(): void {
		try {
			const raw = window.localStorage.getItem(
				this.storageKey(PlayerStatePersistence.PLAYER_STATS_STORAGE_KEY),
			);
			if (!raw) return;

			const savedStats = JSON.parse(raw) satisfies SavedPlayerStats;
			if (!this.player.stats.restoreSavedStatsState(savedStats)) {
				console.warn(
					"Saved player stats data was invalid. Defaults were kept.",
				);
			}
		} catch (error) {
			console.warn("Failed to restore player stats from localStorage.", error);
		}
	}
}

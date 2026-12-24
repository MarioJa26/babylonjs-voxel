/**
 * Spawn point registry.
 *
 * The spawn position is authoritative — it is set by the server on join
 * (NetworkManager.onSpawnPosition) or, in the rare unprepared case, by a
 * deterministic fallback. The singleplayer spawn *search* (spiral column
 * scan, ground scan, platform placement) that used to live here was removed
 * with singleplayer: in the always-server-backed game the server owns spawn,
 * so only the cache + prepared-notification below remain.
 */

export interface SpawnPosition {
	x: number;
	y: number;
	z: number;
}

let cachedSpawn: SpawnPosition | null = null;
let spawnPrepared = false;
let spawnPreparedListeners: (() => void)[] = [];

const noop = (): void => {};

export function getSpawnPosition(): SpawnPosition {
	return cachedSpawn ?? { x: 0, y: 0, z: 0 };
}

export function setSpawnPosition(position: SpawnPosition): void {
	if (spawnPrepared) {
		return;
	}

	cachedSpawn = position;
	spawnPrepared = true;

	/*
	 * Clear the shared array before invoking listeners. This ensures listener
	 * removal or registration during notification cannot affect iteration.
	 */
	const listeners = spawnPreparedListeners;
	spawnPreparedListeners = [];

	for (let i = 0; i < listeners.length; i++) {
		try {
			listeners[i]();
		} catch (error) {
			console.error("[SpawnPoint] spawn-prepared listener threw:", error);
		}
	}
}

export function onSpawnPrepared(listener: () => void): () => void {
	if (spawnPrepared) {
		listener();
		return noop;
	}

	spawnPreparedListeners.push(listener);

	let active = true;

	return (): void => {
		if (!active) {
			return;
		}

		active = false;

		const index = spawnPreparedListeners.indexOf(listener);

		if (index !== -1) {
			spawnPreparedListeners.splice(index, 1);
		}
	};
}

export function isSpawnPrepared(): boolean {
	return spawnPrepared;
}

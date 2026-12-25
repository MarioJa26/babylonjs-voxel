
import { mpCacheNameForServer } from "../World/Core/WorldContext";

const IDB_WORLD_PREFIX = "b102:worlds:";
const CHUNK_STORE = "chunks";
const META_PREFIX_CODE = 0x01;

export interface ServerCacheInfo {
	cacheName: string;
	dbName: string;
	exists: boolean;
	chunkCount: number;
	byteSize: number;
}

export interface ReadServerCacheOptions {
	includeBytes?: boolean;
	signal?: AbortSignal;
}

const inFlight = new Map<string, Promise<ServerCacheInfo>>();

export function readServerCacheInfo(
	serverName: string,
	options: ReadServerCacheOptions = {},
): Promise<ServerCacheInfo> {
	const includeBytes = options.includeBytes !== false;
	const signal = options.signal;

	if (signal !== undefined)
		return scanServerCache(serverName, includeBytes, signal);

	const cacheKey = `${includeBytes ? 1 : 0}|${serverName}`;
	const running = inFlight.get(cacheKey);
	if (running !== undefined) return running;

	const promise = scanServerCache(serverName, includeBytes, undefined).finally(
		() => {
			inFlight.delete(cacheKey);
		},
	);
	inFlight.set(cacheKey, promise);
	return promise;
}

async function scanServerCache(
	serverName: string,
	includeBytes: boolean,
	signal: AbortSignal | undefined,
): Promise<ServerCacheInfo> {
	const cacheName = mpCacheNameForServer(serverName);
	const dbName = IDB_WORLD_PREFIX + cacheName;

	const empty: ServerCacheInfo = {
		cacheName,
		dbName,
		exists: false,
		chunkCount: 0,
		byteSize: 0,
	};

	let db: IDBDatabase;

	try {
		db = await openExistingDatabase(dbName);
	} catch {
		return empty;
	}

	try {
		if (!db.objectStoreNames.contains(CHUNK_STORE)) {
			return { ...empty, exists: true };
		}

		const stats = await readStoreStats(db, includeBytes, signal);

		return { ...empty, exists: true, ...stats };
	} catch (error) {
		if (signal?.aborted === true) throw error;
		return { ...empty, exists: true };
	} finally {
		db.close();
	}
}

function openExistingDatabase(dbName: string): Promise<IDBDatabase> {
	return new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open(dbName);

		request.onupgradeneeded = () => {
			request.transaction?.abort();
		};

		request.onsuccess = () => resolve(request.result);
		request.onerror = () =>
			reject(request.error ?? new Error("IndexedDB open failed"));
	});
}

const META_KEY_RANGE_LOW = String.fromCharCode(META_PREFIX_CODE);
const META_KEY_RANGE_HIGH = String.fromCharCode(META_PREFIX_CODE + 1);

function readStoreStats(
	db: IDBDatabase,
	includeBytes: boolean,
	signal: AbortSignal | undefined,
): Promise<{ chunkCount: number; byteSize: number }> {
	return new Promise((resolve, reject) => {
		const transaction = db.transaction(CHUNK_STORE, "readonly");
		const store = transaction.objectStore(CHUNK_STORE);

		let chunkCount = 0;
		let byteSize = 0;

		const total = store.count();
		const meta = store.count(
			IDBKeyRange.bound(META_KEY_RANGE_LOW, META_KEY_RANGE_HIGH, false, true),
		);
		meta.onsuccess = () => {
			chunkCount = Math.max(0, total.result - meta.result);
		};

		if (includeBytes) {
			const request = store.openCursor();

			request.onsuccess = () => {
				const cursor = request.result;

				if (!cursor) return;

				byteSize += storedValueSize(cursor.value);
				cursor.continue();
			};

			request.onerror = () =>
				reject(request.error ?? new Error("IndexedDB cursor failed"));
		}

		if (signal !== undefined) {
			const abort = (): void => {
				try {
					transaction.abort();
				} catch {
				}
			};

			if (signal.aborted) abort();
			else signal.addEventListener("abort", abort, { once: true });

			const detach = (): void => signal.removeEventListener("abort", abort);
			transaction.addEventListener("complete", detach, { once: true });
			transaction.addEventListener("abort", detach, { once: true });
			transaction.addEventListener("error", detach, { once: true });
		}

		transaction.oncomplete = () => resolve({ chunkCount, byteSize });
		transaction.onerror = () =>
			reject(transaction.error ?? new Error("IndexedDB read failed"));
		transaction.onabort = () =>
			reject(transaction.error ?? new Error("IndexedDB read aborted"));
	});
}

function storedValueSize(value: unknown): number {
	if (value instanceof Uint8Array) return value.byteLength;
	if (value instanceof ArrayBuffer) return value.byteLength;
	if (ArrayBuffer.isView(value)) return value.byteLength;
	if (typeof value === "string") return value.length;
	return 0;
}

export function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;

	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unit = 0;

	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}

	return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

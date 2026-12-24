/**
 * BrowserChunkPool — Web Worker implementation of the server's
 * ChunkGenerationPool interface for the integrated in-tab server.
 *
 * Deliberately simpler than the Node pool (no column grouping, no queue
 * caps, no crash respawn): a solo tab server generates for one nearby
 * player, and a crashed worker fails its in-flight task loudly instead
 * of silently degrading. Priority tiers still order the queue so
 * interactive chunks beat background warming.
 */

import { TaskPriority } from "../../../../server/src/workers/workerProtocol";
import type { ChunkGenerationPool } from "../../../../server/src/world/ChunkGenerationService";
import {
	type IntegratedChunkResult,
	IntegratedTaskKind,
	type ServerChunkRequest,
	type ServerChunkResponse,
} from "./serverChunkProtocol";

interface PoolWorker {
	worker: Worker;
	busy: boolean;
}

type Pending =
	| {
			kind: typeof IntegratedTaskKind.Single;
			resolve: (result: IntegratedChunkResult) => void;
			reject: (error: Error) => void;
	  }
	| {
			kind: typeof IntegratedTaskKind.Batch;
			resolve: (result: IntegratedChunkResult[]) => void;
			reject: (error: Error) => void;
	  }
	| {
			kind: typeof IntegratedTaskKind.Relight;
			resolve: (result: Uint8Array) => void;
			reject: (error: Error) => void;
	  };

interface QueuedTask {
	priority: TaskPriority;
	request: ServerChunkRequest;
}

export class BrowserChunkPool implements ChunkGenerationPool {
	private workers: PoolWorker[] = [];
	/** Indexed by TaskPriority tier; FIFO within a tier. */
	private readonly queues: QueuedTask[][] = [[], [], []];
	private readonly pending = new Map<number, Pending>();
	private nextId = 1;
	private terminated = false;

	async initialize(
		seed: string,
		wasmEnabled: boolean,
		poolSizeOverride: number,
	): Promise<void> {
		if (this.workers.length > 0) return;
		this.terminated = false;

		const requested = Math.floor(poolSizeOverride);
		const cores = navigator.hardwareConcurrency ?? 4;
		// Cap below the core count: the renderer and the in-tab room tick
		// share this machine, unlike a dedicated server box.
		const count =
			Number.isFinite(requested) && requested > 0
				? Math.max(1, requested)
				: Math.max(1, Math.min(4, cores - 2));

		const initWaits: Promise<void>[] = [];
		for (let i = 0; i < count; i++) {
			const worker = new Worker(
				new URL("./serverChunk.worker.ts", import.meta.url),
				{ type: "module" },
			);
			const state: PoolWorker = { worker, busy: false };
			this.workers.push(state);
			worker.onmessage = (event: MessageEvent<ServerChunkResponse>) => {
				this.onWorkerMessage(state, event.data);
			};
			worker.onerror = (event) => {
				this.failWorker(
					state,
					new Error(event.message || "generation worker crashed"),
				);
			};
			initWaits.push(
				new Promise<void>((resolve, reject) => {
					const timer = setTimeout(
						() => reject(new Error("generation worker init timed out")),
						30_000,
					);
					const wait = (event: MessageEvent<ServerChunkResponse>) => {
						if (event.data.type === "init-done") {
							clearTimeout(timer);
							worker.removeEventListener("message", wait);
							resolve();
						} else if (event.data.type === "error") {
							/*
							 * A failed init must reject the wait; otherwise the
							 * pool waits for init-done forever and every
							 * dispatched task hangs silently behind the dead
							 * init promise.
							 */
							clearTimeout(timer);
							worker.removeEventListener("message", wait);
							reject(new Error(event.data.error));
						}
					};
					worker.addEventListener("message", wait);
					worker.postMessage({
						type: "init",
						seed,
						wasmEnabled,
					} satisfies ServerChunkRequest);
				}),
			);
		}
		await Promise.all(initWaits);
	}

	dispatch(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		priority: TaskPriority = TaskPriority.Interactive,
	): Promise<IntegratedChunkResult> {
		return this.submit<IntegratedChunkResult>(priority, {
			type: "task",
			id: 0,
			kind: IntegratedTaskKind.Single,
			chunkX,
			chunkY,
			chunkZ,
		});
	}

	async dispatchAll(
		coords: { chunkX: number; chunkY: number; chunkZ: number }[],
		priority: TaskPriority = TaskPriority.Interactive,
	): Promise<IntegratedChunkResult[]> {
		return Promise.all(
			coords.map((coord) =>
				this.dispatch(coord.chunkX, coord.chunkY, coord.chunkZ, priority),
			),
		);
	}

	postRelight(
		chunkX: number,
		chunkY: number,
		chunkZ: number,
		blocks: Uint8Array | Uint16Array,
		topSunlightMask?: Uint8Array,
		neighborLight?: ReadonlyArray<Uint8Array | null>,
	): Promise<Uint8Array> {
		return this.submit<Uint8Array>(TaskPriority.Interactive, {
			type: "task",
			id: 0,
			kind: IntegratedTaskKind.Relight,
			chunkX,
			chunkY,
			chunkZ,
			blocks,
			topSunlightMask,
			neighborLight: neighborLight ? [...neighborLight] : undefined,
		});
	}

	async terminate(): Promise<void> {
		this.terminated = true;
		const error = new Error("generation pool terminated");
		for (const pending of this.pending.values()) pending.reject(error);
		this.pending.clear();
		for (const queue of this.queues) queue.length = 0;
		for (const state of this.workers) state.worker.terminate();
		this.workers = [];
	}

	private submit<T>(
		priority: TaskPriority,
		request: Extract<ServerChunkRequest, { type: "task" }>,
	): Promise<T> {
		if (this.terminated) {
			return Promise.reject(new Error("generation pool terminated"));
		}
		const id = this.nextId++;
		request.id = id;
		return new Promise<T>((resolve, reject) => {
			const pending = {
				kind: request.kind,
				resolve,
				reject,
			} as unknown as Pending;
			this.pending.set(id, pending);
			this.queues[priority].push({ priority, request });
			this.pump();
		});
	}

	private pump(): void {
		for (const state of this.workers) {
			if (state.busy) continue;
			const task = this.dequeue();
			if (task === null) return;
			state.busy = true;
			state.worker.postMessage(task.request);
		}
	}

	private dequeue(): QueuedTask | null {
		for (const queue of this.queues) {
			if (queue.length > 0) return queue.shift() ?? null;
		}
		return null;
	}

	private onWorkerMessage(
		state: PoolWorker,
		message: ServerChunkResponse,
	): void {
		state.busy = false;
		if (message.type === "result") {
			const pending = this.pending.get(message.id);
			this.pending.delete(message.id);
			if (pending) {
				if (
					pending.kind === IntegratedTaskKind.Single &&
					message.kind === IntegratedTaskKind.Single
				) {
					pending.resolve(message.result as never);
				} else if (
					pending.kind === IntegratedTaskKind.Batch &&
					message.kind === IntegratedTaskKind.Batch
				) {
					pending.resolve(message.items as never);
				} else if (
					pending.kind === IntegratedTaskKind.Relight &&
					message.kind === IntegratedTaskKind.Relight
				) {
					pending.resolve(message.light as never);
				} else {
					pending.reject(new Error("generation worker task kind mismatch"));
				}
			}
		} else if (message.type === "error") {
			const pending = this.pending.get(message.id);
			this.pending.delete(message.id);
			pending?.reject(new Error(message.error));
		}
		this.pump();
	}

	private failWorker(state: PoolWorker, error: Error): void {
		state.busy = false;
		// Reject everything queued/in-flight rather than guess which task
		// the dead worker owned — the requesters retry via the service.
		for (const pending of this.pending.values()) pending.reject(error);
		this.pending.clear();
		for (const queue of this.queues) queue.length = 0;
		state.worker.terminate();
		this.workers = this.workers.filter((w) => w !== state);
	}
}

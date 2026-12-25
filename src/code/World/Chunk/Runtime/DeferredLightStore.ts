import type { Chunk } from "../Chunk";

export type DeferredLightSeed = {
	queue: Uint16Array;
	length: number;
};

const COMPACT_MIN_PREFIX = 64;

export class DeferredLightStore {
	private queue: (Chunk | null)[] = [];
	private readIdx = 0;

	private queuedSlots = new Map<bigint, number>();

	private seeds = new Map<bigint, DeferredLightSeed>();

	private seen = new Set<number>();

	get pendingCount(): number {
		return this.queue.length - this.readIdx;
	}

	get hasPending(): boolean {
		return this.readIdx < this.queue.length;
	}

	get seedStateCount(): number {
		return this.seeds.size;
	}

	has(chunk: Chunk): boolean {
		const chunkId = chunk.id;
		return this.queuedSlots.has(chunkId) || this.seeds.has(chunkId);
	}

	isQueued(chunk: Chunk): boolean {
		return this.queuedSlots.has(chunk.id);
	}

	enqueue(
		chunk: Chunk,
		seedQueue: Uint16Array,
		seedLength: number,
	): { enqueued: boolean; merged: boolean } {
		if (seedLength <= 0) {
			return { enqueued: false, merged: false };
		}

		const chunkId = chunk.id;
		const existing = this.seeds.get(chunkId);
		let merged = false;

		if (existing !== undefined) {
			this.mergeSeeds(existing, seedQueue, seedLength);
			merged = true;
		} else {
			this.seeds.set(chunkId, {
				queue: seedQueue,
				length: seedLength,
			});
		}

		if (this.queuedSlots.has(chunkId)) {
			return { enqueued: false, merged };
		}

		const queueIndex = this.queue.length;

		this.queue.push(chunk);
		this.queuedSlots.set(chunkId, queueIndex);

		return { enqueued: true, merged };
	}

	takeNext():
		| { chunk: Chunk; seed: DeferredLightSeed | undefined }
		| { chunk: null }
		| undefined {
		const index = this.readIdx;

		if (index >= this.queue.length) {
			return undefined;
		}

		const chunk = this.queue[index];

		this.queue[index] = null;
		this.readIdx = index + 1;

		if (chunk === null) {
			return { chunk: null };
		}

		const chunkId = chunk.id;

		this.queuedSlots.delete(chunkId);

		const seed = this.seeds.get(chunkId);
		this.seeds.delete(chunkId);

		return { chunk, seed };
	}

	invalidate(chunk: Chunk): void {
		const chunkId = chunk.id;
		const queueIndex = this.queuedSlots.get(chunkId);

		this.queuedSlots.delete(chunkId);
		this.seeds.delete(chunkId);

		if (queueIndex !== undefined) {
			this.queue[queueIndex] = null;
		}
	}

	compactIfNeeded(): void {
		const readIdx = this.readIdx;
		const queue = this.queue;

		if (readIdx <= COMPACT_MIN_PREFIX) {
			return;
		}

		if (readIdx * 2 <= queue.length) {
			return;
		}

		const remaining = queue.length - readIdx;

		queue.copyWithin(0, readIdx);
		queue.length = remaining;
		this.readIdx = 0;

		const queuedSlots = this.queuedSlots;
		queuedSlots.clear();

		for (let i = 0; i < remaining; i++) {
			const chunk = queue[i];

			if (chunk !== null) {
				queuedSlots.set(chunk.id, i);
			}
		}
	}

	private mergeSeeds(
		existing: DeferredLightSeed,
		incomingQueue: Uint16Array,
		incomingLength: number,
	): void {
		const existingLength = existing.length;
		const seen = this.seen;

		seen.clear();

		for (let i = 0; i < existingLength; i++) {
			seen.add(existing.queue[i]);
		}

		const maximumLength = existingLength + incomingLength;
		let targetQueue = existing.queue;

		if (maximumLength > targetQueue.length) {
			let newCapacity = Math.max(1, targetQueue.length);

			while (newCapacity < maximumLength) {
				newCapacity *= 2;
			}

			targetQueue = new Uint16Array(newCapacity);
			targetQueue.set(existing.queue.subarray(0, existingLength));
			existing.queue = targetQueue;
		}

		let writeIndex = existingLength;

		for (let i = 0; i < incomingLength; i++) {
			const value = incomingQueue[i];

			if (seen.has(value)) {
				continue;
			}

			seen.add(value);
			targetQueue[writeIndex++] = value;
		}

		existing.length = writeIndex;
		seen.clear();
	}
}

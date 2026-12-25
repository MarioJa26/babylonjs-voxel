/**
 * Priority-preserving, amortized selector for the remote generation queue.
 *
 * Chunks enter `remoteTaskQueue` from ChunkProcessScheduler in load-queue
 * priority order (sorted by distance/LOD/forward score), so the head of the
 * FIFO queue is the highest-priority outstanding work. While the player moves,
 * previously queued chunks stop being desired; their Chunk objects can stay
 * alive in the registry for seconds until the unload queue drains, so a
 * registry-only liveness check cannot tell them apart from wanted work.
 *
 * The old selector insisted on grouping one anchor column per batch, which
 * forced a full scan (plus a second fill pass and a compaction) of the entire
 * queue on every pump cycle — tens of thousands of probes per cycle during a
 * fast flight. Here selection takes the first `maxCount` live, desired chunks
 * from the front and stops immediately, while a rolling bounded sweep prunes
 * stale entries anywhere in the queue. Tombstoned slots are compacted only
 * when at least half the array is dead.
 */

export interface RemoteBatchAccess<T> {
	/** Chunk object still owns its registered coordinate. */
	isLive(chunk: T): boolean;
	/** Streaming controller still wants this coordinate loaded. */
	isDesired(chunk: T): boolean;
	/** A remote request for this chunk is already in flight. */
	isPending(chunk: T): boolean;
	/** Clear isTerrainScheduled on a chunk removed from the queue. */
	release(chunk: T): void;
}

const DEAD = null as unknown as never;

export class RemoteBatchSelector<T> {
	/** First possibly-live index; avoids re-walking the dead prefix each cycle. */
	private head = 0;
	private pruneCursor = 0;
	private probes = 0;
	/** Reused by compaction to discard duplicate slots. */
	private readonly seen = new Set<T>();

	constructor(
		private readonly queue: T[],
		private readonly queueSet: Set<T>,
	) {}

	/** Probes performed by the last select/prune call (instrumentation). */
	public get lastProbes(): number {
		return this.probes;
	}

	/** Empty the queue. The owner must use this instead of queue.length = 0. */
	public reset(): void {
		this.queue.length = 0;
		this.queueSet.clear();
		this.head = 0;
		this.pruneCursor = 0;
	}

	/**
	 * Put a chunk ahead of all queued work. Every slot before `head` is dead, so
	 * one of them is reused in O(1); a plain unshift() would land behind `head`.
	 */
	public pushFront(chunk: T): void {
		if (this.head > 0) {
			this.queue[--this.head] = chunk;
		} else {
			this.queue.unshift(chunk);
		}
		this.queueSet.add(chunk);
	}

	private isDroppable(chunk: T, access: RemoteBatchAccess<T>): boolean {
		return (
			!access.isLive(chunk) ||
			!access.isDesired(chunk) ||
			access.isPending(chunk)
		);
	}

	private drop(chunk: T, index: number, access: RemoteBatchAccess<T>): void {
		this.queueSet.delete(chunk);
		if (access.isPending(chunk)) {
			// The pending entry still owns isTerrainScheduled.
			this.queue[index] = DEAD as T;
			return;
		}
		access.release(chunk);
		this.queue[index] = DEAD as T;
	}

	/**
	 * Select up to `maxCount` highest-priority live chunks from the front of
	 * the queue. Dead and stale entries encountered along the way are removed.
	 */
	public select(maxCount: number, access: RemoteBatchAccess<T>): T[] {
		const result: T[] = [];
		this.probes = 0;

		if (this.queueSet.size === 0) {
			// Release references left by chunks deleted from the set only.
			if (this.queue.length !== 0) this.reset();
			return result;
		}
		if (maxCount <= 0) return result;

		const queue = this.queue;
		const queueSet = this.queueSet;

		// Skip the dead prefix in O(1) amortized across cycles rather than
		// rescanning previously selected/tombstoned slots on every pump.
		while (this.head < queue.length && queue[this.head] === (DEAD as T)) {
			this.head++;
		}

		for (let read = this.head; read < queue.length; read++) {
			this.probes++;
			const chunk = queue[read];

			if (chunk === (DEAD as T)) continue;

			if (!queueSet.has(chunk)) {
				queue[read] = DEAD as T;
				continue;
			}

			if (this.isDroppable(chunk, access)) {
				this.drop(chunk, read, access);
				continue;
			}

			result.push(chunk);
			queueSet.delete(chunk);
			queue[read] = DEAD as T;

			if (result.length >= maxCount) break;
		}

		this.compactIfNeeded();
		return result;
	}

	/**
	 * Bounded rolling sweep for stale entries behind the selection head.
	 *
	 * O(maxProbes) regardless of queue length, so one pump cycle never stalls
	 * the frame even when tens of thousands of chunks are queued during a fast
	 * flight. Returns the number of chunks dropped.
	 */
	public pruneStale(maxProbes: number, access: RemoteBatchAccess<T>): number {
		this.probes = 0;
		const queue = this.queue;
		if (maxProbes <= 0 || queue.length === 0) return 0;

		if (this.head >= queue.length) {
			this.compactIfNeeded();
			return 0;
		}

		if (this.pruneCursor < this.head) this.pruneCursor = this.head;
		const limit = Math.min(maxProbes, queue.length);
		let removed = 0;

		for (let i = 0; i < limit; i++) {
			const read = this.pruneCursor;
			this.pruneCursor = read + 1 < queue.length ? read + 1 : this.head;
			this.probes++;

			const chunk = queue[read];

			if (chunk === (DEAD as T)) continue;

			if (!this.queueSet.has(chunk)) {
				queue[read] = DEAD as T;
				continue;
			}

			if (this.isDroppable(chunk, access)) {
				this.drop(chunk, read, access);
				removed++;
			}
		}

		if (removed > 0) this.compactIfNeeded();
		return removed;
	}

	private compactIfNeeded(): void {
		const dead = this.queue.length - this.queueSet.size;
		if (dead < 512 || dead * 2 < this.queue.length) return;

		let write = 0;
		const queue = this.queue;

		// Also drop slots whose chunk left the set without being tombstoned.
		// Keeping them would re-trigger this O(n) pass on every cycle.
		const seen = this.seen;
		for (let read = 0; read < queue.length; read++) {
			const chunk = queue[read];
			if (
				chunk !== (DEAD as T) &&
				this.queueSet.has(chunk) &&
				!seen.has(chunk)
			) {
				seen.add(chunk);
				queue[write++] = chunk;
			}
		}
		seen.clear();

		queue.length = write;
		this.head = 0;
		if (this.pruneCursor >= write) this.pruneCursor = 0;
	}
}

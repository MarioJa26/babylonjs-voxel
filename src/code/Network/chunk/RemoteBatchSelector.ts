
export interface RemoteBatchAccess<T> {
	isLive(chunk: T): boolean;
	isDesired(chunk: T): boolean;
	isPending(chunk: T): boolean;
	release(chunk: T): void;
}

const DEAD = null as unknown as never;

export class RemoteBatchSelector<T> {
	private head = 0;
	private pruneCursor = 0;
	private probes = 0;
	private readonly seen = new Set<T>();

	constructor(
		private readonly queue: T[],
		private readonly queueSet: Set<T>,
	) {}

	public get lastProbes(): number {
		return this.probes;
	}

	public reset(): void {
		this.queue.length = 0;
		this.queueSet.clear();
		this.head = 0;
		this.pruneCursor = 0;
	}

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
			this.queue[index] = DEAD as T;
			return;
		}
		access.release(chunk);
		this.queue[index] = DEAD as T;
	}

	public select(maxCount: number, access: RemoteBatchAccess<T>): T[] {
		const result: T[] = [];
		this.probes = 0;

		if (this.queueSet.size === 0) {
			if (this.queue.length !== 0) this.reset();
			return result;
		}
		if (maxCount <= 0) return result;

		const queue = this.queue;
		const queueSet = this.queueSet;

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

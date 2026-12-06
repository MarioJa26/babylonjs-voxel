export class KeyedTaskQueue<T> {
	/*
	 * Consumed slots are cleared immediately. The array is still compacted
	 * periodically to keep its backing storage and indices bounded.
	 */
	private items: Array<T | undefined> = [];
	private readIdx = 0;
	private keys = new Set<number>();
	/*
	 * key -> slot in `items`, and the key stored at each slot. Kept in sync by
	 * enqueue/takeNext/deleteKey/compaction so a queued entry can be
	 * tombstoned by key in O(1) instead of scanning the whole unread queue.
	 */
	private slots = new Map<number, number>();
	private slotKeys: number[] = [];

	/**
	 * @param strictCompaction Matches the original per-queue thresholds:
	 * lodPrecompute used `readIdx * 2 > length`; relight/far used `>=`.
	 */
	constructor(private readonly strictCompaction = false) {}

	get hasPending(): boolean {
		return this.readIdx < this.items.length;
	}

	get pendingCount(): number {
		return this.items.length - this.readIdx;
	}

	hasKey(key: number): boolean {
		return this.keys.has(key);
	}

	deleteKey(key: number): void {
		this.keys.delete(key);
		this.slots.delete(key);
	}

	/** Push unless the key is already queued. Returns true when pushed. */
	enqueue(item: T, key: number): boolean {
		const keys = this.keys;

		if (keys.has(key)) {
			return false;
		}

		keys.add(key);
		this.slots.set(key, this.items.length);
		this.slotKeys.push(key);
		this.items.push(item);

		return true;
	}

	/**
	 * Advance the consume index and return the next item.
	 *
	 * Key deletion intentionally remains the caller's responsibility.
	 */
	takeNext(): T | undefined {
		const index = this.readIdx;
		const items = this.items;

		if (index >= items.length) {
			return undefined;
		}

		const item = items[index];
		const key = this.slotKeys[index];

		if (key !== undefined) {
			this.slots.delete(key);
		}

		/*
		 * Release potentially large task/chunk object graphs immediately,
		 * rather than retaining them until the next compaction.
		 */
		items[index] = undefined;
		this.readIdx = index + 1;

		return item;
	}

	/**
	 * Tombstone the unread entry queued under `key`, if any, by replacing it
	 * with `replace(item)`. O(1): the key -> slot index is maintained on
	 * enqueue/consume/compaction. Returns true when a slot was replaced.
	 */
	invalidateKey(key: number, replace: (item: T) => T): boolean {
		const slot = this.slots.get(key);

		if (slot === undefined || slot < this.readIdx) {
			return false;
		}

		const item = this.items[slot];

		if (item === undefined) {
			return false;
		}

		this.items[slot] = replace(item);

		return true;
	}

	/** Drop the consumed prefix once it reaches the configured threshold. */
	compactIfNeeded(): void {
		const readIdx = this.readIdx;

		if (readIdx <= 64) {
			return;
		}

		const items = this.items;
		const length = items.length;
		const doubleRead = readIdx * 2;

		const shouldCompact = this.strictCompaction
			? doubleRead > length
			: doubleRead >= length;

		if (!shouldCompact) {
			return;
		}

		const remaining = length - readIdx;

		items.copyWithin(0, readIdx, length);
		items.length = remaining;

		// Shift the parallel key array the same way and rebuild the index for
		// the surviving slots (the old slots are all consumed by definition).
		const slotKeys = this.slotKeys;
		slotKeys.copyWithin(0, readIdx, length);
		slotKeys.length = remaining;
		this.slots.clear();
		for (let i = 0; i < remaining; i++) {
			const key = slotKeys[i];

			if (key !== undefined) {
				this.slots.set(key, i);
			}
		}

		this.readIdx = 0;
	}

	clear(): void {
		this.items.length = 0;
		this.readIdx = 0;
		this.keys.clear();
		this.slots.clear();
		this.slotKeys.length = 0;
	}
}

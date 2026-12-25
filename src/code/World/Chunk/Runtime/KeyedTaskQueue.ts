export class KeyedTaskQueue<T> {
	private items: Array<T | undefined> = [];
	private readIdx = 0;
	private keys = new Set<number>();
	private slots = new Map<number, number>();
	private slotKeys: number[] = [];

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

		items[index] = undefined;
		this.readIdx = index + 1;

		return item;
	}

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

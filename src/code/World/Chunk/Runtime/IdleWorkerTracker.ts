
export class IdleWorkerTracker {
	private indices: number[] = [];

	private positions = new Map<number, number>();

	private readIdx = 0;

	get effectiveCount(): number {
		return this.positions.size;
	}

	has(workerIndex: number): boolean {
		return this.positions.has(workerIndex);
	}

	markIdle(workerIndex: number): void {
		const positions = this.positions;

		if (positions.has(workerIndex)) {
			return;
		}

		const position = this.indices.length;

		this.indices.push(workerIndex);
		positions.set(workerIndex, position);
	}

	remove(workerIndex: number): void {
		const positions = this.positions;
		const position = positions.get(workerIndex);

		if (position === undefined) {
			return;
		}

		positions.delete(workerIndex);

		const indices = this.indices;
		const lastPosition = indices.length - 1;

		if (position !== lastPosition) {
			const swappedWorker = indices[lastPosition];

			indices[position] = swappedWorker;
			positions.set(swappedWorker, position);
		}

		indices.length = lastPosition;
	}

	consumeNext(): number {
		const position = this.readIdx;
		const indices = this.indices;

		if (position >= indices.length) {
			return -1;
		}

		const workerIndex = indices[position];

		this.readIdx = position + 1;
		this.positions.delete(workerIndex);

		return workerIndex;
	}

	swapPreferredToFront(preferred: number): boolean {
		const positions = this.positions;
		const preferredPosition = positions.get(preferred);

		if (preferredPosition === undefined) {
			return false;
		}

		const frontPosition = this.readIdx;

		if (preferredPosition === frontPosition) {
			return true;
		}

		const indices = this.indices;
		const frontWorker = indices[frontPosition];

		indices[frontPosition] = preferred;
		indices[preferredPosition] = frontWorker;

		positions.set(preferred, frontPosition);
		positions.set(frontWorker, preferredPosition);

		return true;
	}

	compact(): void {
		const consumed = this.readIdx;

		if (consumed === 0) {
			return;
		}

		const indices = this.indices;
		const remaining = indices.length - consumed;

		if (remaining === 0) {
			indices.length = 0;
			this.readIdx = 0;
			this.positions.clear();
			return;
		}

		indices.copyWithin(0, consumed);
		indices.length = remaining;
		this.readIdx = 0;

		const positions = this.positions;

		for (let i = 0; i < remaining; i++) {
			positions.set(indices[i], i);
		}
	}

	maybeCompact(): void {
		const readIdx = this.readIdx;

		if (readIdx > 8 && readIdx * 2 >= this.indices.length) {
			this.compact();
		}
	}
}

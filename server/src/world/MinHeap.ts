export class MinHeap<T> {
	private readonly items: T[] = [];

	public constructor(private readonly less: (a: T, b: T) => boolean) {}

	public get length(): number {
		return this.items.length;
	}

	public peek(): T | undefined {
		return this.items[0];
	}

	public push(value: T): void {
		const items = this.items;
		const less = this.less;

		let index = items.length;

		items.push(value);

		while (index > 0) {
			const parentIndex = (index - 1) >>> 1;
			const parent = items[parentIndex];

			if (!less(value, parent)) {
				break;
			}

			items[index] = parent;
			index = parentIndex;
		}

		items[index] = value;
	}

	public pop(): T | undefined {
		const items = this.items;
		const length = items.length;

		if (length === 0) {
			return undefined;
		}

		const root = items[0];

		if (length === 1) {
			items.pop();
			return root;
		}

		const replacement = items.pop() as T;
		const newLength = length - 1;
		const half = newLength >>> 1;
		const less = this.less;

		let index = 0;

		while (index < half) {
			const leftIndex = index * 2 + 1;
			const rightIndex = leftIndex + 1;

			let childIndex = leftIndex;
			let child = items[leftIndex];

			if (rightIndex < newLength) {
				const right = items[rightIndex];

				if (less(right, child)) {
					childIndex = rightIndex;
					child = right;
				}
			}

			if (!less(child, replacement)) {
				break;
			}

			items[index] = child;
			index = childIndex;
		}

		items[index] = replacement;

		return root;
	}

	public clear(): void {
		this.items.length = 0;
	}
}

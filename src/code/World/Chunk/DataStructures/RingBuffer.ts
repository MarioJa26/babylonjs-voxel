export class RingBuffer<T> {
	private buf: (T | undefined)[];
	private head = 0;
	private tail = 0;
	private _size = 0;
	readonly capacity: number;

	constructor(capacity: number) {
		this.capacity = capacity;
		this.buf = new Array(capacity);
	}

	get size(): number {
		return this._size;
	}

	push(value: T): void {
		if (this._size === this.capacity) {
			this.buf[this.head] = value;
			this.head = (this.head + 1) % this.capacity;
		} else {
			this.buf[this.tail] = value;
			this.tail = (this.tail + 1) % this.capacity;
			this._size++;
		}
	}

	shift(): T | undefined {
		if (this._size === 0) return undefined;
		const val = this.buf[this.head];
		this.buf[this.head] = undefined;
		this.head = (this.head + 1) % this.capacity;
		this._size--;
		return val;
	}

	toArray(): T[] {
		const out: T[] = new Array(this._size);
		for (let i = 0; i < this._size; i++) {
			out[i] = this.buf[(this.head + i) % this.capacity] as T;
		}
		return out;
	}

	forEach(fn: (value: T) => void): void {
		for (let i = 0; i < this._size; i++) {
			fn(this.buf[(this.head + i) % this.capacity] as T);
		}
	}

	forEachInto(dest: T[]): void {
		dest.length = 0;
		for (let i = 0; i < this._size; i++) {
			dest.push(this.buf[(this.head + i) % this.capacity] as T);
		}
	}
}

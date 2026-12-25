export class ChatHistory {
	#entries: string[] = [];
	#index = -1;

	add(entry: string): void {
		if (!entry) return;
		this.#entries.push(entry);
		this.#index = this.#entries.length;
	}

	reset(): void {
		this.#index = this.#entries.length;
	}

	previous(): string | null {
		if (this.#entries.length === 0 || this.#index <= 0) return null;
		this.#index--;
		return this.#entries[this.#index];
	}

	next(): string | null {
		if (this.#index < this.#entries.length - 1) {
			this.#index++;
			return this.#entries[this.#index];
		}
		this.#index = this.#entries.length;
		return null;
	}
}

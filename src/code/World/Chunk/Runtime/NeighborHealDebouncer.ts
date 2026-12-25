import type { Chunk } from "../Chunk";

const HEAL_REMESH_DEBOUNCE_MS = 300;

export class NeighborHealDebouncer {
	private pending = new Map<Chunk, boolean>();
	private timer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private readonly reschedule: (chunk: Chunk, priority: boolean) => void,
	) {}

	schedule(chunk: Chunk, priority: boolean): void {
		const existing = this.pending.get(chunk);
		this.pending.set(chunk, (existing ?? false) || priority);

		if (this.timer !== null) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			if (this.pending.size === 0) return;
			for (const [c, p] of this.pending) {
				if (c.isLoaded) this.reschedule(c, p);
			}
			this.pending.clear();
		}, HEAL_REMESH_DEBOUNCE_MS);
	}
}

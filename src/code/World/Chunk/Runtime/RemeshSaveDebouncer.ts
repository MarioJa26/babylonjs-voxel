import { WorldStorage } from "../../Core/WorldStorage";
import { Chunk } from "../Chunk";

const REMESH_SAVE_DEBOUNCE_MS = 500;

export class RemeshSaveDebouncer {
	private pendingIds = new Set<bigint>();
	private flushingIds = new Set<bigint>();

	private timer: ReturnType<typeof setTimeout> | null = null;

	private readonly onTimer = (): void => {
		this.timer = null;
		this.flush();
	};

	queue(chunkId: bigint): void {
		this.pendingIds.add(chunkId);

		if (this.timer !== null) {
			clearTimeout(this.timer);
		}

		this.timer = setTimeout(this.onTimer, REMESH_SAVE_DEBOUNCE_MS);
	}

	delete(chunkId: bigint): void {
		this.pendingIds.delete(chunkId);
		this.flushingIds.delete(chunkId);

		if (this.pendingIds.size !== 0 || this.timer === null) {
			return;
		}

		clearTimeout(this.timer);
		this.timer = null;
	}

	private flush(): void {
		if (this.pendingIds.size === 0) {
			return;
		}

		const ids = this.pendingIds;
		this.pendingIds = this.flushingIds;
		this.flushingIds = ids;

		const chunksToSave: Chunk[] = [];

		for (const id of ids) {
			const chunk = Chunk.chunkInstances.get(id);

			if (chunk !== undefined && chunk.isLoaded && chunk.needsPersistence()) {
				chunksToSave.push(chunk);
			}
		}

		ids.clear();

		if (chunksToSave.length === 0) {
			return;
		}

		void WorldStorage.saveChunks(chunksToSave).catch((error: unknown) => {
			console.error("Post-remesh chunk save failed:", error);
		});
	}

	flushNow(): void {
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}

		this.flush();
	}

	clear(): void {
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}

		this.pendingIds.clear();
		this.flushingIds.clear();
	}

	get pendingCount(): number {
		return this.pendingIds.size;
	}
}

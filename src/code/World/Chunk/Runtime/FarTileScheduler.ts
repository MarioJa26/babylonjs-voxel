import type { GenerateFarTileRequest } from "../DataStructures/WorkerMessageType";

export type FarTileTask = Omit<GenerateFarTileRequest, "type">;

export class FarTileScheduler {
	private queue: FarTileTask[] = [];
	private readIdx = 0;
	private inFlight = 0;
	private nextRequestId = 1;
	readonly maxInFlight = 3;

	get hasPending(): boolean {
		return this.readIdx < this.queue.length;
	}

	get canDispatch(): boolean {
		return this.hasPending && this.inFlight < this.maxInFlight;
	}

	get inFlightCount(): number {
		return this.inFlight;
	}

	schedule(
		levelIndex: number,
		tileX: number,
		tileZ: number,
		generation: number,
	): number {
		const requestId = this.nextRequestId++;
		this.queue.push({
			requestId,
			generation,
			levelIndex,
			tileX,
			tileZ,
		});
		return requestId;
	}

	reset(): void {
		this.queue.length = 0;
		this.readIdx = 0;
	}

	tryDequeue(): FarTileTask | undefined {
		if (!this.canDispatch) return undefined;
		return this.queue[this.readIdx++];
	}

	markDispatched(): void {
		this.inFlight++;
	}

	markCompleted(): void {
		this.inFlight = Math.max(0, this.inFlight - 1);
	}

	compactIfNeeded(): boolean {
		if (this.readIdx > 64 && this.readIdx * 2 >= this.queue.length) {
			this.queue.copyWithin(0, this.readIdx);
			this.queue.length -= this.readIdx;
			this.readIdx = 0;
			return true;
		}
		return false;
	}
}

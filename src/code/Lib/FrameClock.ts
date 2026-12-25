export interface FrameClock {
	nowMs: number;
	deltaMs: number;
	deltaSec: number;
	frameId: number;
}

class SharedFrameClock implements FrameClock {
	nowMs = 0;
	deltaMs = 0;
	deltaSec = 0;
	frameId = 0;

	beginFrame(deltaMs: number, nowMs = -1): FrameClock {
		this.nowMs = nowMs >= 0 ? nowMs : performance.now();
		this.deltaMs =
			deltaMs > 0 && deltaMs < MAX_FRAME_DELTA_MS ? deltaMs : FALLBACK_DELTA_MS;
		this.deltaSec = this.deltaMs * 0.001;
		this.frameId++;
		return this;
	}
}

const MAX_FRAME_DELTA_MS = 100;
const FALLBACK_DELTA_MS = 16.667;

export const frameClock = new SharedFrameClock();

export function beginFrameClock(deltaMs: number, nowMs = -1): FrameClock {
	return frameClock.beginFrame(deltaMs, nowMs);
}

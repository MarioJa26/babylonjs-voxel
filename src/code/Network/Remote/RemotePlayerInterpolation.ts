
const INTERPOLATION_DELAY_MS = 60;

const MAX_EXTRAPOLATION_MS = 250;

const MAX_INTERPOLATION_SPAN_MS = 250;

export interface RemotePlayerNetworkSample {
	x: number;
	y: number;
	z: number;
	yaw: number;

	atMs: number;
}

export interface RemotePlayerRenderSnapshot {
	x: number;
	y: number;
	z: number;
	yaw: number;

	alpha: number;
}

export class RemotePlayerInterpolationBuffer {
	private count = 0;

	private olderX = 0;
	private olderY = 0;
	private olderZ = 0;
	private olderYaw = 0;
	private olderAtMs = 0;

	private newerX = 0;
	private newerY = 0;
	private newerZ = 0;
	private newerYaw = 0;
	private newerAtMs = 0;

	push(x: number, y: number, z: number, yaw: number, atMs: number): void {
		if (this.count === 0) {
			this.newerX = x;
			this.newerY = y;
			this.newerZ = z;
			this.newerYaw = normalizeYaw(yaw);
			this.newerAtMs = atMs;
			this.count = 1;
			return;
		}

		if (atMs < this.newerAtMs) {
			return;
		}

		if (atMs === this.newerAtMs) {
			this.newerX = x;
			this.newerY = y;
			this.newerZ = z;
			this.newerYaw = normalizeYaw(yaw);
			return;
		}

		if (atMs - this.newerAtMs > MAX_INTERPOLATION_SPAN_MS) {
			this.newerX = x;
			this.newerY = y;
			this.newerZ = z;
			this.newerYaw = normalizeYaw(yaw);
			this.newerAtMs = atMs;
			this.count = 1;
			return;
		}

		this.olderX = this.newerX;
		this.olderY = this.newerY;
		this.olderZ = this.newerZ;
		this.olderYaw = this.newerYaw;
		this.olderAtMs = this.newerAtMs;

		this.newerX = x;
		this.newerY = y;
		this.newerZ = z;
		this.newerYaw = normalizeYaw(yaw);
		this.newerAtMs = atMs;

		this.count = 2;
	}

	sample(nowMs: number, out: RemotePlayerRenderSnapshot): void {
		const count = this.count;

		if (count === 0) {
			out.x = 0;
			out.y = 0;
			out.z = 0;
			out.yaw = 0;
			out.alpha = 0;
			return;
		}

		if (count === 1) {
			out.x = this.newerX;
			out.y = this.newerY;
			out.z = this.newerZ;
			out.yaw = this.newerYaw;
			out.alpha = 0;
			return;
		}

		const olderAtMs = this.olderAtMs;
		const newerAtMs = this.newerAtMs;
		const spanMs = newerAtMs - olderAtMs;

		if (spanMs <= 0) {
			out.x = this.newerX;
			out.y = this.newerY;
			out.z = this.newerZ;
			out.yaw = this.newerYaw;
			out.alpha = 1;
			return;
		}

		const targetMs = nowMs - INTERPOLATION_DELAY_MS;
		const alpha = (targetMs - olderAtMs) / spanMs;

		const deltaX = this.newerX - this.olderX;
		const deltaY = this.newerY - this.olderY;
		const deltaZ = this.newerZ - this.olderZ;
		const deltaYaw = shortestYawDelta(this.olderYaw, this.newerYaw);

		if (alpha <= 0) {
			out.x = this.olderX;
			out.y = this.olderY;
			out.z = this.olderZ;
			out.yaw = this.olderYaw;
			out.alpha = 0;
			return;
		}

		if (alpha < 1) {
			out.x = this.olderX + deltaX * alpha;
			out.y = this.olderY + deltaY * alpha;
			out.z = this.olderZ + deltaZ * alpha;
			out.yaw = normalizeYaw(this.olderYaw + deltaYaw * alpha);
			out.alpha = alpha;
			return;
		}

		let extrapolationMs = targetMs - newerAtMs;

		if (extrapolationMs < 0) {
			extrapolationMs = 0;
		} else if (extrapolationMs > MAX_EXTRAPOLATION_MS) {
			extrapolationMs = MAX_EXTRAPOLATION_MS;
		}

		const extrapolationScale = extrapolationMs / spanMs;

		out.x = this.newerX + deltaX * extrapolationScale;
		out.y = this.newerY + deltaY * extrapolationScale;
		out.z = this.newerZ + deltaZ * extrapolationScale;
		out.yaw = normalizeYaw(this.newerYaw + deltaYaw * extrapolationScale);
		out.alpha = 1;
	}

	get lastSampleMs(): number {
		return this.count === 0 ? -1 : this.newerAtMs;
	}

	reset(): void {
		this.count = 0;
	}
}

function shortestYawDelta(fromYaw: number, toYaw: number): number {
	let delta = toYaw - fromYaw;

	if (delta > 180) {
		delta -= 360;
	} else if (delta < -180) {
		delta += 360;
	}

	return delta;
}

function normalizeYaw(yaw: number): number {
	if (yaw >= 360) {
		if (yaw < 720) {
			return yaw - 360;
		}

		return yaw % 360;
	}

	if (yaw < 0) {
		if (yaw >= -360) {
			return yaw + 360;
		}

		const normalized = yaw % 360;
		return normalized < 0 ? normalized + 360 : normalized;
	}

	return yaw;
}

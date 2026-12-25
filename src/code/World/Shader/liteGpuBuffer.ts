import type { EngineContext } from "@/code/Engine";

interface EngineWithDevice extends EngineContext {
	_device: GPUDevice;
}

function deviceOf(engine: EngineContext): GPUDevice {
	return (engine as EngineWithDevice)._device;
}

function ignoreGpuCompletion(): void {
}

export function onGpuWorkDone(engine: EngineContext): Promise<void> {
	return deviceOf(engine)
		.queue.onSubmittedWorkDone()
		.then(ignoreGpuCompletion, ignoreGpuCompletion);
}


const GPU_PRESSURE_IDLE_MS = 8;

const GPU_PRESSURE_MAX_MS = 120;

const GPU_PRESSURE_RANGE_INVERSE =
	1 / (GPU_PRESSURE_MAX_MS - GPU_PRESSURE_IDLE_MS);

const GPU_PRESSURE_DECAY_OLD = 0.9;
const GPU_PRESSURE_DECAY_SAMPLE = 0.1;

let _gpuPressureMs = 0;
let _gpuPressureFactor = 1;

function updateGpuPressureFactor(): void {
	const pressureMs = _gpuPressureMs;

	if (pressureMs <= GPU_PRESSURE_IDLE_MS) {
		_gpuPressureFactor = 1;
		return;
	}

	if (pressureMs >= GPU_PRESSURE_MAX_MS) {
		_gpuPressureFactor = 0;
		return;
	}

	_gpuPressureFactor =
		(GPU_PRESSURE_MAX_MS - pressureMs) * GPU_PRESSURE_RANGE_INVERSE;
}

export function publishGpuPressure(sampleMs: number): void {
	if (!Number.isFinite(sampleMs) || sampleMs < 0) {
		return;
	}

	const currentPressure = _gpuPressureMs;

	_gpuPressureMs =
		sampleMs > currentPressure
			? sampleMs
			: currentPressure * GPU_PRESSURE_DECAY_OLD +
				sampleMs * GPU_PRESSURE_DECAY_SAMPLE;

	updateGpuPressureFactor();
}

export function getGpuPressureMs(): number {
	return _gpuPressureMs;
}

export function getGpuPressureFactor(): number {
	return _gpuPressureFactor;
}

export function resetGpuPressure(): void {
	_gpuPressureMs = 0;
	_gpuPressureFactor = 1;
}

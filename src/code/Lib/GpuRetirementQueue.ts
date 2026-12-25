import {
	disposeMeshGpu,
	disposeStorageBuffer,
	type Mesh,
	type StorageBuffer,
} from "@/code/Engine";
import { Map1 } from "@/code/Maps/Map1";
import { onGpuWorkDone } from "@/code/World/Shader/liteGpuBuffer";

class GpuRetirementQueue {
	private meshes: Mesh[] = [];
	private storageBuffers: StorageBuffer[] = [];
	private scheduled = false;

	retireMesh(mesh: Mesh): void {
		this.meshes.push(mesh);
		this.schedule();
	}

	retireStorageBuffer(buffer: StorageBuffer): void {
		this.storageBuffers.push(buffer);
		this.schedule();
	}

	retireMeshes(meshes: readonly (Mesh | null | undefined)[]): void {
		let queued = 0;
		for (let i = 0; i < meshes.length; i++) {
			const mesh = meshes[i];
			if (mesh == null) continue;
			this.meshes.push(mesh);
			queued++;
		}
		if (queued !== 0) this.schedule();
	}

	pendingCount(): number {
		return this.meshes.length + this.storageBuffers.length;
	}

	private schedule(): void {
		if (this.scheduled) return;

		this.scheduled = true;

		const meshes = this.meshes;
		this.meshes = [];
		const storageBuffers = this.storageBuffers;
		this.storageBuffers = [];

		const engine = Map1.engine;

		if (!engine) {
			this.flushBatch(meshes, storageBuffers);
			return;
		}

		void onGpuWorkDone(engine)
			.catch((error: unknown) => {
				console.warn("GPU retirement fence failed; flushing anyway", error);
			})
			.then(() => this.flushBatch(meshes, storageBuffers));
	}

	private flushBatch(meshes: Mesh[], storageBuffers: StorageBuffer[]): void {
		this.scheduled = false;

		for (let i = 0; i < meshes.length; i++) {
			disposeMeshGpu(meshes[i]);
		}
		for (let i = 0; i < storageBuffers.length; i++) {
			disposeStorageBuffer(storageBuffers[i]);
		}

		if (this.meshes.length !== 0 || this.storageBuffers.length !== 0) {
			this.schedule();
		}
	}
}

export const GPU_RETIREMENT_QUEUE = new GpuRetirementQueue();

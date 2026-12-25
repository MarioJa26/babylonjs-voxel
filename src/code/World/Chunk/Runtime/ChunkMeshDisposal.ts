import { type Mesh, removeFromScene } from "@/code/Engine";
import { GPU_RETIREMENT_QUEUE } from "@/code/Lib/GpuRetirementQueue";

type Scene = Parameters<typeof removeFromScene>[0];

export function deferChunkMeshes(
	scene: Scene,
	opaque: Mesh | null,
	water: Mesh | null,
	cutout: Mesh | null,
): void {
	if (opaque !== null) {
		removeFromScene(scene, opaque);
	}
	if (water !== null) {
		removeFromScene(scene, water);
	}
	if (cutout !== null) {
		removeFromScene(scene, cutout);
	}

	GPU_RETIREMENT_QUEUE.retireMeshes([opaque, water, cutout]);
}

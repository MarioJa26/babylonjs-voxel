
import type { WorkerInternalMeshData } from "../../Chunk/DataStructures/WorkerInternalMeshData";
import { emitLodBorderSkirts } from "./LodBorderSkirts";
import { VoxelPipeline } from "./VoxelPipeline";
import type { MeshBuildSession } from "./WorkerMeshHelpers";

export const MeshEmitters = {
	buildVoxelMesh,
};

const FACE_DATA_BYTES_PER_QUAD = 12;
const GREEDY_QUAD_RESERVE_FACTOR = 8;

export function reserveMeshCapacity(
	out: WorkerInternalMeshData,
	maxQuads: number,
): void {
	const requiredEntries = maxQuads * FACE_DATA_BYTES_PER_QUAD;

	if (out.faceData.backingArray.length >= requiredEntries) {
		return;
	}

	out.faceData.ensureCapacity(requiredEntries);
}

export function buildVoxelMesh(
	session: MeshBuildSession,
	opaqueOut: WorkerInternalMeshData,
	waterOut: WorkerInternalMeshData,
	cutoutOut: WorkerInternalMeshData,
): void {
	const size = session.size;
	const sizeSquared = size * size;

	const maxQuads = sizeSquared * GREEDY_QUAD_RESERVE_FACTOR;

	reserveMeshCapacity(opaqueOut, maxQuads);
	reserveMeshCapacity(waterOut, maxQuads);
	reserveMeshCapacity(cutoutOut, maxQuads);

	session.quadOpaque.bind(opaqueOut);
	session.quadWater.bind(waterOut);
	session.quadCutout.bind(cutoutOut);

	let pipeline = session.pipeline;

	if (!pipeline) {
		pipeline = new VoxelPipeline(session);
		session.pipeline = pipeline;
	}

	pipeline.build();

	emitLodBorderSkirts(session);

	session.quadOpaque.finish();
	session.quadWater.finish();
	session.quadCutout.finish();
}


import { emitCustomShapes } from "./CustomShapeEmitter";
import { VoxelGreedyAdapter } from "./VoxelGreedyAdapter";
import type { MeshBuildSession } from "./WorkerMeshHelpers";

export class VoxelPipeline {
	private readonly session: MeshBuildSession;
	private readonly greedy: VoxelGreedyAdapter;

	constructor(session: MeshBuildSession) {
		this.session = session;
		this.greedy = new VoxelGreedyAdapter(session);
	}

	public build(): void {
		this.greedy.build();
		emitCustomShapes(this.session);
	}
}

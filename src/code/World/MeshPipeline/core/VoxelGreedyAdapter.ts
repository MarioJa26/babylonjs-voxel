
import type { GreedyFaceDescriptor } from "../types/MeshTypes";

import { greedyMesh } from "./GreedyPipeline";
import { VoxelFaceEmitterAdapter } from "./VoxelFaceEmitterAdapter";
import {
	extractAllSliceMasksX,
	extractAllSliceMasksY,
	extractAllSliceMasksZ,
} from "./VoxelMaskExtractor";
import type { MeshBuildSession } from "./WorkerMeshHelpers";

export class VoxelGreedyAdapter {
	private readonly _session: MeshBuildSession;
	private readonly _faceEmitter: VoxelFaceEmitterAdapter;

	private _currentAxis = 0;

	private readonly _emitFace: (desc: GreedyFaceDescriptor) => void;

	constructor(session: MeshBuildSession) {
		this._session = session;
		this._faceEmitter = new VoxelFaceEmitterAdapter(session);
		this._emitFace = this.emitFace.bind(this);
	}

	private emitFace(desc: GreedyFaceDescriptor): void {
		this._faceEmitter.emitVoxelFace(this._currentAxis, desc);
	}

	public build(): void {
		const session = this._session;

		const gridSize =
			session.meshGridSize > 0 ? session.meshGridSize : session.size;

		const area = gridSize * gridSize;
		const bankLength = area * (gridSize + 1);

		const maskBank = session.ensureMaskBank(bankLength);
		const lightBank = session.ensureLightBank(bankLength);
		const emitFace = this._emitFace;

		extractAllSliceMasksX(session, maskBank, lightBank);
		this._currentAxis = 0;
		greedyMesh(session, null, emitFace, maskBank, lightBank);

		extractAllSliceMasksZ(session, maskBank, lightBank);
		this._currentAxis = 2;
		greedyMesh(session, null, emitFace, maskBank, lightBank);

		extractAllSliceMasksY(session, maskBank, lightBank);
		this._currentAxis = 1;
		greedyMesh(session, null, emitFace, maskBank, lightBank);
	}
}

const EMPTY_U8 = new Uint8Array(0);

export class MeshData {
	faceData: Uint8Array = EMPTY_U8;
	faceCount = 0;
}

export const MESH_FACE_BYTES = 12;

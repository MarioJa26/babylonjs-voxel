export const FAR_TILE_FACE_WORDS = 4;
export const FAR_TILE_Y_OFFSET = 1024;

export class FaceWriter {
	private faces: Uint32Array;
	private wordCount = 0;

	public constructor(initialFaceCapacity = 4096) {
		const capacity = Math.floor(initialFaceCapacity);

		this.faces = new Uint32Array(
			(capacity > 0 ? capacity : 1) << 2,
		);
	}

	public emit(
		x: number,
		y: number,
		z: number,
		w: number,
		h: number,
		axis: number,
		backFace: number,
		tileX: number,
		tileY: number,
		light: number,
		kind: number,
	): void {
		const requiredWordCount = this.wordCount + 4;

		if (requiredWordCount > this.faces.length) {
			let newWordCapacity = this.faces.length << 1;

			if (newWordCapacity < requiredWordCount) {
				newWordCapacity = requiredWordCount;
			}

			const expanded = new Uint32Array(newWordCapacity);
			expanded.set(this.faces);
			this.faces = expanded;
		}

		const index = this.wordCount;

		let safeAxis = axis;
		if (safeAxis < 0 || safeAxis > 2) {
			safeAxis = axis % 3;
			if (safeAxis < 0) safeAxis += 3;
		}

		this.faces[index] =
			(x & 0x3ff) | (((y + 1024) & 0xfff) << 10) | ((z & 0x3ff) << 22);

		this.faces[index + 1] =
			(w & 0x3ff) |
			((h & 0x3ff) << 10) |
			((backFace & 1) << 20) |
			(safeAxis << 21);

		this.faces[index + 2] =
			(tileX & 0xff) | ((tileY & 0xff) << 8) | ((light & 0xff) << 16);

		this.faces[index + 3] = kind & 0xff;

		this.wordCount = requiredWordCount;
	}

	public getFaceCount(): number {
		return this.wordCount >>> 2;
	}

	public toUint32Array(): Uint32Array {
		return this.faces.slice(0, this.wordCount);
	}
}

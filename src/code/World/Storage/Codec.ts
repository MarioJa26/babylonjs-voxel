export interface Codec {
	inflate(bytes: Uint8Array, outLen: number): Uint8Array;

	deflate(bytes: Uint8Array, level: number): Uint8Array;
}

export const DEFLATE_LEVEL = 3;

export function toExactBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
		return bytes as Uint8Array<ArrayBuffer>;
	}

	return new Uint8Array(bytes);
}

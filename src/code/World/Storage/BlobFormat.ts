
export const BLOB_MARKER_RAW = 0x00;
export const BLOB_MARKER_DEFLATE = 0x01;

export const MIN_COMPRESSIBLE_BYTES = 128;

export const MAX_INFLATE_BYTES = 1 << 26;

export const DEFLATE_HEADER_BYTES = 5;

export enum BlobCodecOp {
	Inflate = 0,
	Deflate = 1,
}

export function readUint32LE(bytes: Uint8Array, offset: number): number {
	return (
		(bytes[offset] |
			(bytes[offset + 1] << 8) |
			(bytes[offset + 2] << 16) |
			(bytes[offset + 3] << 24)) >>>
		0
	);
}

export function writeUint32LE(
	bytes: Uint8Array,
	offset: number,
	value: number,
): void {
	bytes[offset] = value & 0xff;
	bytes[offset + 1] = (value >>> 8) & 0xff;
	bytes[offset + 2] = (value >>> 16) & 0xff;
	bytes[offset + 3] = value >>> 24;
}

export function validateInflatedLength(outLen: number): void {
	if (!Number.isInteger(outLen) || outLen < 0 || outLen > MAX_INFLATE_BYTES) {
		throw new Error(`Invalid inflated size: ${outLen}`);
	}
}

export function validateDecodedSize(
	actualLength: number,
	expectedLength: number,
): void {
	if (actualLength !== expectedLength) {
		throw new Error(
			`Decompressed size mismatch: expected ` +
				`${expectedLength}, got ${actualLength}`,
		);
	}
}

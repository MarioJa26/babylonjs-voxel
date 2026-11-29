/**
 * BlobFormat: the stored blob framing rules, shared by every codec path.
 *
 * This module deliberately has NO codec dependency (no codec library, no
 * CompressionStream, no worker). The main thread and the blob codec worker
 * must agree on how a frame is laid out and how large an inflated result is
 * allowed to be *before* any decompression runs, and pulling the framing in
 * from a module that also owns the codec would drag the codec into both
 * bundles.
 *
 * Frame layout:
 *
 *   [0x00][raw payload]
 *   [0x01][original length:u32 LE][deflated payload]
 *
 * Values whose first byte is neither marker are legacy unframed blobs written
 * before compression existed and are passed through unchanged.
 */

export const BLOB_MARKER_RAW = 0x00;
export const BLOB_MARKER_DEFLATE = 0x01;

/** Below this size, compression is unlikely to recover its CPU cost. */
export const MIN_COMPRESSIBLE_BYTES = 128;

/**
 * Maximum accepted decompressed size from untrusted framing metadata.
 *
 * The declared original length comes from stored bytes, so it is validated
 * before a single output byte is allocated. Every codec also bounds its own
 * output to that same length, so a corrupt frame cannot allocate past it.
 */
export const MAX_INFLATE_BYTES = 1 << 26; // 64 MiB

/** [marker:1][original length:4] */
export const DEFLATE_HEADER_BYTES = 5;

/**
 * Shared protocol for the codec worker: main thread and worker must agree on
 * the numeric operation values in exactly one place.
 */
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

/**
 * Validate a declared inflated size before it is used as an allocation size.
 * Throws for anything that is not a non-negative integer within the cap.
 */
export function validateInflatedLength(outLen: number): void {
	if (!Number.isInteger(outLen) || outLen < 0 || outLen > MAX_INFLATE_BYTES) {
		throw new Error(`Invalid inflated size: ${outLen}`);
	}
}

/**
 * The exact-length check: an inflated result must be byte-for-byte the size
 * the frame declared, whether the codec produced too little or too much.
 */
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

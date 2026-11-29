/**
 * Codec: the small interface the synchronous compression library is hidden
 * behind.
 *
 * The browser codec worker runs the native CompressionStream/DecompressionStream
 * directly (async, batched with Promise.all — see blobCodec.worker.ts). This
 * interface is for the synchronous fallback: the Node path (node:zlib), which
 * has no Worker global and runs the batch in-process. Swapping in a different
 * synchronous codec later means writing one more module that satisfies this
 * interface — the framing, the store and the protocol do not change.
 *
 * Both directions use the zlib wrapper (RFC 1950), the same container as the
 * `deflate` format of the Compression Streams API, so blobs written by any
 * implementation stay readable by every other one.
 */
export interface Codec {
	/**
	 * Inflate a zlib-wrapped payload into exactly `outLen` bytes.
	 *
	 * Implementations MUST reject a payload whose real output does not match
	 * `outLen` — both when it is larger (which would otherwise be truncated
	 * silently) and when it is smaller.
	 *
	 * @throws {Error} on a corrupt payload or a size mismatch.
	 */
	inflate(bytes: Uint8Array, outLen: number): Uint8Array;

	/**
	 * Deflate bytes with a zlib wrapper at `level` (0-9, higher = slower and
	 * smaller). The result must own its ArrayBuffer so it can be transferred.
	 *
	 * @throws {Error} for an out-of-range level.
	 */
	deflate(bytes: Uint8Array, level: number): Uint8Array;
}

/**
 * The one compression level used by the write path.
 *
 * 3 trades a little ratio for noticeably less CPU than the default 6, and the
 * chunk blobs this compresses are re-read far more often than they are
 * rewritten. See benchmarks/blob-codec-bench.ts for the level sweep.
 */
export const DEFLATE_LEVEL = 3;

/**
 * Return `bytes` backed by its own complete ArrayBuffer, copying only when it
 * is a view into a larger (or shared) buffer.
 *
 * Every batched result is transferred to the main thread, and transferring a
 * view into a shared buffer would either send unrelated bytes or pin memory
 * the bookkeeping does not know about. For example a pooled Node Buffer is a
 * 8 KiB allocation holding a 30-byte result.
 */
export function toExactBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	if (
		bytes.buffer instanceof ArrayBuffer &&
		bytes.byteOffset === 0 &&
		bytes.byteLength === bytes.buffer.byteLength
	) {
		return bytes as Uint8Array<ArrayBuffer>;
	}

	return new Uint8Array(bytes);
}

// ---------------------------------------------------------------------------
// Node.js-only zlib codec for BlobCompression.
//
// This file must never be statically reachable from the browser graph: it
// pulls in node:zlib, which Vite would externalize into the web build as dead
// weight. Node has no `Worker` global, so the batch runs in-process on
// node:zlib behind the `Codec` interface. BlobCompression.ts reaches it only
// through a lazy `await import()` that resolves to null in the browser (the
// capability probe fails on the externalized stub), keeping the inline
// CompressionStream path as the browser fallback.
// ---------------------------------------------------------------------------

import { validateDecodedSize, validateInflatedLength } from "./BlobFormat";
import { type Codec, toExactBytes } from "./Codec";

/**
 * Blob and stream APIs require an ArrayBuffer-backed view. Shared or resizable
 * buffers are copied before being passed to the native codec. (Local copy of
 * the identical helper in BlobCompression.ts — kept here so this module has no
 * import edge into the browser file.)
 */
function toPlainBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	const buffer = bytes.buffer;

	if (
		buffer instanceof ArrayBuffer &&
		(buffer as ArrayBuffer & { resizable?: boolean }).resizable !== true
	) {
		return bytes as Uint8Array<ArrayBuffer>;
	}

	return new Uint8Array(bytes);
}

/**
 * Creates the node:zlib `Codec`, or null when the import fails (e.g. in a
 * bundle where node:zlib is externalized to a stub whose exports do not pass
 * the capability probe below).
 */
export function createNodeZlibCodec(): Promise<Codec | null> {
	return (async (): Promise<Codec | null> => {
		try {
			const zlib = await import("node:zlib");

			if (
				typeof zlib.inflateSync !== "function" ||
				typeof zlib.deflateSync !== "function"
			) {
				return null;
			}

			return {
				inflate(bytes: Uint8Array, outLen: number): Uint8Array {
					validateInflatedLength(outLen);

					/*
					 * maxOutputLength bounds the decode to the size the frame
					 * declared, so a corrupt or hostile frame cannot allocate
					 * past it: too large throws, too small is caught by the
					 * exact-length check. zlib verifies the Adler-32 trailer
					 * itself.
					 */
					const buffer = zlib.inflateSync(toPlainBytes(bytes), {
						maxOutputLength: Math.max(outLen, 1),
					});
					const out = toExactBytes(
						new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
					);

					validateDecodedSize(out.byteLength, outLen);

					return out;
				},

				deflate(bytes: Uint8Array, level: number): Uint8Array {
					return toExactBytes(
						new Uint8Array(zlib.deflateSync(toPlainBytes(bytes), { level })),
					);
				},
			};
		} catch {
			return null;
		}
	})();
}

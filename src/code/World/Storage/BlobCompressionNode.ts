
import { validateDecodedSize, validateInflatedLength } from "./BlobFormat";
import { type Codec, toExactBytes } from "./Codec";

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

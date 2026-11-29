/**
 * fflateCodec: the fflate implementation of `Codec`.
 *
 * This is what the blob codec worker runs. Keeping it behind the `Codec`
 * interface means the protocol, the framing and the store never see the
 * library, so libdeflate can replace it later without touching any of them.
 *
 * Only `zlibSync` and `unzlibSync` are imported, so the tree-shaken worker
 * bundle carries the deflate core and nothing else.
 */
import { unzlibSync, zlibSync } from "fflate";
import { validateDecodedSize, validateInflatedLength } from "./BlobFormat";
import { type Codec, toExactBytes } from "./Codec";

/**
 * fflate's Adler-32 reduction run length.
 *
 * NMAX is the classic zlib bound: 5552 is the longest run over which the
 * 32-bit accumulators cannot exceed 2^32, so the two modular reductions per
 * run are all that is needed.
 */
const ADLER_NMAX = 5552;
const ADLER_MOD = 65521;

/**
 * fflate narrows `level` to a literal union while `Codec` keeps it a plain
 * number, so the validated value is narrowed here once.
 */
type FflateLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

/**
 * Adler-32 (RFC 1950) over the decoded bytes.
 *
 * Measured at 0.05 ms for a 64 KB chunk against 0.50 ms for the inflate that
 * produced it, i.e. ~10% — cheaper than the checksum work zlib does natively
 * on the path this replaces, and the only way to notice a payload that is
 * structurally valid but decodes to the wrong bytes.
 */
function adler32(bytes: Uint8Array): number {
	let a = 1;
	let b = 0;
	let i = 0;
	const length = bytes.length;

	while (i < length) {
		const end = i + ADLER_NMAX < length ? i + ADLER_NMAX : length;

		for (; i < end; i++) {
			a += bytes[i];
			b += a;
		}

		a %= ADLER_MOD;
		b %= ADLER_MOD;
	}

	return ((b << 16) | a) >>> 0;
}

/**
 * Verify the checksum trailer of a zlib stream against the decoded output.
 *
 * fflate slices the trailing four bytes off before inflating (`unzlibSync`
 * reads `data.subarray(zls(data, dictionary), -4)`), so it never checks them:
 * a payload can decode "successfully" with a corrupted trailer or a
 * corrupted body. DecompressionStream and node:zlib both verify the
 * checksum, so this keeps the worker path at the same integrity level — and
 * it is what turns a silently truncated decode into an error, because the
 * checksum is computed over the whole original output while only `outLen`
 * bytes of it exist.
 */
function verifyAdler32(payload: Uint8Array, output: Uint8Array): void {
	if (payload.byteLength < 4) {
		throw new Error("Deflated payload is missing its Adler-32 trailer");
	}

	const last = payload.byteLength;
	const expected =
		((payload[last - 4] << 24) |
			(payload[last - 3] << 16) |
			(payload[last - 2] << 8) |
			payload[last - 1]) >>>
		0;

	const actual = adler32(output);

	if (actual !== expected) {
		throw new Error(
			`Deflated payload failed its Adler-32 check: expected ` +
				`${expected}, got ${actual}`,
		);
	}
}

export const fflateCodec: Codec = {
	inflate(bytes: Uint8Array, outLen: number): Uint8Array {
		validateInflatedLength(outLen);

		/*
		 * Allocate exactly the size the frame declared. With an explicit `out`
		 * buffer fflate never grows it, which is what bounds a hostile frame:
		 * a payload that decodes to MORE than outLen keeps writing past the
		 * end (typed-array writes out of range are silently dropped) and
		 * returns a full buffer, while one that decodes to LESS returns a
		 * short view. Both are caught below — the length check for the short
		 * case, and the checksum (computed over the full output) for the
		 * truncated one.
		 */
		const out = new Uint8Array(outLen);
		const result = unzlibSync(bytes, { out });

		validateDecodedSize(result.byteLength, outLen);
		verifyAdler32(bytes, result);

		/*
		 * `out` was sized outLen and the decode matched it, so `result` is a
		 * view over the whole of its own buffer and needs no copy before it
		 * can be transferred.
		 */
		return result;
	},

	deflate(bytes: Uint8Array, level: number): Uint8Array {
		if (!Number.isInteger(level) || level < 0 || level > 9) {
			throw new Error(`Invalid compression level: ${level}`);
		}

		return toExactBytes(zlibSync(bytes, { level: level as FflateLevel }));
	},
};

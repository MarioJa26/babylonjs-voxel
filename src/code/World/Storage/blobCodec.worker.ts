/**
 * blobCodec.worker.ts: batched off-main-thread deflate/inflate for chunk blobs.
 *
 * Protocol (one message per wave, not one per blob):
 *
 *   in   { id, op: "inflate" | "deflate", items: Uint8Array[], outLens?: number[] }
 *   out  { id, ok: true,  results: (Uint8Array | null)[] }
 *   out  { id, ok: false }                 envelope rejected
 *
 * The batch is the point: a wave of 64 blobs costs one structured clone in and
 * one transfer out instead of 64 of each.
 *
 * Processing is synchronous and sequential, one item after another. A failure
 * belongs to the item that failed — it becomes `null` — so one corrupt frame
 * cannot throw away the other 63 decodes in its wave.
 *
 * Every result owns its own ArrayBuffer and all of them are transferred in a
 * single postMessage. Returning one big buffer with subarray views instead
 * would be worse than useless here: the LRU cache counts each entry's own
 * byteLength, so one retained view would pin the entire wave (64 × ~64 KB)
 * while the budget believed it held a single chunk.
 */
import { MAX_INFLATE_BYTES } from "./BlobFormat";
import { DEFLATE_LEVEL, toExactBytes } from "./Codec";
import { fflateCodec } from "./fflateCodec";

/** Substituted for a missing `outLens` so the index below never sees `undefined`. */
const EMPTY_OUT_LENS: number[] = [];

type CodecRequest = {
	id: number;
	op: "inflate" | "deflate";
	items: Uint8Array<ArrayBuffer>[];
	outLens?: number[];
};

type CodecSuccessResponse = {
	id: number;
	ok: true;
	results: (Uint8Array<ArrayBuffer> | null)[];
};

type CodecFailureResponse = {
	id: number;
	ok: false;
};

function isValidEnvelope(request: CodecRequest): boolean {
	if (request == null) return false;
	if (!Number.isSafeInteger(request.id) || request.id < 0) return false;
	if (request.op !== "inflate" && request.op !== "deflate") return false;
	if (!Array.isArray(request.items)) return false;

	for (let i = 0; i < request.items.length; i++) {
		if (!(request.items[i] instanceof Uint8Array)) return false;
	}

	/*
	 * `outLens` is what the main thread validated the framing against, so it
	 * has to line up exactly with the payloads it describes: a missing or
	 * short list would otherwise read `undefined` as a size.
	 */
	if (request.op === "inflate") {
		if (!Array.isArray(request.outLens)) return false;
		if (request.outLens.length !== request.items.length) return false;

		for (let i = 0; i < request.outLens.length; i++) {
			const outLen = request.outLens[i];

			if (typeof outLen !== "number" || !Number.isInteger(outLen)) {
				return false;
			}

			/*
			 * Last line of defence before an allocation: the size comes from
			 * stored bytes, so re-check the cap here even though the main
			 * thread already did.
			 */
			if (outLen < 0 || outLen > MAX_INFLATE_BYTES) return false;
		}
	}

	return true;
}

function envelopeId(request: CodecRequest): number {
	return request != null && Number.isSafeInteger(request.id) ? request.id : 0;
}

self.onmessage = (event: MessageEvent<CodecRequest>): void => {
	const request = event.data;

	if (!isValidEnvelope(request)) {
		postFailure(envelopeId(request));
		return;
	}

	const { id, op, items } = request;
	const outLens = request.outLens ?? EMPTY_OUT_LENS;
	const count = items.length;
	const results = new Array<Uint8Array<ArrayBuffer> | null>(count);
	const transfers: ArrayBuffer[] = [];

	for (let i = 0; i < count; i++) {
		let decoded: Uint8Array<ArrayBuffer> | null = null;

		try {
			/*
			 * toExactBytes is the transfer-safety check: a result that does
			 * not wholly own its buffer is copied, so one wave can never
			 * share buffers between results.
			 */
			decoded = toExactBytes(
				op === "inflate"
					? fflateCodec.inflate(items[i], outLens[i])
					: fflateCodec.deflate(items[i], DEFLATE_LEVEL),
			);
		} catch {
			decoded = null;
		}

		if (decoded !== null) {
			transfers.push(decoded.buffer);
		}

		results[i] = decoded;
	}

	const response: CodecSuccessResponse = { id, ok: true, results };

	self.postMessage(response, transfers);
};

function postFailure(id: number): void {
	const response: CodecFailureResponse = { id, ok: false };

	self.postMessage(response);
}

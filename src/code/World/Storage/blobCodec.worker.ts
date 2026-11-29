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
 * The codec is the native CompressionStream/DecompressionStream, run in
 * parallel over the wave with Promise.all. This was measured against the
 * fflate version it replaced on the same machine and in the same worker:
 * native is ~2.2x faster on inflate and ~1.8x on deflate (browser harness in
 * .tmp-bb/), so batching native beats batching fflate. DecompressionStream
 * also verifies the Adler-32 trailer itself, matching the integrity level the
 * inline fallback and node:zlib provide.
 *
 * The web CompressionStream exposes no compression level (the spec constructor
 * takes only a format, and browsers ignore a `{ level }` argument), so this
 * path cannot honour DEFLATE_LEVEL the way node:zlib does. The two backends
 * therefore write frames that differ in bytes but agree in container, and
 * every reader accepts frames written by either.
 *
 * Every result owns its own ArrayBuffer and all of them are transferred in a
 * single postMessage. Returning one big buffer with subarray views instead
 * would be worse than useless here: the LRU cache counts each entry's own
 * byteLength, so one retained view would pin the entire wave (64 x ~64 KB)
 * while the budget believed it held a single chunk.
 */
import { MAX_INFLATE_BYTES } from "./BlobFormat";
import { toExactBytes } from "./Codec";

const FORMAT = "deflate";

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

/**
 * Feed one payload into a native stream codec and combine its output.
 *
 * Reading begins before writing so codec backpressure cannot deadlock when the
 * readable side fills. On error both halves are aborted so the stream cannot
 * outlive the failure.
 */
async function runStream(
	codec: {
		readable: ReadableStream<Uint8Array<ArrayBuffer>>;
		writable: WritableStream<BufferSource>;
	},
	bytes: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
	const reader = codec.readable.getReader();
	const writer = codec.writable.getWriter();

	const outputChunks: Uint8Array<ArrayBuffer>[] = [];
	let outputLength = 0;

	const readPromise = (async (): Promise<void> => {
		for (;;) {
			const result = await reader.read();

			if (result.done) {
				return;
			}

			const value = result.value;
			outputChunks.push(value);
			outputLength += value.byteLength;
		}
	})();

	try {
		await writer.write(bytes);
		await writer.close();
		await readPromise;
	} catch (error) {
		/*
		 * Abort/cancel both halves. Promise rejections are observed because the
		 * original codec error is the one exposed to the caller.
		 */
		void writer.abort(error).catch(() => {});
		void reader.cancel(error).catch(() => {});
		void readPromise.catch(() => {});

		throw error;
	} finally {
		writer.releaseLock();
		reader.releaseLock();
	}

	if (outputChunks.length === 1) {
		return outputChunks[0];
	}

	const output = new Uint8Array(outputLength);
	let offset = 0;

	for (let i = 0; i < outputChunks.length; i++) {
		const chunk = outputChunks[i];

		output.set(chunk, offset);
		offset += chunk.byteLength;
	}

	return output;
}

/**
 * Inflate a zlib payload to exactly `outLen` bytes.
 *
 * DecompressionStream verifies the Adler-32 trailer itself; the exact-length
 * check catches a frame whose declared size does not match its real output in
 * either direction (truncation OR overshoot).
 */
async function inflateItem(
	bytes: Uint8Array<ArrayBuffer>,
	outLen: number,
): Promise<Uint8Array<ArrayBuffer>> {
	if (!Number.isInteger(outLen) || outLen < 0 || outLen > MAX_INFLATE_BYTES) {
		throw new Error(`Invalid inflated size: ${outLen}`);
	}

	const out = await runStream(new DecompressionStream(FORMAT), bytes);

	if (out.byteLength !== outLen) {
		throw new Error(
			`Decompressed size mismatch: expected ${outLen}, got ${out.byteLength}`,
		);
	}

	return toExactBytes(out);
}

async function deflateItem(
	bytes: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
	/*
	 * The web CompressionStream takes no compression level (spec constructor
	 * is single-argument; browsers ignore a `{ level }` option), so the level
	 * node:zlib applies on its path does not carry over here. The container is
	 * identical, so the frames remain mutually readable.
	 */
	return toExactBytes(await runStream(new CompressionStream(FORMAT), bytes));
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
	const results: (Uint8Array<ArrayBuffer> | null)[] = new Array(count);
	const transfers: ArrayBuffer[] = [];

	/*
	 * Decode the whole wave in parallel. The batch is exactly one wave (bounded
	 * by CODEC_WAVE_SIZE on the main thread), so the stream burst is one
	 * bounded batch — the deliberate trade for hiding per-stream startup
	 * latency. A failure belongs to the item that failed and becomes `null`, so
	 * one corrupt frame cannot discard the other 63 decodes in its wave.
	 */
	void Promise.all(
		items.map((item, i) =>
			(op === "inflate"
				? inflateItem(item, outLens[i])
				: deflateItem(item)
			).then(
				(decoded) => {
					/*
					 * toExactBytes is the transfer-safety check: a result that
					 * does not wholly own its buffer is copied, so one wave can
					 * never share buffers between results.
					 */
					results[i] = decoded;
					transfers.push(decoded.buffer);
				},
				() => {
					results[i] = null;
				},
			),
		),
	).then(() => {
		const response: CodecSuccessResponse = { id, ok: true, results };

		self.postMessage(response, transfers);
	});
};

function postFailure(id: number): void {
	const response: CodecFailureResponse = { id, ok: false };

	self.postMessage(response);
}

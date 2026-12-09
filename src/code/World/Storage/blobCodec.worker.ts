/**
 * Batched native deflate/inflate worker.
 *
 * Protocol:
 *   in:  { id, op, packed, lengths, outLens? } — op is a BlobCodecOp numeric
 *        value; `packed` is one transferred buffer holding every item back to
 *        back and `lengths` slices it.
 *   out: { id, ok: true, results, recycle? } — `recycle` is the packed input
 *        buffer, transferred back for the sender to reuse.
 *   out: { id, ok: false }
 *
 * Performance:
 * - One message per wave.
 * - One packed input buffer instead of one structured-cloned view per item.
 * - Native CompressionStream / DecompressionStream.
 * - Bounded concurrent streams to control peak memory usage.
 * - Inflate writes directly into its final, exact-sized output buffer.
 * - Deflate collects stream chunks and performs one final allocation.
 * - Results are independent buffers and are transferred together.
 */
import { BlobCodecOp, MAX_INFLATE_BYTES } from "./BlobFormat";

const FORMAT = "deflate";

/**
 * Tune against your actual workload.
 *
 * Lower values reduce peak memory and native stream pressure.
 * Higher values may improve throughput on machines with more CPU capacity.
 */
const MAX_CONCURRENT_CODECS = 8;

type CodecRequest = {
	id: number;
	op: BlobCodecOp;
	/**
	 * One buffer holding every item back to back; `lengths` slices it.
	 * Transferred in, then transferred back with the response for reuse.
	 */
	packed: ArrayBuffer;
	lengths: number[];
	outLens?: number[];
};

type CodecSuccessResponse = {
	id: number;
	ok: true;
	results: (Uint8Array<ArrayBuffer> | null)[];
	/** The packed input buffer, handed back so the sender can reuse it. */
	recycle?: ArrayBuffer;
};

type CodecFailureResponse = {
	id: number;
	ok: false;
};

/**
 * Important:
 * Native CompressionStream and DecompressionStream can expose
 * Uint8Array<ArrayBufferLike>.
 *
 * Do not narrow the readable stream to ArrayBuffer.
 * Final output buffers are always owned ArrayBuffers.
 */
type CodecStream = {
	readable: ReadableStream<Uint8Array<ArrayBufferLike>>;
	writable: WritableStream<BufferSource>;
};

/**
 * Validate the complete message before starting any codec work.
 */
function isValidEnvelope(value: unknown): value is CodecRequest {
	if (typeof value !== "object" || value === null) {
		return false;
	}

	const request = value as {
		id?: unknown;
		op?: unknown;
		packed?: unknown;
		lengths?: unknown;
		outLens?: unknown;
	};

	if (!Number.isSafeInteger(request.id) || (request.id as number) < 0) {
		return false;
	}

	if (
		request.op !== BlobCodecOp.Inflate &&
		request.op !== BlobCodecOp.Deflate
	) {
		return false;
	}

	if (!(request.packed instanceof ArrayBuffer)) {
		return false;
	}

	if (!Array.isArray(request.lengths)) {
		return false;
	}

	const packed = request.packed;
	const lengths = request.lengths;
	let totalLength = 0;

	for (let i = 0; i < lengths.length; i++) {
		const length = lengths[i];

		if (typeof length !== "number" || !Number.isInteger(length) || length < 0) {
			return false;
		}

		totalLength += length;

		// Every view must stay inside the packed buffer.
		if (totalLength > packed.byteLength) {
			return false;
		}
	}

	if (request.op === BlobCodecOp.Inflate) {
		if (!Array.isArray(request.outLens)) {
			return false;
		}

		const outLens = request.outLens;

		if (outLens.length !== lengths.length) {
			return false;
		}

		for (let i = 0; i < outLens.length; i++) {
			const length = outLens[i];

			if (
				typeof length !== "number" ||
				!Number.isInteger(length) ||
				length < 0 ||
				length > MAX_INFLATE_BYTES
			) {
				return false;
			}
		}
	}

	return true;
}

function envelopeId(value: unknown): number {
	if (typeof value !== "object" || value === null) {
		return 0;
	}

	const id = (value as { id?: unknown }).id;

	return Number.isSafeInteger(id) ? (id as number) : 0;
}

/**
 * Consume a native codec stream.
 *
 * When expectedLength is supplied, output is written directly into one
 * preallocated buffer. This is the fast path for inflate.
 *
 * Without expectedLength, chunks are retained and joined once. This is
 * used by deflate, whose final output length is not known in advance.
 *
 * Reading starts before writing to avoid stream backpressure deadlocks.
 */
async function runStream(
	codec: CodecStream,
	bytes: Uint8Array<ArrayBuffer>,
	expectedLength?: number,
): Promise<Uint8Array<ArrayBuffer>> {
	const reader = codec.readable.getReader();
	const writer = codec.writable.getWriter();

	// Inflate: allocate the final output exactly once.
	const output =
		expectedLength === undefined ? undefined : new Uint8Array(expectedLength);

	// Deflate: retain native output chunks until their total size is known.
	const chunks =
		output === undefined ? ([] as Uint8Array<ArrayBufferLike>[]) : undefined;

	let outputLength = 0;

	const readPromise = (async (): Promise<void> => {
		for (;;) {
			const result = await reader.read();

			if (result.done) {
				return;
			}

			const chunk = result.value;
			const chunkLength = chunk.byteLength;
			const nextLength = outputLength + chunkLength;

			// Reject decompression overshoot before copying or allocating more.
			if (expectedLength !== undefined && nextLength > expectedLength) {
				throw new Error(
					`Decompressed size mismatch: expected ${expectedLength}, exceeded by ${nextLength - expectedLength} bytes`,
				);
			}

			if (chunkLength === 0) {
				continue;
			}

			if (output !== undefined) {
				output.set(chunk, outputLength);
			} else if (chunks !== undefined) {
				chunks.push(chunk);
			}

			outputLength = nextLength;
		}
	})();

	/*
	 * If reading fails, immediately abort the writable side.
	 * This prevents a pending write from waiting forever on stream
	 * backpressure after the reader has stopped consuming output.
	 */
	void readPromise.catch((error: unknown) => {
		void writer.abort(error).catch(() => {});
	});

	try {
		await writer.write(bytes);
		await writer.close();
		await readPromise;
	} catch (error) {
		/*
		 * Stop both sides and settle the outstanding read before releasing
		 * their locks. The original codec error remains the reported error.
		 */
		await Promise.all([
			writer.abort(error).catch(() => {}),
			reader.cancel(error).catch(() => {}),
			readPromise.catch(() => {}),
		]);

		throw error;
	} finally {
		writer.releaseLock();
		reader.releaseLock();
	}

	// Inflate: exact-length validation and return without another copy.
	if (output !== undefined) {
		if (outputLength !== expectedLength) {
			throw new Error(
				`Decompressed size mismatch: expected ${expectedLength}, got ${outputLength}`,
			);
		}

		return output;
	}

	// Deflate: handle an empty result without retaining a stream chunk.
	if (outputLength === 0) {
		return new Uint8Array(0);
	}

	// `output` was undefined here (otherwise we would have returned above),
	// which is exactly when `chunks` was allocated.
	if (chunks === undefined) {
		throw new Error("Unexpected: no output chunks to combine");
	}

	const outputChunks = chunks;

	/*
	 * Fast path: reuse the native chunk only when it owns its complete
	 * ArrayBuffer. It is then safe to transfer without copying.
	 */
	if (outputChunks.length === 1) {
		const chunk = outputChunks[0];
		const buffer = chunk.buffer;

		if (
			buffer instanceof ArrayBuffer &&
			chunk.byteOffset === 0 &&
			chunk.byteLength === buffer.byteLength
		) {
			return new Uint8Array(buffer);
		}
	}

	// Multiple chunks: allocate one exact-sized result and concatenate once.
	const result = new Uint8Array(outputLength);
	let offset = 0;

	for (let i = 0; i < outputChunks.length; i++) {
		const chunk = outputChunks[i];

		result.set(chunk, offset);
		offset += chunk.byteLength;
	}

	return result;
}

async function inflateItem(
	bytes: Uint8Array<ArrayBuffer>,
	outLen: number,
): Promise<Uint8Array<ArrayBuffer>> {
	if (!Number.isInteger(outLen) || outLen < 0 || outLen > MAX_INFLATE_BYTES) {
		throw new Error(`Invalid inflated size: ${outLen}`);
	}

	return runStream(new DecompressionStream(FORMAT), bytes, outLen);
}

async function deflateItem(
	bytes: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
	/*
	 * CompressionStream does not expose a compression-level option.
	 * Its zlib container remains compatible with the other backend.
	 */
	return runStream(new CompressionStream(FORMAT), bytes);
}

/**
 * Process the wave with a bounded number of active native streams.
 *
 * The shared index is incremented synchronously before each await, so
 * workers claim distinct items. Results remain in original input order.
 */
async function processBatch(request: CodecRequest): Promise<void> {
	const { id, op, packed, lengths } = request;
	const count = lengths.length;

	if (op === BlobCodecOp.Inflate && request.outLens === undefined) {
		postFailure(id);
		return;
	}

	/*
	 * Slice the packed input once into per-item views. No bytes are copied:
	 * every view aliases the transferred buffer, which stays alive until the
	 * whole wave (and therefore every codec stream consuming it) finishes.
	 */
	const items = new Array<Uint8Array<ArrayBuffer>>(count);
	let offset = 0;

	for (let i = 0; i < count; i++) {
		const length = lengths[i];
		items[i] = new Uint8Array(packed, offset, length);
		offset += length;
	}

	/*
	 * The per-item codec, bound once. isValidEnvelope guarantees outLens
	 * is present for an Inflate wave; the inner check turns a missing
	 * field into a per-item failure rather than a non-null assertion.
	 */
	const runItem = (
		item: Uint8Array<ArrayBuffer>,
		index: number,
	): Promise<Uint8Array<ArrayBuffer>> => {
		if (op === BlobCodecOp.Inflate) {
			const outLens = request.outLens;

			if (outLens === undefined) {
				return Promise.reject(new Error("Missing outLens for inflate"));
			}

			return inflateItem(item, outLens[index]);
		}

		return deflateItem(item);
	};

	const results: (Uint8Array<ArrayBuffer> | null)[] = new Array(count);

	const concurrency = Math.min(count, MAX_CONCURRENT_CODECS);

	let nextIndex = 0;

	const workers = new Array<Promise<void>>(concurrency);

	for (let workerIndex = 0; workerIndex < concurrency; workerIndex++) {
		workers[workerIndex] = (async (): Promise<void> => {
			for (;;) {
				const index = nextIndex++;

				if (index >= count) {
					return;
				}

				try {
					results[index] = await runItem(items[index], index);
				} catch {
					// One corrupt or failed item must not discard the wave.
					results[index] = null;
				}
			}
		})();
	}

	await Promise.all(workers);

	/*
	 * Guarantee that every transferred result owns its buffer:
	 * - an independent ArrayBuffer,
	 * - byte offset zero,
	 * - a view covering its entire buffer.
	 */
	const transfers: ArrayBuffer[] = [];
	const ownedBuffers = new Set<ArrayBuffer>();

	for (let i = 0; i < count; i++) {
		let result = results[i];

		if (result === null) {
			continue;
		}

		const buffer = result.buffer;

		if (
			result.byteOffset !== 0 ||
			result.byteLength !== buffer.byteLength ||
			ownedBuffers.has(buffer)
		) {
			result = new Uint8Array(result);
			results[i] = result;
		}

		ownedBuffers.add(result.buffer);
		transfers.push(result.buffer);
	}

	const response: CodecSuccessResponse = {
		id,
		ok: true,
		results,
	};

	/*
	 * Hand the packed input buffer back for reuse. Guard against the
	 * (theoretically impossible) case of a result aliasing it, which would
	 * otherwise appear twice in the transfer list.
	 */
	if (!ownedBuffers.has(packed)) {
		response.recycle = packed;
		transfers.push(packed);
	}

	self.postMessage(response, transfers);
}

function postFailure(id: number): void {
	const response: CodecFailureResponse = {
		id,
		ok: false,
	};

	self.postMessage(response);
}

self.onmessage = (event: MessageEvent<unknown>): void => {
	const request = event.data;

	if (!isValidEnvelope(request)) {
		postFailure(envelopeId(request));
		return;
	}

	void processBatch(request);
};

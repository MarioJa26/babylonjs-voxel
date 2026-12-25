import { BlobCodecOp, MAX_INFLATE_BYTES } from "./BlobFormat";

const FORMAT = "deflate";

const MAX_CONCURRENT_CODECS = 8;

type CodecRequest = {
	id: number;
	op: BlobCodecOp;
	packed: ArrayBuffer;
	lengths: number[];
	outLens?: number[];
};

type CodecSuccessResponse = {
	id: number;
	ok: true;
	results: (Uint8Array<ArrayBuffer> | null)[];
	recycle?: ArrayBuffer;
};

type CodecFailureResponse = {
	id: number;
	ok: false;
};

type CodecStream = {
	readable: ReadableStream<Uint8Array<ArrayBufferLike>>;
	writable: WritableStream<BufferSource>;
};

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

async function runStream(
	codec: CodecStream,
	bytes: Uint8Array<ArrayBuffer>,
	expectedLength?: number,
): Promise<Uint8Array<ArrayBuffer>> {
	const reader = codec.readable.getReader();
	const writer = codec.writable.getWriter();

	const output =
		expectedLength === undefined ? undefined : new Uint8Array(expectedLength);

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

	void readPromise.catch((error: unknown) => {
		void writer.abort(error).catch(() => {});
	});

	try {
		await writer.write(bytes);
		await writer.close();
		await readPromise;
	} catch (error) {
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

	if (output !== undefined) {
		if (outputLength !== expectedLength) {
			throw new Error(
				`Decompressed size mismatch: expected ${expectedLength}, got ${outputLength}`,
			);
		}

		return output;
	}

	if (outputLength === 0) {
		return new Uint8Array(0);
	}

	if (chunks === undefined) {
		throw new Error("Unexpected: no output chunks to combine");
	}

	const outputChunks = chunks;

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
	return runStream(new CompressionStream(FORMAT), bytes);
}

async function processBatch(request: CodecRequest): Promise<void> {
	const { id, op, packed, lengths } = request;
	const count = lengths.length;

	if (op === BlobCodecOp.Inflate && request.outLens === undefined) {
		postFailure(id);
		return;
	}

	const items = new Array<Uint8Array<ArrayBuffer>>(count);
	let offset = 0;

	for (let i = 0; i < count; i++) {
		const length = lengths[i];
		items[i] = new Uint8Array(packed, offset, length);
		offset += length;
	}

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
					results[index] = null;
				}
			}
		})();
	}

	await Promise.all(workers);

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

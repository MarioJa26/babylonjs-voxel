/**
 * BlobCompression: zlib "deflate" compression for chunk blobs.
 *
 * Stored values are framed as either:
 *
 *   [0x00][raw payload]
 *   [0x01][original length:u32 LE][deflated payload]
 *
 * Values with no recognized marker are legacy unframed blobs and pass through
 * unchanged, so every frame written before compression existed stays readable.
 *
 * Each wave is dispatched in this order:
 *
 *   1. the codec worker — one batched message per wave, native
 *      CompressionStream/DecompressionStream inside (batched with Promise.all),
 *   2. node:zlib in-process behind `Codec` (see Codec.ts), because Node has no
 *      `Worker` global,
 *   3. the original CompressionStream/DecompressionStream path inline, still
 *      the fallback whenever neither of the above is available.
 *
 * All three use the same zlib container, so a blob written by one is readable
 * by the others in any order.
 *
 * Single `compressBlob`/`decompressBlob` callers are coalesced: their work is
 * queued and flushed on a microtask (or immediately at a full wave), so code
 * that thinks it is compressing one blob still rides a batch with its
 * neighbours.
 */
import {
	BLOB_MARKER_DEFLATE,
	BLOB_MARKER_RAW,
	BlobCodecOp,
	DEFLATE_HEADER_BYTES,
	MIN_COMPRESSIBLE_BYTES,
	readUint32LE,
	validateDecodedSize,
	validateInflatedLength,
	writeUint32LE,
} from "./BlobFormat";
import { type Codec, DEFLATE_LEVEL } from "./Codec";

export { BLOB_MARKER_DEFLATE, BLOB_MARKER_RAW } from "./BlobFormat";

const FORMAT = "deflate";

/**
 * Items per worker message, and the size at which the coalescer flushes early.
 *
 * 64 × ~64 KB is a ~4 MB packed copy per wave, which is a reasonable unit of
 * work for one worker and the point at which waiting for more neighbours
 * stops paying.
 */
const CODEC_WAVE_SIZE = 64;

/** One batch result: `null` marks an item that failed and needs a fallback. */
type BatchResults = (Uint8Array | null)[];

const EMPTY_OUT_LENS: number[] = [];

/**
 * Blob and stream APIs require an ArrayBuffer-backed view. Shared or resizable
 * buffers are copied before being passed to the native codec.
 */
function toPlainBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	const buffer = bytes.buffer;

	if (buffer instanceof ArrayBuffer && !isResizableArrayBuffer(buffer)) {
		return bytes as Uint8Array<ArrayBuffer>;
	}

	return new Uint8Array(bytes);
}

/**
 * Resizable ArrayBuffers are not available in every runtime, so inspect the
 * optional property without requiring a newer TypeScript library definition.
 */
function isResizableArrayBuffer(buffer: ArrayBuffer): boolean {
	return (buffer as ArrayBuffer & { resizable?: boolean }).resizable === true;
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

let cachedDeflateSupport: boolean | undefined;

/**
 * True when both native codec streams exist and accept the "deflate" format.
 *
 * The constructors are probed only once. Repeated capability checks otherwise
 * create and discard two stream pipelines each time.
 */
export function deflateSupported(): boolean {
	const cached = cachedDeflateSupport;

	if (cached !== undefined) {
		return cached;
	}

	if (
		typeof CompressionStream === "undefined" ||
		typeof DecompressionStream === "undefined"
	) {
		cachedDeflateSupport = false;
		return false;
	}

	try {
		new CompressionStream(FORMAT);
		new DecompressionStream(FORMAT);

		cachedDeflateSupport = true;
		return true;
	} catch {
		cachedDeflateSupport = false;
		return false;
	}
}

/**
 * Can this runtime compress at all? True when the worker can, or when the
 * native stream path is there to fall back on. When neither exists the write
 * path frames raw instead of failing the write.
 */
function compressionAvailable(): boolean {
	return ensureCodecWorker() !== null || deflateSupported();
}

/**
 * Feed one payload directly into a native stream codec and combine its output.
 *
 * Reading begins before writing so codec backpressure cannot deadlock when the
 * readable side fills.
 */
async function runCodec(
	codec: {
		readable: ReadableStream<Uint8Array>;
		writable: WritableStream<BufferSource>;
	},
	bytes: Uint8Array,
): Promise<Uint8Array> {
	const reader = codec.readable.getReader();
	const writer = codec.writable.getWriter();

	const outputChunks: Uint8Array[] = [];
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
		await writer.write(toPlainBytes(bytes));
		await writer.close();
		await readPromise;
	} catch (error) {
		/*
		 * Abort/cancel both halves. Promise rejections are deliberately observed
		 * because the original codec error is the one exposed to the caller.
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
		/*
		 * The stream owns this chunk, so returning it directly avoids one result
		 * allocation and copy in the common single-output case.
		 */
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

/** Compress bytes using zlib "deflate". */
export async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
	if (typeof CompressionStream === "undefined") {
		throw new Error("CompressionStream is not available");
	}

	return runCodec(new CompressionStream(FORMAT), bytes);
}

// ---------------------------------------------------------------------------
// Codec worker
// ---------------------------------------------------------------------------

/** Signals that the worker path failed and the inline codec should be used. */
class CodecWorkerUnavailable extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CodecWorkerUnavailable";
	}
}

type PendingCodecRequest = {
	resolve: (results: BatchResults) => void;
	reject: (error: Error) => void;
};

type CodecWorkerResponse =
	| { id: number; ok: true; results: unknown; recycle?: ArrayBuffer }
	| { id: number; ok: false };

let codecWorker: Worker | null | undefined;
let nextCodecRequestId = 1;

const pendingCodecRequests = new Map<number, PendingCodecRequest>();

function rejectAllCodecRequests(message: string): void {
	if (pendingCodecRequests.size === 0) {
		return;
	}

	const error = new CodecWorkerUnavailable(message);

	for (const pending of pendingCodecRequests.values()) {
		pending.reject(error);
	}

	pendingCodecRequests.clear();
}

function disableCodecWorker(worker: Worker, message: string): void {
	/*
	 * Ignore errors from an obsolete worker after a replacement attempt.
	 */
	if (codecWorker !== worker) {
		return;
	}

	codecWorker = null;
	rejectAllCodecRequests(message);
	worker.terminate();
}

function isBatchResults(value: unknown): value is BatchResults {
	if (!Array.isArray(value)) return false;

	for (let i = 0; i < value.length; i++) {
		const item = value[i];

		if (item !== null && !(item instanceof Uint8Array)) return false;
	}

	return true;
}

function ensureCodecWorker(): Worker | null {
	if (codecWorker !== undefined) {
		return codecWorker;
	}

	if (typeof Worker === "undefined") {
		codecWorker = null;
		return null;
	}

	try {
		const worker = new Worker(
			new URL("./blobCodec.worker.ts", import.meta.url),
			{
				type: "module",
				name: "blob-codec",
			},
		);

		worker.onmessage = (event: MessageEvent<CodecWorkerResponse>): void => {
			const response = event.data;

			/*
			 * Recycle the packed input buffer even if the request was already
			 * settled (for example a worker replacement rejected it): the
			 * worker that produced this response is alive and transferred a
			 * valid buffer back.
			 */
			if (response.ok && response.recycle instanceof ArrayBuffer) {
				releasePackedInput(response.recycle);
			}

			const pending = pendingCodecRequests.get(response.id);

			if (pending === undefined) {
				return;
			}

			pendingCodecRequests.delete(response.id);

			if (response.ok && isBatchResults(response.results)) {
				pending.resolve(response.results);
				return;
			}

			pending.reject(
				new CodecWorkerUnavailable("Codec worker operation failed"),
			);
		};

		worker.onerror = (): void => {
			disableCodecWorker(worker, "Codec worker error");
		};

		worker.onmessageerror = (): void => {
			disableCodecWorker(worker, "Codec worker message error");
		};

		codecWorker = worker;
		return worker;
	} catch {
		codecWorker = null;
		return null;
	}
}

/**
 * Transferable input buffers the codec worker sends back after a wave.
 *
 * Structured-cloning an array of views is per-item overhead plus one
 * allocation per view; packing the wave into one buffer is a single
 * allocation and a plain memcpy. The buffer is transferred to the worker
 * (zero-copy) and transferred back with the response, so a steady-state
 * session reuses a handful of buffers instead of allocating ~4 MB per wave.
 */
const packedInputPool: ArrayBuffer[] = [];
const MAX_POOLED_INPUTS = 4;

function acquirePackedInput(byteLength: number): ArrayBuffer {
	let bestIndex = -1;

	for (let i = 0; i < packedInputPool.length; i++) {
		const buffer = packedInputPool[i];

		if (
			buffer.byteLength >= byteLength &&
			(bestIndex === -1 ||
				buffer.byteLength < packedInputPool[bestIndex].byteLength)
		) {
			bestIndex = i;
		}
	}

	if (bestIndex !== -1) {
		const buffer = packedInputPool[bestIndex];
		packedInputPool[bestIndex] = packedInputPool[packedInputPool.length - 1];
		packedInputPool.pop();
		return buffer;
	}

	return new ArrayBuffer(byteLength);
}

function releasePackedInput(buffer: ArrayBuffer): void {
	if (buffer.byteLength === 0 || packedInputPool.length >= MAX_POOLED_INPUTS) {
		return;
	}

	packedInputPool.push(buffer);
}

/**
 * Send one wave to the codec worker.
 *
 * The caller keeps its buffers: payloads are copied once into one packed
 * transferable buffer, so the worker owns that buffer outright instead of
 * structured-cloning every item. Every result comes back on its own
 * ArrayBuffer, transferred as a group.
 */
function codecWorkerBatch(
	worker: Worker,
	op: BlobCodecOp,
	items: readonly Uint8Array[],
	outLens: readonly number[],
): Promise<BatchResults> {
	const id = nextCodecRequestId++;

	/*
	 * Avoid reaching an unsafe integer after an extremely long session. Reuse
	 * starts only when no practical request can still carry the old ID.
	 */
	if (nextCodecRequestId > Number.MAX_SAFE_INTEGER) {
		nextCodecRequestId = 1;
	}

	let totalLength = 0;

	for (let i = 0; i < items.length; i++) {
		totalLength += items[i].byteLength;
	}

	const packed = acquirePackedInput(totalLength);
	const lengths = new Array<number>(items.length);
	const packedBytes = new Uint8Array(packed);
	let offset = 0;

	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		lengths[i] = item.byteLength;
		packedBytes.set(item, offset);
		offset += item.byteLength;
	}

	return new Promise<BatchResults>((resolve, reject) => {
		pendingCodecRequests.set(id, {
			resolve,
			reject,
		});

		try {
			/*
			 * The wire protocol carries the shared numeric enum directly; the
			 * worker rejects anything that is not a BlobCodecOp value.
			 */
			worker.postMessage(
				{
					id,
					op,
					packed,
					lengths,
					outLens: op === BlobCodecOp.Inflate ? outLens : EMPTY_OUT_LENS,
				},
				[packed],
			);
		} catch (error) {
			/*
			 * postMessage can throw synchronously, for example during worker
			 * termination or structured cloning. Remove the pending entry so it
			 * cannot leak forever. `packed` may or may not have been detached,
			 * so it is deliberately not returned to the pool.
			 */
			pendingCodecRequests.delete(id);

			reject(
				new CodecWorkerUnavailable(
					error instanceof Error
						? error.message
						: "Codec worker postMessage failed",
				),
			);
		}
	});
}

// ---------------------------------------------------------------------------
// node:zlib
// ---------------------------------------------------------------------------

let nodeCodecPromise: Promise<Codec | null> | undefined;

/**
 * Node has no `Worker` global, so the batch runs in-process on node:zlib.
 *
 * The codec implementation lives in BlobCompressionNode.ts (which imports
 * node:zlib and must stay out of the browser graph). It uses the same zlib
 * container, so the Node and browser paths read each other's bytes. The
 * import is lazy: browsers never execute it, and in a bundle where node:zlib
 * is externalized the stub's exports fail the capability probe in that
 * module, which resolves null and falls through to the inline stream path.
 */
function getNodeCodec(): Promise<Codec | null> {
	nodeCodecPromise ??= import("./BlobCompressionNode").then(
		(module) => module.createNodeZlibCodec(),
		() => null,
	);

	return nodeCodecPromise;
}

// ---------------------------------------------------------------------------
// Batch dispatch: worker -> node:zlib -> native streams
// ---------------------------------------------------------------------------

/**
 * Run one wave. Never rejects for an individual bad item — that becomes a
 * `null` slot — and only rejects if even the fallback could not be consulted.
 */
async function runBatch(
	op: BlobCodecOp,
	items: readonly Uint8Array[],
	outLens?: readonly number[],
): Promise<BatchResults> {
	const lens = outLens ?? EMPTY_OUT_LENS;
	const worker = ensureCodecWorker();

	if (worker !== null) {
		try {
			return await codecWorkerBatch(worker, op, items, lens);
		} catch (error) {
			if (!(error instanceof CodecWorkerUnavailable)) {
				throw error;
			}
		}
	}

	const codec = await getNodeCodec();

	if (codec !== null) {
		return runCodecBatch(codec, op, items, lens);
	}

	return runInlineBatch(op, items, lens);
}

/**
 * Synchronous batch over a `Codec`. A throw is caught per item so one corrupt
 * frame cannot discard the rest of its wave.
 */
function runCodecBatch(
	codec: Codec,
	op: BlobCodecOp,
	items: readonly Uint8Array[],
	outLens: readonly number[],
): BatchResults {
	const results: BatchResults = new Array(items.length);

	for (let i = 0; i < items.length; i++) {
		try {
			if (op === BlobCodecOp.Inflate) {
				const outLen = outLens[i];
				const out = codec.inflate(items[i], outLen);

				validateDecodedSize(out.byteLength, outLen);

				results[i] = out;
			} else {
				results[i] = codec.deflate(items[i], DEFLATE_LEVEL);
			}
		} catch {
			results[i] = null;
		}
	}

	return results;
}

/** The original path: one native stream pipeline per item, all in parallel. */
async function runInlineBatch(
	op: BlobCodecOp,
	items: readonly Uint8Array[],
	outLens: readonly number[],
): Promise<BatchResults> {
	const results: BatchResults = new Array(items.length);
	const pending: Promise<void>[] = [];

	for (let i = 0; i < items.length; i++) {
		const index = i;

		pending.push(
			(async (): Promise<void> => {
				try {
					results[index] =
						op === BlobCodecOp.Inflate
							? await inflateInto(items[index], outLens[index])
							: await deflate(items[index]);
				} catch {
					results[index] = null;
				}
			})(),
		);
	}

	await Promise.all(pending);

	return results;
}

// ---------------------------------------------------------------------------
// Coalescer
// ---------------------------------------------------------------------------

type CodecTask = {
	payload: Uint8Array;
	resolve: (bytes: Uint8Array) => void;
	reject: (error: Error) => void;
};

type InflateTask = CodecTask & { outLen: number };

const inflateQueue: InflateTask[] = [];
const deflateQueue: CodecTask[] = [];
let flushScheduled = false;

function scheduleFlush(): void {
	if (flushScheduled) return;

	flushScheduled = true;
	queueMicrotask(flushCodecQueues);
}

/**
 * Drain both queues into one batch each.
 *
 * A flush at a full wave starts early rather than waiting for the microtask,
 * so a caller that enqueues 64 items in a tight loop does not hold the first
 * one until the loop returns.
 */
function flushCodecQueues(): void {
	flushScheduled = false;

	if (inflateQueue.length > 0) {
		void runInflateQueue(inflateQueue.splice(0, inflateQueue.length));
	}

	if (deflateQueue.length > 0) {
		void runDeflateQueue(deflateQueue.splice(0, deflateQueue.length));
	}
}

function enqueueInflate(
	payload: Uint8Array,
	outLen: number,
): Promise<Uint8Array> {
	return new Promise<Uint8Array>((resolve, reject) => {
		inflateQueue.push({ payload, outLen, resolve, reject });

		if (inflateQueue.length >= CODEC_WAVE_SIZE) {
			flushCodecQueues();
		} else {
			scheduleFlush();
		}
	});
}

function enqueueDeflate(payload: Uint8Array): Promise<Uint8Array> {
	return new Promise<Uint8Array>((resolve, reject) => {
		deflateQueue.push({ payload, resolve, reject });

		if (deflateQueue.length >= CODEC_WAVE_SIZE) {
			flushCodecQueues();
		} else {
			scheduleFlush();
		}
	});
}

/** Does this batch result satisfy the frame's declared output size? */
function matchesDeclaredLength(
	out: Uint8Array | null | undefined,
	outLen: number,
): out is Uint8Array {
	return out != null && out.byteLength === outLen;
}

/**
 * Settle a whole wave of inflates. Total by construction: every task ends up
 * resolved or rejected, so `void` above cannot produce an unhandled
 * rejection.
 */
async function runInflateQueue(tasks: InflateTask[]): Promise<void> {
	const count = tasks.length;
	const items = new Array<Uint8Array>(count);
	const outLens = new Array<number>(count);

	for (let i = 0; i < count; i++) {
		items[i] = tasks[i].payload;
		outLens[i] = tasks[i].outLen;
	}

	let results: BatchResults;

	try {
		results = await runBatch(BlobCodecOp.Inflate, items, outLens);
	} catch {
		results = new Array<null>(count).fill(null);
	}

	for (let i = 0; i < count; i++) {
		const task = tasks[i];
		const out = results[i];

		if (matchesDeclaredLength(out, task.outLen)) {
			task.resolve(out);
			continue;
		}

		/*
		 * The batch could not produce this item: fall back to the inline
		 * codec, exactly as a single call did before batching existed. If
		 * that fails too, the rejection reaches the caller (which is what
		 * makes a corrupt frame an error rather than a silent passthrough).
		 */
		void inflateInto(task.payload, task.outLen).then(task.resolve, (error) =>
			task.reject(toError(error)),
		);
	}
}

async function runDeflateQueue(tasks: CodecTask[]): Promise<void> {
	const count = tasks.length;
	const items = new Array<Uint8Array>(count);

	for (let i = 0; i < count; i++) {
		items[i] = tasks[i].payload;
	}

	let results: BatchResults;

	try {
		results = await runBatch(BlobCodecOp.Deflate, items);
	} catch {
		results = new Array<null>(count).fill(null);
	}

	for (let i = 0; i < count; i++) {
		const task = tasks[i];
		const compressed = results[i];

		if (compressed != null) {
			task.resolve(compressed);
			continue;
		}

		void deflate(task.payload).then(task.resolve, (error) =>
			task.reject(toError(error)),
		);
	}
}

// ---------------------------------------------------------------------------
// Inflate / deflate primitives (the original inline path)
// ---------------------------------------------------------------------------

/**
 * Decompress a deflated payload and require exactly `outLen` output bytes.
 */
export async function inflateInto(
	data: Uint8Array,
	outLen: number,
): Promise<Uint8Array> {
	validateInflatedLength(outLen);

	if (typeof DecompressionStream === "undefined") {
		throw new Error("DecompressionStream is not available");
	}

	const output = await runCodec(new DecompressionStream(FORMAT), data);

	validateDecodedSize(output.byteLength, outLen);

	return output;
}

function frameRaw(bytes: Uint8Array): Uint8Array {
	const framed = new Uint8Array(bytes.byteLength + 1);

	framed[0] = BLOB_MARKER_RAW;
	framed.set(bytes, 1);

	return framed;
}

/**
 * Frame an already-deflated payload:
 *
 * [0x01][original length:u32 LE][deflated bytes]
 */
export function frameDeflated(
	origLen: number,
	deflated: Uint8Array,
): Uint8Array {
	validateInflatedLength(origLen);

	const framed = new Uint8Array(deflated.byteLength + DEFLATE_HEADER_BYTES);

	framed[0] = BLOB_MARKER_DEFLATE;
	writeUint32LE(framed, 1, origLen);
	framed.set(deflated, DEFLATE_HEADER_BYTES);

	return framed;
}

/**
 * Frame a compressed payload only when it actually beats the raw framing.
 *
 * A deflated frame has five bytes of metadata, so compression must beat the
 * complete framed raw representation, not merely the unframed payload:
 *
 *   Raw size:       originalLength + 1
 *   Deflated size:  compressedLength + 5
 */
function finishFrame(
	bytes: Uint8Array,
	originalLength: number,
	compressed: Uint8Array,
): Uint8Array {
	if (compressed.byteLength + DEFLATE_HEADER_BYTES >= originalLength + 1) {
		return frameRaw(bytes);
	}

	return frameDeflated(originalLength, compressed);
}

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

/**
 * Decode the parts of a stored frame that need no codec.
 *
 * Returns the decoded bytes for raw and legacy frames, or `null` when the
 * value is a deflate frame and the caller has to inflate it. Keeping this in
 * one place is what keeps the single-value path and the batched path from
 * drifting apart.
 */
export function decodeFrameSync(raw: Uint8Array): Uint8Array | null {
	if (raw.byteLength === 0) return raw;

	const marker = raw[0];

	if (marker === BLOB_MARKER_RAW) return raw.subarray(1);
	if (marker !== BLOB_MARKER_DEFLATE) return raw;

	return null;
}

/**
 * Validate a deflate frame header and return its declared output size.
 *
 * The header is checked before `readUint32LE` so truncated data cannot be
 * read as an accidental length, and the size is checked against the cap
 * before anything allocates.
 */
function readDeclaredLength(raw: Uint8Array): number {
	if (raw.byteLength < DEFLATE_HEADER_BYTES) {
		throw new Error(`Truncated deflated blob header: ${raw.byteLength} bytes`);
	}

	const originalLength = readUint32LE(raw, 1);

	validateInflatedLength(originalLength);

	if (raw.byteLength === DEFLATE_HEADER_BYTES && originalLength !== 0) {
		throw new Error("Deflated blob contains no compressed payload");
	}

	return originalLength;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Frame a payload for storage, compressing it only when doing so saves space.
 */
export async function compressBlob(bytes: Uint8Array): Promise<Uint8Array> {
	const originalLength = bytes.byteLength;

	if (originalLength < MIN_COMPRESSIBLE_BYTES || !compressionAvailable()) {
		return frameRaw(bytes);
	}

	/*
	 * The coalescer batches this with any other single-caller compress that
	 * lands in the same tick, and only then reaches for a codec.
	 */
	const compressed = await enqueueDeflate(bytes);

	return finishFrame(bytes, originalLength, compressed);
}

/**
 * Frame a wave of payloads as one batch.
 *
 * Raw framing is decided synchronously per item, so only payloads that can
 * actually gain from compression are sent to a codec, and they travel in waves
 * of CODEC_WAVE_SIZE rather than one enormous message.
 *
 * Rejects only if a codec genuinely could not compress an item — the same
 * condition under which the old per-item loop rejected.
 */
export async function compressBlobs(
	blobs: readonly Uint8Array[],
): Promise<Uint8Array[]> {
	const count = blobs.length;
	const results = new Array<Uint8Array>(count);
	const compressible = compressionAvailable();
	const indexes: number[] = [];

	for (let i = 0; i < count; i++) {
		const bytes = blobs[i];

		if (!compressible || bytes.byteLength < MIN_COMPRESSIBLE_BYTES) {
			results[i] = frameRaw(bytes);
		} else {
			indexes.push(i);
		}
	}

	for (let start = 0; start < indexes.length; start += CODEC_WAVE_SIZE) {
		const end = Math.min(start + CODEC_WAVE_SIZE, indexes.length);
		const waveLength = end - start;
		const items = new Array<Uint8Array>(waveLength);

		for (let k = 0; k < waveLength; k++) {
			items[k] = blobs[indexes[start + k]];
		}

		let wave: BatchResults;

		try {
			wave = await runBatch(BlobCodecOp.Deflate, items);
		} catch {
			wave = new Array<null>(waveLength).fill(null);
		}

		const missing: number[] = [];

		for (let k = 0; k < waveLength; k++) {
			if (wave[k] == null) missing.push(k);
		}

		if (missing.length > 0) {
			const retried = await Promise.all(missing.map((k) => deflate(items[k])));

			for (let k = 0; k < missing.length; k++) {
				wave[missing[k]] = retried[k];
			}
		}

		for (let k = 0; k < waveLength; k++) {
			const index = indexes[start + k];
			const bytes = blobs[index];

			results[index] = finishFrame(
				bytes,
				bytes.byteLength,
				wave[k] as Uint8Array,
			);
		}
	}

	return results;
}

/**
 * Undo storage framing.
 *
 * Values without a recognized marker are treated as legacy unframed raw blobs.
 * A frame that cannot be decoded rejects, which is what lets callers fall back
 * to the stored bytes.
 */
export async function decompressBlob(bytes: Uint8Array): Promise<Uint8Array> {
	const byteLength = bytes.byteLength;

	if (byteLength === 0) {
		return bytes;
	}

	const marker = bytes[0];

	if (marker === BLOB_MARKER_RAW) {
		return bytes.subarray(1);
	}

	if (marker !== BLOB_MARKER_DEFLATE) {
		return bytes;
	}

	const originalLength = readDeclaredLength(bytes);

	return enqueueInflate(bytes.subarray(DEFLATE_HEADER_BYTES), originalLength);
}

/**
 * Undo storage framing for a wave of blobs, as one batch.
 *
 * Raw, empty and legacy frames are resolved synchronously; only deflate frames
 * reach a codec, and only in waves of CODEC_WAVE_SIZE.
 *
 * Total: an item that cannot be decoded yields `undefined`, never a rejection,
 * so one corrupt value cannot discard the rest of the wave. Callers that need
 * the legacy behaviour of falling back to the stored bytes (`decodeStoredValue`)
 * substitute them where they already do.
 */
export async function decompressBlobs(
	blobs: readonly Uint8Array[],
): Promise<(Uint8Array | undefined)[]> {
	const count = blobs.length;
	const results = new Array<Uint8Array | undefined>(count);

	const indexes: number[] = [];
	const payloads: Uint8Array[] = [];
	const outLens: number[] = [];

	for (let i = 0; i < count; i++) {
		const raw = blobs[i];
		const decoded = decodeFrameSync(raw);

		if (decoded !== null) {
			results[i] = decoded;
			continue;
		}

		try {
			outLens.push(readDeclaredLength(raw));
		} catch {
			results[i] = undefined;
			continue;
		}

		indexes.push(i);
		payloads.push(raw.subarray(DEFLATE_HEADER_BYTES));
	}

	const inflated = await inflateBatch(payloads, outLens);

	for (let k = 0; k < indexes.length; k++) {
		results[indexes[k]] = inflated[k];
	}

	return results;
}

/**
 * Inflate raw deflate payloads with their declared output lengths.
 *
 * Same dispatch and fallback as decompressBlobs, but for payloads that carry
 * no storage framing: one batched worker message per wave, an inline
 * per-item retry when the batch cannot produce an item, and `undefined` for
 * an item that fails both. Never rejects.
 */
export async function inflateBatch(
	payloads: readonly Uint8Array[],
	outLens: readonly number[],
): Promise<(Uint8Array | undefined)[]> {
	const count = payloads.length;
	const results = new Array<Uint8Array | undefined>(count);

	for (let start = 0; start < count; start += CODEC_WAVE_SIZE) {
		const end = Math.min(start + CODEC_WAVE_SIZE, count);
		const waveLength = end - start;
		const items = new Array<Uint8Array>(waveLength);
		const lens = new Array<number>(waveLength);

		for (let k = 0; k < waveLength; k++) {
			items[k] = payloads[start + k];
			lens[k] = outLens[start + k];
		}

		let wave: BatchResults;

		try {
			wave = await runBatch(BlobCodecOp.Inflate, items, lens);
		} catch {
			wave = new Array<null>(waveLength).fill(null);
		}

		const fallbacks: Promise<void>[] = [];

		for (let k = 0; k < waveLength; k++) {
			const outLen = lens[k];
			const out = wave[k];

			if (matchesDeclaredLength(out, outLen)) {
				results[start + k] = out;
				continue;
			}

			const index = start + k;

			fallbacks.push(
				inflateInto(items[k], outLen).then(
					(bytes) => {
						results[index] = bytes;
					},
					() => {
						results[index] = undefined;
					},
				),
			);
		}

		if (fallbacks.length > 0) await Promise.all(fallbacks);
	}

	return results;
}

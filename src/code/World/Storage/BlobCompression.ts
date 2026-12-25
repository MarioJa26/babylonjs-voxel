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

const CODEC_WAVE_SIZE = 64;

type BatchResults = (Uint8Array | null)[];

const EMPTY_OUT_LENS: number[] = [];

function toPlainBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	const buffer = bytes.buffer;

	if (buffer instanceof ArrayBuffer && !isResizableArrayBuffer(buffer)) {
		return bytes as Uint8Array<ArrayBuffer>;
	}

	return new Uint8Array(bytes);
}

function isResizableArrayBuffer(buffer: ArrayBuffer): boolean {
	return (buffer as ArrayBuffer & { resizable?: boolean }).resizable === true;
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

let cachedDeflateSupport: boolean | undefined;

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

function compressionAvailable(): boolean {
	return ensureCodecWorker() !== null || deflateSupported();
}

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

export async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
	if (typeof CompressionStream === "undefined") {
		throw new Error("CompressionStream is not available");
	}

	return runCodec(new CompressionStream(FORMAT), bytes);
}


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

function codecWorkerBatch(
	worker: Worker,
	op: BlobCodecOp,
	items: readonly Uint8Array[],
	outLens: readonly number[],
): Promise<BatchResults> {
	const id = nextCodecRequestId++;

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


let nodeCodecPromise: Promise<Codec | null> | undefined;

function getNodeCodec(): Promise<Codec | null> {
	nodeCodecPromise ??= import("./BlobCompressionNode").then(
		(module) => module.createNodeZlibCodec(),
		() => null,
	);

	return nodeCodecPromise;
}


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

function matchesDeclaredLength(
	out: Uint8Array | null | undefined,
	outLen: number,
): out is Uint8Array {
	return out != null && out.byteLength === outLen;
}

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


export function decodeFrameSync(raw: Uint8Array): Uint8Array | null {
	if (raw.byteLength === 0) return raw;

	const marker = raw[0];

	if (marker === BLOB_MARKER_RAW) return raw.subarray(1);
	if (marker !== BLOB_MARKER_DEFLATE) return raw;

	return null;
}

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


export async function compressBlob(bytes: Uint8Array): Promise<Uint8Array> {
	const originalLength = bytes.byteLength;

	if (originalLength < MIN_COMPRESSIBLE_BYTES || !compressionAvailable()) {
		return frameRaw(bytes);
	}

	const compressed = await enqueueDeflate(bytes);

	return finishFrame(bytes, originalLength, compressed);
}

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

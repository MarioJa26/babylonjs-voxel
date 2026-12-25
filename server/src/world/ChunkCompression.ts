
export const CHUNK_VOLUME = 32 * 32 * 32;

export const MAX_BLOCK_ID = 1023;

const PACKED_VALUE_COUNT = 1 << 16;

const MAX_PALETTE_SIZE = 1 << 4;

const UNIQUE_SCRATCH_SIZE = MAX_PALETTE_SIZE + 1;

export interface CompressedBlocks {
	data: Uint8Array | Uint16Array;
	palette?: number[];
	isUniform: boolean;
	uniformBlockId: number;
}

const _seenScratch = new Uint8Array(PACKED_VALUE_COUNT);
const _uniqueValuesScratch = new Uint16Array(UNIQUE_SCRATCH_SIZE);
const _blockToPaletteScratch = new Uint8Array(PACKED_VALUE_COUNT);

const _decompPool: Uint8Array[] = [];
const DECOMP_POOL_MAX = 4;

function clearSeenValues(uniqueValues: Uint16Array, uniqueCount: number): void {
	const seen = _seenScratch;

	for (let i = 0; i < uniqueCount; i++) {
		seen[uniqueValues[i]] = 0;
	}
}

function acquireDecompBuffer(): Uint8Array {
	const pooled = _decompPool.pop();
	return pooled !== undefined ? pooled : new Uint8Array(CHUNK_VOLUME);
}

export function compressBlocks(
	blocks: Uint8Array | Uint16Array,
): CompressedBlocks {
	const length = blocks.length;
	const seen = _seenScratch;
	const uniqueValues = _uniqueValuesScratch;

	let uniqueCount = 0;

	for (let i = 0; i < length; i++) {
		const value = blocks[i];

		if (seen[value] !== 0) {
			continue;
		}

		seen[value] = 1;
		uniqueValues[uniqueCount++] = value;

		if (uniqueCount > MAX_PALETTE_SIZE) {
			clearSeenValues(uniqueValues, uniqueCount);

			return {
				data: blocks,
				isUniform: false,
				uniformBlockId: 0,
			};
		}
	}

	clearSeenValues(uniqueValues, uniqueCount);

	if (uniqueCount === 1) {
		return {
			data: new Uint8Array(0),
			isUniform: true,
			uniformBlockId: uniqueValues[0],
		};
	}

	const palette = new Array<number>(uniqueCount);
	const blockToPalette = _blockToPaletteScratch;

	for (let i = 0; i < uniqueCount; i++) {
		const value = uniqueValues[i];
		palette[i] = value;
		blockToPalette[value] = i;
	}

	const packedLength = length >> 1;
	const packed = new Uint8Array(packedLength);

	let inputIndex = 0;
	let outputIndex = 0;

	const pairedLength = packedLength << 1;
	const unrolledEnd = pairedLength & ~3;

	for (; inputIndex < unrolledEnd; inputIndex += 4, outputIndex += 2) {
		packed[outputIndex] =
			blockToPalette[blocks[inputIndex]] |
			(blockToPalette[blocks[inputIndex + 1]] << 4);

		packed[outputIndex + 1] =
			blockToPalette[blocks[inputIndex + 2]] |
			(blockToPalette[blocks[inputIndex + 3]] << 4);
	}

	for (; inputIndex < pairedLength; inputIndex += 2, outputIndex++) {
		packed[outputIndex] =
			blockToPalette[blocks[inputIndex]] |
			(blockToPalette[blocks[inputIndex + 1]] << 4);
	}

	return {
		data: packed,
		palette,
		isUniform: false,
		uniformBlockId: 0,
	};
}

export function decompressBlocks(
	compressed: CompressedBlocks,
): Uint8Array | Uint16Array {
	const { data, palette, isUniform, uniformBlockId } = compressed;

	if (isUniform) {
		if (uniformBlockId > 0xff) {
			const output = new Uint16Array(CHUNK_VOLUME);
			output.fill(uniformBlockId);
			return output;
		}

		const output = acquireDecompBuffer();
		output.fill(uniformBlockId);
		return output;
	}

	if (palette === undefined || palette.length === 0) {
		return data;
	}

	let hasWideValues = false;

	for (let i = 0; i < palette.length; i++) {
		if (palette[i] > 0xff) {
			hasWideValues = true;
			break;
		}
	}

	if (hasWideValues) {
		const output = new Uint16Array(CHUNK_VOLUME);

		let packedIndex = 0;
		let outputIndex = 0;

		const unrolledEnd = CHUNK_VOLUME & ~3;

		for (; outputIndex < unrolledEnd; outputIndex += 4, packedIndex += 2) {
			const packed0 = data[packedIndex];
			const packed1 = data[packedIndex + 1];

			output[outputIndex] = palette[packed0 & 0x0f];
			output[outputIndex + 1] = palette[packed0 >>> 4];
			output[outputIndex + 2] = palette[packed1 & 0x0f];
			output[outputIndex + 3] = palette[packed1 >>> 4];
		}

		return output;
	}

	const output = acquireDecompBuffer();

	let packedIndex = 0;
	let outputIndex = 0;

	const unrolledEnd = CHUNK_VOLUME & ~3;

	for (; outputIndex < unrolledEnd; outputIndex += 4, packedIndex += 2) {
		const packed0 = data[packedIndex];
		const packed1 = data[packedIndex + 1];

		output[outputIndex] = palette[packed0 & 0x0f];
		output[outputIndex + 1] = palette[packed0 >>> 4];
		output[outputIndex + 2] = palette[packed1 & 0x0f];
		output[outputIndex + 3] = palette[packed1 >>> 4];
	}

	return output;
}

export function releaseDecompBuffer(buffer: Uint8Array | Uint16Array): void {
	if (
		buffer instanceof Uint8Array &&
		buffer.length === CHUNK_VOLUME &&
		_decompPool.length < DECOMP_POOL_MAX
	) {
		_decompPool.push(buffer);
	}
}

export type SavedChunkData = {
	blocks: Uint8Array | Uint16Array | null;
	palette?: Uint16Array | null;
	uniformBlockId?: number;
	isUniform?: boolean;
	lightArray?: Uint8Array;
	compressed?: boolean;
	version?: number;
};

export interface HydratedVoxelData {
	blocksSAB: SharedArrayBuffer | null;
	paletteSAB: SharedArrayBuffer | null;
	isUniform: boolean;
	uniformBlockId: number;
	lightSAB: SharedArrayBuffer | null;
	blockBytesPerElement: 1 | 2;
}

export type SavedChunkEntityData = {
	type: string;
	payload: unknown;
};

const FLAG_HAS_BLOCKS = 1 << 0;
const FLAG_HAS_PALETTE = 1 << 1;
const FLAG_IS_UNIFORM = 1 << 2;
const FLAG_HAS_LIGHT = 1 << 3;
const FLAG_COMPRESSED = 1 << 4;

const HEADER_SIZE = 6;
const UINT16_BLOCK_BYTE_LENGTH = 65_536;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function asBytes(value: Uint8Array | Uint16Array): Uint8Array {
	return value instanceof Uint8Array
		? value
		: new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function copyBytes(
	source: Uint8Array,
	sourceOffset: number,
	destination: Uint8Array,
): void {
	destination.set(
		source.subarray(sourceOffset, sourceOffset + destination.byteLength),
	);
}

function readU16LE(data: Uint8Array, offset: number): number {
	return data[offset] | (data[offset + 1] << 8);
}
function readU32LE(data: Uint8Array, offset: number): number {
	return (
		(data[offset] |
			(data[offset + 1] << 8) |
			(data[offset + 2] << 16) |
			(data[offset + 3] << 24)) >>>
		0
	);
}
function writeU16LE(data: Uint8Array, offset: number, value: number): void {
	data[offset] = value & 0xff;
	data[offset + 1] = (value >>> 8) & 0xff;
}
function writeU32LE(data: Uint8Array, offset: number, value: number): void {
	data[offset] = value & 0xff;
	data[offset + 1] = (value >>> 8) & 0xff;
	data[offset + 2] = (value >>> 16) & 0xff;
	data[offset + 3] = (value >>> 24) & 0xff;
}

export function serializeVoxelData(
	blocks: Uint8Array | Uint16Array | null,
	palette: Uint16Array | null | undefined,
	isUniform: boolean | undefined,
	uniformBlockId: number | undefined,
	lightArray: Uint8Array | null | undefined,
	compressed: boolean | undefined,
	version?: number,
): Uint8Array {
	const hasBlocks = blocks != null;
	const hasPalette = palette != null;
	const hasLight = lightArray != null;

	let flags = 0;

	if (hasBlocks) flags |= FLAG_HAS_BLOCKS;
	if (hasPalette) flags |= FLAG_HAS_PALETTE;
	if (isUniform) flags |= FLAG_IS_UNIFORM;
	if (hasLight) flags |= FLAG_HAS_LIGHT;
	if (compressed) flags |= FLAG_COMPRESSED;

	let totalLength = HEADER_SIZE;

	if (isUniform) {
		totalLength += 2;
	}

	if (blocks) {
		totalLength += 4 + blocks.byteLength;
	}

	if (palette) {
		totalLength += 4 + palette.byteLength;
	}

	if (lightArray) {
		totalLength += 4 + lightArray.byteLength;
	}

	const result = new Uint8Array(totalLength);

	result[0] = flags;
	result[1] = 1;
	writeU32LE(result, 2, version ?? 0);

	let offset = HEADER_SIZE;

	if (isUniform) {
		writeU16LE(result, offset, uniformBlockId ?? 0);
		offset += 2;
	}

	if (blocks) {
		const byteLength = blocks.byteLength;

		writeU32LE(result, offset, byteLength);
		offset += 4;

		result.set(asBytes(blocks), offset);
		offset += byteLength;
	}

	if (palette) {
		const byteLength = palette.byteLength;

		writeU32LE(result, offset, palette.length);
		offset += 4;

		result.set(asBytes(palette), offset);
		offset += byteLength;
	}

	if (lightArray) {
		const byteLength = lightArray.byteLength;

		writeU32LE(result, offset, byteLength);
		offset += 4;

		result.set(lightArray, offset);
	}

	return result;
}

export function deserializeVoxelData(data: Uint8Array): SavedChunkData {
	if (data.byteLength < HEADER_SIZE) {
		return {
			blocks: null,
			compressed: false,
		};
	}

	const flags = data[0];
	const isUniform = (flags & FLAG_IS_UNIFORM) !== 0;
	const compressed = (flags & FLAG_COMPRESSED) !== 0;

	const version = readU32LE(data, 2);

	let offset = HEADER_SIZE;

	let uniformBlockId: number | undefined;

	if (isUniform) {
		uniformBlockId = readU16LE(data, offset);
		offset += 2;
	}

	let blocks: Uint8Array | Uint16Array | null = null;

	if ((flags & FLAG_HAS_BLOCKS) !== 0) {
		const byteLength = readU32LE(data, offset);
		offset += 4;

		const absoluteOffset = data.byteOffset + offset;

		if (!compressed && byteLength === UINT16_BLOCK_BYTE_LENGTH) {
			if ((absoluteOffset & 1) === 0) {
				blocks = new Uint16Array(data.buffer, absoluteOffset, byteLength >>> 1);
			} else {
				const copiedBlocks = new Uint16Array(byteLength >>> 1);

				copyBytes(
					data,
					offset,
					new Uint8Array(
						copiedBlocks.buffer,
						copiedBlocks.byteOffset,
						copiedBlocks.byteLength,
					),
				);

				blocks = copiedBlocks;
			}
		} else {
			blocks = new Uint8Array(
				data.buffer,
				data.byteOffset + offset,
				byteLength,
			);
		}

		offset += byteLength;
	}

	let palette: Uint16Array | null = null;

	if ((flags & FLAG_HAS_PALETTE) !== 0) {
		const count = readU32LE(data, offset);
		offset += 4;

		const byteLength = count * Uint16Array.BYTES_PER_ELEMENT;
		const absoluteOffset = data.byteOffset + offset;

		if ((absoluteOffset & 1) === 0) {
			palette = new Uint16Array(data.buffer, absoluteOffset, count);
		} else {
			const copiedPalette = new Uint16Array(count);

			copyBytes(
				data,
				offset,
				new Uint8Array(
					copiedPalette.buffer,
					copiedPalette.byteOffset,
					copiedPalette.byteLength,
				),
			);

			palette = copiedPalette;
		}

		offset += byteLength;
	}

	let lightArray: Uint8Array | null = null;

	if ((flags & FLAG_HAS_LIGHT) !== 0) {
		const byteLength = readU32LE(data, offset);
		offset += 4;

		lightArray = new Uint8Array(
			data.buffer,
			data.byteOffset + offset,
			byteLength,
		);
	}

	return {
		blocks,
		palette: palette ?? undefined,
		uniformBlockId: isUniform ? uniformBlockId : undefined,
		isUniform: isUniform || undefined,
		lightArray: lightArray ?? undefined,
		compressed,
		version,
	};
}

export function deserializeVoxelDataShared(data: Uint8Array): SavedChunkData {
	if (data.byteLength < HEADER_SIZE) {
		return {
			blocks: null,
			compressed: false,
		};
	}

	const flags = data[0];
	const isUniform = (flags & FLAG_IS_UNIFORM) !== 0;
	const compressed = (flags & FLAG_COMPRESSED) !== 0;
	const sourceBuffer = data.buffer;
	const sourceBaseOffset = data.byteOffset;
	const sourceIsShared = sourceBuffer instanceof SharedArrayBuffer;

	const version = readU32LE(data, 2);
	let offset = HEADER_SIZE;

	let uniformBlockId: number | undefined;

	if (isUniform) {
		uniformBlockId = readU16LE(data, offset);
		offset += 2;
	}

	let blocks: Uint8Array | Uint16Array | null = null;

	if ((flags & FLAG_HAS_BLOCKS) !== 0) {
		const byteLength = readU32LE(data, offset);
		offset += 4;

		const absoluteOffset = sourceBaseOffset + offset;
		const usesUint16Blocks =
			!compressed && byteLength === UINT16_BLOCK_BYTE_LENGTH;

		if (sourceIsShared && (!usesUint16Blocks || (absoluteOffset & 1) === 0)) {
			blocks = usesUint16Blocks
				? new Uint16Array(sourceBuffer, absoluteOffset, byteLength >>> 1)
				: new Uint8Array(sourceBuffer, absoluteOffset, byteLength);
		} else {
			const sharedBuffer = new SharedArrayBuffer(byteLength);
			const sharedBytes = new Uint8Array(sharedBuffer);

			copyBytes(data, offset, sharedBytes);

			blocks = usesUint16Blocks ? new Uint16Array(sharedBuffer) : sharedBytes;
		}

		offset += byteLength;
	}

	let palette: Uint16Array | null = null;

	if ((flags & FLAG_HAS_PALETTE) !== 0) {
		const count = readU32LE(data, offset);
		offset += 4;

		const byteLength = count * Uint16Array.BYTES_PER_ELEMENT;
		const absoluteOffset = sourceBaseOffset + offset;

		if (sourceIsShared && (absoluteOffset & 1) === 0) {
			palette = new Uint16Array(sourceBuffer, absoluteOffset, count);
		} else {
			const sharedBuffer = new SharedArrayBuffer(byteLength);

			copyBytes(data, offset, new Uint8Array(sharedBuffer));
			palette = new Uint16Array(sharedBuffer);
		}

		offset += byteLength;
	}

	let lightArray: Uint8Array | null = null;

	if ((flags & FLAG_HAS_LIGHT) !== 0) {
		const byteLength = readU32LE(data, offset);
		offset += 4;

		if (sourceIsShared) {
			lightArray = new Uint8Array(
				sourceBuffer,
				sourceBaseOffset + offset,
				byteLength,
			);
		} else {
			const sharedBuffer = new SharedArrayBuffer(byteLength);

			lightArray = new Uint8Array(sharedBuffer);
			copyBytes(data, offset, lightArray);
		}
	}

	return {
		blocks,
		palette: palette ?? undefined,
		uniformBlockId: isUniform ? uniformBlockId : undefined,
		isUniform: isUniform || undefined,
		lightArray: lightArray ?? undefined,
		compressed,
		version,
	};
}

export function serializeEntities(
	entities: SavedChunkEntityData[],
): Uint8Array {
	return textEncoder.encode(JSON.stringify(entities));
}

export function deserializeEntities(data: Uint8Array): SavedChunkEntityData[] {
	try {
		const parsed: unknown = JSON.parse(textDecoder.decode(data));
		return Array.isArray(parsed) ? (parsed as SavedChunkEntityData[]) : [];
	} catch {
		return [];
	}
}

import { GenerationParams } from "@/code/Generation/NoiseAndParameters/GenerationParams";
import { MeshData } from "../../Chunk/DataStructures/MeshData";
import { ResizableTypedArray } from "../../Chunk/DataStructures/ResizableTypedArray";
import type { WorkerInternalMeshData } from "../../Chunk/DataStructures/WorkerInternalMeshData";
import type { MeshContext } from "../types/MeshTypes";
import {
	FLAG_GREEDY,
	FLAG_PARTIAL,
	FLAG_SOLID,
	FLAG_TRANSPARENT,
	getCachedFlagsAndId,
} from "./BlockInfoCache";
import { QuadBuffer } from "./QuadBuffer";
import type { VoxelPipeline } from "./VoxelPipeline";

export type WorkerMeshBaseContext = {
	size: number;
	lod: number;
};

export type WorkerMeshInput = {
	block_array?: Uint8Array | Uint16Array | null;
	uniformFill?: number;
	light_array?: Uint8Array;
	neighbors: (Uint16Array | undefined)[];
	neighborLights?: (Uint8Array | undefined)[];
	borderSkirtSides?: number;
	borderSkirtNearInset?: number;
};

export type PaddedGrids = {
	block: Uint16Array<ArrayBuffer>;
	light: Uint8Array<ArrayBuffer>;
	opaque: Uint8Array<ArrayBuffer>;
	needsCustom: Uint8Array<ArrayBuffer>;
	cellFlags: Uint8Array<ArrayBuffer>;
	aoOcc: Uint8Array<ArrayBuffer>;
	customList: Int32Array<ArrayBuffer>;
	customCount: number;
	borderTopY?: Int16Array;
	borderTopPacked?: Uint16Array;
	borderTopSize?: number;
	borderTopStep?: number;
};


const NEIGHBOR_OFFSETS_FLAT: Int8Array = (() => {
	const table = new Int8Array(26 * 3);
	for (let ni = 0; ni < 26; ni++) {
		const linear = ni < 13 ? ni : ni + 1;
		const base = ni * 3;

		table[base] = (linear % 3) - 1;
		table[base + 1] = Math.floor((linear % 9) / 3) - 1;
		table[base + 2] = Math.floor(linear / 9) - 1;
	}
	return table;
})();

const OPAQUE_REQUIRED = FLAG_SOLID | FLAG_GREEDY;
const OPAQUE_FORBIDDEN = FLAG_TRANSPARENT | FLAG_PARTIAL;
const OPAQUE_TEST_MASK = OPAQUE_REQUIRED | OPAQUE_FORBIDDEN;
const CUSTOM_TEST_MASK = FLAG_SOLID | FLAG_GREEDY;

function clearPaddedShell(
	array: Uint8Array | Uint16Array,
	ps: number,
	ps2: number,
): void {
	const last = ps - 1;

	array.fill(0, 0, ps2);
	array.fill(0, last * ps2, ps * ps2);

	for (let z = 1; z < last; z++) {
		const zBase = z * ps2;

		array.fill(0, zBase, zBase + ps);
		array.fill(0, zBase + last * ps, zBase + last * ps + ps);

		for (let y = 1; y < last; y++) {
			const row = zBase + y * ps;

			array[row] = 0;
			array[row + last] = 0;
		}
	}
}

export class MeshBuildSession implements MeshContext {
	public size = 0;
	public lod = 0;
	public disableAO = false;
	public lodStep = 1;
	public meshGridSize = 0;
	public borderSkirtSides = 0xf;
	public borderSkirtNearInset = 0;
	public uniformFillId: number | undefined = undefined;
	public activeGrids: PaddedGrids | undefined = undefined;
	public blocksChangedThisBuild = true;

	public block = new Uint16Array(0);
	public light = new Uint8Array(0);
	public opaque = new Uint8Array(0);
	public needsCustom = new Uint8Array(0);
	public cellFlags = new Uint8Array(0);
	public aoOcc = new Uint8Array(0);
	public customList = new Int32Array(0);
	public ps = 0;
	public ps2 = 0;
	public axisOffsets = new Int32Array(3);
	public neighbors: (Uint16Array | undefined)[] = [];

	private ownedBlock = new Uint16Array(0);
	private ownedLight = new Uint8Array(0);
	private ownedOpaque = new Uint8Array(0);
	private ownedNeedsCustom = new Uint8Array(0);
	private ownedCellFlags = new Uint8Array(0);
	private ownedAoOcc = new Uint8Array(0);
	private ownedCustomList = new Int32Array(0);

	public quadOpaque = new QuadBuffer();
	public quadTransparent = new QuadBuffer();
	public quadWater = new QuadBuffer();
	public quadCutout = new QuadBuffer();

	public scratchMask = new Int32Array(0);
	public scratchLights = new Uint16Array(0);

	public maskBank = new Int32Array(0);
	public lightBank = new Uint16Array(0);
	public maskBankClean = true;

	public ensureMaskBank(minLength: number): Int32Array {
		if (this.maskBank.length < minLength) {
			this.maskBank = new Int32Array(minLength);
			this.maskBankClean = true;
		}
		return this.maskBank;
	}

	public prepareMaskBank(maskBank: Int32Array, length: number): void {
		if (!this.maskBankClean) maskBank.fill(0, 0, length);
		this.maskBankClean = false;
	}

	public markMaskBankClean(): void {
		this.maskBankClean = true;
	}

	public ensureLightBank(minLength: number): Uint16Array {
		if (this.lightBank.length < minLength) {
			this.lightBank = new Uint16Array(minLength);
		}
		return this.lightBank;
	}

	public sliceOccupancy = new Uint8Array(0);

	public ensureSliceOccupancy(minLength: number): Uint8Array {
		if (this.sliceOccupancy.length < minLength) {
			this.sliceOccupancy = new Uint8Array(minLength);
		}
		return this.sliceOccupancy;
	}

	public needsCustomCount = 0;

	public faceScratch = {
		slice: 0,
		uStart: 0,
		vStart: 0,
		width: 0,
		height: 0,
		idState: 0,
		light: 0,
	};

	public origin = { ox: 0, oy: 0, oz: 0 };

	public pipeline: VoxelPipeline | null = null;

	public padIndex(x: number, y: number, z: number): number {
		return x + 1 + (y + 1) * this.ps + (z + 1) * this.ps2;
	}

	public getBlock = (x: number, y: number, z: number, _fallback = 0): number =>
		this.block[this.padIndex(x, y, z)];

	public getLight = (x: number, y: number, z: number, _fallback = 0): number =>
		this.light[this.padIndex(x, y, z)];

	public hasNeighborChunk(dx: number, dy: number, dz: number): boolean {
		if (dx === 0 && dy === 0 && dz === 0) return false;

		const linear = dx + 1 + (dy + 1) * 3 + (dz + 1) * 9;
		const neighborIndex = linear < 13 ? linear : linear - 1;

		return this.neighbors[neighborIndex] !== undefined;
	}

	public begin(
		size: number,
		lod: number,
		input: WorkerMeshInput,
		grids?: PaddedGrids,
		skipBlockFill = false,
	): void {
		const ps = size + 2;
		const ps2 = ps * ps;
		const psVol = ps2 * ps;

		const blockArray = input.block_array;
		const lightArray = input.light_array;
		const neighbors = input.neighbors;
		const neighborLights = input.neighborLights;
		const uniformFill = input.uniformFill;

		this.size = size;
		this.lod = lod;
		this.disableAO = lod >= 2;
		this.uniformFillId = uniformFill;
		this.activeGrids = grids;
		this.blocksChangedThisBuild = !skipBlockFill;

		const rawStep = lod >= 4 ? 1 << (lod - 3) : 1;
		const lodStep = rawStep <= size && size % rawStep === 0 ? rawStep : 1;

		this.lodStep = lodStep;
		this.meshGridSize = size / lodStep;

		this.ps = ps;
		this.ps2 = ps2;

		const axisOffsets = this.axisOffsets;
		axisOffsets[0] = 1;
		axisOffsets[1] = ps;
		axisOffsets[2] = ps2;

		if (grids !== undefined) {
			if (
				grids.block.length < psVol ||
				grids.light.length < psVol ||
				grids.opaque.length < psVol ||
				grids.needsCustom.length < psVol ||
				grids.cellFlags.length < psVol ||
				grids.aoOcc.length < psVol ||
				grids.customList.length < psVol
			) {
				grids.block = new Uint16Array(psVol);
				grids.light = new Uint8Array(psVol);
				grids.opaque = new Uint8Array(psVol);
				grids.needsCustom = new Uint8Array(psVol);
				grids.cellFlags = new Uint8Array(psVol);
				grids.aoOcc = new Uint8Array(psVol);
				grids.customList = new Int32Array(psVol);
				grids.customCount = 0;
			}

			this.block = grids.block;
			this.light = grids.light;
			this.opaque = grids.opaque;
			this.needsCustom = grids.needsCustom;
			this.cellFlags = grids.cellFlags;
			this.aoOcc = grids.aoOcc;
			this.customList = grids.customList;
			this.needsCustomCount = skipBlockFill ? grids.customCount : 0;
		} else {
			this.ensureOwnedPaddedCapacity(psVol);

			this.block = this.ownedBlock;
			this.light = this.ownedLight;
			this.opaque = this.ownedOpaque;
			this.needsCustom = this.ownedNeedsCustom;
			this.cellFlags = this.ownedCellFlags;
			this.aoOcc = this.ownedAoOcc;
			this.customList = this.ownedCustomList;
			if (skipBlockFill) this.needsCustomCount = 0;
		}

		const padded = this.block;
		const paddedLight = this.light;

		let missingBlockNeighbor = false;
		let missingLightNeighbor = neighborLights === undefined;

		if (!skipBlockFill) {
			for (let i = 0; i < 26; i++) {
				if (neighbors[i] === undefined) {
					missingBlockNeighbor = true;
					break;
				}
			}
		}

		if (!missingLightNeighbor) {
			const lights = neighborLights as (Uint8Array | undefined)[];

			for (let i = 0; i < 26; i++) {
				if (lights[i] === undefined) {
					missingLightNeighbor = true;
					break;
				}
			}
		}

		if (!skipBlockFill) {
			const hasInteriorBlockSource =
				uniformFill !== undefined || blockArray != null;

			if (!hasInteriorBlockSource) {
				padded.fill(0, 0, psVol);
			} else if (missingBlockNeighbor) {
				clearPaddedShell(padded, ps, ps2);
			}
		}

		if (lightArray === undefined) {
			paddedLight.fill(0, 0, psVol);
		} else if (missingLightNeighbor) {
			clearPaddedShell(paddedLight, ps, ps2);
		}


		if (!skipBlockFill) {
			if (uniformFill !== undefined) {
				let paddedZBase = ps2;

				for (let z = 0; z < size; z++) {
					let destination = 1 + ps + paddedZBase;

					for (let y = 0; y < size; y++) {
						padded.fill(uniformFill, destination, destination + size);

						destination += ps;
					}

					paddedZBase += ps2;
				}
			} else if (blockArray != null) {
				let source = 0;
				let paddedZBase = ps2;

				for (let z = 0; z < size; z++) {
					let destination = 1 + ps + paddedZBase;

					for (let y = 0; y < size; y++) {
						const rowEnd = source + size;

						while (source < rowEnd) {
							padded[destination++] = blockArray[source++];
						}

						destination += 2;
					}

					paddedZBase += ps2;
				}
			}
		}


		if (lightArray !== undefined) {
			let source = 0;
			let paddedZBase = ps2;

			for (let z = 0; z < size; z++) {
				let destination = 1 + ps + paddedZBase;

				for (let y = 0; y < size; y++) {
					const rowEnd = source + size;

					while (source < rowEnd) {
						paddedLight[destination++] = lightArray[source++];
					}

					destination += 2;
				}

				paddedZBase += ps2;
			}
		}


		for (let ni = 0, offsetBase = 0; ni < 26; ni++, offsetBase += 3) {
			const neighbor = neighbors[ni];
			const neighborLight =
				neighborLights === undefined ? undefined : neighborLights[ni];

			const copyBlocks = !skipBlockFill && neighbor !== undefined;
			const copyLights = neighborLight !== undefined;

			if (!copyBlocks && !copyLights) {
				continue;
			}

			const ox = NEIGHBOR_OFFSETS_FLAT[offsetBase];
			const oy = NEIGHBOR_OFFSETS_FLAT[offsetBase + 1];
			const oz = NEIGHBOR_OFFSETS_FLAT[offsetBase + 2];

			const xCount = ox === 0 ? size : 1;
			const yCount = oy === 0 ? size : 1;
			const zCount = oz === 0 ? size : 1;

			const pXStart = ox < 0 ? 0 : ox > 0 ? size + 1 : 1;

			const pYStart = oy < 0 ? 0 : oy > 0 ? size + 1 : 1;

			const pZStart = oz < 0 ? 0 : oz > 0 ? size + 1 : 1;

			if (xCount === size) {
				let source = 0;
				let destinationZBase = pZStart * ps2;

				for (let dz = 0; dz < zCount; dz++) {
					let destination = pXStart + pYStart * ps + destinationZBase;

					for (let dy = 0; dy < yCount; dy++) {
						const rowEnd = source + size;

						if (copyBlocks && copyLights) {
							const blocks = neighbor as Uint16Array;
							const lights = neighborLight as Uint8Array;

							while (source < rowEnd) {
								padded[destination] = blocks[source];

								paddedLight[destination] = lights[source];

								source++;
								destination++;
							}
						} else if (copyBlocks) {
							const blocks = neighbor as Uint16Array;

							while (source < rowEnd) {
								padded[destination++] = blocks[source++];
							}
						} else {
							const lights = neighborLight as Uint8Array;

							while (source < rowEnd) {
								paddedLight[destination++] = lights[source++];
							}
						}

						destination += ps - size;
					}

					destinationZBase += ps2;
				}

				continue;
			}

			let source = 0;
			let destinationZBase = pZStart * ps2;

			if (copyBlocks && copyLights) {
				const blocks = neighbor as Uint16Array;
				const lights = neighborLight as Uint8Array;

				for (let dz = 0; dz < zCount; dz++) {
					let destination = pXStart + pYStart * ps + destinationZBase;

					for (let dy = 0; dy < yCount; dy++) {
						padded[destination] = blocks[source];

						paddedLight[destination] = lights[source];

						source++;
						destination += ps;
					}

					destinationZBase += ps2;
				}
			} else if (copyBlocks) {
				const blocks = neighbor as Uint16Array;

				for (let dz = 0; dz < zCount; dz++) {
					let destination = pXStart + pYStart * ps + destinationZBase;

					for (let dy = 0; dy < yCount; dy++) {
						padded[destination] = blocks[source++];

						destination += ps;
					}

					destinationZBase += ps2;
				}
			} else {
				const lights = neighborLight as Uint8Array;

				for (let dz = 0; dz < zCount; dz++) {
					let destination = pXStart + pYStart * ps + destinationZBase;

					for (let dy = 0; dy < yCount; dy++) {
						paddedLight[destination] = lights[source++];

						destination += ps;
					}

					destinationZBase += ps2;
				}
			}
		}

		this.neighbors = neighbors;

		if (!skipBlockFill) {
			this.buildOpaqueClassification(psVol, lodStep <= 1);
		}
	}

	private ensureOwnedPaddedCapacity(psVol: number): void {
		if (psVol <= this.ownedBlock.length) return;

		this.ownedBlock = new Uint16Array(psVol);
		this.ownedLight = new Uint8Array(psVol);
		this.ownedOpaque = new Uint8Array(psVol);
		this.ownedNeedsCustom = new Uint8Array(psVol);
		this.ownedCellFlags = new Uint8Array(psVol);
		this.ownedAoOcc = new Uint8Array(psVol);
		this.ownedCustomList = new Int32Array(psVol);
	}

	private readonly blockClassification = new Uint8Array(0x1_0000);
	private readonly blockFlagsByPacked = new Uint8Array(0x1_0000);

	private classifyPackedBlock(packed: number): number {
		const blockId = packed & 0xffff;
		const cached = this.blockClassification[blockId];

		if (cached !== 0) {
			return cached - 1;
		}

		const combined = getCachedFlagsAndId(packed);
		const flags = combined & 0xff;
		this.blockFlagsByPacked[packed] = flags;

		let classification = 0;

		if ((flags & OPAQUE_TEST_MASK) === OPAQUE_REQUIRED) {
			classification = 1;
		} else if ((flags & CUSTOM_TEST_MASK) === FLAG_SOLID) {
			classification = 2;
		}

		this.blockClassification[blockId] = classification + 1;

		return classification;
	}
	private buildOpaqueClassification(
		psVol: number,
		computeCustom: boolean,
	): void {
		const blocks = this.block;
		const opaque = this.opaque;
		const cellFlags = this.cellFlags;
		const aoOcc = this.aoOcc;
		const customList = this.customList;
		const cache = this.blockClassification;
		const flagsByPacked = this.blockFlagsByPacked;

		opaque.fill(0, 0, psVol);
		cellFlags.fill(0, 0, psVol);
		aoOcc.fill(0, 0, psVol);

		let customCount = 0;
		for (let index = 0; index < psVol; index++) {
			const packed = blocks[index];

			if (packed === 0) continue;

			let encoded = cache[packed];

			if (encoded === 0) {
				encoded = this.classifyPackedBlock(packed) + 1;
			}

			const classification = encoded - 1;
			const flags = flagsByPacked[packed];
			const customBit = computeCustom ? classification >>> 1 : 0;

			opaque[index] = classification & 1;
			cellFlags[index] = flags;
			aoOcc[index] =
				(flags & FLAG_SOLID) !== 0 && (flags & FLAG_PARTIAL) === 0 ? 1 : 0;

			if (customBit !== 0) customList[customCount++] = index;
		}

		this.needsCustomCount = customCount;
		if (this.activeGrids !== undefined) {
			this.activeGrids.customCount = customCount;
		}
	}
}

export function createEmptyWorkerInternalMeshData(): WorkerInternalMeshData {
	return {
		faceData: new ResizableTypedArray(Uint8Array),
		faceCount: 0,
	};
}

export function toTransferableMeshData(data: WorkerInternalMeshData): MeshData {
	const out = new MeshData();
	out.faceData = data.faceData.finalArray;
	out.faceCount = data.faceCount;
	return out;
}

export const MAX_PADDED = GenerationParams.CHUNK_SIZE + 2;
export const MAX_PADDED_VOL = MAX_PADDED * MAX_PADDED * MAX_PADDED;

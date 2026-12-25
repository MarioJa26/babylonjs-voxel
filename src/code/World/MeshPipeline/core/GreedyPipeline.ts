
import type { GreedyFaceDescriptor } from "../types/MeshTypes";
import type { MeshBuildSession } from "./WorkerMeshHelpers";

export type MaskExtractor = (
	slice: number,
	mask: Int32Array,
	light: Uint16Array,
) => void;

export type FaceEmitterCallback = (desc: GreedyFaceDescriptor) => void;

export function greedyMesh(
	session: MeshBuildSession,
	extractMask: MaskExtractor | null,
	emitFace: FaceEmitterCallback,
	maskBank?: Int32Array,
	lightBank?: Uint16Array,
): void {
	const size = session.meshGridSize > 0 ? session.meshGridSize : session.size;

	const area = size * size;
	const banked = maskBank !== undefined && lightBank !== undefined;

	if (!banked && extractMask === null) {
		throw new Error("greedyMesh requires extractMask or mask banks");
	}

	let mask: Int32Array;
	let lights: Uint16Array;

	if (banked) {
		mask = maskBank;
		lights = lightBank;
	} else {
		if (session.scratchMask.length < area) {
			session.scratchMask = new Int32Array(area);
		}

		if (session.scratchLights.length < area) {
			session.scratchLights = new Uint16Array(area);
		}

		mask = session.scratchMask;
		lights = session.scratchLights;
	}

	const extractor = extractMask as MaskExtractor;
	const faceScratch = session.faceScratch;
	const occupancy = session.sliceOccupancy;
	const occupancyLength = occupancy.length;

	for (let slice = -1; slice < size; slice++) {
		const sliceIndex = slice + 1;
		const base = banked ? sliceIndex * area : 0;

		if (banked) {
			if (
				slice >= 0 &&
				sliceIndex < occupancyLength &&
				occupancy[sliceIndex] === 0
			) {
				continue;
			}
		} else {
			extractor(slice, mask, lights);
		}

		const sliceEnd = base + area;

		for (let rowBase = base, v = 0; rowBase < sliceEnd; rowBase += size, v++) {
			const rowEnd = rowBase + size;

			for (let index = rowBase, u = 0; index < rowEnd; ) {
				const idState = mask[index];

				if (idState === 0) {
					index++;
					u++;
					continue;
				}

				const light = lights[index];

				let scan = index + 1;

				while (
					scan < rowEnd &&
					mask[scan] === idState &&
					lights[scan] === light
				) {
					scan++;
				}

				const width = scan - index;

				let height = 1;
				let testRowBase = index + size;

				heightScan: while (v + height < size) {
					const testRowEnd = testRowBase + width;

					for (
						let testIndex = testRowBase;
						testIndex < testRowEnd;
						testIndex++
					) {
						if (mask[testIndex] !== idState || lights[testIndex] !== light) {
							break heightScan;
						}
					}

					height++;
					testRowBase += size;
				}

				faceScratch.slice = slice;
				faceScratch.uStart = u;
				faceScratch.vStart = v;
				faceScratch.width = width;
				faceScratch.height = height;
				faceScratch.idState = idState;
				faceScratch.light = light;

				emitFace(faceScratch);

				if (width === size) {
					mask.fill(0, index, index + height * size);
				} else if (width < 8) {
					let clearStart = index;

					for (let row = 0; row < height; row++) {
						const clearEnd = clearStart + width;

						for (
							let clearIndex = clearStart;
							clearIndex < clearEnd;
							clearIndex++
						) {
							mask[clearIndex] = 0;
						}

						clearStart += size;
					}
				} else {
					let clearStart = index;

					for (let row = 0; row < height; row++) {
						mask.fill(0, clearStart, clearStart + width);
						clearStart += size;
					}
				}

				index += width;
				u += width;
			}
		}
	}

	if (banked) session.markMaskBankClean();
}

import type { Chunk } from "../Chunk";

/*
 * Eight-chunk cells provide substantially tighter spatial queries than the old
 * 32-chunk cells. More hash probes are traded for far fewer unrelated chunks
 * returned by unload and LOD-refresh scans.
 */
const CELL_SHIFT = 3;

const HASH_X = 73_856_093;
const HASH_Y = 19_349_663;
const HASH_Z = 83_492_791;

/**
 * Upper bound on recycled empty cells. Without a cap the pool keeps one cell
 * (plus its chunks array) for every cell that ever existed at peak.
 */
const MAX_FREE_CELLS = 4096;

/**
 * When a query box spans more than this many times the number of live cells,
 * iterating the live cells and range-filtering them is cheaper than probing
 * every coordinate in the box (most of which are empty, especially vertically).
 */
const SPARSE_SCAN_FACTOR = 2;

export type LoadedChunkCell = {
	hash: number;
	cx: number;
	cy: number;
	cz: number;

	/**
	 * Next cell sharing the same integer hash, or null. Collisions are chained
	 * through the cells themselves, so no per-hash bucket array is allocated.
	 */
	next: LoadedChunkCell | null;

	/**
	 * Dense chunk storage.
	 *
	 * A chunk's position in this array is stored in chunkSlots, allowing O(1)
	 * swap-removal without maintaining a duplicated Set<Chunk>.
	 */
	chunks: Chunk[];
};

function chunkCoordToCell(coord: number): number {
	/*
	 * Equivalent to Math.floor(coord / 2^CELL_SHIFT) for signed 32-bit chunk
	 * coordinates. Arithmetic right shift correctly floors negative values.
	 */
	return coord >> CELL_SHIFT;
}

function hashCellKey(cx: number, cy: number, cz: number): number {
	return Math.imul(cx, HASH_X) ^ Math.imul(cy, HASH_Y) ^ Math.imul(cz, HASH_Z);
}

export class LoadedChunkIndex {
	/**
	 * Integer hash to the head of a chain of exact cells.
	 *
	 * Chains are longer than one only for genuine integer-hash collisions. Cell
	 * coordinates are always checked before a cell is used.
	 */
	private readonly cells = new Map<number, LoadedChunkCell>();

	/** Number of live cells (Map.size counts hashes, not cells). */
	private cellCount = 0;

	/**
	 * Recycled empty cells (bounded by MAX_FREE_CELLS).
	 *
	 * Each pooled object retains its chunks array and therefore avoids repeated
	 * cell-object and array allocation during unload/reload bursts.
	 */
	private readonly freeCells: LoadedChunkCell[] = [];

	private allocateCell(
		hash: number,
		cx: number,
		cy: number,
		cz: number,
	): LoadedChunkCell {
		const pooled = this.freeCells.pop();

		if (pooled !== undefined) {
			pooled.hash = hash;
			pooled.cx = cx;
			pooled.cy = cy;
			pooled.cz = cz;
			pooled.next = null;

			// chunks cleared before recycling.
			return pooled;
		}

		return {
			hash,
			cx,
			cy,
			cz,
			next: null,
			chunks: [],
		};
	}

	private findCell(
		hash: number,
		cx: number,
		cy: number,
		cz: number,
	): LoadedChunkCell | undefined {
		let cell = this.cells.get(hash);

		while (cell !== undefined && cell !== null) {
			if (cell.cx === cx && cell.cy === cy && cell.cz === cz) {
				return cell;
			}

			cell = cell.next as LoadedChunkCell | undefined;
		}

		return undefined;
	}

	/**
	 * Register a loaded chunk or move its existing registration to the correct
	 * spatial cell.
	 */
	register(chunk: Chunk): void {
		const cx = chunk.chunkX >> CELL_SHIFT;
		const cy = chunk.chunkY >> CELL_SHIFT;
		const cz = chunk.chunkZ >> CELL_SHIFT;

		const previousCell = chunk.loadedIndexCell;

		if (
			previousCell !== null &&
			previousCell.cx === cx &&
			previousCell.cy === cy &&
			previousCell.cz === cz
		) {
			/*
			 * Already registered in the correct cell. The slot identity check
			 * repairs missing slot bookkeeping without duplicating the chunk.
			 */
			const previousSlot = chunk.loadedIndexSlot;

			if (previousSlot !== -1 && previousCell.chunks[previousSlot] === chunk) {
				return;
			}

			const recoveredSlot = previousCell.chunks.indexOf(chunk);

			if (recoveredSlot !== -1) {
				chunk.loadedIndexSlot = recoveredSlot;
				return;
			}

			const slot = previousCell.chunks.length;

			previousCell.chunks.push(chunk);
			chunk.loadedIndexSlot = slot;

			return;
		}

		if (previousCell !== null) {
			this.removeFromCell(chunk, previousCell);
		}

		const hash = hashCellKey(cx, cy, cz);
		let cell = this.findCell(hash, cx, cy, cz);

		if (cell === undefined) {
			cell = this.allocateCell(hash, cx, cy, cz);

			// Prepend to the (usually empty) chain for this hash.
			cell.next = this.cells.get(hash) ?? null;
			this.cells.set(hash, cell);
			this.cellCount++;
		}

		const slot = cell.chunks.length;

		cell.chunks.push(chunk);
		chunk.loadedIndexCell = cell;
		chunk.loadedIndexSlot = slot;
	}

	/**
	 * Remove a chunk from the index.
	 */
	unregister(chunk: Chunk): void {
		const cell = chunk.loadedIndexCell;

		if (cell === null) {
			return;
		}

		this.removeFromCell(chunk, cell);
	}

	/**
	 * Yield all chunks in spatial cells intersecting the supplied chunk-space
	 * bounding box.
	 *
	 * As in the original implementation, this performs cell-level filtering.
	 * Consumers may apply exact distance checks afterward. Prefer queryCollect
	 * on hot paths: generators allocate an iterator per call.
	 */
	*query(
		centerX: number,
		centerY: number,
		centerZ: number,
		horizontalRadius: number,
		verticalRadius: number,
	): IterableIterator<Chunk> {
		const minCX = chunkCoordToCell(centerX - horizontalRadius);
		const maxCX = chunkCoordToCell(centerX + horizontalRadius);
		const minCY = chunkCoordToCell(centerY - verticalRadius);
		const maxCY = chunkCoordToCell(centerY + verticalRadius);
		const minCZ = chunkCoordToCell(centerZ - horizontalRadius);
		const maxCZ = chunkCoordToCell(centerZ + horizontalRadius);

		for (let cx = minCX; cx <= maxCX; cx++) {
			const hx = Math.imul(cx, HASH_X);

			for (let cy = minCY; cy <= maxCY; cy++) {
				const hxy = hx ^ Math.imul(cy, HASH_Y);

				for (let cz = minCZ; cz <= maxCZ; cz++) {
					const cell = this.findCell(hxy ^ Math.imul(cz, HASH_Z), cx, cy, cz);

					if (cell === undefined) {
						continue;
					}

					const chunks = cell.chunks;

					for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
						yield chunks[chunkIndex];
					}
				}
			}
		}
	}

	/**
	 * Append all chunks in intersecting spatial cells to `out`.
	 *
	 * The destination is not cleared. This allows callers to reuse a scratch
	 * array and control its lifetime.
	 */
	queryCollect(
		centerX: number,
		centerY: number,
		centerZ: number,
		horizontalRadius: number,
		verticalRadius: number,
		out: Chunk[],
	): void {
		this.queryCollectBox(
			centerX - horizontalRadius,
			centerX + horizontalRadius,
			centerY - verticalRadius,
			centerY + verticalRadius,
			centerZ - horizontalRadius,
			centerZ + horizontalRadius,
			out,
		);
	}

	/**
	 * Append chunks in cells intersecting an explicit chunk-space bounding box
	 * to `out`. Cell-level filtering; destination not cleared. Lets callers
	 * fetch slabs directly (trailing-edge scans) without pulling the whole
	 * radius.
	 *
	 * Output ORDER is spatial (x-major) when the box is probed cell by cell,
	 * and map-insertion order when the box is large relative to the number of
	 * live cells (sparse path). Callers must not depend on ordering.
	 */
	queryCollectBox(
		minX: number,
		maxX: number,
		minY: number,
		maxY: number,
		minZ: number,
		maxZ: number,
		out: Chunk[],
	): void {
		const minCX = chunkCoordToCell(minX);
		const maxCX = chunkCoordToCell(maxX);
		const minCY = chunkCoordToCell(minY);
		const maxCY = chunkCoordToCell(maxY);
		const minCZ = chunkCoordToCell(minZ);
		const maxCZ = chunkCoordToCell(maxZ);

		if (minCX > maxCX || minCY > maxCY || minCZ > maxCZ) {
			return;
		}

		const cellCount = this.cellCount;

		if (cellCount === 0) {
			return;
		}

		let outIndex = out.length;

		const boxCells =
			(maxCX - minCX + 1) * (maxCY - minCY + 1) * (maxCZ - minCZ + 1);

		if (boxCells > cellCount * SPARSE_SCAN_FACTOR) {
			/*
			 * Sparse path: most of the box is empty (typically the vertical
			 * extent), so walk the live cells and range-test each instead of
			 * probing every coordinate.
			 */
			for (const head of this.cells.values()) {
				let cell: LoadedChunkCell | null = head;

				while (cell !== null) {
					if (
						cell.cx >= minCX &&
						cell.cx <= maxCX &&
						cell.cy >= minCY &&
						cell.cy <= maxCY &&
						cell.cz >= minCZ &&
						cell.cz <= maxCZ
					) {
						const chunks = cell.chunks;

						for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
							out[outIndex++] = chunks[chunkIndex];
						}
					}

					cell = cell.next;
				}
			}

			return;
		}

		for (let cx = minCX; cx <= maxCX; cx++) {
			const hx = Math.imul(cx, HASH_X);

			for (let cy = minCY; cy <= maxCY; cy++) {
				const hxy = hx ^ Math.imul(cy, HASH_Y);

				for (let cz = minCZ; cz <= maxCZ; cz++) {
					const cell = this.findCell(hxy ^ Math.imul(cz, HASH_Z), cx, cy, cz);

					if (cell === undefined) {
						continue;
					}

					const chunks = cell.chunks;

					/*
					 * Indexed assignment avoids a push() call per collected chunk.
					 */
					for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
						out[outIndex++] = chunks[chunkIndex];
					}
				}
			}
		}
	}

	/**
	 * Iterate every indexed chunk.
	 */
	*all(): IterableIterator<Chunk> {
		for (const head of this.cells.values()) {
			let cell: LoadedChunkCell | null = head;

			while (cell !== null) {
				const chunks = cell.chunks;

				for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
					yield chunks[chunkIndex];
				}

				cell = cell.next;
			}
		}
	}

	/**
	 * Remove one chunk using its recorded dense-array slot.
	 *
	 * Normal removal is O(1). A linear recovery scan is retained only for
	 * defensive repair if slot bookkeeping is inconsistent.
	 */
	private removeFromCell(chunk: Chunk, cell: LoadedChunkCell): void {
		const chunks = cell.chunks;
		let slot = chunk.loadedIndexSlot;

		if (slot === -1 || chunks[slot] !== chunk) {
			/*
			 * Bookkeeping drift should not happen, but recovering here is safer
			 * than removing a different chunk or leaving a duplicate behind.
			 */
			slot = chunks.indexOf(chunk);
		}

		chunk.loadedIndexCell = null;
		chunk.loadedIndexSlot = -1;

		if (slot !== -1) {
			const lastIndex = chunks.length - 1;
			const movedChunk = chunks[lastIndex];

			if (slot !== lastIndex) {
				chunks[slot] = movedChunk;
				movedChunk.loadedIndexSlot = slot;
			}

			chunks.pop();
		}

		if (chunks.length !== 0) {
			return;
		}

		this.removeEmptyCell(cell);
	}

	/**
	 * Unlink an empty exact cell from its hash chain and recycle it.
	 */
	private removeEmptyCell(cell: LoadedChunkCell): void {
		const cells = this.cells;
		const head = cells.get(cell.hash);

		if (head === undefined) {
			return;
		}

		if (head === cell) {
			if (cell.next === null) {
				cells.delete(cell.hash);
			} else {
				cells.set(cell.hash, cell.next);
			}
		} else {
			let previous: LoadedChunkCell = head;

			while (previous.next !== null && previous.next !== cell) {
				previous = previous.next;
			}

			if (previous.next !== cell) {
				// Not in its chain: nothing to unlink, and it must not be pooled.
				return;
			}

			previous.next = cell.next;
		}

		cell.next = null;
		this.cellCount--;

		// The dense list is already empty and ready for reuse.
		if (this.freeCells.length < MAX_FREE_CELLS) {
			this.freeCells.push(cell);
		}
	}
}

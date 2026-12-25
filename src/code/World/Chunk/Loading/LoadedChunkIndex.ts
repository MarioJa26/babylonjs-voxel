import type { Chunk } from "../Chunk";

const CELL_SHIFT = 3;

const HASH_X = 73_856_093;
const HASH_Y = 19_349_663;
const HASH_Z = 83_492_791;

const MAX_FREE_CELLS = 4096;

const SPARSE_SCAN_FACTOR = 2;

export type LoadedChunkCell = {
	hash: number;
	cx: number;
	cy: number;
	cz: number;

	next: LoadedChunkCell | null;

	chunks: Chunk[];
};

function chunkCoordToCell(coord: number): number {
	return coord >> CELL_SHIFT;
}

function hashCellKey(cx: number, cy: number, cz: number): number {
	return Math.imul(cx, HASH_X) ^ Math.imul(cy, HASH_Y) ^ Math.imul(cz, HASH_Z);
}

export class LoadedChunkIndex {
	private readonly cells = new Map<number, LoadedChunkCell>();

	private cellCount = 0;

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

			cell.next = this.cells.get(hash) ?? null;
			this.cells.set(hash, cell);
			this.cellCount++;
		}

		const slot = cell.chunks.length;

		cell.chunks.push(chunk);
		chunk.loadedIndexCell = cell;
		chunk.loadedIndexSlot = slot;
	}

	unregister(chunk: Chunk): void {
		const cell = chunk.loadedIndexCell;

		if (cell === null) {
			return;
		}

		this.removeFromCell(chunk, cell);
	}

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

					for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
						out[outIndex++] = chunks[chunkIndex];
					}
				}
			}
		}
	}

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

	private removeFromCell(chunk: Chunk, cell: LoadedChunkCell): void {
		const chunks = cell.chunks;
		let slot = chunk.loadedIndexSlot;

		if (slot === -1 || chunks[slot] !== chunk) {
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
				return;
			}

			previous.next = cell.next;
		}

		cell.next = null;
		this.cellCount--;

		if (this.freeCells.length < MAX_FREE_CELLS) {
			this.freeCells.push(cell);
		}
	}
}

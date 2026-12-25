export function farTilePushDirtyRange(
	starts: number[],
	counts: number[],
	start: number,
	count: number,
): void {
	if (count <= 0) {
		return;
	}

	const size = starts.length;
	let newStart = start;
	let newEnd = start + count;

	let lo = 0;
	let hi = size;

	while (lo < hi) {
		const mid = (lo + hi) >>> 1;

		if (starts[mid] < start) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}

	let insert = lo;
	const absorbStart = lo;

	if (lo > 0) {
		const prevIndex = lo - 1;
		const prevStart = starts[prevIndex];
		const prevEnd = prevStart + counts[prevIndex];

		if (prevEnd >= newStart) {
			if (prevEnd > newEnd) {
				newEnd = prevEnd;
			}

			newStart = prevStart;
			insert = prevIndex;
		}
	}

	let absorbEnd = absorbStart;

	for (let index = absorbStart; index < size; index++) {
		const s = starts[index];
		if (s > newEnd) {
			break;
		}

		const existingEnd = s + counts[index];

		if (existingEnd > newEnd) {
			newEnd = existingEnd;
		}

		absorbEnd = index + 1;
	}

	if (insert === absorbEnd) {
		starts.length = size + 1;
		counts.length = size + 1;
	}

	const tailLength = size - absorbEnd;

	if (tailLength > 0) {
		starts.copyWithin(insert + 1, absorbEnd, size);
		counts.copyWithin(insert + 1, absorbEnd, size);
	}

	starts[insert] = newStart;
	counts[insert] = newEnd - newStart;

	const nextLength = insert + 1 + tailLength;

	starts.length = nextLength;
	counts.length = nextLength;
}

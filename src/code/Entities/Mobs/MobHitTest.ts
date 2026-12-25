let cachedYaw = Number.NaN;
let cachedCos = 0;
let cachedSin = 0;

export function segmentMobHit(
	startX: number,
	startY: number,
	startZ: number,
	endX: number,
	endY: number,
	endZ: number,
	centerX: number,
	centerY: number,
	centerZ: number,
	yaw: number,
	halfX: number,
	halfY: number,
	halfZ: number,
): number | null {
	const dxs = endX - startX;
	const dys = endY - startY;
	const dzs = endZ - startZ;

	const midX = startX + dxs * 0.5 - centerX;
	const midY = startY + dys * 0.5 - centerY;
	const midZ = startZ + dzs * 0.5 - centerZ;
	const segHalf = Math.sqrt(dxs * dxs + dys * dys + dzs * dzs) * 0.5;
	const reach =
		segHalf + Math.sqrt(halfX * halfX + halfY * halfY + halfZ * halfZ);
	if (midX * midX + midY * midY + midZ * midZ > reach * reach) {
		return null;
	}

	if (yaw !== cachedYaw) {
		cachedCos = Math.cos(yaw);
		cachedSin = Math.sin(yaw);
		cachedYaw = yaw;
	}
	const c = cachedCos;
	const s = cachedSin;
	const rx = startX - centerX;
	const rz = startZ - centerZ;
	const lsx = c * rx - s * rz;
	const lsy = startY - centerY;
	const lsz = s * rx + c * rz;

	const ldx = c * dxs - s * dzs;
	const ldy = dys;
	const ldz = s * dxs + c * dzs;

	let tMin = 0;
	let tMax = 1;

	for (let axis = 0; axis < 3; axis++) {
		const origin = axis === 0 ? lsx : axis === 1 ? lsy : lsz;
		const dir = axis === 0 ? ldx : axis === 1 ? ldy : ldz;
		const half = axis === 0 ? halfX : axis === 1 ? halfY : halfZ;

		if (Math.abs(dir) < 1e-8) {
			if (origin < -half || origin > half) return null;
			continue;
		}

		const inv = 1 / dir;
		let t1 = (-half - origin) * inv;
		let t2 = (half - origin) * inv;
		if (t1 > t2) {
			const tmp = t1;
			t1 = t2;
			t2 = tmp;
		}

		if (t1 > tMin) tMin = t1;
		if (t2 < tMax) tMax = t2;
		if (tMin > tMax) return null;
	}

	return tMin;
}

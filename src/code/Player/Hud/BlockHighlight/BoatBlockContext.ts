import type { Mesh, Vec3 } from "@/code/Engine";

export type BoatBlockHitContext = {
	kind: "boatChunk";
	boatChunk: {
		visualRoot: Mesh;
		center: Vec3;
		setBlockLocal(
			x: number,
			y: number,
			z: number,
			blockId: number,
			blockState?: number,
		): void;
	};
	localX: number;
	localY: number;
	localZ: number;
};

export function resolveBoatBlockContext(
	context: unknown,
): BoatBlockHitContext | null {
	if (!context || typeof context !== "object") return null;

	const value = context as {
		kind?: unknown;
		boatChunk?: {
			visualRoot?: unknown;
			center?: unknown;
		};
		localX?: unknown;
		localY?: unknown;
		localZ?: unknown;
	};

	if (value.kind !== "boatChunk" || !value.boatChunk) return null;

	if (!value.boatChunk.visualRoot || !value.boatChunk.center) return null;

	if (
		typeof value.localX !== "number" ||
		typeof value.localY !== "number" ||
		typeof value.localZ !== "number"
	) {
		return null;
	}

	return {
		kind: "boatChunk",
		boatChunk: value.boatChunk as BoatBlockHitContext["boatChunk"],
		localX: value.localX,
		localY: value.localY,
		localZ: value.localZ,
	};
}

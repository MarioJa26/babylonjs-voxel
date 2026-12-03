import { type Mesh, setMeshVisible } from "@babylonjs/lite";

/**
 * Two independent visibility gates:
 *
 *   visible = baseVisible && !culled
 *
 * Both gates are packed into a single numeric `__vis` field on the mesh. The
 * field is created on first use and NEVER deleted — deleting a property would
 * push the object into V8's slow dictionary mode and degrade every later
 * property access the renderer makes on that mesh. Missing `__vis` (a mesh
 * that has not yet been gated) reads as `0` under the bitwise coercion, which
 * is exactly the default state (base visible, not culled).
 *
 * All effective visibility changes pass through setMeshVisible so Babylon
 * Lite can invalidate cached render bundles when necessary.
 */
const BASE_HIDDEN = 1;
const CULLED = 2;
const ALL_GATES = BASE_HIDDEN | CULLED;

interface GatedMesh extends Mesh {
	/** Bitfield: BASE_HIDDEN (1), CULLED (2). Lazily created, never deleted. */
	__vis?: number;
}

function applyMeshVisibility(mesh: GatedMesh): void {
	// Coerces undefined (never gated) to 0, the default "fully visible" state.
	const shouldBeVisible = ((mesh.__vis ?? 0) & ALL_GATES) === 0;

	/*
	 * An undefined visible field has the same effective meaning as true.
	 * Avoid unnecessary writes and Babylon visibility-epoch invalidation.
	 */
	if ((mesh.visible ?? true) === shouldBeVisible) {
		return;
	}

	setMeshVisible(mesh, shouldBeVisible);
}

/**
 * Updates the frustum/BFS culling gate.
 */
export function setMeshCulled(
	mesh: Mesh | null | undefined,
	culled: boolean,
): void {
	if (mesh == null) {
		return;
	}

	const gatedMesh = mesh as GatedMesh;
	const current = gatedMesh.__vis ?? 0;
	const next = culled ? current | CULLED : current & ~CULLED;

	if (next !== current) {
		gatedMesh.__vis = next;
		applyMeshVisibility(gatedMesh);
	}
}

/**
 * Updates the owning subsystem's visibility gate.
 */
export function setMeshBaseVisible(
	mesh: Mesh | null | undefined,
	baseVisible: boolean,
): void {
	if (mesh == null) {
		return;
	}

	const gatedMesh = mesh as GatedMesh;
	const current = gatedMesh.__vis ?? 0;
	const next = baseVisible ? current & ~BASE_HIDDEN : current | BASE_HIDDEN;

	if (next !== current) {
		gatedMesh.__vis = next;
		applyMeshVisibility(gatedMesh);
	}
}

export function isMeshCulled(mesh: Mesh | null | undefined): boolean {
	if (mesh == null) {
		return false;
	}

	return (((mesh as GatedMesh).__vis ?? 0) & CULLED) !== 0;
}

/**
 * Transfers the current culling decision to a replacement mesh.
 *
 * The destination mesh keeps its own base-visibility gate.
 */
export function carryMeshCulled(from: Mesh | null | undefined, to: Mesh): void {
	if (from == null || from === to) {
		return;
	}

	setMeshCulled(to, isMeshCulled(from));
}

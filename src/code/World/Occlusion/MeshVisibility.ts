import { type Mesh, setMeshVisible } from "@/code/Engine";

const BASE_HIDDEN = 1;
const CULLED = 2;
const ALL_GATES = BASE_HIDDEN | CULLED;

interface GatedMesh extends Mesh {
	__vis?: number;
}

function applyMeshVisibility(mesh: GatedMesh): void {
	const shouldBeVisible = ((mesh.__vis ?? 0) & ALL_GATES) === 0;

	if ((mesh.visible ?? true) === shouldBeVisible) {
		return;
	}

	setMeshVisible(mesh, shouldBeVisible);
}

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

export function carryMeshCulled(from: Mesh | null | undefined, to: Mesh): void {
	if (from == null || from === to) {
		return;
	}

	setMeshCulled(to, isMeshCulled(from));
}

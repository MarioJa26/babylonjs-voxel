/**
 * Cheap 2D item marker above belts.
 *
 * One billboard quad per carrying belt block, using the same shared geometry
 * and pooled sprite material as dropped items, and one cached icon texture per
 * item type. No physics, no per-frame work beyond add/remove when a belt's
 * contents change - this is a readability aid, not a full item entity.
 */
import {
	addToScene,
	createMeshFromData,
	type Mesh,
	removeFromScene,
	type ShaderMaterial,
	setMeshVisible,
	setShaderTexture,
	setShaderUniform,
} from "@/code/Engine";
import { Map1 } from "@/code/Maps/Map1";
import {
	acquireSpriteMaterial,
	getBillboardQuadGeometry,
	getIconTexture,
	PLACEHOLDER_ICON_URL,
	releaseSpriteMaterial,
} from "@/code/Player/Inventory/DroppedItem";
import { getRegisteredItemById } from "@/code/Player/Inventory/ItemRegistry";

type BeltItemSource = {
	x: number;
	y: number;
	z: number;
	carried: { itemId: number } | null;
};

type Visual = {
	mesh: Mesh;
	material: ShaderMaterial;
	iconUrl: string;
	itemId: number;
	sceneAdded: boolean;
};

const visuals = new Map<string, Visual>();

function key(x: number, y: number, z: number): string {
	return `${x},${y},${z}`;
}

function iconFor(itemId: number): string {
	return getRegisteredItemById(itemId)?.icon ?? PLACEHOLDER_ICON_URL;
}

function createVisual(
	x: number,
	y: number,
	z: number,
	itemId: number,
	iconUrl: string,
): Visual {
	const geometry = getBillboardQuadGeometry();
	const mesh = createMeshFromData(
		Map1.engine,
		"beltItem",
		geometry.positions,
		geometry.normals,
		geometry.indices,
		geometry.uvs,
	);
	mesh.pickable = false;
	mesh.position.set(x + 0.5, y + 1.25, z + 0.5);
	mesh.scaling.set(0.5, 0.5, 0.5);

	const material = acquireSpriteMaterial(iconUrl);
	mesh.material = material;
	setShaderUniform(material, "uScale", 1);
	setShaderUniform(material, "uOffset", [0, 0]);
	// The shader multiplies the texture by this; leaving it unset renders
	// the sprite black.
	setShaderUniform(material, "tintColor", [1, 1, 1]);
	setMeshVisible(mesh, false);

	const visual: Visual = {
		mesh,
		material,
		iconUrl,
		itemId,
		sceneAdded: false,
	};

	const k = key(x, y, z);
	void getIconTexture(iconUrl).then((texture) => {
		// The belt may have moved on (or been disposed) while the icon loaded.
		if (texture === null || visuals.get(k) !== visual) return;
		setShaderTexture(material, "diffuseTexture", texture);
		// Add only once the texture is bound: a material in the scene without
		// its diffuse texture fails bind-group creation (the error XpOrb's
		// add-inside-the-callback pattern avoids).
		addToScene(Map1.mainScene, mesh);
		setMeshVisible(mesh, true);
		visual.sceneAdded = true;
	});

	return visual;
}

function disposeVisual(visual: Visual): void {
	if (visual.sceneAdded) removeFromScene(Map1.mainScene, visual.mesh);
	releaseSpriteMaterial(visual.iconUrl, visual.material);
}

/** Reconcile the markers with the currently tracked belts. */
export function syncBeltItemVisuals(belts: Iterable<BeltItemSource>): void {
	const seen = new Set<string>();

	for (const belt of belts) {
		const k = key(belt.x, belt.y, belt.z);
		seen.add(k);

		const existing = visuals.get(k);

		if (belt.carried === null) {
			if (existing) {
				disposeVisual(existing);
				visuals.delete(k);
			}
			continue;
		}

		if (existing && existing.itemId === belt.carried.itemId) continue;
		if (existing) {
			disposeVisual(existing);
			visuals.delete(k);
		}

		visuals.set(
			k,
			createVisual(
				belt.x,
				belt.y,
				belt.z,
				belt.carried.itemId,
				iconFor(belt.carried.itemId),
			),
		);
	}

	// Drop markers for belts that left the tracked set.
	for (const [k, visual] of visuals) {
		if (!seen.has(k)) {
			disposeVisual(visual);
			visuals.delete(k);
		}
	}

	// Yaw-only billboarding, like DroppedItem: the quad is one-sided, so it
	// must face the camera. Cheap - a handful of markers, one atan2 each.
	const camera = Map1.mainScene.camera;
	if (camera) {
		const m = camera.worldMatrix;
		for (const visual of visuals.values()) {
			const p = visual.mesh.position;
			visual.mesh.rotation.y = Math.atan2(m[12] - p.x, m[14] - p.z);
		}
	}
}

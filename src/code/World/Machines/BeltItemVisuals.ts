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
	releaseSpriteMaterial,
} from "@/code/Player/Inventory/DroppedItem";
import { getRegisteredItemById } from "@/code/Player/Inventory/ItemRegistry";
import { getAtlasTile } from "@/code/World/Texture/BlockTextures";
import {
	atlasSize,
	atlasTileSize,
} from "@/code/World/Texture/TextureAtlasFactory";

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

const DIFFUSE_ATLAS_URL = "/texture/diffuse_atlas.png";

type SpriteSpec = {
	url: string;
	uScale: number;
	uOffset: [number, number];
};

/**
 * How to draw an item's marker.
 *
 * Plain items use their icon PNG at full UV. Block-backed items have no icon:
 * they sample their tile from the shared diffuse atlas, exactly like dropped
 * block items (the V row is flipped for the offset).
 */
function spriteSpecFor(itemId: number): SpriteSpec {
	const def = getRegisteredItemById(itemId);

	if (def?.icon) {
		return { url: def.icon, uScale: 1, uOffset: [0, 0] };
	}

	const tile = getAtlasTile(def?.blockId ?? itemId) ?? [0, 0];
	const clampedX = Math.max(0, Math.min(atlasSize - 1, tile[0]));
	const clampedY = Math.max(0, Math.min(atlasSize - 1, tile[1]));
	const atlasRow = atlasSize - 1 - clampedY;

	return {
		url: DIFFUSE_ATLAS_URL,
		uScale: atlasTileSize,
		uOffset: [clampedX * atlasTileSize, atlasRow * atlasTileSize],
	};
}

function createVisual(
	x: number,
	y: number,
	z: number,
	itemId: number,
	spec: SpriteSpec,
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

	const material = acquireSpriteMaterial(spec.url);
	mesh.material = material;
	setShaderUniform(material, "uScale", spec.uScale);
	setShaderUniform(material, "uOffset", spec.uOffset);
	// The shader multiplies the texture by this; leaving it unset renders
	// the sprite black.
	setShaderUniform(material, "tintColor", [1, 1, 1]);
	setMeshVisible(mesh, false);

	const visual: Visual = {
		mesh,
		material,
		iconUrl: spec.url,
		itemId,
		sceneAdded: false,
	};

	const k = key(x, y, z);
	void getIconTexture(spec.url).then((texture) => {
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
				spriteSpecFor(belt.carried.itemId),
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

	// Screen-facing (Doom-style) billboarding: the quad faces the camera's
	// view plane, not the camera position, so walking right up to it does not
	// make it swing around. Yaw only, so it stays upright.
	const camera = Map1.mainScene.camera;
	if (camera) {
		const m = camera.worldMatrix;
		// Third column of the camera world matrix = its backward axis (away
		// from the viewer). Negate it so the quad's +Z normal points back at
		// the camera - otherwise it is culled and invisible.
		const rotation = Math.atan2(-m[8], -m[10]);
		for (const visual of visuals.values()) {
			visual.mesh.rotation.y = rotation;
		}
	}
}

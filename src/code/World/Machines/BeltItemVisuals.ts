/**
 * Cheap 2D item marker above belts.
 *
 * One billboard quad per carrying belt block, using the same shared geometry
 * and pooled sprite material as dropped items, and one cached icon texture per
 * item type. No physics; this is a readability aid, not a full item entity.
 *
 * Performance notes (hot path is syncBeltItemVisuals):
 * - Zero steady-state allocations: numeric keys (no template strings), a
 *   generation stamp instead of a per-call Set, no closures when nothing changes.
 * - Quad meshes are not pooled: removing a mesh from its last scene retires
 *   its GPU buffers permanently, so a recycled mesh would be disposed (or
 *   have its buffers destroyed under a live marker). Each marker owns one.
 * - Textures that have already loaded are bound synchronously (no promise,
 *   no microtask, no one-frame delay).
 * - Sprite specs are cached per item id.
 * - Billboard yaw is only rewritten when the camera yaw actually changed.
 * - The stale-marker sweep is skipped when every marker was touched.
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
	/** Read live (the machine record can be replaced), never snapshotted. */
	record: { carried: { itemId: number } | null };
};

type IconTexture = NonNullable<Awaited<ReturnType<typeof getIconTexture>>>;

type SpriteSpec = {
	url: string;
	uScale: number;
	uOffset: [number, number];
};

type Visual = {
	mesh: Mesh;
	material: ShaderMaterial;
	iconUrl: string;
	itemId: number;
	/** False once disposed; guards late texture callbacks. */
	alive: boolean;
	/** Generation of the last sync that saw this marker. */
	stamp: number;
};

const DIFFUSE_ATLAS_URL = "/texture/diffuse_atlas.png";
const MARKER_SCALE = 0.5;
const MARKER_Y_OFFSET = 1.25;
/** Radians. Below this the yaw rewrite is visually imperceptible. */
const ROTATION_EPSILON = 1e-3;

/** x/z column key -> (y -> marker). Exact for any y; no packed-range limit. */
const columns = new Map<number, Map<number, Visual>>();
let visualCount = 0;
const spriteSpecCache = new Map<number, SpriteSpec>();
/** Loaded icon textures, so repeat markers bind with no async hop. */
const readyTextures = new Map<string, IconTexture>();

let generation = 0;
let lastRotation = Number.NaN;

/**
 * Pack x/z into one safe-integer key (26 bits each, +-33M blocks). y is not
 * packed; it indexes the inner map, so it is unbounded.
 */
function columnKey(x: number, z: number): number {
	return (x + 33554432) * 67108864 + (z + 33554432);
}

/**
 * How to draw an item's marker.
 *
 * Plain items use their icon PNG at full UV. Block-backed items have no icon:
 * they sample their tile from the shared diffuse atlas, exactly like dropped
 * block items (the V row is flipped for the offset).
 */
function spriteSpecFor(itemId: number): SpriteSpec {
	const cached = spriteSpecCache.get(itemId);
	if (cached) return cached;

	const def = getRegisteredItemById(itemId);
	let spec: SpriteSpec;

	if (def?.icon) {
		spec = { url: def.icon, uScale: 1, uOffset: [0, 0] };
	} else {
		const tile = getAtlasTile(def?.blockId ?? itemId) ?? [0, 0];
		const clampedX = Math.max(0, Math.min(atlasSize - 1, tile[0]));
		const clampedY = Math.max(0, Math.min(atlasSize - 1, tile[1]));
		const atlasRow = atlasSize - 1 - clampedY;

		spec = {
			url: DIFFUSE_ATLAS_URL,
			uScale: atlasTileSize,
			uOffset: [clampedX * atlasTileSize, atlasRow * atlasTileSize],
		};
	}

	spriteSpecCache.set(itemId, spec);
	return spec;
}

function createMarkerMesh(): Mesh {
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
	mesh.scaling.set(MARKER_SCALE, MARKER_SCALE, MARKER_SCALE);
	setMeshVisible(mesh, false);
	return mesh;
}

/**
 * Bind the texture and put the mesh in the scene. Only called once the
 * texture is available: a material in the scene without its diffuse texture
 * fails bind-group creation (the error XpOrb's add-inside-the-callback
 * pattern avoids).
 */
function attach(visual: Visual, texture: IconTexture): void {
	setShaderTexture(visual.material, "diffuseTexture", texture);
	addToScene(Map1.mainScene, visual.mesh);
	setMeshVisible(visual.mesh, true);
}

function createVisual(
	x: number,
	y: number,
	z: number,
	itemId: number,
	spec: SpriteSpec,
): Visual {
	const mesh = createMarkerMesh();
	mesh.position.set(x + 0.5, y + MARKER_Y_OFFSET, z + 0.5);
	if (!Number.isNaN(lastRotation)) mesh.rotation.y = lastRotation;

	const material = acquireSpriteMaterial(spec.url);
	mesh.material = material;
	setShaderUniform(material, "uScale", spec.uScale);
	setShaderUniform(material, "uOffset", spec.uOffset);
	// The shader multiplies the texture by this; leaving it unset renders
	// the sprite black.
	setShaderUniform(material, "tintColor", [1, 1, 1]);

	const visual: Visual = {
		mesh,
		material,
		iconUrl: spec.url,
		itemId,
		alive: true,
		stamp: generation,
	};

	const ready = readyTextures.get(spec.url);
	if (ready) {
		attach(visual, ready);
	} else {
		void getIconTexture(spec.url).then((texture) => {
			if (texture === null) return;
			readyTextures.set(spec.url, texture);
			// The belt may have moved on (and the marker been disposed) while
			// the icon loaded.
			if (!visual.alive) return;
			attach(visual, texture);
		});
	}

	return visual;
}

function disposeVisual(visual: Visual): void {
	visual.alive = false;
	// Also covers markers whose texture never loaded: the mesh was created with
	// GPU buffers but never added, and removal retires them.
	removeFromScene(Map1.mainScene, visual.mesh);
	setMeshVisible(visual.mesh, false);
	releaseSpriteMaterial(visual.iconUrl, visual.material);
}

/** Reconcile the markers with the currently tracked belts. */
export function syncBeltItemVisuals(belts: Iterable<BeltItemSource>): void {
	// Screen-facing (Doom-style) billboarding: the quad faces the camera's
	// view plane, not the camera position, so walking right up to it does not
	// make it swing around. Yaw only, so it stays upright.
	let rotationDirty = false;
	const camera = Map1.mainScene.camera;
	if (camera) {
		const m = camera.worldMatrix;
		// Third column of the camera world matrix = its backward axis (away
		// from the viewer). Negate it so the quad's +Z normal points back at
		// the camera - otherwise it is culled and invisible.
		const rotation = Math.atan2(-m[8], -m[10]);
		// Negated "<" so the first call (lastRotation = NaN) counts as dirty.
		if (!(Math.abs(rotation - lastRotation) < ROTATION_EPSILON)) {
			lastRotation = rotation;
			rotationDirty = true;
		}
	}

	const stamp = ++generation;
	let touched = 0;

	for (const belt of belts) {
		const ck = columnKey(belt.x, belt.z);
		let column = columns.get(ck);
		const existing = column?.get(belt.y);
		const carried = belt.record.carried;

		if (carried === null) {
			if (existing && column) {
				disposeVisual(existing);
				column.delete(belt.y);
				visualCount--;
				if (column.size === 0) columns.delete(ck);
			}
			continue;
		}

		if (existing) {
			if (existing.itemId === carried.itemId) {
				existing.stamp = stamp;
				touched++;
				continue;
			}
			// Replaced in place below: the marker count is unchanged.
			disposeVisual(existing);
		} else {
			visualCount++;
		}

		const visual = createVisual(
			belt.x,
			belt.y,
			belt.z,
			carried.itemId,
			spriteSpecFor(carried.itemId),
		);
		visual.stamp = stamp;
		if (!column) {
			column = new Map();
			columns.set(ck, column);
		}
		column.set(belt.y, visual);
		touched++;
	}

	// Drop markers for belts that left the tracked set. Every surviving marker
	// was stamped above, so when the counts match there is nothing to sweep.
	if (touched !== visualCount) {
		for (const [ck, column] of columns) {
			for (const [y, visual] of column) {
				if (visual.stamp !== stamp) {
					disposeVisual(visual);
					column.delete(y);
					visualCount--;
				}
			}
			if (column.size === 0) columns.delete(ck);
		}
	}

	if (rotationDirty) {
		for (const column of columns.values()) {
			for (const visual of column.values()) {
				visual.mesh.rotation.y = lastRotation;
			}
		}
	}
}

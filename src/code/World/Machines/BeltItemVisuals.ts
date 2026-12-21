/**
 * Cheap 2D item marker above belts.
 *
 * One billboard quad per carried item, using the same shared geometry and
 * pooled sprite material as dropped items, and one cached icon texture per
 * item type. No physics; this is a readability aid, not a full item entity.
 *
 * Markers key on the carried stack object, not the belt block: the simulation
 * moves that object along the line, so a marker follows its item across
 * hand-offs instead of resetting to the back of the next belt.
 *
 * Performance notes (hot path is syncBeltItemVisuals):
 * - Zero steady-state allocations: object-identity keys (no template strings),
 *   a generation stamp instead of a per-call Set, no closures when nothing
 *   changes.
 * - Quad meshes are not pooled: removing a mesh from its last scene retires
 *   its GPU buffers permanently, so a recycled mesh would be disposed (or
 *   have its buffers destroyed under a live marker). Each marker owns one.
 * - Textures that have already loaded are bound synchronously (no promise,
 *   no microtask, no one-frame delay).
 * - Sprite specs are cached per item id.
 * - Billboard yaw is only rewritten when the camera yaw actually changed.
 * - The stale-marker sweep is skipped when every marker was touched.
 * - Per-frame work walks a dense array (swap-remove), not a Map iterator, and
 *   writes a marker's position only when its belt progress actually changed
 *   (the sim runs at 20 Hz, frames at 60+, and jammed items never move).
 * - Facing and belt centre are cached per marker at reconcile time instead of
 *   being re-derived per frame.
 * - Block-light lookups are staggered: each marker re-samples every 8th
 *   reconcile (light changes slowly), not on every one.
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
	setShaderVector3,
} from "@/code/Engine";
import { Map1 } from "@/code/Maps/Map1";
import {
	acquireSpriteMaterial,
	getBillboardQuadGeometry,
	getIconTexture,
	releaseSpriteMaterial,
} from "@/code/Player/Inventory/DroppedItem";
import { getRegisteredItemById } from "@/code/Player/Inventory/ItemRegistry";
import { getLightByWorldCoords } from "@/code/World/Chunk/ChunkLoadingSystem";
import { packedLightToTint } from "@/code/World/Chunk/LightTint";
import { getAtlasTile } from "@/code/World/Texture/BlockTextures";
import {
	atlasSize,
	atlasTileSize,
} from "@/code/World/Texture/TextureAtlasFactory";
import type { MachineHost } from "./MachineHost";
import { beltFacingForBlock, splitterFacingForBlock } from "./MachineManager";
import { facingDelta } from "./MachineTypes";

type BeltItemSource = {
	x: number;
	y: number;
	z: number;
	blockId: number;
	/** Movable base owning the belt (null = the world). */
	host: MachineHost | null;
	lx: number;
	ly: number;
	lz: number;
	/** Read live (the machine record can be replaced), never snapshotted. */
	record: {
		carried: { itemId: number } | null;
		carriedProgress: number;
	};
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
	/** Carried stack object this marker represents (its identity key). */
	stack: object;
	/** Live belt backing this marker: its record drives the glide. */
	belt: BeltItemSource;
	/** Quantized tint currently bound to the material. */
	tint: [number, number, number];
	/** False once disposed; guards late texture callbacks. */
	alive: boolean;
	/** Generation of the last sync that saw this marker. */
	stamp: number;
	/** Slot in `list` (kept dense by swap-remove). */
	index: number;
	/** Belt centre and facing step, refreshed each reconcile. */
	baseX: number;
	baseZ: number;
	dx: number;
	dz: number;
	/** Host of the belt (null = world); local block coords follow the boat. */
	host: MachineHost | null;
	lx: number;
	ly: number;
	lz: number;
	/** Progress last written to the mesh (-1 = force a write). */
	lastProgress: number;
};

const DIFFUSE_ATLAS_URL = "/texture/diffuse_atlas.png";
const MARKER_SCALE = 0.5;
const MARKER_Y_OFFSET = 1.25;
/**
 * Fraction of a block an item travels across its belt (back edge → front
 * edge). Kept just under 1 so the sprite never straddles the block boundary.
 */
const GLIDE_SPAN = 0.9;
/** Radians. Below this the yaw rewrite is visually imperceptible. */
const ROTATION_EPSILON = 1e-3;

/**
 * Marker per carried stack object. Keying by identity (not by belt block)
 * means a marker follows its item across hand-offs: on a packed line every
 * belt replaces its item in the same tick, and a position key would reset
 * each marker from the front edge to the back edge.
 */
const items = new Map<object, Visual>();
/** Same markers as `items`, densely packed for the per-frame loop. */
const list: Visual[] = [];
const spriteSpecCache = new Map<number, SpriteSpec>();
/** Loaded icon textures, so repeat markers bind with no async hop. */
const readyTextures = new Map<string, IconTexture>();

let generation = 0;
let lastRotation = Number.NaN;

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

/**
 * Put a marker where its belt's hop progress says it is: progress 0 is the
 * belt's back edge, 1 its front edge.
 *
 * Mapping the full block (not center → next center) keeps the item ON its
 * belt: a jammed belt accumulates progress past 1, and the next block may not
 * even be a belt (line end into a machine), so gliding into it would float the
 * item past the belt end. The span is slightly under a block so the sprite
 * never straddles the boundary; at a hand-off the next belt starts at its own
 * back edge, a few centimetres away, so the step is barely visible.
 */
function setMarkerPosition(visual: Visual): void {
	const record = visual.belt.record;
	// Between syncs an item can hand off: this belt is then already empty
	// and its progress reset, so reading it would snap the marker back to
	// the belt's start for a few frames. Freeze until the next sync moves
	// the marker to the belt that now carries the stack.
	if (record.carried !== visual.stack) return;
	let progress = record.carriedProgress;
	progress = progress < 0 ? 0 : progress > 1 ? 1 : progress;
	const offset = (progress - 0.5) * GLIDE_SPAN;
	const host = visual.host;

	if (host === null) {
		// Jammed items and frames between 20 Hz sim steps: nothing moved.
		if (progress === visual.lastProgress) return;
		visual.lastProgress = progress;
		const position = visual.mesh.position;
		position.x = visual.baseX + visual.dx * offset;
		position.z = visual.baseZ + visual.dz * offset;
		return;
	}

	// A host moves: its local position must be re-projected every frame,
	// whatever the belt progress did.
	visual.lastProgress = progress;
	host.localToWorldCenterToRef(
		visual.lx + visual.dx * offset,
		visual.ly + MARKER_Y_OFFSET - 0.5,
		visual.lz + visual.dz * offset,
		markerWorld,
	);
	const position = visual.mesh.position;
	position.x = markerWorld.x;
	position.y = markerWorld.y;
	position.z = markerWorld.z;
}

/** Cache the belt-derived constants and force the next position write. */
function bindBelt(visual: Visual, belt: BeltItemSource): void {
	visual.belt = belt;
	const [dx, dz] = facingDelta(
		beltFacingForBlock(belt.blockId) ??
			splitterFacingForBlock(belt.blockId) ??
			0,
	);
	visual.dx = dx;
	visual.dz = dz;
	visual.baseX = belt.x + 0.5;
	visual.baseZ = belt.z + 0.5;
	visual.host = belt.host;
	visual.lx = belt.lx;
	visual.ly = belt.ly;
	visual.lz = belt.lz;
	visual.lastProgress = -1;
}

/** Slide every existing marker along its belt. Runs per frame, allocates nothing. */
export function updateBeltItemPositions(): void {
	for (let i = 0; i < list.length; i++) setMarkerPosition(list[i]);
}

/** Reused tint buffer so the per-marker light sync allocates nothing. */
const scratchTint: [number, number, number] = [0, 0, 0];
/** Reused host-local -> world scratch (never retained). */
const markerWorld = { x: 0, y: 0, z: 0 };
/** Tint steps: float noise beyond this is invisible but would write uniforms. */
const TINT_QUANTIZE = 16;
/** Re-sample a marker's light every 8th reconcile (0.8 s at 10 Hz). */
const LIGHT_STAGGER_MASK = 7;

/**
 * Keep a marker's tint in step with the block light under it and the rain
 * wetness, so markers darken with the terrain while it rains instead of
 * holding full brightness.
 *
 * One world lookup per marker per reconcile (10 Hz), pure math after it, and
 * the material uniform is only written when the quantized colour changed.
 * That is the basic caching that keeps a large factory from churning uniform
 * writes; light transitions are smooth (rain ramps over ~14 s), so neither
 * the quantization nor the 8-reconcile sampling stagger is visible.
 */
function syncMarkerLight(visual: Visual, wetness: number): void {
	let lightX = visual.belt.x;
	let lightY = visual.belt.y + 1;
	let lightZ = visual.belt.z;
	if (visual.host !== null) {
		// The belt block is solid and stores no light: sample the air block
		// the marker hovers in, projected into the world for a boat.
		visual.host.localToWorldCenterToRef(
			visual.lx,
			visual.ly + 1,
			visual.lz,
			markerWorld,
		);
		lightX = Math.floor(markerWorld.x);
		lightY = Math.floor(markerWorld.y);
		lightZ = Math.floor(markerWorld.z);
	}
	packedLightToTint(
		getLightByWorldCoords(lightX, lightY, lightZ),
		scratchTint,
		wetness,
	);
	for (let i = 0; i < 3; i++) {
		scratchTint[i] = Math.round(scratchTint[i] * TINT_QUANTIZE) / TINT_QUANTIZE;
	}
	if (
		scratchTint[0] === visual.tint[0] &&
		scratchTint[1] === visual.tint[1] &&
		scratchTint[2] === visual.tint[2]
	) {
		return;
	}
	visual.tint[0] = scratchTint[0];
	visual.tint[1] = scratchTint[1];
	visual.tint[2] = scratchTint[2];
	setShaderVector3(visual.material, "tintColor", visual.tint);
}

function createVisual(
	belt: BeltItemSource,
	stack: { itemId: number },
	spec: SpriteSpec,
	wetness: number,
): Visual {
	const mesh = createMarkerMesh();
	mesh.position.y = belt.y + MARKER_Y_OFFSET;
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
		itemId: stack.itemId,
		stack,
		belt,
		tint: [0, 0, 0],
		alive: true,
		stamp: generation,
		index: list.length,
		baseX: 0,
		baseZ: 0,
		dx: 0,
		dz: 0,
		host: null,
		lx: 0,
		ly: 0,
		lz: 0,
		lastProgress: -1,
	};
	bindBelt(visual, belt);
	setMarkerPosition(visual);
	syncMarkerLight(visual, wetness);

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

	list.push(visual);
	return visual;
}

/** Dispose a marker and swap-remove it from the dense list. */
function disposeVisual(visual: Visual): void {
	const last = list.pop() as Visual;
	if (last !== visual) {
		list[visual.index] = last;
		last.index = visual.index;
	}
	visual.alive = false;
	// Also covers markers whose texture never loaded: the mesh was created with
	// GPU buffers but never added, and removal retires them.
	removeFromScene(Map1.mainScene, visual.mesh);
	setMeshVisible(visual.mesh, false);
	releaseSpriteMaterial(visual.iconUrl, visual.material);
}

/** Reconcile the markers with the currently tracked belts. */
export function syncBeltItemVisuals(
	belts: ReadonlyArray<BeltItemSource>,
): void {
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
	// Wetness is global to the pass: read it once here instead of per sampled
	// marker in syncMarkerLight.
	const wetness = Map1.environment?.effectiveWetness ?? 0;
	let touched = 0;

	for (let b = 0; b < belts.length; b++) {
		const belt = belts[b];
		const carried = belt.record.carried;
		if (carried === null) continue;

		let visual = items.get(carried);
		if (visual !== undefined && visual.itemId !== carried.itemId) {
			// Defensive: a stack object should never change its item id, but
			// a stale binding must not show the wrong icon.
			disposeVisual(visual);
			items.delete(carried);
			visual = undefined;
		}

		if (visual === undefined) {
			visual = createVisual(
				belt,
				carried,
				spriteSpecFor(carried.itemId),
				wetness,
			);
			items.set(carried, visual);
		} else {
			// The tracked machine can be replaced in place, and an item that
			// handed off now rides a different belt: re-bind so the glide
			// reads the live record and the right geometry.
			bindBelt(visual, belt);
			if (((visual.index + stamp) & LIGHT_STAGGER_MASK) === 0) {
				syncMarkerLight(visual, wetness);
			}
		}
		visual.stamp = stamp;
		touched++;
	}

	// Drop markers whose item left the tracked set. Every surviving marker
	// was stamped above, so when the counts match there is nothing to sweep.
	// Walk backwards: disposal swap-removes from the end of the list.
	if (touched !== list.length) {
		for (let i = list.length - 1; i >= 0; i--) {
			const visual = list[i];
			if (visual.stamp === stamp) continue;
			items.delete(visual.stack);
			disposeVisual(visual);
		}
	}

	if (rotationDirty) {
		for (let i = 0; i < list.length; i++) {
			list[i].mesh.rotation.y = lastRotation;
		}
	}
}

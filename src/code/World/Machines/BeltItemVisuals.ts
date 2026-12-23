/**
 * Cheap 2D item marker above belts.
 *
 * One billboard quad per carried item, using the same shared geometry and
 * pooled sprite material as dropped items, and one cached icon texture per
 * item type. No physics; this is a readability aid, not a full item entity.
 *
 * Markers key on the carried stack object, not the belt block: the simulation
 * moves that object along the line, so a marker follows its item across
 * hand-offs instead of resetting to the back of the next belt. Stacks are
 * handed over between owners, never copied (see `ItemStack`), and a marker
 * is handed over with its stack through loaders: hidden while in transit,
 * the same mesh rebinds at the next belt. No pooling - a marker is created
 * at belt entry and disposed when its stack is consumed or leaves radius.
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
 *   writes a marker's position only when its rendered progress changed:
 *   progress extrapolates the 20 Hz sim by the elapsed tick phase, so moving
 *   items glide smoothly while jammed items (clamped at progress 1) skip.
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
import {
	BELT_HOP_TICKS,
	beltFacingForBlock,
	splitterFacingForBlock,
} from "./MachineManager";
import { facingDelta, MACHINE_TICKS_PER_SECOND } from "./MachineTypes";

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

/**
 * A non-belt owner a stack can be handed over to between belts (a loader).
 * Its carried stack keeps the marker alive - hidden - across the transit
 * instead of disposing and recreating it. Lookup-only: a stack that was
 * never on a belt gets no hidden marker.
 */
type HiddenCarrierSource = {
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
	/**
	 * Handed over to a loader: the stack left the belts but its marker is
	 * kept (mesh + material untouched, no pooling) until the stack next
	 * appears on a belt - then the same visual rebinds - or is consumed,
	 * when the sweep disposes it. While hidden the mesh stays invisible
	 * and position writes are skipped.
	 */
	hidden: boolean;
	/** Texture bound and mesh added to the scene (see `attach`). */
	attached: boolean;
	/** Hop progress gained per sim tick for the bound belt (cached at bind). */
	progressPerTick: number;
	/**
	 * Fallback when a hand-off's target belt cannot be resolved (item went
	 * into a machine, out of radius, or was consumed): keep gliding along
	 * the old belt's direction at the same speed (`coastProgress` runs
	 * past 1) for up to `COAST_MAX_SEC`, then freeze until the sync
	 * disposes the marker. Never moves backward.
	 */
	coasting: boolean;
	coastProgress: number;
	coastAge: number;
	/** A position was written at least once (dev backward-motion detector). */
	wroteOnce: boolean;
};

const DIFFUSE_ATLAS_URL = "/texture/diffuse_atlas.png";
const MARKER_SCALE = 0.5;
const MARKER_Y_OFFSET = 1.25;
/**
 * Fraction of a block an item travels across its belt (back edge → front
 * edge). Exactly 1.0: the glide maps belt-centre to belt-centre, so the
 * front edge of one belt and the back edge of the next are the same point
 * and straight crossings are position- and velocity-continuous. A jammed
 * item rests on the front boundary plane instead of just inside the belt.
 */
const GLIDE_SPAN = 1.0;
/**
 * How long a marker may coast past a hand-off before freezing (seconds).
 * The reconcile runs every 0.1 s, so this covers a hop-to-rebind gap with
 * margin; past it the item was consumed or removed, not merely hopped.
 */
const COAST_MAX_SEC = 0.12;
/** Per-frame dt clamp for coasting: matches the runtime's 4-step catch-up cap (4 × 50 ms). */
const COAST_DT_MAX_SEC = 0.2;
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
/**
 * Exact hop destinations since the last reconcile, filled by the belt
 * simulation via `noteBeltHop` and consumed by the per-frame rebind. Cleared
 * each reconcile: by then every marker has rebound from the presented belts,
 * so an entry older than one sync is never needed.
 */
const hopTargets = new Map<object, BeltItemSource>();
const spriteSpecCache = new Map<number, SpriteSpec>();
/** Loaded icon textures, so repeat markers bind with no async hop. */
const readyTextures = new Map<string, IconTexture>();

let generation = 0;
let lastRotation = Number.NaN;
/**
 * Fraction of a sim tick elapsed at the last `updateBeltItemPositions`
 * call (0..1), set by the runtime from its tick accumulator. Rendered
 * progress extrapolates by `glidePhase * progressPerTick` so the glide is
 * smooth between 20 Hz sim steps instead of stepping with them.
 */
let glidePhase = 0;
/** Clamped frame dt from the last `updateBeltItemPositions` call, for coasting. */
let glideDtSec = 0;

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
	visual.attached = true;
	// The icon may load while the marker is handed over to a loader:
	// stay invisible until a belt presents it again.
	if (!visual.hidden) setMeshVisible(visual.mesh, true);
}

/**
 * Put a marker where its belt's hop progress says it is: progress 0 is the
 * belt's back edge, 1 its front edge.
 *
 * The glide maps belt-centre to belt-centre (span exactly 1), so a jammed
 * belt accumulates progress past 1 and the rendered item rests on the
 * front boundary plane; past the belt end it is consumed or handed on.
 *
 * Rendered progress extrapolates the 20 Hz sim progress by the elapsed
 * tick phase (`glidePhase`), so the glide moves every frame instead of
 * stepping at 20 Hz. When the bound belt hands the item on, the marker
 * rebinds the same frame to the belt that now carries it (see
 * `rebindToCarrier`), so crossings are exact and never move backward.
 */
function setMarkerPosition(visual: Visual): void {
	// Handed over to a loader: no belt drives the glide until it reappears.
	if (visual.hidden) return;

	// Previous write state, for the dev-only backward-motion detector.
	// Captured before any rebind so a backward jump ON the rebind frame
	// (the one that matters) is measured too.
	const prevX = visual.mesh.position.x;
	const prevZ = visual.mesh.position.z;
	const prevDx = visual.dx;
	const prevDz = visual.dz;
	const prevBelt = visual.belt;

	// The item hopped (or was consumed/extracted) since this marker last
	// bound: follow the simulation's exact hop target right away instead of
	// waiting for the 10 Hz reconcile. No geometry guessing, no backward
	// correction.
	let rebound = false;
	if (visual.belt.record.carried !== visual.stack) {
		const target = hopTargets.get(visual.stack);
		if (target !== undefined) {
			hopTargets.delete(visual.stack);
			bindBelt(visual, target);
			rebound = true;
		}
	}

	const record = visual.belt.record;
	const host = visual.host;

	let progress: number;
	let coasted = false;
	if (record.carried !== visual.stack) {
		// No belt carries it (into a machine, out of radius, consumed):
		// coast along the old belt's direction at belt speed instead of
		// freezing. Capped - past the cap the item is gone, so freeze in
		// place until the sync disposes the marker.
		if (!visual.coasting) {
			visual.coasting = true;
			visual.coastAge = 0;
			visual.coastProgress = visual.lastProgress >= 0 ? visual.lastProgress : 1;
		}
		visual.coastAge += glideDtSec;
		if (visual.coastAge > COAST_MAX_SEC) return;
		visual.coastProgress +=
			glideDtSec * MACHINE_TICKS_PER_SECOND * visual.progressPerTick;
		progress = visual.coastProgress;
		coasted = true;
	} else {
		visual.coasting = false;
		progress = record.carriedProgress + glidePhase * visual.progressPerTick;
		progress = progress < 0 ? 0 : progress > 1 ? 1 : progress;
	}

	// World markers skip the write when nothing moved (jammed items sit at
	// clamped progress 1); host markers must re-project every frame
	// whatever the progress did, and coasting moves regardless.
	if (host === null && !coasted && progress === visual.lastProgress) {
		return;
	}
	visual.lastProgress = progress;
	const offset = (progress - 0.5) * GLIDE_SPAN;

	let targetX: number;
	let targetY: number;
	let targetZ: number;
	if (host === null) {
		targetX = visual.baseX + visual.dx * offset;
		targetY = visual.mesh.position.y;
		targetZ = visual.baseZ + visual.dz * offset;
	} else {
		host.localToWorldCenterToRef(
			visual.lx + visual.dx * offset,
			visual.ly + MARKER_Y_OFFSET - 0.5,
			visual.lz + visual.dz * offset,
			markerWorld,
		);
		targetX = markerWorld.x;
		targetY = markerWorld.y;
		targetZ = markerWorld.z;
	}

	if (
		import.meta.env?.DEV &&
		visual.wroteOnce &&
		// Host belts move with the boat: world-space motion says nothing
		// about the local glide, so only world belts are judged here.
		host === null &&
		prevDx === visual.dx &&
		prevDz === visual.dz &&
		(targetX - prevX) * prevDx + (targetZ - prevZ) * prevDz < -0.001
	) {
		// A straight glide must never move backward along its own direction.
		// Log the full state so a report pins the path (hop rebind vs coast
		// vs sync rebind) instead of being guessed at.
		console.warn("[beltMarker] backward write", {
			belt: [visual.belt.x, visual.belt.y, visual.belt.z],
			previousBelt: [prevBelt.x, prevBelt.y, prevBelt.z],
			blockId: visual.belt.blockId,
			dir: [prevDx, prevDz],
			from: [prevX, prevZ],
			to: [targetX, targetZ],
			amount: (targetX - prevX) * prevDx + (targetZ - prevZ) * prevDz,
			progress: visual.lastProgress,
			coasting: visual.coasting,
			carried: visual.belt.record.carried === visual.stack,
			rebound,
		});
	}

	visual.wroteOnce = true;
	const position = visual.mesh.position;
	position.x = targetX;
	position.y = targetY;
	position.z = targetZ;
}

/** Cache the belt-derived constants and force the next position write. */
function bindBelt(visual: Visual, belt: BeltItemSource): void {
	visual.belt = belt;
	const facing =
		beltFacingForBlock(belt.blockId) ??
		splitterFacingForBlock(belt.blockId) ??
		0;
	const [dx, dz] = facingDelta(facing);
	visual.dx = dx;
	visual.dz = dz;
	visual.baseX = belt.x + 0.5;
	visual.baseZ = belt.z + 0.5;
	visual.host = belt.host;
	visual.lx = belt.lx;
	visual.ly = belt.ly;
	visual.lz = belt.lz;
	visual.progressPerTick =
		1 / (BELT_HOP_TICKS[belt.blockId as keyof typeof BELT_HOP_TICKS] ?? 10);
	visual.lastProgress = -1;
	visual.coasting = false;
	visual.coastAge = 0;
}

/**
 * Record a belt-to-belt hop reported by the simulation. The per-frame rebind
 * consumes it so a marker follows its stack to the exact new belt on the
 * next frame, in every direction and through splitters, instead of waiting
 * for the 10 Hz reconcile. Entries are one-shot and cleared by the reconcile.
 */
export function noteBeltHop(stack: object, target: BeltItemSource): void {
	hopTargets.set(stack, target);
}

/**
 * Face every marker at the camera (yaw only). One `atan2` per call; the
 * list rewrite only happens when the yaw actually changed. Runs per frame
 * from `updateBeltItemPositions` so rotation glides instead of stepping
 * at the 10 Hz reconcile cadence.
 */
function updateBillboardRotation(): void {
	const camera = Map1.mainScene.camera;
	if (!camera) return;
	const m = camera.worldMatrix;
	// Third column of the camera world matrix = its backward axis (away
	// from the viewer). Negate it so the quad's +Z normal points back at
	// the camera - otherwise it is culled and invisible.
	const rotation = Math.atan2(-m[8], -m[10]);
	// Negated "<" so the first call (lastRotation = NaN) counts as dirty.
	if (Math.abs(rotation - lastRotation) < ROTATION_EPSILON) return;
	lastRotation = rotation;
	for (let i = 0; i < list.length; i++) {
		list[i].mesh.rotation.y = rotation;
	}
}

/**
 * Slide every existing marker along its belt and face the camera. Runs
 * per frame, allocates nothing. `phase` is the fraction of a sim tick
 * elapsed (see `glidePhase`); `dtSec` drives hand-off coasting.
 */
export function updateBeltItemPositions(phase = 0, dtSec = 0): void {
	glidePhase = phase;
	glideDtSec = Math.min(dtSec, COAST_DT_MAX_SEC);
	updateBillboardRotation();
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
		hidden: false,
		attached: false,
		progressPerTick: 0.1,
		coasting: false,
		coastProgress: 1,
		coastAge: 0,
		wroteOnce: false,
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

/**
 * Reconcile the markers with the currently tracked belts. Stacks handed
 * over to a loader between belts are handed over with their marker:
 * `hiddenCarriers` stamp-touch and hide them so the same mesh/material
 * rebinds when the stack next reaches a belt.
 */
export function syncBeltItemVisuals(
	belts: ReadonlyArray<BeltItemSource>,
	hiddenCarriers: ReadonlyArray<HiddenCarrierSource>,
): void {
	// Screen-facing (Doom-style) billboarding, refreshed here too so newly
	// created markers seed from a current yaw; the per-frame glide loop
	// keeps it smooth between reconciles.
	updateBillboardRotation();

	const stamp = ++generation;
	// Wetness is global to the pass: read it once here instead of per sampled
	// marker in syncMarkerLight.
	const wetness = Map1.environment?.effectiveWetness ?? 0;
	let touched = 0;

	// Hop entries are one-shot rebind hints consumed between reconciles;
	// everything presented this pass rebinds below, so none are needed now.
	hopTargets.clear();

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
			if (visual.hidden) {
				// Handed back from a loader: show the same mesh again (if
				// its texture has attached yet) and refresh the tint the
				// stagger would otherwise leave stale for up to 0.8 s.
				visual.hidden = false;
				if (visual.attached) setMeshVisible(visual.mesh, true);
				syncMarkerLight(visual, wetness);
			} else if (((visual.index + stamp) & LIGHT_STAGGER_MASK) === 0) {
				syncMarkerLight(visual, wetness);
			}
		}
		visual.stamp = stamp;
		touched++;
	}

	// Hand-over transit: a stack currently inside a loader keeps its marker
	// (hidden) instead of being disposed below and recreated at the next
	// belt. Lookup-only - never create a marker for a hidden carrier.
	for (let h = 0; h < hiddenCarriers.length; h++) {
		const carried = hiddenCarriers[h].record.carried;
		if (carried === null) continue;
		const visual = items.get(carried);
		if (visual === undefined) continue;
		// Defensive mirror of the belt pass: a stale binding must not show
		// the wrong icon when the stack resurfaces.
		if (visual.itemId !== carried.itemId) {
			disposeVisual(visual);
			items.delete(carried);
			continue;
		}
		// Belt still presents this stack (impossible under single-owner
		// transfers): the belt pass already counted and showed it.
		if (visual.belt.record.carried === carried) continue;
		visual.stamp = stamp;
		touched++;
		if (!visual.hidden) {
			visual.hidden = true;
			setMeshVisible(visual.mesh, false);
		}
	}

	// Drop markers whose item left the tracked set. Every surviving marker
	// was stamped above, so when the counts match there is nothing to sweep.
	// Walk backwards: disposal swap-removes from the end of the list.
	if (touched !== list.length) {
		for (let i = list.length - 1; i >= 0; i--) {
			const visual = list[i];
			if (visual.stamp === stamp) continue;
			if (import.meta.env?.DEV && visual.coasting && !visual.hidden) {
				// A marker disappeared mid-hand-over: the next marker for this
				// stack is recreated at the belt's true position, which can
				// read as a backward pop. Log the state that preceded it.
				console.warn("[beltMarker] swept while coasting", {
					belt: [visual.belt.x, visual.belt.y, visual.belt.z],
					blockId: visual.belt.blockId,
					pos: [visual.mesh.position.x, visual.mesh.position.z],
					progress: visual.lastProgress,
					coastProgress: visual.coastProgress,
					coastAge: visual.coastAge,
					host: visual.host !== null,
				});
			}
			items.delete(visual.stack);
			disposeVisual(visual);
		}
	}
}

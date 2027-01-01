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
	host: MachineHost | null;
	lx: number;
	ly: number;
	lz: number;
	record: {
		carried: { itemId: number } | null;
		carriedProgress: number;
	};
};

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
	stack: object;
	belt: BeltItemSource;
	tint: [number, number, number];
	alive: boolean;
	stamp: number;
	index: number;
	baseX: number;
	baseZ: number;
	dx: number;
	dz: number;
	entryOx: number;
	entryOz: number;
	entryValid: boolean;
	host: MachineHost | null;
	lx: number;
	ly: number;
	lz: number;
	lastProgress: number;
	hidden: boolean;
	attached: boolean;
	progressPerTick: number;
	coasting: boolean;
	coastProgress: number;
	coastAge: number;
	wroteOnce: boolean;
};

const DIFFUSE_ATLAS_URL = "/texture/diffuse_atlas.png";
const MARKER_SCALE = 0.5;
const MARKER_Y_OFFSET = 1.25;
const EDGE_OFFSET = 0.5;
const COAST_MAX_SEC = 0.12;
const COAST_DT_MAX_SEC = 0.2;
const ROTATION_EPSILON = 1e-3;

const items = new Map<object, Visual>();
const list: Visual[] = [];
const hopTargets = new Map<object, BeltItemSource>();

type HopEntry = {
	belt: BeltItemSource;
	entryOx: number;
	entryOz: number;
};

const hopEntries = new Map<object, HopEntry>();

function sameBeltPos(a: BeltItemSource, b: BeltItemSource): boolean {
	if (a.host !== b.host) return false;
	if (b.host !== null) return a.lx === b.lx && a.ly === b.ly && a.lz === b.lz;
	return a.x === b.x && a.y === b.y && a.z === b.z;
}
const spriteSpecCache = new Map<number, SpriteSpec>();
const readyTextures = new Map<string, IconTexture>();

let generation = 0;
let lastRotation = Number.NaN;
let glidePhase = 0;
let glideDtSec = 0;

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

function attach(visual: Visual, texture: IconTexture): void {
	setShaderTexture(visual.material, "diffuseTexture", texture);
	addToScene(Map1.mainScene, visual.mesh);
	visual.attached = true;
	if (!visual.hidden) setMeshVisible(visual.mesh, true);
}

function setMarkerPosition(visual: Visual): void {
	if (visual.hidden) return;

	const prevX = visual.mesh.position.x;
	const prevZ = visual.mesh.position.z;
	const prevDx = visual.dx;
	const prevDz = visual.dz;
	const prevBelt = visual.belt;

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

	if (host === null && !coasted && progress === visual.lastProgress) {
		return;
	}
	visual.lastProgress = progress;

	let relX: number;
	let relZ: number;
	if (progress < 0.5) {
		const k = 1 - progress * 2;
		relX = visual.entryOx * k;
		relZ = visual.entryOz * k;
	} else {
		const k = progress - 0.5;
		relX = visual.dx * k;
		relZ = visual.dz * k;
	}

	let targetX: number;
	let targetY: number;
	let targetZ: number;
	if (host === null) {
		targetX = visual.baseX + relX;
		targetY = visual.mesh.position.y;
		targetZ = visual.baseZ + relZ;
	} else {
		host.localToWorldCenterToRef(
			visual.lx + relX,
			visual.ly + MARKER_Y_OFFSET - 0.5,
			visual.lz + relZ,
			markerWorld,
		);
		targetX = markerWorld.x;
		targetY = markerWorld.y;
		targetZ = markerWorld.z;
	}

	if (import.meta.env?.DEV && !coasted && progress < 0.12) {
		console.warn("[beltEntry] start write", {
			belt: [visual.belt.x, visual.belt.y, visual.belt.z],
			entry: [visual.entryOx, visual.entryOz],
			dir: [visual.dx, visual.dz],
			progress,
			rel: [relX, relZ],
			target: [targetX, targetZ],
			hosted: host !== null,
		});
	}

	if (
		import.meta.env?.DEV &&
		visual.wroteOnce &&
		host === null &&
		prevDx === visual.dx &&
		prevDz === visual.dz &&
		(targetX - prevX) * prevDx + (targetZ - prevZ) * prevDz < -0.001
	) {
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

function bindBelt(visual: Visual, belt: BeltItemSource): void {
	const prev = visual.belt;
	visual.belt = belt;
	const facing =
		beltFacingForBlock(belt.blockId) ??
		splitterFacingForBlock(belt.blockId) ??
		0;
	const [dx, dz] = facingDelta(facing);
	visual.dx = dx;
	visual.dz = dz;
	let hopEntry = hopEntries.get(visual.stack);
	if (hopEntry !== undefined && !sameBeltPos(hopEntry.belt, belt)) {
		hopEntries.delete(visual.stack);
		hopEntry = undefined;
	}
	if (hopEntry !== undefined) {
		visual.entryOx = hopEntry.entryOx;
		visual.entryOz = hopEntry.entryOz;
		visual.entryValid = true;
	} else if (!visual.entryValid || !sameBeltPos(prev, belt)) {
		let entryOx = -dx * EDGE_OFFSET;
		let entryOz = -dz * EDGE_OFFSET;
		let deltaX = 0;
		let deltaZ = 0;
		let adjacent = false;
		if (belt.host !== null || prev.host !== null) {
			if (belt.host === prev.host && belt.ly === prev.ly) {
				deltaX = belt.lx - prev.lx;
				deltaZ = belt.lz - prev.lz;
				adjacent = true;
			}
		} else if (belt.y === prev.y) {
			deltaX = belt.x - prev.x;
			deltaZ = belt.z - prev.z;
			adjacent = true;
		}
		if (
			adjacent &&
			Math.abs(deltaX) + Math.abs(deltaZ) === 1 &&
			!(deltaX === -dx && deltaZ === -dz)
		) {
			entryOx = -deltaX * EDGE_OFFSET;
			entryOz = -deltaZ * EDGE_OFFSET;
		}
		visual.entryOx = entryOx;
		visual.entryOz = entryOz;
		visual.entryValid = true;
		if (import.meta.env?.DEV && !sameBeltPos(prev, belt)) {
			console.warn("[beltEntry] bind fallback", {
				prev: [prev.x, prev.y, prev.z],
				belt: [belt.x, belt.y, belt.z],
				adjacent,
				delta: [deltaX, deltaZ],
				entry: [entryOx, entryOz],
				dir: [dx, dz],
			});
		}
	}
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

export function noteBeltHop(
	stack: object,
	target: BeltItemSource,
	entryOx?: number,
	entryOz?: number,
): void {
	hopTargets.set(stack, target);
	if (entryOx !== undefined && entryOz !== undefined) {
		hopEntries.set(stack, { belt: target, entryOx, entryOz });
	}
	if (import.meta.env?.DEV) {
		console.warn("[beltEntry] hop", {
			item: (stack as { itemId: number }).itemId,
			target: [target.x, target.y, target.z],
			hosted: target.host !== null,
			entry: [entryOx, entryOz],
		});
	}
}

function updateBillboardRotation(): void {
	const camera = Map1.mainScene.camera;
	if (!camera) return;
	const m = camera.worldMatrix;
	const rotation = Math.atan2(-m[8], -m[10]);
	if (Math.abs(rotation - lastRotation) < ROTATION_EPSILON) return;
	lastRotation = rotation;
	for (let i = 0; i < list.length; i++) {
		list[i].mesh.rotation.y = rotation;
	}
}

export function updateBeltItemPositions(phase = 0, dtSec = 0): void {
	glidePhase = phase;
	glideDtSec = Math.min(dtSec, COAST_DT_MAX_SEC);
	updateBillboardRotation();
	for (let i = 0; i < list.length; i++) setMarkerPosition(list[i]);
}

const scratchTint: [number, number, number] = [0, 0, 0];
const markerWorld = { x: 0, y: 0, z: 0 };
const TINT_QUANTIZE = 16;
const LIGHT_STAGGER_MASK = 7;

function syncMarkerLight(visual: Visual, wetness: number): void {
	let lightX = visual.belt.x;
	let lightY = visual.belt.y + 1;
	let lightZ = visual.belt.z;
	if (visual.host !== null) {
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
		entryOx: 0,
		entryOz: 0,
		entryValid: false,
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
			if (!visual.alive) return;
			attach(visual, texture);
		});
	}

	list.push(visual);
	return visual;
}

function disposeVisual(visual: Visual): void {
	hopEntries.delete(visual.stack);
	const last = list.pop() as Visual;
	if (last !== visual) {
		list[visual.index] = last;
		last.index = visual.index;
	}
	visual.alive = false;
	removeFromScene(Map1.mainScene, visual.mesh);
	setMeshVisible(visual.mesh, false);
	releaseSpriteMaterial(visual.iconUrl, visual.material);
}

export function syncBeltItemVisuals(
	belts: ReadonlyArray<BeltItemSource>,
	hiddenCarriers: ReadonlyArray<HiddenCarrierSource>,
): void {
	updateBillboardRotation();

	const stamp = ++generation;
	const wetness = Map1.environment?.effectiveWetness ?? 0;
	let touched = 0;

	hopTargets.clear();

	for (let b = 0; b < belts.length; b++) {
		const belt = belts[b];
		const carried = belt.record.carried;
		if (carried === null) continue;

		let visual = items.get(carried);
		if (visual !== undefined && visual.itemId !== carried.itemId) {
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
			bindBelt(visual, belt);
			if (visual.hidden) {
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

	for (let h = 0; h < hiddenCarriers.length; h++) {
		const carried = hiddenCarriers[h].record.carried;
		if (carried === null) continue;
		const visual = items.get(carried);
		if (visual === undefined) continue;
		if (visual.itemId !== carried.itemId) {
			disposeVisual(visual);
			items.delete(carried);
			continue;
		}
		if (visual.belt.record.carried === carried) continue;
		visual.stamp = stamp;
		touched++;
		if (!visual.hidden) {
			visual.hidden = true;
			setMeshVisible(visual.mesh, false);
		}
	}

	if (touched !== list.length) {
		for (let i = list.length - 1; i >= 0; i--) {
			const visual = list[i];
			if (visual.stamp === stamp) continue;
			if (import.meta.env?.DEV && visual.coasting && !visual.hidden) {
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

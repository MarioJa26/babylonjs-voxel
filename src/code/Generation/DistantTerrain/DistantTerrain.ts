import {
	addToScene,
	createMeshFromData,
	createTexture2DFromPixels,
	disposeMeshGpu,
	type EngineContext,
	getCameraPosition,
	loadTexture2D,
	type Mesh,
	onBeforeRender,
	removeFromScene,
	type SceneContext,
	setShaderUniform,
	updateMeshNormals,
	updateMeshPositions,
	updateTexture2DFromPixels,
} from "@/code/Engine";
import { worldToChunkCoord } from "@/code/Lib/VoxelMath";
import { Map1 } from "@/code/Maps/Map1";
import MapFog from "@/code/Maps/MapFog";
import { getEyeLiquid } from "@/code/Maps/UnderWaterEffect";
import { WorldEnvironment } from "@/code/Maps/WorldEnvironment";
import { Chunk } from "@/code/World/Chunk/Chunk";
import { ChunkWorkerPool } from "@/code/World/Chunk/ChunkWorkerPool";
import {
	type LiquidDefinition,
	WATER_LIQUID,
} from "@/code/World/Liquid/LiquidRegistry";
import { setMeshBaseVisible } from "@/code/World/Occlusion/MeshVisibility";
import { GLOBAL_VALUES } from "@/code/World/Settings/GLOBAL_VALUES";
import { SETTING_PARAMS } from "@/code/World/Settings/SETTINGS_PARAMS";
import {
	createDistantTerrainMaterial,
	createDistantWaterMaterial,
} from "@/code/World/Shader/DistantTerrainShaderLite";
import { onGpuWorkDone } from "@/code/World/Shader/liteGpuBuffer";
import {
	atlasTileSize,
	getDiffuseTexture2D,
	setDiffuseTexture2D,
} from "@/code/World/Texture/TextureAtlasFactory";
import { GenerationParams } from "../NoiseAndParameters/GenerationParams";

let mesh: Mesh;
let waterMesh: Mesh;
let material: ReturnType<typeof createDistantTerrainMaterial>;
let waterMaterial: ReturnType<typeof createDistantWaterMaterial>;

let surfaceTileLookupTexture: ReturnType<typeof createTexture2DFromPixels>;
let surfaceTileLookupData: Uint8Array;

let radius: number;
const gridStep = 1;
let gridResolution: number;
let vertexCount: number;

let sharedPositions: Float32Array;
let sharedNormals: Float32Array;
let sharedSurfaceTiles: Uint8Array;

const gridOrigin: [number, number] = [0, 0];

let lastChunkX: number = Number.NaN;
let lastChunkZ: number = Number.NaN;
let lastRenderDistance: number = Number.NaN;

let holeHalfChunks = -1;

let lastWorldX = 0;
let lastWorldZ = 0;
let hasTerrainData = false;

let engine: EngineContext;
let scene: SceneContext;

let initialized = false;

const gridOriginScratch = new Float32Array(2);
function setUniformBoth(name: string, value: number | Float32Array): void {
	setShaderUniform(material, name, value);
	setShaderUniform(waterMaterial, name, value);
}


function effectiveClipRadius(): number {
	return (
		SETTING_PARAMS.RENDER_DISTANCE +
		Math.max(
			SETTING_PARAMS.LOD_1_OFFSET,
			SETTING_PARAMS.LOD_2_OFFSET,
			SETTING_PARAMS.LOD_3_OFFSET,
			SETTING_PARAMS.LOD_4_OFFSET,
			SETTING_PARAMS.LOD_5_OFFSET,
		)
	);
}

function buildTerrainIndices(holeRd: number): Uint32Array {
	const res = gridResolution;
	const cellResolution = res - 1;

	const inside = new Uint8Array(res);

	for (let i = 0; i < res; i++) {
		const offset = i * gridStep - radius;
		inside[i] = offset > -holeRd && offset <= holeRd ? 1 : 0;
	}

	let visibleQuadCount = 0;

	for (let z = 0; z < cellResolution; z++) {
		const zFullyInside = inside[z] !== 0 && inside[z + 1] !== 0;

		for (let x = 0; x < cellResolution; x++) {
			const fullyInsideHole =
				zFullyInside && inside[x] !== 0 && inside[x + 1] !== 0;

			if (!fullyInsideHole) {
				visibleQuadCount++;
			}
		}
	}

	const indices = new Uint32Array(visibleQuadCount * 6);
	let writeIndex = 0;

	for (let z = 0; z < cellResolution; z++) {
		const row = z * res;
		const nextRow = row + res;
		const zFullyInside = inside[z] !== 0 && inside[z + 1] !== 0;

		for (let x = 0; x < cellResolution; x++) {
			if (zFullyInside && inside[x] !== 0 && inside[x + 1] !== 0) {
				continue;
			}

			const i0 = row + x;
			const i1 = i0 + 1;
			const i2 = nextRow + x;
			const i3 = i2 + 1;

			indices[writeIndex++] = i0;
			indices[writeIndex++] = i1;
			indices[writeIndex++] = i2;
			indices[writeIndex++] = i1;
			indices[writeIndex++] = i3;
			indices[writeIndex++] = i2;
		}
	}

	return indices;
}

function createDistantWaterMesh(): Mesh {
	const cs = Chunk.SIZE;
	const outer = radius * cs;
	const inner = Math.min(Math.max(holeHalfChunks, 0) * cs, outer);

	const positions = new Float32Array([
		-outer,
		0,
		-outer,
		outer,
		0,
		-outer,
		-outer,
		0,
		-inner,
		outer,
		0,
		-inner,
		-outer,
		0,
		inner,
		outer,
		0,
		inner,
		-outer,
		0,
		outer,
		outer,
		0,
		outer,
		-inner,
		0,
		-inner,
		-inner,
		0,
		inner,
		inner,
		0,
		-inner,
		inner,
		0,
		inner,
	]);

	const normals = new Float32Array(12 * 3);

	for (let i = 1; i < normals.length; i += 3) {
		normals[i] = 1;
	}

	const indices = new Uint32Array([
		0,
		1,
		2,
		1,
		3,
		2,
		4,
		5,
		6,
		5,
		7,
		6,
		2,
		8,
		4,
		8,
		9,
		4,
		10,
		3,
		11,
		3,
		5,
		11,
	]);

	const m = createMeshFromData(
		engine,
		"distantWater",
		positions,
		normals,
		indices,
	);
	m.pickable = false;
	return m;
}

function rebuildClipMeshes(): void {
	const oldTerrain = mesh;
	mesh = createEmptyGridMesh(engine, "distantTerrain");
	mesh.material = material;
	mesh.renderOrder = 0;
	addToScene(scene, mesh);

	if (oldTerrain) {
		removeFromScene(scene, oldTerrain);
		void onGpuWorkDone(engine).then(() => disposeMeshGpu(oldTerrain));
	}

	if (hasTerrainData) {
		updateMeshPositions(engine, mesh, sharedPositions);
		updateMeshNormals(engine, mesh, sharedNormals);
		mesh.position.set(lastWorldX, -2, lastWorldZ);
	}

	const oldWater = waterMesh;
	waterMesh = createDistantWaterMesh();
	waterMesh.material = waterMaterial;
	waterMesh.renderOrder = 0;
	addToScene(scene, waterMesh);

	if (oldWater) {
		removeFromScene(scene, oldWater);
		void onGpuWorkDone(engine).then(() => disposeMeshGpu(oldWater));
	}

	if (hasTerrainData) {
		waterMesh.position.set(
			lastWorldX,
			GenerationParams.SEA_LEVEL - 3,
			lastWorldZ,
		);
	}

	applyDistantTerrainVisibility();
}

function createEmptyGridMesh(engine: EngineContext, name: string): Mesh {
	const indices = buildTerrainIndices(Math.max(holeHalfChunks, 0));

	const positions = new Float32Array(vertexCount * 3);
	const normals = new Float32Array(vertexCount * 3);

	for (let i = 1, len = normals.length; i < len; i += 3) {
		normals[i] = 1;
	}

	const m = createMeshFromData(engine, name, positions, normals, indices);
	m.pickable = false;
	return m;
}


const lightDirScratch = new Float32Array(3);
const fogInfosScratch = new Float32Array(4);
const fogColorScratch = new Float32Array(3);
let lastLx = Number.NaN;
let lastLy = Number.NaN;
let lastLz = Number.NaN;
let lastSunIntensity = Number.NaN;
let lastBrightness = Number.NaN;
let lastUnderWater: boolean | null = null;

let distantUnderwater = false;

function applyDistantTerrainVisibility(): void {
	if (!mesh || !waterMesh) return;
	const visible = !distantUnderwater;
	setMeshBaseVisible(mesh, visible);
	setMeshBaseVisible(waterMesh, visible);
}
let lastFogStart = Number.NaN;
let lastFogEnd = Number.NaN;
let lastFogColorR = Number.NaN;
let lastFogColorG = Number.NaN;
let lastFogColorB = Number.NaN;
let lastFogInvRange = Number.NaN;
let lastFogRainAmount = Number.NaN;

function updateUniforms() {
	if (!material || !waterMaterial) return;

	const lightDir = GLOBAL_VALUES.skyLightDirection;
	const shaderDirY = -lightDir.y;

	const t = (shaderDirY + 0.2) / 0.4;
	const clampedT = t < 0 ? 0 : t > 1 ? 1 : t;
	const rawBlend = 1 - clampedT;
	const blend = rawBlend * rawBlend * (3 - 2 * rawBlend);
	const invBlend = 1 - blend;

	const lx = -lightDir.x * invBlend;
	const ly = -lightDir.y * invBlend + blend;
	const lz = -lightDir.z * invBlend;

	const rawIntensity = (-lightDir.y + 0.1) * 4.0;
	const sunLightIntensity =
		rawIntensity < 0 ? 0 : rawIntensity > 1 ? 1 : rawIntensity;

	const q = (v: number): number => Math.round(v * 256) / 256;
	const lxQ = q(lx);
	const lyQ = q(ly);
	const lzQ = q(lz);
	const sunQ = q(sunLightIntensity);

	const camera = scene ? scene.camera : null;
	const camPos = camera ? getCameraPosition(camera) : null;
	const liquid = camPos ? getEyeLiquid(camPos.x, camPos.y, camPos.z) : null;
	const isUnderWater = liquid !== null;

	if (isUnderWater !== distantUnderwater) {
		distantUnderwater = isUnderWater;
		applyDistantTerrainVisibility();
	}

	const liquidFog: LiquidDefinition | null =
		liquid !== null && liquid !== WATER_LIQUID ? liquid : null;
	const start = liquidFog
		? liquidFog.fogStart
		: MapFog.getFogStart(isUnderWater);
	const end = liquidFog ? liquidFog.fogEnd : MapFog.getFogEnd(isUnderWater);
	const fogColor = liquidFog
		? liquidFog.fogColor
		: MapFog.getFogColor(isUnderWater);
	const fogInvRange = 1.0 / Math.max(end - start, 1e-4);
	const rainAmount = q(WorldEnvironment.instance?.rainIntensity ?? 0);
	const brightness = SETTING_PARAMS.BRIGHTNESS;

	const staticChanged =
		lxQ !== lastLx ||
		lyQ !== lastLy ||
		lzQ !== lastLz ||
		sunQ !== lastSunIntensity ||
		brightness !== lastBrightness;

	const fogChanged =
		isUnderWater !== lastUnderWater ||
		start !== lastFogStart ||
		end !== lastFogEnd ||
		fogColor[0] !== lastFogColorR ||
		fogColor[1] !== lastFogColorG ||
		fogColor[2] !== lastFogColorB ||
		fogInvRange !== lastFogInvRange ||
		rainAmount !== lastFogRainAmount;

	if (!staticChanged && !fogChanged) return;

	if (staticChanged) {
		lightDirScratch[0] = lxQ;
		lightDirScratch[1] = lyQ;
		lightDirScratch[2] = lzQ;
		lastLx = lxQ;
		lastLy = lyQ;
		lastLz = lzQ;
		lastSunIntensity = sunQ;
		lastBrightness = brightness;

		setUniformBoth("lightDirection", lightDirScratch);
		setUniformBoth("sunLightIntensity", sunQ);
		setUniformBoth("brightness", brightness);
	}

	if (fogChanged) {
		fogInfosScratch[0] = 0;
		fogInfosScratch[1] = start;
		fogInfosScratch[2] = end;
		fogInfosScratch[3] = 0;

		fogColorScratch[0] = fogColor[0];
		fogColorScratch[1] = fogColor[1];
		fogColorScratch[2] = fogColor[2];

		lastUnderWater = isUnderWater;
		lastFogStart = start;
		lastFogEnd = end;
		lastFogColorR = fogColor[0];
		lastFogColorG = fogColor[1];
		lastFogColorB = fogColor[2];
		lastFogInvRange = fogInvRange;
		lastFogRainAmount = rainAmount;

		setUniformBoth("fogInfos", fogInfosScratch);
		setUniformBoth("fogColor", fogColorScratch);
		setUniformBoth("fogInvRange", fogInvRange);
		setUniformBoth("rainAmount", rainAmount);
	}
}


function applyTerrainData(
	pos: Float32Array,
	nrm: Float32Array,
	tiles: Uint8Array,
	worldX: number,
	worldZ: number,
) {
	updateMeshPositions(engine, mesh, pos);
	updateMeshNormals(engine, mesh, nrm);

	mesh.position.set(worldX, -2, worldZ);
	waterMesh.position.set(worldX, GenerationParams.SEA_LEVEL - 3, worldZ);

	lastWorldX = worldX;
	lastWorldZ = worldZ;
	hasTerrainData = true;

	const originX = worldX - radius * Chunk.SIZE;
	const originZ = worldZ - radius * Chunk.SIZE;

	gridOrigin[0] = originX;
	gridOrigin[1] = originZ;
	gridOriginScratch[0] = originX;
	gridOriginScratch[1] = originZ;
	setShaderUniform(material, "gridOriginWorld", gridOriginScratch);

	surfaceTileLookupData.set(tiles.subarray(0, surfaceTileLookupData.length));

	updateTexture2DFromPixels(
		engine,
		surfaceTileLookupTexture,
		surfaceTileLookupData,
		0,
		0,
		gridResolution,
		gridResolution,
	);
}


export async function initDistantTerrain(): Promise<void> {
	if (initialized) return;

	engine = Map1.engine;
	scene = Map1.mainScene;

	radius = SETTING_PARAMS.DISTANT_RENDER_DISTANCE;
	const segments = Math.floor((radius * 2) / gridStep);
	gridResolution = segments + 1;
	vertexCount = gridResolution * gridResolution;
	holeHalfChunks = effectiveClipRadius();

	if (typeof SharedArrayBuffer === "undefined") {
		throw new Error(
			"DistantTerrain requires SharedArrayBuffer. " +
				"Make sure crossOriginIsolated is true and your dev server sends " +
				"Cross-Origin-Opener-Policy: same-origin and " +
				"Cross-Origin-Embedder-Policy: require-corp.",
		);
	}

	const positionsBuffer = new SharedArrayBuffer(
		vertexCount * 3 * Float32Array.BYTES_PER_ELEMENT,
	);
	const normalsBuffer = new SharedArrayBuffer(
		vertexCount * 3 * Float32Array.BYTES_PER_ELEMENT,
	);
	const surfaceTilesBuffer = new SharedArrayBuffer(
		vertexCount * 4 * Uint8Array.BYTES_PER_ELEMENT,
	);

	sharedPositions = new Float32Array(positionsBuffer);
	sharedNormals = new Float32Array(normalsBuffer);
	sharedSurfaceTiles = new Uint8Array(surfaceTilesBuffer);

	ChunkWorkerPool.getInstance().initDistantTerrainShared(
		positionsBuffer,
		normalsBuffer,
		surfaceTilesBuffer,
		radius,
		gridStep,
	);

	mesh = createEmptyGridMesh(engine, "distantTerrain");

	waterMesh = createDistantWaterMesh();

	surfaceTileLookupData = new Uint8Array(vertexCount * 4);

	surfaceTileLookupTexture = createTexture2DFromPixels(
		engine,
		surfaceTileLookupData,
		gridResolution,
		gridResolution,
		{ addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
	);

	ChunkWorkerPool.getInstance().onDistantTerrainGenerated = (data) => {
		const worldX = data.centerChunkX * Chunk.SIZE;
		const worldZ = data.centerChunkZ * Chunk.SIZE;
		applyTerrainData(
			sharedPositions,
			sharedNormals,
			sharedSurfaceTiles,
			worldX,
			worldZ,
		);
	};

	let diffuse = getDiffuseTexture2D();
	if (!diffuse) {
		diffuse = await loadTexture2D(engine, "/texture/diffuse_atlas.png", {
			mipMaps: false,
			magFilter: "nearest",
			minFilter: "nearest",
		});
		setDiffuseTexture2D(diffuse);
	}

	material = createDistantTerrainMaterial({
		engine,
		scene,
		diffuseTexture: diffuse,
		tileLookupTexture: surfaceTileLookupTexture,
		atlasTileSize,
		textureScale: 32,
		tileGridResolution: gridResolution,
		gridWorldStep: Chunk.SIZE * gridStep,
	});
	mesh.material = material;
	mesh.renderOrder = 0;
	addToScene(scene, mesh);

	waterMaterial = createDistantWaterMaterial();
	waterMesh.material = waterMaterial;
	waterMesh.renderOrder = 0;
	addToScene(scene, waterMesh);

	onBeforeRender(scene, updateUniforms);

	initialized = true;
}

export function isInitialized(): boolean {
	return initialized;
}

export function resetDistantTerrain(): void {
	ChunkWorkerPool.getInstance().invalidateDistantTerrain();
	lastChunkX = Number.NaN;
	lastChunkZ = Number.NaN;
	lastRenderDistance = Number.NaN;
}

export function update(worldX: number, worldZ: number) {
	const cx = worldToChunkCoord(worldX);
	const cz = worldToChunkCoord(worldZ);
	const effectiveRenderDistance = effectiveClipRadius();
	const renderDistanceChanged = effectiveRenderDistance !== lastRenderDistance;
	if (cx === lastChunkX && cz === lastChunkZ && !renderDistanceChanged) return;
	lastChunkX = cx;
	lastChunkZ = cz;
	lastRenderDistance = effectiveRenderDistance;
	if (
		renderDistanceChanged &&
		initialized &&
		effectiveRenderDistance !== holeHalfChunks
	) {
		holeHalfChunks = effectiveRenderDistance;
		rebuildClipMeshes();
	}
	ChunkWorkerPool.getInstance().scheduleDistantTerrain(
		cx,
		cz,
		radius,
		effectiveRenderDistance,
		gridStep,
	);
}

export function dispose(): void {
	initialized = false;
}

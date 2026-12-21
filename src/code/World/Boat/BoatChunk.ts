import {
	addToScene,
	createMeshFromData,
	type Mesh,
	removeFromScene,
	type SceneContext,
	type Vec3,
	vec3,
} from "@/code/Engine";
import {
	copyVec3,
	Matrix,
	setVec3,
	transformCoordinatesVec3ToRef,
	vec3Zero,
} from "@/code/Lib/Math";
import { Map1 } from "../../Maps/Map1";
import { Chunk } from "../Chunk/Chunk";
import { ChunkWorkerPool } from "../Chunk/ChunkWorkerPool";
import {
	packBlockValue,
	unpackBlockId,
	unpackBlockState,
} from "../Chunk/DataStructures/BlockEncoding";
import {
	type MachineHost,
	registerMachineHost,
	unregisterMachineHost,
} from "../Machines/MachineHost";
import {
	createMachineRecord,
	type MachineKind,
	type MachineRecord,
} from "../Machines/MachineTypes";

export type BoatChunkBlock = {
	x: number;
	y: number;
	z: number;
	blockId: number;
	blockState?: number;
	packedBlock?: number;
	lightLevel?: number;
};

/** A machine record saved with the boat, in boat-local coordinates. */
export type BoatMachineSnapshot = {
	x: number;
	y: number;
	z: number;
	record: MachineRecord;
};

type ChunkCoords = {
	x: number;
	y: number;
	z: number;
};

type BoatChunkBlockChangeListener = (
	chunk: BoatChunk,
	localX: number,
	localY: number,
	localZ: number,
	blockId: number,
	blockState: number,
) => void;

export type BoatChunkBounds = {
	minX: number;
	minY: number;
	minZ: number;
	maxX: number;
	maxY: number;
	maxZ: number;
};

export class BoatChunk implements MachineHost {
	private static activeChunks = new Set<BoatChunk>();
	private static readonly CHUNK_Y_BASE = 670_000;
	private static readonly CHUNK_COORD_GRID_WIDTH = 256;
	private static readonly CHUNK_COORD_SPACING = 4;
	private static nextChunkSlot = 0;

	#scene: SceneContext;
	#center = vec3Zero();
	#visualRoot: Mesh;
	#centerChunk: Chunk;
	#scratchWorldMatrix = new Matrix();
	#scratchLocal = vec3Zero();
	// PERF: reusable input for localToWorldCenterToRef — it used to allocate a
	// fresh vec3 per call despite being the ToRef (allocation-free) variant.
	#scratchLocalInput = vec3Zero();
	#scratchBounds: BoatChunkBounds = {
		minX: 0,
		minY: 0,
		minZ: 0,
		maxX: 0,
		maxY: 0,
		maxZ: 0,
	};
	#neighborChunks: Chunk[] = [];
	#attachedOpaqueMesh: Mesh | null = null;
	#attachedTransparentMesh: Mesh | null = null;
	#attachedCutoutMesh: Mesh | null = null;
	#blockChangeListeners = new Set<BoatChunkBlockChangeListener>();
	/**
	 * Factory machines on this boat, by "x,y,z" local block key. The boat owns
	 * them (they move with it) and saves them in its snapshot.
	 */
	#machineRecords = new Map<string, MachineRecord>();

	constructor(blocks: BoatChunkBlock[], center: Vec3) {
		BoatChunk.activeChunks.add(this);
		registerMachineHost(this);
		this.#scene = Map1.mainScene;
		copyVec3(this.#center, center);
		this.#visualRoot = createMeshFromData(
			Map1.engine,
			"boatChunkRoot",
			new Float32Array(9),
			new Float32Array(9),
			new Uint32Array([0, 1, 2]),
		);
		addToScene(this.#scene, this.#visualRoot);
		this.#visualRoot.pickable = false;
		this.#visualRoot.renderOrder = 1;

		const chunkCoords = BoatChunk.allocateChunkCoords();
		this.#centerChunk = new Chunk(chunkCoords.x, chunkCoords.y, chunkCoords.z);
		this.#centerChunk.isBoatChunk = true;

		this.createNeighborChunks(chunkCoords);

		// Important: neighbor chunks must exist and be populated first so the center
		// chunk can derive correct skylight from its surroundings.
		this.populateNeighborChunks();
		this.populateCenterChunk(blocks);
		this.initializeCenterChunkLighting(blocks);

		this.remesh();
	}
	private initializeCenterChunkLighting(blocks: BoatChunkBlock[]): void {
		// Rebuild skylight properly using the actual boat blocks plus the already
		// populated empty neighbor chunks around it.  initializeSunlight now
		// posts its BFS seed queue to the worker pool.
		this.#centerChunk.initializeSunlight();

		// Collect all emission / explicit light sources so we can dispatch a
		// single batched LightAddEmission message per block instead of
		// running an inline BFS per cell.
		const emissions: Array<{
			x: number;
			y: number;
			z: number;
			level: number;
		}> = [];
		const pool = Chunk._lightPool;

		for (const block of blocks) {
			const bx = Math.floor(block.x);
			const by = Math.floor(block.y);
			const bz = Math.floor(block.z);

			if (!this.isInsideChunkBounds(bx, by, bz)) {
				continue;
			}

			const packed =
				typeof block.packedBlock === "number"
					? block.packedBlock
					: packBlockValue(block.blockId, block.blockState ?? 0);

			if (typeof block.lightLevel === "number") {
				const packedLight = block.lightLevel & 0xff;

				const skyLight =
					(packedLight >> Chunk.SKY_LIGHT_SHIFT) & Chunk.BLOCK_LIGHT_MASK;
				const blockLight = packedLight & Chunk.BLOCK_LIGHT_MASK;

				if (skyLight > 0) {
					const currentSky = this.#centerChunk.getSkyLight(bx, by, bz);
					if (skyLight > currentSky) {
						this.#centerChunk.setSkyLight(bx, by, bz, skyLight);
					}
				}

				if (blockLight > 0) {
					emissions.push({ x: bx, y: by, z: bz, level: blockLight });
				}

				continue;
			}

			const emission = Chunk.getLightEmission(unpackBlockId(packed));
			if (emission > 0) {
				emissions.push({ x: bx, y: by, z: bz, level: emission });
			}
		}

		if (pool && emissions.length > 0) {
			for (const e of emissions) {
				pool.postLightAddEmission({
					chunkId: this.#centerChunk.id,
					headerSlot: this.#centerChunk.lightHeaderSlot,
					x: e.x,
					y: e.y,
					z: e.z,
					level: e.level,
					seq: pool.nextLightSeq(),
				});
			}
		}

		// Initial setup should not mark the boat chunk as modified.
		this.#centerChunk.isModified = false;
	}

	private static allocateChunkCoords(): ChunkCoords {
		const slot = BoatChunk.nextChunkSlot++;
		const gx = slot % BoatChunk.CHUNK_COORD_GRID_WIDTH;
		const gz = Math.floor(slot / BoatChunk.CHUNK_COORD_GRID_WIDTH);
		return {
			x: gx * BoatChunk.CHUNK_COORD_SPACING,
			y: BoatChunk.CHUNK_Y_BASE + gz * BoatChunk.CHUNK_COORD_SPACING,
			z: 0,
		};
	}

	private createSharedBuffer(byteLength: number): SharedArrayBuffer {
		return new SharedArrayBuffer(byteLength);
	}

	private createSkyLightArray(): Uint8Array {
		const light = new Uint8Array(this.createSharedBuffer(Chunk.SIZE3));
		light.fill(15 << Chunk.SKY_LIGHT_SHIFT);
		return light;
	}

	private isInsideChunkBounds(x: number, y: number, z: number): boolean {
		return (
			x >= 0 &&
			y >= 0 &&
			z >= 0 &&
			x < Chunk.SIZE &&
			y < Chunk.SIZE &&
			z < Chunk.SIZE
		);
	}

	private getIndex(x: number, y: number, z: number): number {
		return x + y * Chunk.SIZE + z * Chunk.SIZE2;
	}

	private createBlockArray(): Uint16Array {
		return new Uint16Array(this.createSharedBuffer(Chunk.SIZE3 * 2));
	}

	private createNeighborChunks(center: ChunkCoords): void {
		for (let dz = -1; dz <= 1; dz++) {
			for (let dy = -1; dy <= 1; dy++) {
				for (let dx = -1; dx <= 1; dx++) {
					if (dx === 0 && dy === 0 && dz === 0) continue;
					const neighbor = new Chunk(
						center.x + dx,
						center.y + dy,
						center.z + dz,
					);
					neighbor.isBoatChunk = true;
					this.#neighborChunks.push(neighbor);
				}
			}
		}
	}

	private populateNeighborChunks(): void {
		for (const neighbor of this.#neighborChunks) {
			neighbor.loadFromStorage(
				null,
				null,
				true,
				0,
				this.createSkyLightArray(),
				false,
			);
			neighbor.isModified = false;
		}
	}

	private populateCenterChunk(blocks: BoatChunkBlock[]): void {
		const blockArray = this.createBlockArray();
		const lightArray = this.createEmptyLightArray();

		for (const block of blocks) {
			const bx = Math.floor(block.x);
			const by = Math.floor(block.y);
			const bz = Math.floor(block.z);

			if (!this.isInsideChunkBounds(bx, by, bz)) {
				continue;
			}

			const index = this.getIndex(bx, by, bz);
			const packed =
				typeof block.packedBlock === "number"
					? block.packedBlock
					: packBlockValue(block.blockId, block.blockState ?? 0);

			blockArray[index] = packed;
		}

		// Start dark; skylight/block light are initialized in initializeCenterChunkLighting().
		this.#centerChunk.loadFromStorage(
			blockArray,
			null,
			false,
			0,
			lightArray,
			false,
		);
	}

	private isAliveMesh(mesh: Mesh | null): mesh is Mesh {
		return !!mesh;
	}

	private configureAttachedMesh(mesh: Mesh): void {
		mesh.parent = this.#visualRoot;
		mesh.position.set(-this.#center.x, -this.#center.y, -this.#center.z);
		mesh.rotation.set(0, 0, 0);
		mesh.scaling.set(1, 1, 1);
		mesh.pickable = true;
		// Keep transparent and opaque boat chunk meshes in the same rendering group
		// so depth from opaque is preserved for transparent pass.
		mesh.renderOrder = 1;
		mesh.metadata = this.#visualRoot.metadata;
	}

	private syncMeshRef(
		source: Mesh | null,
		attachedRef: Mesh | null,
	): Mesh | null {
		if (!this.isAliveMesh(source)) {
			return null;
		}
		if (source === attachedRef) {
			return attachedRef;
		}
		this.configureAttachedMesh(source);
		return source;
	}

	private updateAttachedMeshTransform(mesh: Mesh | null): void {
		if (!this.isAliveMesh(mesh)) return;
		mesh.position.set(-this.#center.x, -this.#center.y, -this.#center.z);
	}

	public syncVisualMeshes(): void {
		this.#attachedOpaqueMesh = this.syncMeshRef(
			this.#centerChunk.mesh,
			this.#attachedOpaqueMesh,
		);
		this.#attachedTransparentMesh = this.syncMeshRef(
			this.#centerChunk.waterMesh,
			this.#attachedTransparentMesh,
		);
		this.#attachedCutoutMesh = this.syncMeshRef(
			this.#centerChunk.cutoutMesh,
			this.#attachedCutoutMesh,
		);
		this.updateAttachedMeshTransform(this.#attachedOpaqueMesh);
		this.updateAttachedMeshTransform(this.#attachedTransparentMesh);
		this.updateAttachedMeshTransform(this.#attachedCutoutMesh);
	}

	public remesh(priority = true): void {
		ChunkWorkerPool.getInstance().scheduleRemesh(this.#centerChunk, priority);
	}

	public attachTo(parent: Mesh): void {
		this.#visualRoot.parent = parent;
	}

	public getBlockLocal(x: number, y: number, z: number): number {
		if (!this.isInsideChunkBounds(x, y, z)) return 0;
		return this.#centerChunk.getBlock(x, y, z);
	}

	public isInsideLocalBounds(x: number, y: number, z: number): boolean {
		return this.isInsideChunkBounds(x, y, z);
	}

	public getBlockStateLocal(x: number, y: number, z: number): number {
		if (!this.isInsideChunkBounds(x, y, z)) return 0;
		return this.#centerChunk.getBlockState(x, y, z);
	}

	public getBlockPackedLocal(x: number, y: number, z: number): number {
		if (!this.isInsideChunkBounds(x, y, z)) return 0;
		return this.#centerChunk.getBlockPacked(x, y, z);
	}

	public getLightLocal(x: number, y: number, z: number): number {
		if (!this.isInsideChunkBounds(x, y, z)) return 0;
		return this.#centerChunk.getLight(x, y, z);
	}

	public setBlockPackedLocal(
		x: number,
		y: number,
		z: number,
		packedBlock: number,
	): void {
		const blockId = unpackBlockId(packedBlock);
		const blockState = unpackBlockState(packedBlock);
		this.setBlockLocal(x, y, z, blockId, blockState);
	}

	public setBlockLocal(
		x: number,
		y: number,
		z: number,
		blockId: number,
		blockState = 0,
	): void {
		if (!this.isInsideChunkBounds(x, y, z)) return;
		const nextPacked = packBlockValue(blockId, blockState);
		const prevPacked = this.#centerChunk.getBlockPacked(x, y, z);
		if (prevPacked === nextPacked) return;
		this.#centerChunk.setBlock(x, y, z, blockId, blockState);
		this.#emitBlockChanged(x, y, z, blockId, blockState);
	}

	public setLightLocal(
		x: number,
		y: number,
		z: number,
		packedLight: number,
	): void {
		if (!this.isInsideChunkBounds(x, y, z)) return;

		const value = packedLight & 0xff;
		const skyLight = (value >> Chunk.SKY_LIGHT_SHIFT) & Chunk.BLOCK_LIGHT_MASK;
		const blockLight = value & Chunk.BLOCK_LIGHT_MASK;

		this.#centerChunk.setSkyLight(x, y, z, skyLight);
		this.#centerChunk.setBlockLight(x, y, z, blockLight);
		this.#centerChunk.scheduleRemesh();
	}
	#scratchInverseWorldMatrix = new Matrix();

	public worldToLocalBlock(worldPosition: Vec3): Vec3 {
		this.worldToLocalBlockToRef(worldPosition, this.#scratchLocal);
		return vec3(
			Math.floor(this.#scratchLocal.x),
			Math.floor(this.#scratchLocal.y),
			Math.floor(this.#scratchLocal.z),
		);
	}

	public worldToLocalBlockToRef(worldPosition: Vec3, ref: Vec3): void {
		const source = this.#visualRoot.worldMatrix;
		const target = this.#scratchWorldMatrix.m;

		// Convert the lite mesh matrix into the local Matrix representation.
		for (let i = 0; i < 16; i++) {
			target[i] = source[i];
		}

		Matrix.InvertToRef(
			this.#scratchWorldMatrix,
			this.#scratchInverseWorldMatrix,
		);

		// World position -> visualRoot-local position.
		transformCoordinatesVec3ToRef(
			worldPosition,
			this.#scratchInverseWorldMatrix,
			ref,
		);

		// visualRoot-local position -> BoatChunk voxel coordinates.
		ref.x += this.#center.x;
		ref.y += this.#center.y;
		ref.z += this.#center.z;
	}

	public localToWorldCenter(x: number, y: number, z: number): Vec3 {
		const result = vec3Zero();
		this.localToWorldCenterToRef(x, y, z, result);
		return result;
	}

	public localToWorldCenterToRef(
		x: number,
		y: number,
		z: number,
		ref: Vec3,
	): void {
		setVec3(
			this.#scratchLocalInput,
			x + 0.5 - this.#center.x,
			y + 0.5 - this.#center.y,
			z + 0.5 - this.#center.z,
		);

		const source = this.#visualRoot.worldMatrix;
		const target = this.#scratchWorldMatrix.m;

		for (let i = 0; i < 16; i++) {
			target[i] = source[i];
		}

		transformCoordinatesVec3ToRef(
			this.#scratchLocalInput,
			this.#scratchWorldMatrix,
			ref,
		);
	}

	public getOccupiedBoundsLocal(): BoatChunkBounds | null {
		let minX = Infinity;
		let minY = Infinity;
		let minZ = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		let maxZ = -Infinity;
		let found = false;

		for (let y = 0; y < Chunk.SIZE; y++) {
			for (let z = 0; z < Chunk.SIZE; z++) {
				for (let x = 0; x < Chunk.SIZE; x++) {
					if (this.#centerChunk.getBlock(x, y, z) === 0) continue;
					found = true;
					if (x < minX) minX = x;
					if (y < minY) minY = y;
					if (z < minZ) minZ = z;
					if (x > maxX) maxX = x;
					if (y > maxY) maxY = y;
					if (z > maxZ) maxZ = z;
				}
			}
		}

		if (!found) return null;
		return { minX, minY, minZ, maxX, maxY, maxZ };
	}

	/** Zero-alloc variant — writes into `out` (or internal scratch if omitted). */
	public getOccupiedBoundsLocalToRef(
		out: BoatChunkBounds = this.#scratchBounds,
	): BoatChunkBounds | null {
		let minX = Infinity;
		let minY = Infinity;
		let minZ = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		let maxZ = -Infinity;
		let found = false;

		for (let y = 0; y < Chunk.SIZE; y++) {
			for (let z = 0; z < Chunk.SIZE; z++) {
				for (let x = 0; x < Chunk.SIZE; x++) {
					if (this.#centerChunk.getBlock(x, y, z) === 0) continue;
					found = true;
					if (x < minX) minX = x;
					if (y < minY) minY = y;
					if (z < minZ) minZ = z;
					if (x > maxX) maxX = x;
					if (y > maxY) maxY = y;
					if (z > maxZ) maxZ = z;
				}
			}
		}

		if (!found) return null;
		out.minX = minX;
		out.minY = minY;
		out.minZ = minZ;
		out.maxX = maxX;
		out.maxY = maxY;
		out.maxZ = maxZ;
		return out;
	}

	public onBlockChanged(listener: BoatChunkBlockChangeListener): () => void {
		this.#blockChangeListeners.add(listener);
		return () => {
			this.#blockChangeListeners.delete(listener);
		};
	}

	/** MachineHost: block edits without the chunk argument. */
	public subscribeBlockChanges(
		listener: (
			localX: number,
			localY: number,
			localZ: number,
			blockId: number,
			blockState: number,
		) => void,
	): () => void {
		return this.onBlockChanged(
			(_chunk, localX, localY, localZ, blockId, state) =>
				listener(localX, localY, localZ, blockId, state),
		);
	}

	/** MachineHost: the boat owns its machine records. */
	public getHostMachineRecord(
		x: number,
		y: number,
		z: number,
		kind: MachineKind,
	): MachineRecord {
		const k = `${x},${y},${z}`;
		const existing = this.#machineRecords.get(k);
		if (existing !== undefined) return existing;
		const record = createMachineRecord(kind);
		this.#machineRecords.set(k, record);
		return record;
	}

	public saveHostMachineRecord(
		x: number,
		y: number,
		z: number,
		record: MachineRecord,
	): void {
		this.#machineRecords.set(`${x},${y},${z}`, record);
	}

	public forgetHostMachineRecord(x: number, y: number, z: number): void {
		this.#machineRecords.delete(`${x},${y},${z}`);
	}

	/** Machine records to save with the boat. */
	public getMachineRecordsSnapshot(): BoatMachineSnapshot[] {
		const result: BoatMachineSnapshot[] = [];
		for (const [k, record] of this.#machineRecords) {
			const [x, y, z] = k.split(",").map(Number);
			result.push({ x, y, z, record });
		}
		return result;
	}

	public restoreMachineRecords(
		machines: readonly BoatMachineSnapshot[] | undefined,
	): void {
		if (!machines) return;
		for (const machine of machines) {
			this.#machineRecords.set(
				`${machine.x},${machine.y},${machine.z}`,
				machine.record,
			);
		}
	}

	public toSnapshot(): {
		blocks: BoatChunkBlock[];
		center: Vec3;
		machines: BoatMachineSnapshot[];
	} {
		const blocks: BoatChunkBlock[] = [];

		for (let y = 0; y < Chunk.SIZE; y++) {
			for (let z = 0; z < Chunk.SIZE; z++) {
				for (let x = 0; x < Chunk.SIZE; x++) {
					const packedBlock = this.#centerChunk.getBlockPacked(x, y, z);
					const blockId = unpackBlockId(packedBlock);
					if (blockId === 0) {
						continue;
					}

					blocks.push({
						x,
						y,
						z,
						blockId,
						blockState: unpackBlockState(packedBlock),
						packedBlock,
						lightLevel: this.#centerChunk.getLight(x, y, z),
					});
				}
			}
		}

		return {
			blocks,
			center: vec3(this.#center.x, this.#center.y, this.#center.z),
			machines: this.getMachineRecordsSnapshot(),
		};
	}

	public dispose(): void {
		BoatChunk.activeChunks.delete(this);
		unregisterMachineHost(this);
		this.#machineRecords.clear();
		this.#blockChangeListeners.clear();

		this.#centerChunk.dispose();
		Chunk.chunkInstances.delete(this.#centerChunk.id);

		for (const neighborChunk of this.#neighborChunks) {
			neighborChunk.dispose();
			Chunk.chunkInstances.delete(neighborChunk.id);
		}
		this.#neighborChunks.length = 0;

		removeFromScene(this.#scene, this.#visualRoot);
	}
	private createEmptyLightArray(): Uint8Array {
		return new Uint8Array(this.createSharedBuffer(Chunk.SIZE3));
	}

	public get visualRoot(): Mesh {
		return this.#visualRoot;
	}

	public get center(): Vec3 {
		return this.#center;
	}

	public static getActiveChunks(): ReadonlySet<BoatChunk> {
		return BoatChunk.activeChunks;
	}

	#emitBlockChanged(
		localX: number,
		localY: number,
		localZ: number,
		blockId: number,
		blockState: number,
	): void {
		for (const listener of this.#blockChangeListeners) {
			listener(this, localX, localY, localZ, blockId, blockState);
		}
	}
}

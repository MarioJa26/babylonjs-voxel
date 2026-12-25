
import type {
	InitLightSharedRequest,
	LightAddEmissionRequest,
	LightDirtyMessage,
	LightMutateBatchRequest,
	LightMutateRequest,
	LightPropagateDeferredRequest,
	LightRegisterChunkBatchRequest,
	LightRegisterChunkRequest,
	LightSetClosedFaceMaskRequest,
	LightSkyReconcileRequest,
	LightUnregisterChunkBatchRequest,
	LightUnregisterChunkRequest,
	LightUpdateChunkBuffersRequest,
} from "../DataStructures/WorkerMessageType";
import { WorkerTaskType } from "../DataStructures/WorkerMessageType";
import {
	LIGHT_HEADER_ROW_SIZE,
	MAX_HEADER_SLOTS,
	wrapLightHeader,
} from "./ChunkLightHeader";
import {
	addLightAt,
	applyClosedFaceMaskLUT,
	bumpLightVersion,
	type ChunkViewRegistry,
	createRegistry,
	DirtySlotSet,
	lightBlockReconcile,
	lightMutate,
	lightSkyReconcile,
	propagateDeferred,
	registerChunk,
	unregisterChunk,
	updateChunkBuffers,
} from "./LightCore";

type LightState = {
	registry: ChunkViewRegistry | null;
};

const state: LightState = { registry: null };

const _dirtyScratch = new DirtySlotSet();

const pendingMutations = new Map<
	bigint,
	(LightMutateRequest | LightMutateBatchRequest)[]
>();
const MAX_PENDING_PER_CHUNK = 100;

const pendingDeferredSeeds = new Map<bigint, LightPropagateDeferredRequest>();
const MAX_PENDING_SEEDS = 256;

function viewForBuffer(
	sab: SharedArrayBuffer,
	bytesPerElement: 1 | 2,
	length: number,
): Uint8Array | Uint16Array {
	return bytesPerElement === 2
		? new Uint16Array(sab, 0, length)
		: new Uint8Array(sab, 0, length);
}

function getLoadedView(
	registry: ChunkViewRegistry,
	headerSlot: number,
	chunkId: bigint,
) {
	if (headerSlot < 0 || headerSlot >= MAX_HEADER_SLOTS) {
		return undefined;
	}

	const view = registry.bySlot[headerSlot];

	if (!view || view.chunkId !== chunkId || !view.isLoaded) {
		return undefined;
	}

	return view;
}

function ensureState(req: InitLightSharedRequest | null): ChunkViewRegistry {
	if (state.registry) return state.registry;
	if (!req) {
		throw new Error(
			"LightTaskHandlers invoked before InitLightShared; cannot build registry.",
		);
	}
	state.registry = createRegistry(wrapLightHeader(req.headerBuffer));
	return state.registry;
}

function postDirty(
	seq: number,
	dirtySlots: DirtySlotSet,
	registry: ChunkViewRegistry,
): void {
	const count = dirtySlots.size;
	if (count === 0) return;

	const arr = new Uint32Array(count);
	let i = 0;

	dirtySlots.forEach((slot) => {
		bumpLightVersion(registry, slot);
		arr[i++] = slot;
	});

	const msg: LightDirtyMessage = {
		type: WorkerTaskType.LightDirty,
		seq,
		dirtySlots: arr,
	};
	self.postMessage(msg, [arr.buffer]);
}

function handleInitLightShared(req: InitLightSharedRequest): void {
	ensureState(req);
	self.postMessage({ type: WorkerTaskType.InitLightShared });
}

function handleSetClosedFaceMask(req: LightSetClosedFaceMaskRequest): void {
	if (!state.registry) return;
	const lut = new Uint8Array(req.maskBuffer);
	applyClosedFaceMaskLUT(lut);
	self.postMessage({ type: WorkerTaskType.LightSetClosedFaceMask });
}

type LightRegisterChunkFields = Omit<LightRegisterChunkRequest, "type">;

function registerChunkFields(fields: LightRegisterChunkFields): void {
	const registry = ensureState(null);

	const block_array = fields.blockSAB
		? viewForBuffer(
				fields.blockSAB,
				fields.blockStorageBytesPerElement,
				fields.blockSAB.byteLength / fields.blockStorageBytesPerElement,
			)
		: null;
	const palette = fields.paletteSAB
		? new Uint16Array(fields.paletteSAB, 0, fields.paletteSAB.byteLength / 2)
		: null;
	const light_array = new Uint8Array(
		fields.lightSAB,
		0,
		fields.lightSAB.byteLength,
	);

	registerChunk(registry, {
		chunkId: fields.chunkId,
		chunkX: fields.chunkX,
		chunkY: fields.chunkY,
		chunkZ: fields.chunkZ,
		headerSlot: fields.headerSlot,
		block_array,
		palette,
		light_array,
	});

	const queue = pendingMutations.get(fields.chunkId);
	if (queue) {
		pendingMutations.delete(fields.chunkId);
		for (let i = 0; i < queue.length; i++) {
			const req = queue[i];
			if (req.type === WorkerTaskType.LightMutateBatch) {
				handleMutateBatch(req);
			} else {
				handleMutate(req);
			}
		}
	}

	const dirty = _dirtyScratch;
	dirty.clear();

	const seedState = pendingDeferredSeeds.get(fields.chunkId);
	if (seedState && seedState.seedLength > 0) {
		pendingDeferredSeeds.delete(fields.chunkId);
		propagateDeferred(registry, fields.headerSlot, {
			queue: seedState.seedQueue,
			length: seedState.seedLength,
		}).forEach((slot) => {
			dirty.add(slot);
		});
	}

	lightBlockReconcile(registry, fields.headerSlot).forEach((slot) => {
		dirty.add(slot);
	});
	if (!fields.skipSkyReconcile) {
		lightSkyReconcile(registry, fields.headerSlot).forEach((slot) => {
			dirty.add(slot);
		});
	}

	if (dirty.size > 0) {
		postDirty(fields.seq, dirty, registry);
	}
}

function handleRegisterChunk(req: LightRegisterChunkRequest): void {
	registerChunkFields(req);
}

function handleRegisterChunkBatch(req: LightRegisterChunkBatchRequest): void {
	const chunks = req.chunks;
	for (let i = 0; i < chunks.length; i++) {
		registerChunkFields(chunks[i]);
	}
}

function handleUnregisterChunk(req: LightUnregisterChunkRequest): void {
	if (!state.registry) return;
	pendingMutations.delete(req.chunkId);
	pendingDeferredSeeds.delete(req.chunkId);
	unregisterChunk(state.registry, req.chunkId);
}

function handleUnregisterChunkBatch(
	req: LightUnregisterChunkBatchRequest,
): void {
	if (!state.registry) return;
	const ids = req.chunkIds;
	for (let i = 0; i < ids.length; i++) {
		const id = ids[i];
		pendingMutations.delete(id);
		pendingDeferredSeeds.delete(id);
		unregisterChunk(state.registry, id);
	}
}

function handleUpdateBuffers(req: LightUpdateChunkBuffersRequest): void {
	if (!state.registry) return;
	const block_array = req.blockSAB
		? viewForBuffer(
				req.blockSAB,
				req.blockStorageBytesPerElement,
				req.blockSAB.byteLength / req.blockStorageBytesPerElement,
			)
		: null;
	const palette = req.paletteSAB
		? new Uint16Array(req.paletteSAB, 0, req.paletteSAB.byteLength / 2)
		: null;
	const light_array = new Uint8Array(req.lightSAB, 0, req.lightSAB.byteLength);
	updateChunkBuffers(state.registry, req.headerSlot, {
		block_array: block_array as Uint8Array | Uint16Array | null,
		palette,
		light_array,
	});
}

function handleMutate(req: LightMutateRequest): void {
	const registry = state.registry;
	if (!registry) return;

	const view = getLoadedView(registry, req.headerSlot, req.chunkId);

	if (!view) {
		let queue = pendingMutations.get(req.chunkId);

		if (!queue) {
			queue = [];
			pendingMutations.set(req.chunkId, queue);
		}

		if (queue.length < MAX_PENDING_PER_CHUNK) {
			queue.push(req);
		}

		return;
	}

	const dirty = lightMutate(
		registry,
		req.headerSlot,
		req.x,
		req.y,
		req.z,
		req.oldPacked,
		req.newPacked,
	);

	postDirty(req.seq, dirty, registry);
}

export function handleMutateBatch(req: LightMutateBatchRequest): void {
	const registry = state.registry;
	if (!registry) return;

	const muts = req.muts;
	const view = getLoadedView(registry, req.headerSlot, req.chunkId);

	if (!view) {
		let queue = pendingMutations.get(req.chunkId);

		if (!queue) {
			queue = [];
			pendingMutations.set(req.chunkId, queue);
		}

		if (queue.length < MAX_PENDING_PER_CHUNK) {
			queue.push(req);
		}

		return;
	}

	_dirtyScratch.clear();
	for (let i = 0; i + 4 < muts.length; i += 5) {
		const dirty = lightMutate(
			registry,
			req.headerSlot,
			muts[i],
			muts[i + 1],
			muts[i + 2],
			muts[i + 3],
			muts[i + 4],
		);

		dirty.forEach((slot) => {
			_dirtyScratch.add(slot);
		});
	}

	postDirty(req.seq, _dirtyScratch, registry);
}

function handleAddEmission(req: LightAddEmissionRequest): void {
	const registry = state.registry;
	if (!registry) return;

	const view = getLoadedView(registry, req.headerSlot, req.chunkId);

	if (!view) return;

	const dirty = _dirtyScratch;
	dirty.clear();

	addLightAt(registry, view, req.x, req.y, req.z, req.level, dirty);

	postDirty(req.seq, dirty, registry);
}

function handleSkyReconcile(req: LightSkyReconcileRequest): void {
	if (!state.registry) return;
	const dirty = _dirtyScratch;
	dirty.clear();
	lightSkyReconcile(state.registry, req.headerSlot).forEach((slot) => {
		dirty.add(slot);
	});
	lightBlockReconcile(state.registry, req.headerSlot).forEach((slot) => {
		dirty.add(slot);
	});
	postDirty(req.seq, dirty, state.registry);
}

function handlePropagateDeferred(req: LightPropagateDeferredRequest): void {
	const registry = state.registry;
	if (!registry) return;

	const view = getLoadedView(registry, req.headerSlot, req.chunkId);

	if (!view) {
		if (pendingDeferredSeeds.size < MAX_PENDING_SEEDS) {
			pendingDeferredSeeds.set(req.chunkId, req);
		}
		return;
	}

	const dirty = propagateDeferred(registry, req.headerSlot, {
		queue: req.seedQueue,
		length: req.seedLength,
	});

	postDirty(req.seq, dirty, registry);
}

export const LightTaskHandlers = {
	handleInitLightShared,
	handleSetClosedFaceMask,
	handleRegisterChunk,
	handleRegisterChunkFields: registerChunkFields,
	handleRegisterChunkBatch,
	handleUnregisterChunk,
	handleUnregisterChunkBatch,
	handleUpdateBuffers,
	handleMutate,
	handleMutateBatch,
	handleAddEmission,
	handleSkyReconcile,
	handlePropagateDeferred,
	_resetStateForTests(): void {
		state.registry = null;
		pendingMutations.clear();
		pendingDeferredSeeds.clear();
	},
	_getRegistryForTests(): ChunkViewRegistry | null {
		return state.registry;
	},
};

export const LIGHT_HEADER_ROW_SIZE_EXPORT = LIGHT_HEADER_ROW_SIZE;
export const MAX_HEADER_SLOTS_EXPORT = MAX_HEADER_SLOTS;

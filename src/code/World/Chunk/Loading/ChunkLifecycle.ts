
export enum ResidencyState {
	Absent = 0,
	Scheduled = 1,
	Loading = 2,
	Loaded = 3,
	LodOnly = 4,
	Unloading = 5,
}

export enum MeshState {
	Clean = 0,
	Dirty = 1,
	Queued = 2,
	Building = 3,
	Superseded = 4,
}

export type ResidencyTransition =
	| "requestLoad"
	| "dispatchLoad"
	| "completeLoadVoxel"
	| "completeLoadFarLod"
	| "abandonLoadRequeue"
	| "abandonLoadTerminal"
	| "requestUnload"
	| "completeUnload";

export type MeshTransition =
	| "markDirty"
	| "queueRemesh"
	| "beginRemesh"
	| "completeRemesh"
	| "rerunAfterInflight";

export interface ChunkLifecycleView {
	isTerrainScheduled: boolean;
	isLoaded: boolean;
	hasVoxelData: boolean;
	isDirty: boolean;
	remeshQueued: boolean;
	rerunRemeshAfterInflight: boolean;
}

export interface LoadRequest {
	desiredLod: number;
	revision: number;
	includeVoxelData?: boolean;
}

export interface ChunkLifecycleQueries {
	isQueuedForLoad(view: ChunkLifecycleView): boolean;
	isLoadInFlight(view: ChunkLifecycleView): boolean;
	isGenerating(view: ChunkLifecycleView): boolean;
	isUnloading(view: ChunkLifecycleView): boolean;
	isRemeshInFlight?(view: ChunkLifecycleView): boolean;
}

export interface ChunkLifecycleHost extends ChunkLifecycleQueries {
	enqueueLoad(view: ChunkLifecycleView, request?: LoadRequest): void;
	moveLoadToInFlight(view: ChunkLifecycleView): void;
	moveInFlightToLoad(view: ChunkLifecycleView): void;
	clearInFlight(view: ChunkLifecycleView): void;
	dropFromLoadPath(view: ChunkLifecycleView): void;
	discardQueuedLoad(view: ChunkLifecycleView): void;
	enqueueUnload(view: ChunkLifecycleView): void;
	dequeueUnload(view: ChunkLifecycleView): void;
}


export function nextResidencyState(
	from: ResidencyState,
	transition: ResidencyTransition,
): ResidencyState | null {
	switch (transition) {
		case "requestLoad":
			return from === ResidencyState.Absent ? ResidencyState.Scheduled : null;
		case "dispatchLoad":
			return from === ResidencyState.Scheduled ? ResidencyState.Loading : null;
		case "completeLoadVoxel":
			return from === ResidencyState.Loading ? ResidencyState.Loaded : null;
		case "completeLoadFarLod":
			return from === ResidencyState.Loading ? ResidencyState.LodOnly : null;
		case "abandonLoadRequeue":
			return from === ResidencyState.Loading ? ResidencyState.Scheduled : null;
		case "abandonLoadTerminal":
			return from === ResidencyState.Loading ? ResidencyState.Absent : null;
		case "requestUnload":
			return from === ResidencyState.Scheduled ||
				from === ResidencyState.Loading ||
				from === ResidencyState.Loaded ||
				from === ResidencyState.LodOnly
				? ResidencyState.Unloading
				: null;
		case "completeUnload":
			return from === ResidencyState.Unloading ? ResidencyState.Absent : null;
		default:
			return null;
	}
}

export function nextMeshState(
	from: MeshState,
	transition: MeshTransition,
): MeshState | null {
	switch (transition) {
		case "markDirty":
			if (from === MeshState.Building) return MeshState.Superseded;
			if (from === MeshState.Queued) return MeshState.Queued;
			if (from === MeshState.Superseded) return MeshState.Superseded;
			return MeshState.Dirty;
		case "queueRemesh":
			return from === MeshState.Clean || from === MeshState.Dirty
				? MeshState.Queued
				: null;
		case "beginRemesh":
			return from === MeshState.Queued ? MeshState.Building : null;
		case "completeRemesh":
			if (from === MeshState.Queued || from === MeshState.Building) {
				return MeshState.Clean;
			}
			if (from === MeshState.Superseded) return MeshState.Superseded;
			return null;
		case "rerunAfterInflight":
			return from === MeshState.Superseded ? MeshState.Queued : null;
		default:
			return null;
	}
}


export function deriveResidencyState(
	view: ChunkLifecycleView,
	host: ChunkLifecycleQueries,
): ResidencyState {
	if (host.isUnloading(view)) {
		return ResidencyState.Unloading;
	}

	if (view.isLoaded) {
		return view.hasVoxelData ? ResidencyState.Loaded : ResidencyState.LodOnly;
	}

	if (!view.isTerrainScheduled) {
		return ResidencyState.Absent;
	}

	return host.isLoadInFlight(view) || host.isGenerating(view)
		? ResidencyState.Loading
		: ResidencyState.Scheduled;
}

export function deriveMeshState(
	view: ChunkLifecycleView,
	host?: ChunkLifecycleQueries,
): MeshState {
	if (view.rerunRemeshAfterInflight) return MeshState.Superseded;
	if (view.remeshQueued) {
		return host?.isRemeshInFlight?.(view)
			? MeshState.Building
			: MeshState.Queued;
	}
	return view.isDirty ? MeshState.Dirty : MeshState.Clean;
}

export function findResidencyInvariantViolation(
	view: ChunkLifecycleView,
	host: ChunkLifecycleQueries,
): string | null {
	const queued = host.isQueuedForLoad(view);
	const inFlight = host.isLoadInFlight(view);
	const generating = host.isGenerating(view);
	const unloading = host.isUnloading(view);

	const activeLoadLocationCount =
		Number(queued) + Number(inFlight) + Number(generating);

	if (unloading) {
		if (queued || inFlight || generating) {
			return "Unloading while still present in the load path";
		}

		if (view.isTerrainScheduled) {
			return "Unloading but isTerrainScheduled is still set";
		}

		return null;
	}

	if (view.isLoaded) {
		if (view.isTerrainScheduled) {
			return "Loaded but isTerrainScheduled is still set";
		}

		if (queued || inFlight || generating) {
			return "Loaded but still present in the load path";
		}

		return null;
	}

	if (!view.isTerrainScheduled) {
		if (queued) {
			return "Not scheduled but still present in the load queue";
		}

		if (inFlight) {
			return "Not scheduled but still marked as an in-flight load";
		}

		if (generating) {
			return "Not scheduled but still queued for worker generation";
		}

		return null;
	}

	if (activeLoadLocationCount === 0) {
		return "Scheduled but absent from the load queue, in-flight set, and generation queue (orphan)";
	}

	if (activeLoadLocationCount > 1) {
		return "Scheduled load is present in multiple load-path locations";
	}

	return null;
}

export interface ResidencyInvariantViolation {
	view: ChunkLifecycleView;
	reason: string;
}

export function surveyResidencyInvariants(
	chunks: Iterable<ChunkLifecycleView>,
	host: ChunkLifecycleQueries,
	limit = 32,
): { count: number; samples: ResidencyInvariantViolation[] } {
	const sampleLimit =
		Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;

	let count = 0;
	const samples: ResidencyInvariantViolation[] = [];

	for (const view of chunks) {
		const reason = findResidencyInvariantViolation(view, host);

		if (reason === null) {
			continue;
		}

		count++;

		if (samples.length < sampleLimit) {
			samples.push({ view, reason });
		}
	}

	return { count, samples };
}


let activeHost: ChunkLifecycleHost | null = null;
let activeQueries: ChunkLifecycleQueries | null = null;
let strict = false;

export function setChunkLifecycleHost(host: ChunkLifecycleHost | null): void {
	activeHost = host;
	activeQueries = host;
}

export function getChunkLifecycleQueries(): ChunkLifecycleQueries | null {
	return activeQueries;
}

export function setChunkLifecycleStrict(value: boolean): void {
	strict = value;
}

export function hasChunkLifecycleHost(): boolean {
	return activeHost !== null;
}

function reportIllegal(
	transition: ResidencyTransition | MeshTransition,
	from: number,
): void {
	const msg =
		`[ChunkLifecycle] illegal transition "${transition}" from state ${from}. ` +
		`No action taken.`;
	if (strict) {
		throw new Error(msg);
	}
	console.error(msg);
}

function writeResidencyBooleans(
	view: ChunkLifecycleView,
	state: ResidencyState,
): void {
	switch (state) {
		case ResidencyState.Absent:
			view.isTerrainScheduled = false;
			view.isLoaded = false;
			break;
		case ResidencyState.Scheduled:
			view.isTerrainScheduled = true;
			view.isLoaded = false;
			break;
		case ResidencyState.Loading:
			view.isTerrainScheduled = true;
			view.isLoaded = false;
			break;
		case ResidencyState.Loaded:
		case ResidencyState.LodOnly:
			view.isTerrainScheduled = false;
			view.isLoaded = true;
			break;
		case ResidencyState.Unloading:
			view.isTerrainScheduled = false;
			break;
	}
}

function requireHost(): ChunkLifecycleHost {
	if (activeHost === null) {
		throw new Error(
			"[ChunkLifecycle] no host set — call setChunkLifecycleHost() first.",
		);
	}
	return activeHost;
}

export const ChunkLifecycle = {

	requestLoad(view: ChunkLifecycleView, request?: LoadRequest): ResidencyState {
		const host = requireHost();
		const includeVoxelData =
			request?.includeVoxelData ?? (request ? request.desiredLod <= 1 : true);
		if (view.isLoaded && (!includeVoxelData || view.hasVoxelData)) {
			return deriveResidencyState(view, host);
		}

		host.enqueueLoad(view, request);
		writeResidencyBooleans(view, ResidencyState.Scheduled);

		return ResidencyState.Scheduled;
	},

	dispatchLoad(view: ChunkLifecycleView): ResidencyState {
		const host = requireHost();
		const cur = deriveResidencyState(view, host);
		if (cur === ResidencyState.Loading) return cur;
		const next = nextResidencyState(cur, "dispatchLoad");
		if (next === null) {
			reportIllegal("dispatchLoad", cur);
			return cur;
		}

		host.moveLoadToInFlight(view);
		writeResidencyBooleans(view, next);

		return next;
	},

	completeLoad(view: ChunkLifecycleView): ResidencyState {
		const host = requireHost();
		const cur = deriveResidencyState(view, host);

		if (cur === ResidencyState.Loaded || cur === ResidencyState.LodOnly) {
			host.clearInFlight(view);
			writeResidencyBooleans(view, cur);
			return cur;
		}

		const transition: ResidencyTransition = view.hasVoxelData
			? "completeLoadVoxel"
			: "completeLoadFarLod";
		const next = nextResidencyState(cur, transition);
		if (next === null) {
			reportIllegal(transition, cur);
			return cur;
		}
		host.clearInFlight(view);
		writeResidencyBooleans(view, next);

		return next;
	},

	abandonLoad(
		view: ChunkLifecycleView,
		mode: "requeue" | "terminal",
	): ResidencyState {
		const host = requireHost();
		const cur = deriveResidencyState(view, host);
		const transition: ResidencyTransition =
			mode === "requeue" ? "abandonLoadRequeue" : "abandonLoadTerminal";
		const next = nextResidencyState(cur, transition);
		if (next === null) {
			reportIllegal(transition, cur);
			return cur;
		}

		if (mode === "requeue") {
			host.moveInFlightToLoad(view);
		} else {
			host.clearInFlight(view);
		}

		writeResidencyBooleans(view, next);
		return next;
	},

	requestUnload(view: ChunkLifecycleView): ResidencyState {
		const host = requireHost();
		const cur = deriveResidencyState(view, host);
		if (cur === ResidencyState.Unloading || cur === ResidencyState.Absent) {
			return cur;
		}
		const next = nextResidencyState(cur, "requestUnload");
		if (next === null) {
			reportIllegal("requestUnload", cur);
			return cur;
		}

		host.dropFromLoadPath(view);
		host.enqueueUnload(view);
		writeResidencyBooleans(view, next);

		return next;
	},

	cullQueuedLoad(view: ChunkLifecycleView): ResidencyState {
		const host = requireHost();
		host.discardQueuedLoad(view);
		writeResidencyBooleans(view, ResidencyState.Absent);
		return ResidencyState.Absent;
	},

	completeUnload(view: ChunkLifecycleView): ResidencyState {
		const host = requireHost();
		const cur = deriveResidencyState(view, host);
		if (cur === ResidencyState.Absent) return cur;
		const next = nextResidencyState(cur, "completeUnload");
		if (next === null) {
			reportIllegal("completeUnload", cur);
			return cur;
		}

		host.dequeueUnload(view);
		writeResidencyBooleans(view, next);
		view.isDirty = false;
		view.remeshQueued = false;
		view.rerunRemeshAfterInflight = false;
		return next;
	},


	markDirty(view: ChunkLifecycleView): MeshState {
		const cur = deriveMeshState(view, activeQueries ?? undefined);
		const next = nextMeshState(cur, "markDirty");
		if (next === null) {
			reportIllegal("markDirty", cur);
			return cur;
		}
		view.isDirty = true;
		if (next === MeshState.Superseded) {
			view.rerunRemeshAfterInflight = true;
		}
		return next;
	},

	queueRemesh(view: ChunkLifecycleView): MeshState {
		const cur = deriveMeshState(view, activeQueries ?? undefined);
		if (
			cur === MeshState.Queued ||
			cur === MeshState.Building ||
			cur === MeshState.Superseded
		) {
			return cur;
		}
		const next = nextMeshState(cur, "queueRemesh");
		if (next === null) {
			reportIllegal("queueRemesh", cur);
			return cur;
		}
		view.isDirty = true;
		view.remeshQueued = true;
		return next;
	},

	beginRemesh(view: ChunkLifecycleView): MeshState {
		const cur = deriveMeshState(view, activeQueries ?? undefined);
		if (cur === MeshState.Building) return cur;
		const next = nextMeshState(cur, "beginRemesh");
		if (next === null) {
			reportIllegal("beginRemesh", cur);
			return cur;
		}

		return next;
	},

	completeRemesh(view: ChunkLifecycleView): MeshState {
		const cur = deriveMeshState(view, activeQueries ?? undefined);
		if (cur === MeshState.Clean) return cur;
		const next = nextMeshState(cur, "completeRemesh");
		if (next === null) {
			reportIllegal("completeRemesh", cur);
			return cur;
		}
		view.isDirty = false;
		view.remeshQueued = false;
		return next;
	},

	rerunAfterInflight(view: ChunkLifecycleView): MeshState {
		const cur = deriveMeshState(view, activeQueries ?? undefined);
		const next = nextMeshState(cur, "rerunAfterInflight");
		if (next === null) {
			reportIllegal("rerunAfterInflight", cur);
			return cur;
		}
		view.rerunRemeshAfterInflight = false;
		view.remeshQueued = true;
		return next;
	},
};

export function notifyResidencyLoadComplete(view: ChunkLifecycleView): boolean {
	const host = activeHost;
	if (host === null) return false;
	const cur = deriveResidencyState(view, host);
	if (
		cur === ResidencyState.Loading ||
		cur === ResidencyState.Loaded ||
		cur === ResidencyState.LodOnly
	) {
		ChunkLifecycle.completeLoad(view);
		return true;
	}
	return false;
}

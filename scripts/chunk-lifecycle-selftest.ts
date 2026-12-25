import {
	ChunkLifecycle,
	type ChunkLifecycleHost,
	type ChunkLifecycleView,
	deriveMeshState,
	deriveResidencyState,
	findResidencyInvariantViolation,
	hasChunkLifecycleHost,
	MeshState,
	nextMeshState,
	nextResidencyState,
	notifyResidencyLoadComplete,
	ResidencyState,
	setChunkLifecycleHost,
	setChunkLifecycleStrict,
	surveyResidencyInvariants,
} from "../src/code/World/Chunk/Loading/ChunkLifecycle.js";

let failures = 0;

function check(name: string, cond: boolean, detail = ""): void {
	if (cond) {
		console.log(`PASS ${name}`);
	} else {
		failures++;
		console.error(`FAIL ${name} ${detail}`);
	}
}

class MockHost implements ChunkLifecycleHost {
	queued = new Set<ChunkLifecycleView>();
	inFlight = new Set<ChunkLifecycleView>();
	generating = new Set<ChunkLifecycleView>();
	unloading = new Set<ChunkLifecycleView>();
	remeshInFlight = new Set<ChunkLifecycleView>();

	isQueuedForLoad(v: ChunkLifecycleView): boolean {
		return this.queued.has(v);
	}
	isLoadInFlight(v: ChunkLifecycleView): boolean {
		return this.inFlight.has(v);
	}
	isGenerating(v: ChunkLifecycleView): boolean {
		return this.generating.has(v);
	}
	isUnloading(v: ChunkLifecycleView): boolean {
		return this.unloading.has(v);
	}
	isRemeshInFlight(v: ChunkLifecycleView): boolean {
		return this.remeshInFlight.has(v);
	}

	enqueueLoad(v: ChunkLifecycleView): void {
		this.queued.add(v);
		v.isTerrainScheduled = true;
	}
	moveLoadToInFlight(v: ChunkLifecycleView): void {
		this.queued.delete(v);
		this.inFlight.add(v);
	}
	moveInFlightToLoad(v: ChunkLifecycleView): void {
		this.inFlight.delete(v);
		this.queued.add(v);
	}
	clearInFlight(v: ChunkLifecycleView): void {
		this.inFlight.delete(v);
	}
	dropFromLoadPath(v: ChunkLifecycleView): void {
		this.queued.delete(v);
		this.inFlight.delete(v);
	}
	discardQueuedLoad(v: ChunkLifecycleView): void {
		this.queued.delete(v);
	}
	enqueueUnload(v: ChunkLifecycleView): void {
		this.unloading.add(v);
	}
	dequeueUnload(v: ChunkLifecycleView): void {
		this.unloading.delete(v);
	}
}

function makeView(): ChunkLifecycleView {
	return {
		isTerrainScheduled: false,
		isLoaded: false,
		hasVoxelData: false,
		isDirty: false,
		remeshQueued: false,
		rerunRemeshAfterInflight: false,
	};
}

{
	const R = ResidencyState;
	const legal: Array<[ResidencyState, string, ResidencyState]> = [
		[R.Absent, "requestLoad", R.Scheduled],
		[R.Scheduled, "dispatchLoad", R.Loading],
		[R.Scheduled, "requestUnload", R.Unloading],
		[R.Loading, "completeLoadVoxel", R.Loaded],
		[R.Loading, "completeLoadFarLod", R.LodOnly],
		[R.Loading, "abandonLoadRequeue", R.Scheduled],
		[R.Loading, "abandonLoadTerminal", R.Absent],
		[R.Loading, "requestUnload", R.Unloading],
		[R.Loaded, "requestUnload", R.Unloading],
		[R.LodOnly, "requestUnload", R.Unloading],
		[R.Unloading, "completeUnload", R.Absent],
	];
	const legalMap = new Map<string, ResidencyState>();
	for (const [from, t, to] of legal) {
		legalMap.set(`${from}|${t}`, to);
	}

	const transitions = [
		"requestLoad",
		"dispatchLoad",
		"completeLoadVoxel",
		"completeLoadFarLod",
		"abandonLoadRequeue",
		"abandonLoadTerminal",
		"requestUnload",
		"completeUnload",
	];
	const states = [
		R.Absent,
		R.Scheduled,
		R.Loading,
		R.Loaded,
		R.LodOnly,
		R.Unloading,
	];

	let legalOk = true;
	let illegalOk = true;
	for (const from of states) {
		for (const t of transitions) {
			const got = nextResidencyState(from, t as never);
			const expected = legalMap.get(`${from}|${t}`);
			if (expected !== undefined) {
				if (got !== expected) legalOk = false;
			} else if (got !== null) {
				illegalOk = false;
			}
		}
	}
	check(
		"residency table: all legal transitions map to the right target",
		legalOk,
	);
	check("residency table: every unlisted pair is illegal (null)", illegalOk);
}

{
	const M = MeshState;
	const legal: Array<[MeshState, string, MeshState]> = [
		[M.Clean, "markDirty", M.Dirty],
		[M.Dirty, "markDirty", M.Dirty],
		[M.Dirty, "queueRemesh", M.Queued],
		[M.Clean, "queueRemesh", M.Queued],
		[M.Queued, "markDirty", M.Queued],
		[M.Queued, "beginRemesh", M.Building],
		[M.Building, "markDirty", M.Superseded],
		[M.Superseded, "markDirty", M.Superseded],
		[M.Building, "completeRemesh", M.Clean],
		[M.Queued, "completeRemesh", M.Clean],
		[M.Superseded, "completeRemesh", M.Superseded],
		[M.Superseded, "rerunAfterInflight", M.Queued],
	];
	const legalMap = new Map<string, MeshState>();
	for (const [from, t, to] of legal) legalMap.set(`${from}|${t}`, to);

	const transitions = [
		"markDirty",
		"queueRemesh",
		"beginRemesh",
		"completeRemesh",
		"rerunAfterInflight",
	];
	const states = [M.Clean, M.Dirty, M.Queued, M.Building, M.Superseded];

	let legalOk = true;
	let illegalOk = true;
	for (const from of states) {
		for (const t of transitions) {
			const got = nextMeshState(from, t as never);
			const expected = legalMap.get(`${from}|${t}`);
			if (expected !== undefined) {
				if (got !== expected) legalOk = false;
			} else if (got !== null) {
				illegalOk = false;
			}
		}
	}
	check("mesh table: all legal transitions map to the right target", legalOk);
	check("mesh table: every unlisted pair is illegal (null)", illegalOk);
}

setChunkLifecycleStrict(false);
{
	const host = new MockHost();
	setChunkLifecycleHost(host);
	const v = makeView();

	check(
		"owner: fresh view derives Absent",
		deriveResidencyState(v, host) === ResidencyState.Absent,
	);

	ChunkLifecycle.requestLoad(v);
	check(
		"owner: requestLoad → Scheduled",
		deriveResidencyState(v, host) === ResidencyState.Scheduled,
	);
	check("owner: requestLoad enqueued", host.isQueuedForLoad(v));
	check(
		"owner: requestLoad set isTerrainScheduled",
		v.isTerrainScheduled === true,
	);

	ChunkLifecycle.requestLoad(v);
	check(
		"owner: requestLoad idempotent (still Scheduled)",
		deriveResidencyState(v, host) === ResidencyState.Scheduled,
	);

	ChunkLifecycle.dispatchLoad(v);
	check(
		"owner: dispatchLoad → Loading",
		deriveResidencyState(v, host) === ResidencyState.Loading,
	);
	check(
		"owner: dispatchLoad moved to in-flight",
		host.isLoadInFlight(v) && !host.isQueuedForLoad(v),
	);

	v.hasVoxelData = true;
	ChunkLifecycle.completeLoad(v);
	check(
		"owner: completeLoad(voxel) → Loaded",
		deriveResidencyState(v, host) === ResidencyState.Loaded,
	);
	check("owner: completeLoad cleared in-flight", !host.isLoadInFlight(v));
	check(
		"owner: completeLoad set isLoaded + cleared scheduled",
		v.isLoaded && !v.isTerrainScheduled,
	);
	check(
		"owner: loaded chunk has no invariant violation",
		findResidencyInvariantViolation(v, host) === null,
	);
}

{
	const host = new MockHost();
	setChunkLifecycleHost(host);
	const v = makeView();
	ChunkLifecycle.requestLoad(v);
	ChunkLifecycle.dispatchLoad(v);
	ChunkLifecycle.completeLoad(v);
	check(
		"owner: completeLoad(farLod) → LodOnly",
		deriveResidencyState(v, host) === ResidencyState.LodOnly,
	);
	check("owner: LodOnly is isLoaded", v.isLoaded === true);
}

{
	const host = new MockHost();
	setChunkLifecycleHost(host);
	const v = makeView();
	ChunkLifecycle.requestLoad(v);
	ChunkLifecycle.dispatchLoad(v);
	ChunkLifecycle.abandonLoad(v, "requeue");
	check(
		"owner: abandonLoad(requeue) → Scheduled",
		deriveResidencyState(v, host) === ResidencyState.Scheduled,
	);
	check(
		"owner: abandonLoad(requeue) back on load queue",
		host.isQueuedForLoad(v) && !host.isLoadInFlight(v),
	);
	check(
		"owner: requeued chunk has no invariant violation",
		findResidencyInvariantViolation(v, host) === null,
	);
}
{
	const host = new MockHost();
	setChunkLifecycleHost(host);
	const v = makeView();
	ChunkLifecycle.requestLoad(v);
	ChunkLifecycle.dispatchLoad(v);
	ChunkLifecycle.abandonLoad(v, "terminal");
	check(
		"owner: abandonLoad(terminal) → Absent",
		deriveResidencyState(v, host) === ResidencyState.Absent,
	);
	check(
		"owner: abandonLoad(terminal) cleared scheduled + in-flight",
		!v.isTerrainScheduled && !host.isLoadInFlight(v),
	);
}

for (const withVoxel of [true, false]) {
	const host = new MockHost();
	setChunkLifecycleHost(host);
	const v = makeView();
	ChunkLifecycle.requestLoad(v);
	ChunkLifecycle.dispatchLoad(v);
	v.hasVoxelData = withVoxel;
	ChunkLifecycle.completeLoad(v);
	ChunkLifecycle.requestUnload(v);
	check(
		`owner: requestUnload from ${withVoxel ? "Loaded" : "LodOnly"} → Unloading`,
		deriveResidencyState(v, host) === ResidencyState.Unloading,
	);
	check(
		"owner: requestUnload dropped from load path + enqueued unload",
		!host.isQueuedForLoad(v) && !host.isLoadInFlight(v) && host.isUnloading(v),
	);
	ChunkLifecycle.completeUnload(v);
	check(
		"owner: completeUnload → Absent",
		deriveResidencyState(v, host) === ResidencyState.Absent,
	);
	check(
		"owner: completeUnload cleared all flags",
		!v.isLoaded &&
			!v.isTerrainScheduled &&
			!v.isDirty &&
			!v.remeshQueued &&
			!v.rerunRemeshAfterInflight,
	);
}

{
	const host = new MockHost();
	setChunkLifecycleHost(host);
	const v = makeView();
	ChunkLifecycle.requestLoad(v);
	ChunkLifecycle.requestUnload(v);
	check(
		"owner: unload of a Scheduled chunk → Unloading",
		deriveResidencyState(v, host) === ResidencyState.Unloading,
	);
	ChunkLifecycle.requestLoad(v);
	check(
		"owner: requestLoad during Unloading is a no-op (unload wins)",
		deriveResidencyState(v, host) === ResidencyState.Unloading,
	);
}

{
	const host = new MockHost();
	setChunkLifecycleHost(host);
	const v = makeView();

	check(
		"mesh: fresh view derives Clean",
		deriveMeshState(v, host) === MeshState.Clean,
	);
	ChunkLifecycle.markDirty(v);
	check(
		"mesh: markDirty → Dirty",
		deriveMeshState(v, host) === MeshState.Dirty,
	);
	ChunkLifecycle.queueRemesh(v);
	check(
		"mesh: queueRemesh → Queued",
		deriveMeshState(v, host) === MeshState.Queued,
	);
	ChunkLifecycle.markDirty(v);
	check(
		"mesh: markDirty while Queued coalesces (stays Queued)",
		deriveMeshState(v, host) === MeshState.Queued,
	);
	ChunkLifecycle.beginRemesh(v);
	host.remeshInFlight.add(v);
	check(
		"mesh: beginRemesh → Building",
		deriveMeshState(v, host) === MeshState.Building,
	);
	ChunkLifecycle.markDirty(v);
	check(
		"mesh: markDirty while Building → Superseded",
		deriveMeshState(v, host) === MeshState.Superseded,
	);
	check(
		"mesh: Superseded set rerunRemeshAfterInflight",
		v.rerunRemeshAfterInflight === true,
	);
	ChunkLifecycle.rerunAfterInflight(v);
	host.remeshInFlight.delete(v);
	check(
		"mesh: rerunAfterInflight → Queued",
		deriveMeshState(v, host) === MeshState.Queued,
	);
	check("mesh: rerun cleared the latch", v.rerunRemeshAfterInflight === false);
	ChunkLifecycle.completeRemesh(v);
	check(
		"mesh: completeRemesh → Clean",
		deriveMeshState(v, host) === MeshState.Clean,
	);
	check(
		"mesh: completeRemesh cleared dirty + queued",
		!v.isDirty && !v.remeshQueued,
	);
}

{
	const host = new MockHost();
	setChunkLifecycleHost(host);
	const v = makeView();
	v.isTerrainScheduled = true;
	const violation = findResidencyInvariantViolation(v, host);
	check(
		"invariant: orphan shape is flagged",
		typeof violation === "string" && violation.includes("orphan"),
		String(violation),
	);

	host.queued.add(v);
	check(
		"invariant: healthy Scheduled chunk is not flagged",
		findResidencyInvariantViolation(v, host) === null,
	);
}

{
	const host = new MockHost();
	setChunkLifecycleHost(host);
	const v = makeView();
	setChunkLifecycleStrict(true);
	let threw = false;
	try {
		ChunkLifecycle.completeLoad(v);
	} catch {
		threw = true;
	}
	check("strict: illegal transition throws", threw);
	setChunkLifecycleStrict(false);

	const before = deriveResidencyState(v, host);
	ChunkLifecycle.completeLoad(v);
	check(
		"non-strict: illegal transition is a no-op",
		deriveResidencyState(v, host) === before &&
			before === ResidencyState.Absent,
	);
}

{
	const host = new MockHost();
	const healthy = makeView();
	healthy.isTerrainScheduled = true;
	host.queued.add(healthy);
	const orphan = makeView();
	orphan.isTerrainScheduled = true;

	const result = surveyResidencyInvariants([healthy, orphan], host);
	check(
		"survey: counts exactly the one orphan",
		result.count === 1,
		`count=${result.count}`,
	);
	check(
		"survey: retains a bounded sample",
		result.samples.length === 1 && result.samples[0].view === orphan,
	);

	const many: ChunkLifecycleView[] = [];
	for (let i = 0; i < 10; i++) {
		const v = makeView();
		v.isTerrainScheduled = true;
		many.push(v);
	}
	const capped = surveyResidencyInvariants(many, host, 3);
	check(
		"survey: count is total, samples are capped",
		capped.count === 10 && capped.samples.length === 3,
	);
}

{
	const host = new MockHost();
	setChunkLifecycleHost(host);

	const loaded = makeView();
	loaded.isLoaded = true;
	loaded.hasVoxelData = true;
	ChunkLifecycle.requestLoad(loaded, {
		desiredLod: 0,
		revision: 1,
		includeVoxelData: true,
	});
	check(
		"requestLoad: Loaded chunk is not re-requested",
		!host.isQueuedForLoad(loaded) &&
			deriveResidencyState(loaded, host) === ResidencyState.Loaded,
	);

	const lodOnlyNoVoxel = makeView();
	lodOnlyNoVoxel.isLoaded = true;
	lodOnlyNoVoxel.hasVoxelData = false;
	ChunkLifecycle.requestLoad(lodOnlyNoVoxel, {
		desiredLod: 3,
		revision: 1,
		includeVoxelData: false,
	});
	check(
		"requestLoad: LodOnly + includeVoxelData=false is not re-requested",
		!host.isQueuedForLoad(lodOnlyNoVoxel),
	);

	const lodOnlyWantVoxel = makeView();
	lodOnlyWantVoxel.isLoaded = true;
	lodOnlyWantVoxel.hasVoxelData = false;
	ChunkLifecycle.requestLoad(lodOnlyWantVoxel, {
		desiredLod: 0,
		revision: 1,
		includeVoxelData: true,
	});
	check(
		"requestLoad: LodOnly + includeVoxelData=true IS re-requested",
		host.isQueuedForLoad(lodOnlyWantVoxel) &&
			lodOnlyWantVoxel.isTerrainScheduled,
	);

	const absent = makeView();
	ChunkLifecycle.requestLoad(absent, { desiredLod: 0, revision: 1 });
	check(
		"requestLoad: Absent chunk is enqueued",
		host.isQueuedForLoad(absent) &&
			deriveResidencyState(absent, host) === ResidencyState.Scheduled,
	);
}

{
	const host = new MockHost();
	setChunkLifecycleHost(host);
	const v = makeView();

	ChunkLifecycle.markDirty(v);
	ChunkLifecycle.queueRemesh(v);
	ChunkLifecycle.beginRemesh(v);
	host.remeshInFlight.add(v);
	ChunkLifecycle.markDirty(v);
	check(
		"mesh: superseded latches rerun",
		v.rerunRemeshAfterInflight === true &&
			deriveMeshState(v, host) === MeshState.Superseded,
	);

	ChunkLifecycle.completeRemesh(v);
	check(
		"mesh: completeRemesh on Superseded applies (dirty/queued clear)",
		!v.isDirty && !v.remeshQueued,
	);
	check(
		"mesh: completeRemesh on Superseded PRESERVES the rerun latch",
		v.rerunRemeshAfterInflight === true &&
			deriveMeshState(v, host) === MeshState.Superseded,
	);

	host.remeshInFlight.delete(v);
	ChunkLifecycle.rerunAfterInflight(v);
	check(
		"mesh: rerunAfterInflight re-queues and clears the latch",
		v.remeshQueued === true &&
			v.rerunRemeshAfterInflight === false &&
			deriveMeshState(v, host) === MeshState.Queued,
	);
}

{
	const host = new MockHost();
	setChunkLifecycleHost(host);
	setChunkLifecycleStrict(true);
	let quiet = true;
	try {
		const q = makeView();
		ChunkLifecycle.markDirty(q);
		ChunkLifecycle.queueRemesh(q);
		ChunkLifecycle.queueRemesh(q);
		quiet &&= deriveMeshState(q, host) === MeshState.Queued;

		const b = makeView();
		ChunkLifecycle.markDirty(b);
		ChunkLifecycle.queueRemesh(b);
		ChunkLifecycle.beginRemesh(b);
		host.remeshInFlight.add(b);
		ChunkLifecycle.queueRemesh(b);
		quiet &&= deriveMeshState(b, host) === MeshState.Building;
		ChunkLifecycle.beginRemesh(b);
		quiet &&= deriveMeshState(b, host) === MeshState.Building;

		ChunkLifecycle.markDirty(b);
		ChunkLifecycle.queueRemesh(b);
		quiet &&= deriveMeshState(b, host) === MeshState.Superseded;

		const c = makeView();
		ChunkLifecycle.markDirty(c);
		ChunkLifecycle.queueRemesh(c);
		ChunkLifecycle.completeRemesh(c);
		ChunkLifecycle.completeRemesh(c);
		quiet &&= deriveMeshState(c, host) === MeshState.Clean;

		const u = makeView();
		ChunkLifecycle.requestLoad(u);
		ChunkLifecycle.dispatchLoad(u);
		ChunkLifecycle.requestUnload(u);
		ChunkLifecycle.completeUnload(u);
		ChunkLifecycle.completeUnload(u);
		quiet &&= deriveResidencyState(u, host) === ResidencyState.Absent;
	} catch {
		quiet = false;
	}
	check("total commands: coalesce/idempotent paths are silent in strict", quiet);
	setChunkLifecycleStrict(false);
}

{
	const host = new MockHost();
	setChunkLifecycleHost(host);
	check("notify: host is wired", hasChunkLifecycleHost());

	const v = makeView();
	ChunkLifecycle.requestLoad(v);
	ChunkLifecycle.dispatchLoad(v);
	v.hasVoxelData = true;
	check(
		"notify: Loading completes (true)",
		notifyResidencyLoadComplete(v) === true,
	);
	check(
		"notify: completed chunk is Loaded",
		deriveResidencyState(v, host) === ResidencyState.Loaded,
	);

	check(
		"notify: Loaded is idempotent (true)",
		notifyResidencyLoadComplete(v) === true,
	);

	const stale = makeView();
	check(
		"notify: Absent is not completable (false)",
		notifyResidencyLoadComplete(stale) === false,
	);

	setChunkLifecycleHost(null);
	check(
		"notify: no host (false)",
		notifyResidencyLoadComplete(makeView()) === false,
	);
	check("notify: host unwired", !hasChunkLifecycleHost());
	setChunkLifecycleHost(host);
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
if (failures > 0) {
	throw new Error(`${failures} chunk-lifecycle self-test failure(s)`);
}

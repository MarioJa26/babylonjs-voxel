export const SETTING_PARAMS = {
	// --- World Generation & Loading ---
	RENDER_DISTANCE: 3,
	VERTICAL_RENDER_DISTANCE: 5,
	// Max chunks below y=0 that render caves while on the surface.
	// While isInCave, the cave-mode rule set widens this instead.
	CAVE_VERTICAL_RENDER_DISTANCE: 2,
	// Radius (blocks) around the player in which factory machines tick and
	// their belt item markers render. Default is 2x the original 16; cost
	// scales with the cube of this, so it is player-adjustable (8..48).
	MACHINE_SCAN_RADIUS: 32,
	// Independent radius for the 2D item markers above belts. 0 hides them.
	BELT_MARKER_RADIUS: 128,
	MIN_CHUNK_Y: -32,
	MAX_CHUNK_HEIGHT: 64,
	CHUNK_UNLOAD_DISTANCE_BUFFER: 1, // How many extra chunks to keep before unloading
	// 0 = auto (render-distance based), >0 = explicit per-cycle cap
	CHUNK_LOAD_BATCH_LIMIT: 255,
	CHUNK_UNLOAD_BATCH_LIMIT: 255,
	// Soft budget used by chunk loading scheduler to decide whether to continue
	// work in microtasks or yield to next frame.
	CHUNK_LOADING_FRAME_BUDGET_MS: 2.0,
	VERTICAL_CHUNK_CULLING_FACTOR: 6, // Multiplier for CHUNK_SIZE to cull chunks above/below terrain
	CAMERA_FOV: 90, // Default camera field of view in degrees

	// --- LOD Settings ---
	LOD_0_OFFSET: 0,
	LOD_1_OFFSET: 2,
	LOD_2_OFFSET: 4,
	LOD_3_OFFSET: 6,
	// Geometric downsampling begins at LOD4 (step = 1 << (lod - 3)).
	LOD_4_OFFSET: 10,
	LOD_5_OFFSET: 18,
	LOD_VERTICAL_0_OFFSET: 0,
	LOD_VERTICAL_1_OFFSET: 2,
	LOD_VERTICAL_2_OFFSET: 4,
	LOD_VERTICAL_3_OFFSET: 6,
	LOD_VERTICAL_4_OFFSET: 8,
	LOD_VERTICAL_5_OFFSET: 12,
	LOD_PRECOMPUTE_HORIZONTAL_OFFSET: 14,
	LOD_PRECOMPUTE_VERTICAL_OFFSET: 4,

	DISTANT_RENDER_DISTANCE: 128, //128,
	// Far-tile LOD system (LOD6-9): real decimated voxel geometry out to this
	// many chunks in every direction. 0 disables far tiles.
	//
	// PERF: this is the dominant view-distance cost. It sets the horizon in
	// blocks (chunks * 32), which drives MapFog's fogEnd and the camera far
	// plane, so it shrinks geometry AND the horizon together. Resident cost
	// grows superlinearly with it (ring widths double per ladder level), and
	// nothing frustum-culls far tiles, so every resident face is submitted
	// every frame in all 360 degrees. 256 still puts the horizon past
	// complete fog saturation (8192 blocks vs fogEnd ~8600), so the visible
	// result is unchanged while resident faces drop ~70%.
	FAR_TILE_DISTANCE: 256,
	LOD_PRECOMPUTE_SCHEDULE_THROTTLE_MS: 120, //120
	LOD_PRECOMPUTE_MAX_ENQUEUE_PER_UPDATE: 48,
	// 0 = unlimited dispatch while workers are idle
	CHUNK_WORKER_DISPATCH_BUDGET_PER_TICK: 0,
	// 0 = auto (derived from hardware concurrency); >0 = explicit worker pool size
	CHUNK_WORKER_POOL_SIZE: 0,
	// Column-ring streaming (phase 1 re-arch): order new-coordinate shell by
	// column distance with ahead-of-movement bonus, and bias queue priority
	// toward approaching columns so fast fly loads ahead first. false = legacy
	// x/y/z shell order. No extra radius yet — same set, better order.
	COLUMN_STREAMING_ENABLED: false,
	// Priority bonus (subtracted) for approaching columns. Must stay well
	// below the 1M LOD band so near LOD always beats far LOD.
	COLUMN_AHEAD_BONUS: 50000,

	// --- Day/Night Cycle ---
	DAY_DURATION_MS: 10 * 60 * 2000, // 20 minutes for a full day

	// --- Block Highlighter ---
	HIGHLIGHT_ALPHA: 0.0,
	HIGHLIGHT_COLOR: [0, 0.33, 0], // Stored as array [r, g, b]
	HIGHLIGHT_EDGE_WIDTH: 1.1,
	HIGHLIGHT_EDGE_COLOR: [0, 0.33, 0, 0.7], // Stored as array [r, g, b, a]

	// --- Lighting ---
	HEMISPHERIC_LIGHT_INTENSITY: 1.0,

	// Player-facing brightness multiplier (0.25 = very dark … 2.0 = very bright).
	// Applied as a final colour scalar in every fragment shader so it acts like a
	// display-gamma / exposure knob without touching the day-night cycle.
	BRIGHTNESS: 1.0,

	// --- Mob lighting (voxel-tinted thin-instance colors) ---
	// How many mob instances may resample voxel light per frame.
	// 0 = update every registered mob every tick (tick still gated by HZ).
	MOB_LIGHT_UPDATES_PER_FRAME: 24,
	// Frequency cap for the mob-light tick. 0 = run every frame.
	MOB_LIGHT_UPDATE_HZ: 8,

	// --- Rendering quality / GPU load ---
	// Multiplier applied to window.devicePixelRatio for the WebGPU canvas.
	// 1 = native resolution; 0.75/0.5 render fewer pixels (biggest single
	// fragment-cost lever on HiDPI displays).
	RENDER_SCALE: 1,
	// 4x MSAA on the main surface. Costly (~4x raster + resolve); voxel
	// geometry barely benefits AND measured profiling shows it starves the
	// GPU so hard that DOM UI (inventory palette) scrolling drops to ~20fps
	// even while the world render is throttled. Keep false unless edges look
	// jaggy on a beefy GPU.
	//
	// PERF: default is now false. lite allocates ONE render task with ONE
	// multisampled colour+depth attachment and bakes multisample:{count:4}
	// into every pipeline in it, so this multiplies the cost of ALL terrain,
	// far tiles, clipmap and sky — the entire distance-dependent fragment
	// load, which is exactly the part that was dragging frame times down as
	// render distance grew. Still fully player-toggleable in the options menu.
	ENABLE_MSAA: false,
	// Normal-map sampling plus the specular reflection term for terrain,
	// held blocks and inventory icons. Never checked per frame: the affected
	// shaders are generated as separate detailed/flat variants and the world
	// swaps prebuilt materials when this changes.
	ENABLE_DETAILED_LIGHTING: true,
	// --- Frame pacing ---
	// There is deliberately no frame-rate cap. Capping an uncapped rAF loop
	// has to be done by *skipping* rAF callbacks, and a skipped callback
	// presents no new content: Chrome's DevTools Frames track records every
	// such BeginFrame as a dropped frame, and the canvas desyncs from the
	// compositor on high-refresh displays. There is no engine-side pacing API
	// to do this without skipping, so a cap here is a footgun.
	//
	// To limit GPU load, use RENDER_SCALE (pixel count) or ENABLE_MSAA above
	// instead — they cut cost without dropping frames.

	// Aggregate cap (MiB) on face-arena storage across ALL arenas (CPU+GPU
	// each). Without it, every arena may legally grow to its own 128 MiB
	// binding cap (~0.8 GB total with the usual 6 arenas).
	ARENA_BUDGET_MB: 192,

	// --- Frame-wide work budget ---
	// PERF: every system below already had its own throttle, and every one of
	// them stayed inside it during a frame spike. These caps bound the SUM, so
	// a reconnect (many chunks inflating at once) cannot stack on top of a
	// mesh flush and a particle burst and blow the frame.
	//
	// Deferral is safe for all four: decompression re-reads the pending map,
	// mesh builds stay queued in `dirtyGroups`, uploads re-pack from the group
	// CPU buffer, and collision retries next frame. Nothing is dropped.
	//
	// GPU upload bytes: matches the existing per-flush cap in
	// MergedMeshManager.flushDirtyMergedGroups, so this does not tighten the
	// mesh flush on its own — it stops OTHER systems spending the same frame's
	// upload allowance as well.
	FRAME_UPLOAD_BUDGET_BYTES: 2 * 1024 * 1024,
	// Shape-aware voxel sweeps for debris particles. Each one is a small
	// marching sweep through BlockShapes + BlockType, so this is the single
	// largest particle cost.
	FRAME_COLLISION_BUDGET_CHECKS: 512,
	// Chunk inflates per frame. Each is a full chunk volume decode, so even a
	// handful is tens of milliseconds; keep this low and let streaming spread
	// the work out.
	FRAME_DECOMPRESSION_BUDGET: 4,
	// Merged-group mesh builds per frame. Builds are driven off-frame from the
	// worker pool, so this bounds the ingest+upload side.
	FRAME_MESH_BUILD_BUDGET: 2,
	// Aggregate millisecond ceiling for all frame-owned chunk-pipeline work.
	//
	// This is the axis that fixes the "each subsystem is inside its own budget
	// but the frame is still long" failure. Roughly a dozen places enforce a
	// private 2-5 ms deadline (loaded refresh, mesh ingest, merged-group flush,
	// queue slice, orphan sweep, deferred lighting, …). Each one still keeps its
	// own deadline as a secondary cap; this is the shared pool they all draw
	// from, so the SUM is what gets bounded.
	//
	// Must stay comfortably below the frame time so rendering, physics and the
	// UI still fit. 4 ms leaves ~12 ms at 60 Hz for everything that is not
	// chunk pipeline. Raise it only if the HUD shows the pipeline idling while
	// frames are still long — that would mean the ceiling is not the bottleneck.
	FRAME_STREAMING_TIME_BUDGET_MS: 4.0,
};

/**
 * LOD-band offsets exposed in the settings UI. They are persisted through
 * GameSettings and can be changed at runtime (the chunk LOD rule set rebuilds
 * when the values change).
 */
export const LOD_OFFSET_KEYS = [
	"LOD_0_OFFSET",
	"LOD_1_OFFSET",
	"LOD_2_OFFSET",
	"LOD_3_OFFSET",
	"LOD_4_OFFSET",
	"LOD_5_OFFSET",
	"LOD_VERTICAL_0_OFFSET",
	"LOD_VERTICAL_1_OFFSET",
	"LOD_VERTICAL_2_OFFSET",
	"LOD_VERTICAL_3_OFFSET",
	"LOD_VERTICAL_4_OFFSET",
	"LOD_VERTICAL_5_OFFSET",
	"LOD_PRECOMPUTE_HORIZONTAL_OFFSET",
	"LOD_PRECOMPUTE_VERTICAL_OFFSET",
	"CAVE_VERTICAL_RENDER_DISTANCE",
] as const;

export type LodOffsetKey = (typeof LOD_OFFSET_KEYS)[number];

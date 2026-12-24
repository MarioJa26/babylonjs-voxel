/**
 * Binary protocol definitions for b102 multiplayer.
 *
 * Message types are single-byte IDs. All multi-byte integers are little-endian.
 * Positions are float32 (sub-block precision, full float range).
 * Rotations are uint8 (yaw: 0-255 maps the full 360Â° circle, pitch: 0-255 maps
 * -90Â°..+90Â°).
 *
 * Player identity:
 *  - C→S messages (PlayerState, BlockEdit) carry NO sessionId — the server
 *    uses the connection identity.
 *  - S→C PlayerStateBatch uses a per-room uint8 player index (assigned at
 *    join, announced in PlayerJoin) instead of repeating sessionId strings.
 *  - PlayerJoin carries the assigned index; PlayerLeave carries the index
 *    instead of a sessionId string.
 *
 * Shared between client and server — single source of truth. The server
 * imports this module via its "@/code/Network/protocol/*" path alias.
 */

// The chat wire format (message type tag + data shape) lives in the standalone
// @b102/chat package. Re-export the data shape here so the rest of the game
// keeps importing the protocol from one place, and anchor the tag below to the
// package's constant so the two can never drift.
export type { ChatMessageData } from "@b102/chat/protocol";

import { CHAT_MESSAGE_TAG } from "@b102/chat/protocol";

export const MessageType = {
	// Client → Server
	PlayerState: 0x01,
	BlockEdit: 0x02,
	ChunkRequest: 0x03,
	ChunkRequestBatch: 0x04,
	ItemDrop: 0x05, // C→S: a player dropped an item into the world
	ItemPickup: 0x06, // C→S: a player picked up a server item (by instance id)
	HeldItemSelect: 0x08,
	SkinUpload: 0x07, // C→S: this client's avatar skin as PNG bytes
	MobSpawnRequest: 0x2a, // C→S: a player used a spawn egg (cap-exempt mob)
	MobDamage: 0x20, // C→S request / S→C accepted hit effect for a server mob
	MobImpact: 0x2d, // S→C: a mob landed after a fall
	ArrowShoot: 0x2b, // C→S: a player fired an arrow (cosmetic sync)
	ArrowSpawn: 0x2c, // S→C: relay an arrow's trajectory to the other clients
	Explosion: 0x2e, // C→S: a primed TNT detonated (server applies the crater)
	ExplosionBroadcast: 0x30, // S->C: the authoritative explosion event, with id + seed
	TntIgnite: 0x2f, // C→S ignite request / S→C relay: spawn a primed TNT entity

	// Server → Client
	PlayerStateBatch: 0x10,
	PlayerJoin: 0x11,
	PlayerLeave: 0x12,
	BlockEditBroadcast: 0x13,
	BlockEditBatch: 0x14, // Sent on join: all recent edits
	ChunkData: 0x15,
	ChunkUnchanged: 0x16, // Server says "your cached chunk is still valid"
	WorldTime: 0x17,
	ChatMessage: CHAT_MESSAGE_TAG,
	ChunkDataBatch: 0x19,
	ChunkUnchangedBatch: 0x1c, // Server → client: multiple "still valid" stamps
	WorldConfig: 0x1a, // Server → client: authoritative world seed on join
	SpawnPosition: 0x1b, // Server → client: teleport player to saved position
	BlockEditRejected: 0x1d, // Server → client: a block edit was rejected
	PlayerHeldItem: 0x1f,
	PlayerSkin: 0x1e, // S→C: another player's skin PNG, keyed by room index

	// Server → Client: server-authoritative mobs
	MobSpawn: 0x21, // New mob appeared (also sent as join snapshot)
	MobUpdateBatch: 0x22, // Position batch for all mobs (fixed-rate broadcast)
	MobDespawn: 0x23, // Mob removed (wandered off / despawned)

	// Server → Client: deflated chunk blobs — the full serialized storage
	// blob (serializeVoxelData output) compressed with zlib deflate. Carries
	// the same data as ChunkData/ChunkDataBatch but ~5-10x smaller on the
	// wire, and the client can persist it without re-serializing.
	ChunkDataDeflated: 0x24, // Single chunk: [cx:i32][cy:i32][cz:i32][version:u32][len:u32][deflated blob]
	ChunkDataDeflatedBatch: 0x25, // Multiple deflated chunk blobs in one message

	// Server → Client: server-authoritative dropped items
	ItemSpawn: 0x26, // A dropped item appeared in the world
	ItemUpdateBatch: 0x27, // Position batch for all dropped items (fixed-rate)
	ItemDespawn: 0x28, // A dropped item was picked up / expired / removed
	ItemPickupRejected: 0x29, // S→C: this client's ItemPickup was denied

	// Server-authoritative block containers (Wood Crate). The server owns the
	// slot contents; clients render the crate UI from ContainerState and push
	// every local edit as a ContainerSetSlot delta (last-write-wins per slot).
	ContainerOpen: 0x30, // C→S: request to view the crate at (x, y, z)
	ContainerState: 0x31, // S→C: full slot snapshot for a crate
	ContainerSetSlot: 0x32, // C→S: set one crate slot (itemId 0 = clear)
	ContainerSlotUpdate: 0x33, // S→C: one crate slot changed (relay to viewers)
	ContainerClose: 0x34, // C→S: stop viewing the crate at (x, y, z)
	ContainerRejected: 0x35, // S→C: open/write refused (also forces UI close)

	// Server-authoritative stations (kiln / furnace / whetstone, and the
	// Phase 3c crucible / anvil / smeltery). A station is not a fixed slot
	// grid: it is an input / fuel / result triple plus two progress
	// counters, so it gets its own message family rather than reusing the
	// container wire with extra fields.
	//
	// The server ticks the smelt, so the client never reports progress - it
	// only requests a view, writes a slot, and receives authoritative
	// snapshots.
	StationOpen: 0x36, // C->S: request to view the station at (x, y, z)
	StationState: 0x37, // S->C: full station snapshot
	StationSetSlot: 0x38, // C->S: set input(0) / fuel(1) / result(2)
	StationUpgrade: 0x39, // C->S: raise the station cap (Phase 3c)
	StationSlotUpdate: 0x3a, // S->C: one station slot or counter changed
	StationRejected: 0x3b, // S->C: open/write refused, forces UI close
	StationClaimResult: 0x3c, // C->S: take the server-owned result stack
	StationResultClaimed: 0x3d, // S->C: result handed to the claiming client
	ContainerInsert: 0x3e, // C->S: belt/machine hands one item to the crate at (x, y, z)
} as const;

export type MessageType = (typeof MessageType)[keyof typeof MessageType];

/**
 * Discriminator for decoded chunk responses. Not part of the wire format
 * (the wire distinguishes data vs unchanged via MessageType) — it is stamped
 * by the decoders so consumers can switch on a numeric value instead of
 * comparing strings.
 */
export enum ChunkResultKind {
	Data = 0,
	Unchanged = 1,
}

export const BlockActionType = {
	Place: 0,
	Break: 1,
} as const;

export type BlockActionType =
	(typeof BlockActionType)[keyof typeof BlockActionType];

export const BlockEditRejectReason = {
	InvalidEdit: 0,
	TooFar: 1,
	NotAPlayer: 2,
} as const;

export type BlockEditRejectReason =
	(typeof BlockEditRejectReason)[keyof typeof BlockEditRejectReason];

/** Server → Client: the server rejected a block edit from this client. */
export interface BlockEditRejectedData {
	x: number;
	y: number;
	z: number;
	/** The block the client tried to place, or the block it broke. */
	blockId: number;
	/** Shape state bits of the rejected edit (restores a broken block exactly). */
	blockState: number;
	action: number;
	reason: number;
}

/** Client → Server: full local player state (no sessionId — connection identity). */
export interface PlayerStateData {
	x: number;
	y: number;
	z: number;
	yaw: number;
	pitch: number;
	animation: number;
}

/** Server → Client: one entry of a PlayerStateBatch (index instead of sessionId). */
export interface PlayerStateBatchEntry extends PlayerStateData {
	index: number;
}

export interface BlockEditData {
	sessionId: string;
	x: number;
	y: number;
	z: number;
	blockId: number;
	/**
	 * Shape state bits carried with the edit (rotation/flipY/slice, see
	 * BlockEncoding.packBlockValue). Required so placed blocks keep their
	 * orientation across server persistence, broadcasts, and client reloads.
	 */
	blockState: number;
	action: number;
}

export interface PlayerJoinData {
	index: number;
	sessionId: string;
	name: string;
}

export interface PlayerLeaveData {
	index: number;
}

export interface HeldItemSelectionData {
	itemId: number;
	blockState: number;
}

export interface PlayerHeldItemData extends HeldItemSelectionData {
	index: number;
}

/**
 * Maximum accepted skin PNG size. Classic 64x64 skins are 0.5-5 KB; the cap
 * leaves headroom for HD (128x128) skins while blocking abuse.
 */
export const MAX_SKIN_BYTES = 16 * 1024;

/**
 * Server → Client: a player's avatar skin as raw PNG bytes, keyed by the
 * same per-room uint8 index used by PlayerJoin / PlayerStateBatch.
 */
export interface PlayerSkinData {
	index: number;
	png: Uint8Array;
}

/** One entry of a S→C MobUpdateBatch: identity + snapshot state. */
export interface MobUpdateBatchEntry {
	mobId: number;
	x: number;
	y: number;
	z: number;
	/** 0-255 byte mapping the full 360Â° circle (same convention as players). */
	yaw: number;
}

/** S→C: a single mob appeared (also sent as the join snapshot). */
export interface MobSpawnData {
	/** Server-assigned mob id (uint16). */
	id: number;
	/** MobTypeId (Chicken=1, Sheep=2). */
	typeId: number;
	x: number;
	y: number;
	z: number;
	/** 0-255 byte mapping the full 360Â° circle (same convention as players). */
	yaw: number;
}

/** S→C: a single mob was removed (wandered off / despawned). */
export interface MobDespawnData {
	/** Server-assigned mob id (uint16). */
	mobId: number;
}

/** C→S: a player used a spawn egg — the server spawns a cap-exempt mob. */
export interface MobSpawnRequestData {
	/** MobTypeId (Chicken=1, Sheep=2). */
	typeId: number;
	x: number;
	y: number;
	z: number;
}

/** C→S: a player's projectile (arrow) hit a server mob. */
export interface MobDamageData {
	/** Server-assigned mob id (uint16). */
	mobId: number;
	/** Damage amount (uint8), clamped server-side. */
	damage: number;
}

/**
 * C→S: a primed TNT detonated at (x, y, z). The server validates the blast
 * center against the sender's position (reach + fuse-travel slack) and the
 * radius against MAX_EXPLOSION_RADIUS, then applies the crater itself from
 * authoritative world state and relays the breaks as a BlockEditBatch.
 * Per-block Break messages for explosion craters must NOT be sent — blocks
 * past the normal reach would be rejected as TooFar and rolled back.
 */
export interface ExplosionData {
	x: number;
	y: number;
	z: number;
	radius: number;
	/**
	 * Server-assigned monotonic explosion id.
	 *
	 * PERF/RATIONALE: without it there is no way to tell a NEW explosion from a
	 * redelivered one, so every visual effect — particles, sound, screen flash,
	 * the terrain mutation — is replayed in full on a duplicate. With it, the
	 * receiver keeps a small recent-id set and drops repeats cheaply, and the
	 * whole crater becomes one idempotent unit.
	 *
	 * Echoed back from the client's own explosion so it can suppress the local
	 * one it already played rather than playing it twice.
	 */
	eventId?: number;
	/**
	 * Seed for deriving visual effects locally.
	 *
	 * PERF/RATIONALE: particles are currently transmitted implicitly, via the
	 * BlockEditBatch the crater produces — which means every client's debris is
	 * an artifact of however IT happened to chunk and batch the edits, so no
	 * two clients see the same explosion. A shared seed lets each client derive
	 * identical visuals from identical inputs, cutting the payload to 4 bytes
	 * and making the effect deterministic rather than incidental.
	 */
	seed?: number;
}

/**
 * C→S: this client ignited the TNT block at (x, y, z) with the given fuse
 * and blast radius (full block vs. half-size slab / half wall variant).
 * S→C: relay — other clients spawn a cosmetic primed TNT entity there.
 * Like ArrowShoot/ArrowSpawn this is cosmetic sync: receivers simulate the
 * bounce/flash/fuse locally and play detonation FX, but only the lighting
 * client sends the authoritative Explosion message. The server validates
 * reach and fuse bounds; it deliberately does NOT check that the block is
 * still TNT (the igniter's own Break is processed first and would race it).
 */
export interface TntIgniteData {
	x: number;
	y: number;
	z: number;
	fuse: number;
	radius: number;
}
/** S→C: cosmetic ground impact for a server-authoritative mob. */
export interface MobImpactData {
	/** Server-assigned mob id (uint16). */
	mobId: number;
	/** Physical ground-contact position, not the mob's model origin. */
	x: number;
	y: number;
	z: number;
	/** Fall distance used to scale the landing burst. */
	fallDistance: number;
}

/**
 * Arrow trajectory sync (cosmetic only — damage is reported separately via
 * MobDamage, which the server validates). C→S ArrowShoot carries the shooter's
 * initial state; S→C ArrowSpawn relays it to the other clients, which simulate
 * the same ballistic flight locally.
 */
export interface ArrowTrajectoryData {
	x: number;
	y: number;
	z: number;
	vx: number;
	vy: number;
	vz: number;
	/** Arrow material type index (see ArrowTypes.ARROW_TYPES). */
	arrowType: number;
}

/**
 * Server-authoritative dropped items. Mirrors the client's DroppedItem so
 * both sides agree on what an item id renders as. The server owns all world
 * item positions and lifetimes; clients only render + interpolate.
 */

/** C→S: a player dropped an item into the world. */
export interface ItemDropData {
	itemId: number;
	stackSize: number;
	x: number;
	y: number;
	z: number;
	vx: number;
	vy: number;
	vz: number;
}

/** C→S: a player picked up a server item, referenced by its instance id. */
export interface ItemPickupData {
	/** Server-assigned item instance id (uint32). */
	itemId: number;
}

/** S→C: a dropped item appeared in the world. */
export interface ItemSpawnData {
	/** Server-assigned item instance id (uint32). */
	id: number;
	itemId: number;
	stackSize: number;
	x: number;
	y: number;
	z: number;
	vx: number;
	vy: number;
	vz: number;
}

/** One entry of a S→C ItemUpdateBatch: identity + snapshot state. */
export interface ItemUpdateBatchEntry {
	/** Server-assigned item instance id (uint32). */
	id: number;
	x: number;
	y: number;
	z: number;
	vx: number;
	vy: number;
	vz: number;
}

/** S→C: a dropped item was removed (picked up / expired / out of bounds). */
export interface ItemDespawnData {
	/** Server-assigned item instance id (uint32). */
	id: number;
}

/** Why the server refused an ItemPickup request. Mirrors BlockEditRejectReason. */
export const ItemPickupRejectReason = {
	/** No such item exists (already picked up, expired, or never spawned). */
	NotFound: 0,
	/** The item exists but is farther from the player than the pickup radius. */
	TooFar: 1,
} as const;

export type ItemPickupRejectReason =
	(typeof ItemPickupRejectReason)[keyof typeof ItemPickupRejectReason];

/** S→C: the server rejected this client's optimistic ItemPickup request. */
export interface ItemPickupRejectedData {
	/** Server-assigned item instance id (uint32). */
	id: number;
	/** One of ItemPickupRejectReason. */
	reason: number;
}

/** One crate slot: itemId 0 + stackSize 0 means empty. */
export interface ContainerSlotData {
	itemId: number;
	stackSize: number;
}

/** C→S: request to view the crate at a block position. */
export interface ContainerOpenData {
	x: number;
	y: number;
	z: number;
}

/**
 * S→C: full slot snapshot for one crate. Slots are row-major
 * (length === width * height). Version increments on every accepted write;
 * clients ignore SlotUpdates with an older version.
 */
export interface ContainerStateData {
	x: number;
	y: number;
	z: number;
	version: number;
	width: number;
	height: number;
	slots: ContainerSlotData[];
}

/** C→S: set one crate slot. S→C relay adds the new version (slot update). */
export interface ContainerSetSlotData {
	x: number;
	y: number;
	z: number;
	row: number;
	col: number;
	/** 0 clears the slot. */
	itemId: number;
	stackSize: number;
}

/** S→C: one crate slot changed. Fan-out to every viewer of the crate. */
export interface ContainerSlotUpdateData extends ContainerSetSlotData {
	version: number;
}

/** C→S: stop viewing the crate at a block position. */
export interface ContainerCloseData {
	x: number;
	y: number;
	z: number;
}

/**
 * C→S: hand one item to the crate at a block position (belt/machine sink).
 * The server picks the slot (first empty or matching non-full, row-major —
 * the same rule the singleplayer insert uses), bumps the crate version and
 * fans the resulting ContainerSlotUpdate out to viewers. Unlike
 * ContainerSetSlot this needs no viewer registration and no reach check:
 * belts keep running while their owner is away from the crate.
 */
export interface ContainerInsertData {
	x: number;
	y: number;
	z: number;
	itemId: number;
}

/** Why the server refused a container open/write. */
export const ContainerRejectReason = {
	/** No such container (never opened, already broken, unknown coords). */
	NotFound: 0,
	/** The crate is farther from the player than the interaction reach. */
	TooFar: 1,
	/** The block at the coords is not a crate. */
	NotCrate: 2,
	/** Row/col outside the crate grid. */
	BadSlot: 3,
	/** itemId/stackSize out of range. */
	BadItem: 4,
} as const;

export type ContainerRejectReason =
	(typeof ContainerRejectReason)[keyof typeof ContainerRejectReason];

/**
 * Why the server refused a station open/write.
 *
 * Mirrors ContainerRejectReason and adds two station-specific refusals:
 * the client may not write the read-only result slot, and it may not raise a
 * cap beyond what a placed tool justifies.
 */
export const StationRejectReason = {
	/** No such station (never opened, already broken, unknown coords). */
	NotFound: 0,
	/** The station is farther from the player than the interaction reach. */
	TooFar: 1,
	/** The block at the coords is not a station. */
	NotStation: 2,
	/** Slot index outside the three station slots. */
	BadSlot: 3,
	/** itemId/stackSize out of range. */
	BadItem: 4,
	/** A slot the client may not write — the result slot is server-owned. */
	ReadOnlySlot: 5,
	/** The requested cap is not a legal upgrade for this station. */
	BadUpgrade: 6,
} as const;

export type StationRejectReason =
	(typeof StationRejectReason)[keyof typeof StationRejectReason];

/** Station slot indices, matching the panel's left-to-right layout. */
export const StationSlotIndex = {
	Input: 0,
	Fuel: 1,
	Result: 2,
} as const;

export type StationSlotIndex =
	(typeof StationSlotIndex)[keyof typeof StationSlotIndex];

export const STATION_SLOT_COUNT = 3;

/** One station stack on the wire. `itemId` 0 means the slot is empty. */
export interface StationSlotData {
	itemId: number;
	stackSize: number;
}

/** C->S: request to view the station at a block position. */
export interface StationOpenData {
	x: number;
	y: number;
	z: number;
}

/**
 * S->C: full station snapshot.
 *
 * `capTier` rides along so the client can render the cap without a second round
 * trip. `lit` is derived server-side rather than recomputed from `burnRemaining`
 * on the client, so the two can never disagree about what "lit" means.
 */
export interface StationStateData {
	x: number;
	y: number;
	z: number;
	version: number;
	/** Numeric StationKind; see StationTypes. */
	kind: number;
	capTier: number;
	input: StationSlotData;
	fuel: StationSlotData;
	output: StationSlotData;
	smeltProgress: number;
	burnRemaining: number;
	lit: boolean;
}

/** C->S: write one station slot. */
export interface StationSetSlotData {
	x: number;
	y: number;
	z: number;
	/** 0 = input, 1 = fuel, 2 = result. */
	slot: number;
	/** 0 clears the slot. */
	itemId: number;
	stackSize: number;
}

/**
 * C->S: take the result stack out of the station.
 *
 * Carries no item id or count on purpose. The server owns the result and hands
 * it over whole, so a modified client cannot fabricate output by claiming an
 * arbitrary stack, and cannot claim the same stack twice.
 */
export interface StationClaimResultData {
	x: number;
	y: number;
	z: number;
}

/** C->S: request a cap increase. Validated server-side against placed tools. */
export interface StationUpgradeData {
	x: number;
	y: number;
	z: number;
	capTier: number;
}

/**
 * S->C: one slot or counter changed.
 *
 * Cheaper than a full snapshot for the common case — the progress counter moves
 * every tick, so sending whole state 20x a second per viewer would be wasteful.
 */
export interface StationSlotUpdateData {
	x: number;
	y: number;
	z: number;
	version: number;
	/** -1 = a counter changed, not a slot. */
	slot: number;
	itemId: number;
	stackSize: number;
	smeltProgress: number;
	burnRemaining: number;
	lit: boolean;
}

/**
 * S->C: the result stack was handed to this client.
 *
 * Sent only to the claiming client. Player inventories are client-side, so the
 * server cannot push the item in itself — it removes the stack from the station
 * and tells the winner what it took, which the client then adds locally. The
 * server-side removal is what stops duplication.
 */
export interface StationResultClaimedData {
	x: number;
	y: number;
	z: number;
	itemId: number;
	stackSize: number;
}

/** S->C: a station open/write was denied. Clients close the station panel. */
export interface StationRejectedData {
	x: number;
	y: number;
	z: number;
	/** One of StationRejectReason. */
	reason: number;
}

/** S→C: a container open/write was denied. Clients close the crate UI. */
export interface ContainerRejectedData {
	x: number;
	y: number;
	z: number;
	/** One of ContainerRejectReason. */
	reason: number;
}

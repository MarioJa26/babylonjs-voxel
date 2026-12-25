
export type { ChatMessageData } from "@b102/chat/protocol";

import { CHAT_MESSAGE_TAG } from "@b102/chat/protocol";

export const MessageType = {
	PlayerState: 0x01,
	BlockEdit: 0x02,
	ChunkRequest: 0x03,
	ChunkRequestBatch: 0x04,
	ItemDrop: 0x05,
	ItemPickup: 0x06,
	HeldItemSelect: 0x08,
	SkinUpload: 0x07,
	MobSpawnRequest: 0x2a,
	MobDamage: 0x20,
	MobImpact: 0x2d,
	ArrowShoot: 0x2b,
	ArrowSpawn: 0x2c,
	Explosion: 0x2e,
	ExplosionBroadcast: 0x30,
	TntIgnite: 0x2f,

	PlayerStateBatch: 0x10,
	PlayerJoin: 0x11,
	PlayerLeave: 0x12,
	BlockEditBroadcast: 0x13,
	BlockEditBatch: 0x14,
	ChunkData: 0x15,
	ChunkUnchanged: 0x16,
	WorldTime: 0x17,
	ChatMessage: CHAT_MESSAGE_TAG,
	ChunkDataBatch: 0x19,
	ChunkUnchangedBatch: 0x1c,
	WorldConfig: 0x1a,
	SpawnPosition: 0x1b,
	BlockEditRejected: 0x1d,
	PlayerHeldItem: 0x1f,
	PlayerSkin: 0x1e,

	MobSpawn: 0x21,
	MobUpdateBatch: 0x22,
	MobDespawn: 0x23,

	ChunkDataDeflated: 0x24,
	ChunkDataDeflatedBatch: 0x25,

	ItemSpawn: 0x26,
	ItemUpdateBatch: 0x27,
	ItemDespawn: 0x28,
	ItemPickupRejected: 0x29,

	ContainerOpen: 0x30,
	ContainerState: 0x31,
	ContainerSetSlot: 0x32,
	ContainerSlotUpdate: 0x33,
	ContainerClose: 0x34,
	ContainerRejected: 0x35,

	StationOpen: 0x36,
	StationState: 0x37,
	StationSetSlot: 0x38,
	StationUpgrade: 0x39,
	StationSlotUpdate: 0x3a,
	StationRejected: 0x3b,
	StationClaimResult: 0x3c,
	StationResultClaimed: 0x3d,
	ContainerInsert: 0x3e,
} as const;

export type MessageType = (typeof MessageType)[keyof typeof MessageType];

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

export interface BlockEditRejectedData {
	x: number;
	y: number;
	z: number;
	blockId: number;
	blockState: number;
	action: number;
	reason: number;
}

export interface PlayerStateData {
	x: number;
	y: number;
	z: number;
	yaw: number;
	pitch: number;
	animation: number;
}

export interface PlayerStateBatchEntry extends PlayerStateData {
	index: number;
}

export interface BlockEditData {
	sessionId: string;
	x: number;
	y: number;
	z: number;
	blockId: number;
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

export const MAX_SKIN_BYTES = 16 * 1024;

export interface PlayerSkinData {
	index: number;
	png: Uint8Array;
}

export interface MobUpdateBatchEntry {
	mobId: number;
	x: number;
	y: number;
	z: number;
	yaw: number;
}

export interface MobSpawnData {
	id: number;
	typeId: number;
	x: number;
	y: number;
	z: number;
	yaw: number;
}

export interface MobDespawnData {
	mobId: number;
}

export interface MobSpawnRequestData {
	typeId: number;
	x: number;
	y: number;
	z: number;
}

export interface MobDamageData {
	mobId: number;
	damage: number;
}

export interface ExplosionData {
	x: number;
	y: number;
	z: number;
	radius: number;
	eventId?: number;
	seed?: number;
}

export interface TntIgniteData {
	x: number;
	y: number;
	z: number;
	fuse: number;
	radius: number;
}
export interface MobImpactData {
	mobId: number;
	x: number;
	y: number;
	z: number;
	fallDistance: number;
}

export interface ArrowTrajectoryData {
	x: number;
	y: number;
	z: number;
	vx: number;
	vy: number;
	vz: number;
	arrowType: number;
}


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

export interface ItemPickupData {
	itemId: number;
}

export interface ItemSpawnData {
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

export interface ItemUpdateBatchEntry {
	id: number;
	x: number;
	y: number;
	z: number;
	vx: number;
	vy: number;
	vz: number;
}

export interface ItemDespawnData {
	id: number;
}

export const ItemPickupRejectReason = {
	NotFound: 0,
	TooFar: 1,
} as const;

export type ItemPickupRejectReason =
	(typeof ItemPickupRejectReason)[keyof typeof ItemPickupRejectReason];

export interface ItemPickupRejectedData {
	id: number;
	reason: number;
}

export interface ContainerSlotData {
	itemId: number;
	stackSize: number;
}

export interface ContainerOpenData {
	x: number;
	y: number;
	z: number;
}

export interface ContainerStateData {
	x: number;
	y: number;
	z: number;
	version: number;
	width: number;
	height: number;
	slots: ContainerSlotData[];
}

export interface ContainerSetSlotData {
	x: number;
	y: number;
	z: number;
	row: number;
	col: number;
	itemId: number;
	stackSize: number;
}

export interface ContainerSlotUpdateData extends ContainerSetSlotData {
	version: number;
}

export interface ContainerCloseData {
	x: number;
	y: number;
	z: number;
}

export interface ContainerInsertData {
	x: number;
	y: number;
	z: number;
	itemId: number;
}

export const ContainerRejectReason = {
	NotFound: 0,
	TooFar: 1,
	NotCrate: 2,
	BadSlot: 3,
	BadItem: 4,
} as const;

export type ContainerRejectReason =
	(typeof ContainerRejectReason)[keyof typeof ContainerRejectReason];

export const StationRejectReason = {
	NotFound: 0,
	TooFar: 1,
	NotStation: 2,
	BadSlot: 3,
	BadItem: 4,
	ReadOnlySlot: 5,
	BadUpgrade: 6,
} as const;

export type StationRejectReason =
	(typeof StationRejectReason)[keyof typeof StationRejectReason];

export const StationSlotIndex = {
	Input: 0,
	Fuel: 1,
	Result: 2,
} as const;

export type StationSlotIndex =
	(typeof StationSlotIndex)[keyof typeof StationSlotIndex];

export const STATION_SLOT_COUNT = 3;

export interface StationSlotData {
	itemId: number;
	stackSize: number;
}

export interface StationOpenData {
	x: number;
	y: number;
	z: number;
}

export interface StationStateData {
	x: number;
	y: number;
	z: number;
	version: number;
	kind: number;
	capTier: number;
	input: StationSlotData;
	fuel: StationSlotData;
	output: StationSlotData;
	smeltProgress: number;
	burnRemaining: number;
	lit: boolean;
}

export interface StationSetSlotData {
	x: number;
	y: number;
	z: number;
	slot: number;
	itemId: number;
	stackSize: number;
}

export interface StationClaimResultData {
	x: number;
	y: number;
	z: number;
}

export interface StationUpgradeData {
	x: number;
	y: number;
	z: number;
	capTier: number;
}

export interface StationSlotUpdateData {
	x: number;
	y: number;
	z: number;
	version: number;
	slot: number;
	itemId: number;
	stackSize: number;
	smeltProgress: number;
	burnRemaining: number;
	lit: boolean;
}

export interface StationResultClaimedData {
	x: number;
	y: number;
	z: number;
	itemId: number;
	stackSize: number;
}

export interface StationRejectedData {
	x: number;
	y: number;
	z: number;
	reason: number;
}

export interface ContainerRejectedData {
	x: number;
	y: number;
	z: number;
	reason: number;
}

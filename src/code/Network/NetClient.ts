
import { ColyseusSDK } from "@colyseus/sdk";
import { PLAYER_SKIN_PATH } from "../Player/Model/PlayerModel";
import {
	BinaryDecoder,
	BinaryEncoder,
	type BlockEditBatchView,
	createBlockEditBatchView,
	decodeBlockEditBatchInto,
	decodeBlockEditBroadcastInto,
	decodeBlockEditRejectedInto,
	decodeExplosionBroadcastInto,
	decodePlayerHeldItemInto,
	decodePlayerJoinInto,
	decodePlayerStateBatchEntriesInto,
	decodeSpawnPositionInto,
	decodeTntIgniteInto,
	decodeWorldConfigInto,
	encodeArrowShoot,
	encodeContainerClose,
	encodeContainerInsert,
	encodeContainerOpen,
	encodeContainerSetSlot,
	encodeExplosion,
	encodeHeldItemSelect,
	encodeItemDrop,
	encodeItemPickup,
	encodeMobDamage,
	encodeMobSpawnRequest,
	encodePitchByte,
	encodeSkinUpload,
	encodeStationClaimResult,
	encodeStationOpen,
	encodeStationSetSlot,
	encodeStationUpgrade,
	encodeTntIgnite,
	encodeYawByte,
	isSequenceNewer,
	type WorldConfigData,
} from "./protocol/encoder";
import {
	type BlockEditData,
	type BlockEditRejectedData,
	type ChatMessageData,
	type ExplosionData,
	MAX_SKIN_BYTES,
	MessageType,
	type PlayerHeldItemData,
	type PlayerJoinData,
	type PlayerStateBatchEntry,
	type TntIgniteData,
} from "./protocol/messages";

const NO_STATE_SEQUENCE = 0xffff;

if (!isSequenceNewer(0, NO_STATE_SEQUENCE)) {
	throw new Error(
		"NO_STATE_SEQUENCE must compare as older than the first server batch (sequence 0)",
	);
}

export interface RemotePlayer {
	sessionId: string;
	index: number;
	name: string;
	x: number;
	y: number;
	z: number;
	yaw: number;
	pitch: number;
	animation: number;
	skinPng: Uint8Array | null;
	heldItemId: number;
	heldItemBlockState: number;
	targetX: number;
	targetY: number;
	targetZ: number;
	targetYaw: number;
	lastSequence: number;
	receivedAtMs: number;
}

export interface NetClientCallbacks {
	onConnected?: () => void;
	onDisconnected?: (code: number, reason?: string) => void;
	onPlayerJoin?: (player: RemotePlayer) => void;
	onPlayerLeave?: (sessionId: string, name?: string) => void;
	onPlayerSkin?: (player: RemotePlayer, png: Uint8Array) => void;
	onPlayerStates?: (states: Map<string, RemotePlayer> | RemotePlayer[]) => void;
	onBlockEdit?: (edit: BlockEditData) => void;
	onBlockEditBatch?: (view: BlockEditBatchView) => void;
	onBlockEditRejected?: (rejection: BlockEditRejectedData) => void;
	onExplosion?: (explosion: ExplosionData) => void;
	onTntIgnite?: (ignite: TntIgniteData) => void;
	onChatMessage?: (chat: ChatMessageData) => void;
	onWorldTime?: (timeOfDay: number, rainIntensity: number) => void;
	onWorldConfig?: (config: WorldConfigData) => void;
	onSpawnPosition?: (pos: {
		x: number;
		y: number;
		z: number;
		yaw: number;
		pitch: number;
	}) => void;
	onServerError?: (code: number, message?: string) => void;
}

type BinaryHandler = (data: Uint8Array) => void;

type ChunkRequest = {
	cx: number;
	cy: number;
	cz: number;
	lod: number;
	cachedVersion: number;
};

export class NetClient {
	private client: ColyseusSDK | null = null;
	private room: any = null;

	private readonly encoder = new BinaryEncoder(256);
	private readonly decoder = new BinaryDecoder(new Uint8Array(0));

	private connected = false;
	private callbacks: NetClientCallbacks = {};

	private readonly remotePlayers = new Map<string, RemotePlayer>();
	private playersByIndex: (RemotePlayer | undefined)[] = [];
	private readonly activeRemotePlayers: RemotePlayer[] = [];

	private ownIndex = -1;
	private playerName = "";

	private readonly binaryHandlers: BinaryHandler[] = [];
	private readonly binaryHandlerDispatchScratch: BinaryHandler[] = [];
	private readonly disconnectListeners: (() => void)[] = [];

	private readonly batchScratch: PlayerStateBatchEntry[] = [];
	private readonly stateScratch = { sequence: 0 };
	private readonly blockEditBatchView = createBlockEditBatchView();
	private readonly explosionScratch: ExplosionData = {
		x: 0,
		y: 0,
		z: 0,
		radius: 0,
		eventId: 0,
		seed: 0,
	};
	private readonly warnedUnknownIndices = new Set<number>();
	private readonly playerHeldItemScratch: PlayerHeldItemData = {
		index: 0,
		itemId: 0,
		blockState: 0,
	};
	private readonly playerJoinScratch: PlayerJoinData = {
		index: 0,
		sessionId: "",
		name: "",
	};
	private readonly blockEditBroadcastScratch: BlockEditData = {
		sessionId: "",
		x: 0,
		y: 0,
		z: 0,
		blockId: 0,
		blockState: 0,
		action: 0,
	};
	private readonly blockEditRejectedScratch: BlockEditRejectedData = {
		x: 0,
		y: 0,
		z: 0,
		blockId: 0,
		blockState: 0,
		action: 0,
		reason: 0,
	};
	private readonly tntIgniteScratch: TntIgniteData = {
		x: 0,
		y: 0,
		z: 0,
		fuse: 0,
		radius: 0,
	};
	private readonly chatMessageScratch: ChatMessageData = {
		sessionId: "",
		name: "",
		message: "",
	};
	private readonly worldConfigScratch: WorldConfigData = {
		seed: "",
		dayDurationMs: 0,
		dayCycle: false,
	};
	private readonly spawnPositionScratch = {
		x: 0,
		y: 0,
		z: 0,
		yaw: 0,
		pitch: 0,
	};

	private readonly blockEditScratch: BlockEditData = {
		sessionId: "",
		x: 0,
		y: 0,
		z: 0,
		blockId: 0,
		blockState: 0,
		action: 0,
	};

	private roomGeneration = 0;

	get connectionGeneration(): number {
		return this.roomGeneration;
	}

	worldName = "default";

	constructor(
		private serverUrl: string = NetClient.defaultServerUrl(),
		private readonly integrated: {
			worldName: string;
			seed: string;
		} | null = null,
	) {}

	private static defaultServerUrl(): string {
		if (typeof window === "undefined") {
			return "ws://localhost:2567";
		}
		const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
		return `${proto}//${window.location.hostname}:2567`;
	}

	setCallbacks(callbacks: NetClientCallbacks): void {
		this.callbacks = callbacks;
	}

	async connect(
		playerName: string,
		worldName: string,
		seed: string,
	): Promise<void> {
		this.detachCurrentRoom();

		this.playerName = playerName;
		this.worldName = worldName;

		if (this.integrated !== null) {
			await this.connectIntegrated(playerName, this.roomGeneration);
			return;
		}

		const client = new ColyseusSDK(this.serverUrl);
		this.client = client;

		const generation = this.roomGeneration;

		try {
			const room = await client.joinOrCreate("voxel", {
				name: playerName,
				worldName,
				seed,
			});

			if (generation !== this.roomGeneration) {
				void room.leave();
				throw new Error("Connection superseded");
			}

			this.room = room;
			this.setupRoomHandlers(room, generation);
			this.connected = true;

			this.callbacks.onConnected?.();

			void this.uploadOwnSkin();
		} catch (err) {
			if (generation === this.roomGeneration) {
				this.connected = false;
				this.room = null;
				this.client = null;
				this.resetRemoteState();
			}

			console.error("[NetClient] Connection failed:", err);
			throw err;
		}
	}

	private async connectIntegrated(
		playerName: string,
		generation: number,
	): Promise<void> {
		const integrated = this.integrated!;
		try {
			const { startIntegratedRoom } = await import(
				"./Integrated/IntegratedRoom"
			);
			const host = await startIntegratedRoom(
				integrated.worldName,
				integrated.seed,
			);

			if (generation !== this.roomGeneration) {
				await host.leave();
				throw new Error("Connection superseded");
			}

			const fakeRoom: any = {
				sessionId: host.client.sessionId,
				onMessage: (_type: string, cb: (data: Uint8Array) => void) => {
					host.client.onData = cb;
				},
				onLeave: (cb: (code: number, reason?: string) => void) => {
					host.client.onLeaveRequest = cb;
				},
				onError: (cb: (code: number, message?: string) => void) => {
					host.client.onErrorRequest = cb;
				},
				sendBytes: (_type: string, data: Uint8Array) => {
					host.deliver(data);
				},
				leave: async () => {
					await host.leave();
				},
			};

			this.room = fakeRoom;
			this.setupRoomHandlers(fakeRoom, generation);
			await host.join(playerName);

			if (generation !== this.roomGeneration) {
				await host.leave();
				throw new Error("Connection superseded");
			}

			this.connected = true;
			this.callbacks.onConnected?.();
			void this.uploadOwnSkin();
		} catch (err) {
			if (generation === this.roomGeneration) {
				this.connected = false;
				this.room = null;
				this.client = null;
				this.resetRemoteState();
			}
			console.error("[NetClient] Integrated connection failed:", err);
			throw err;
		}
	}

	private setupRoomHandlers(room: any, generation: number): void {
		room.onMessage("binary", (data: Uint8Array) => {
			if (!this.isCurrentRoom(room, generation)) return;
			this.handleBinaryMessage(data);
		});

		room.onLeave((code: number, reason?: string) => {
			if (!this.isCurrentRoom(room, generation)) return;

			this.connected = false;
			this.room = null;
			this.client = null;

			this.resetRemoteState();
			this.callbacks.onDisconnected?.(code, reason);
		});

		room.onError((code: number, message?: string) => {
			if (!this.isCurrentRoom(room, generation)) return;
			this.callbacks.onServerError?.(code, message);
		});
	}

	addBinaryHandler(handler: BinaryHandler): void {
		this.binaryHandlers.push(handler);
	}

	removeBinaryHandler(handler: BinaryHandler): void {
		const index = this.binaryHandlers.indexOf(handler);

		if (index !== -1) {
			this.binaryHandlers.splice(index, 1);
		}
	}

	addDisconnectListener(listener: () => void): void {
		this.disconnectListeners.push(listener);
	}

	removeDisconnectListener(listener: () => void): void {
		const index = this.disconnectListeners.indexOf(listener);

		if (index !== -1) {
			this.disconnectListeners.splice(index, 1);
		}
	}

	private handleBinaryMessage(data: Uint8Array): void {
		const handlers = this.binaryHandlers;
		const dispatch = this.binaryHandlerDispatchScratch;
		const handlerCount = handlers.length;

		dispatch.length = handlerCount;

		for (let i = 0; i < handlerCount; i++) {
			dispatch[i] = handlers[i];
		}

		for (let i = 0; i < handlerCount; i++) {
			try {
				dispatch[i](data);
			} catch (err) {
				console.error("[NetClient] Binary handler failed:", err);
			}
		}

		dispatch.length = 0;

		if (data.byteLength === 0) return;

		const dec = this.decoder;
		dec.setBuffer(data);

		try {
			const callbacks = this.callbacks;

			while (dec.remaining > 0) {
				const msgType = dec.readUint8();

				switch (msgType) {
					case MessageType.PlayerStateBatch:
						this.handlePlayerStateBatch(dec);
						break;

					case MessageType.PlayerJoin:
						this.handlePlayerJoin(dec);
						break;

					case MessageType.PlayerHeldItem: {
						const selection = decodePlayerHeldItemInto(
							dec,
							this.playerHeldItemScratch,
						);
						const player = this.playersByIndex[selection.index];
						if (player !== undefined) {
							player.heldItemId = selection.itemId;
							player.heldItemBlockState = selection.blockState;
						}
						break;
					}

					case MessageType.PlayerSkin: {
						const index = dec.readUint8();
						const len = dec.readUint16();
						if (len === 0 || len > MAX_SKIN_BYTES) {
							throw new Error(`skin payload out of range: ${len}`);
						}
						const png = dec.readBytes(len);
						const player = this.playersByIndex[index];

						if (player === undefined) {
							console.warn(
								`[NetClient] Skin for unknown player index ${index}, skipping`,
							);
							break;
						}

						player.skinPng = png;
						callbacks.onPlayerSkin?.(player, png);
						break;
					}

					case MessageType.PlayerLeave:
						this.handlePlayerLeave(dec);
						break;

					case MessageType.BlockEditBroadcast: {
						const edit = decodeBlockEditBroadcastInto(
							dec,
							this.blockEditBroadcastScratch,
						);
						callbacks.onBlockEdit?.(edit);
						break;
					}

					case MessageType.BlockEditRejected: {
						const rej = decodeBlockEditRejectedInto(
							dec,
							this.blockEditRejectedScratch,
						);
						callbacks.onBlockEditRejected?.(rej);
						break;
					}

					case MessageType.ChatMessage: {
						const chat = dec.readChatMessageInto(this.chatMessageScratch);
						callbacks.onChatMessage?.(chat);
						break;
					}

					case MessageType.BlockEditBatch: {
						const count = decodeBlockEditBatchInto(
							dec,
							this.blockEditBatchView,
						);

						if (count === 0) break;

						const batch = callbacks.onBlockEditBatch;

						if (batch !== undefined) {
							this.blockEditBatchView.count = count;
							batch(this.blockEditBatchView);
							break;
						}

						const single = callbacks.onBlockEdit;

						if (single === undefined) {
							break;
						}

						const view = this.blockEditBatchView;
						const scratch = this.blockEditBroadcastScratch;

						for (let i = 0; i < count; i++) {
							scratch.sessionId = "";
							scratch.x = view.x[i];
							scratch.y = view.y[i];
							scratch.z = view.z[i];
							scratch.blockId = view.blockId[i];
							scratch.blockState = view.blockState[i];
							scratch.action = view.action[i];

							single(scratch);
						}

						break;
					}

					case MessageType.WorldTime: {
						const timeOfDay = dec.readFloat32();
						const rainIntensity =
							dec.remaining >= 1 ? dec.readUint8() / 255 : 0;
						if (dec.remaining >= 1) dec.readUint8();
						callbacks.onWorldTime?.(timeOfDay, rainIntensity);
						break;
					}

					case MessageType.WorldConfig: {
						const cfg = decodeWorldConfigInto(dec, this.worldConfigScratch);
						callbacks.onWorldConfig?.(cfg);
						break;
					}

					case MessageType.SpawnPosition: {
						const pos = decodeSpawnPositionInto(dec, this.spawnPositionScratch);
						callbacks.onSpawnPosition?.(pos);
						break;
					}

					case MessageType.ChunkData:
					case MessageType.ChunkDataBatch:
					case MessageType.ChunkDataDeflated:
					case MessageType.ChunkDataDeflatedBatch:
					case MessageType.ChunkUnchanged:
					case MessageType.ChunkUnchangedBatch:
						return;

					case MessageType.MobSpawn:
					case MessageType.MobUpdateBatch:
					case MessageType.MobDespawn:
						return;

					case MessageType.MobDamage:
						dec.readUint16();
						dec.readFloat32();
						break;

					case MessageType.MobImpact:
						dec.readUint16();
						dec.readFloat32();
						dec.readFloat32();
						dec.readFloat32();
						dec.readFloat32();
						break;

					case MessageType.ItemSpawn:
					case MessageType.ItemUpdateBatch:
					case MessageType.ItemDespawn:
						return;

					case MessageType.ContainerState:
					case MessageType.ContainerSlotUpdate:
					case MessageType.ContainerRejected:
						return;

					case MessageType.ArrowSpawn:
						return;

					case MessageType.TntIgnite: {
						const ignite = decodeTntIgniteInto(dec, this.tntIgniteScratch);
						callbacks.onTntIgnite?.(ignite);
						break;
					}

					case MessageType.ExplosionBroadcast: {
						const explosion = decodeExplosionBroadcastInto(
							dec,
							this.explosionScratch,
						);
						callbacks.onExplosion?.(explosion);
						break;
					}

					default:
						console.warn(
							`[NetClient] Unknown message type: 0x${msgType.toString(16)}`,
						);
						return;
				}
			}
		} catch (err) {
			console.error("[NetClient] Failed to handle binary message:", err);
		}
	}

	private handlePlayerStateBatch(dec: BinaryDecoder): void {
		const states = this.batchScratch;

		decodePlayerStateBatchEntriesInto(dec, states, this.stateScratch);

		const sequence = this.stateScratch.sequence;

		const stateCount = states.length;

		if (stateCount === 0) {
			return;
		}

		const players = this.playersByIndex;
		const ownIndex = this.ownIndex;
		const warnedUnknownIndices = this.warnedUnknownIndices;

		const receivedAtMs = performance.now();
		const yawScale = 360 / 255;

		let acceptedCount = 0;

		for (let i = 0; i < stateCount; i++) {
			const state = states[i];
			const index = state.index;

			if (index === ownIndex) {
				continue;
			}

			const player = players[index];

			if (player === undefined) {
				if (!warnedUnknownIndices.has(index)) {
					warnedUnknownIndices.add(index);

					console.warn(
						`[NetClient] State for unknown player index ${index}, skipping`,
					);
				}

				continue;
			}

			if (!isSequenceNewer(sequence, player.lastSequence)) {
				continue;
			}

			player.lastSequence = sequence;
			player.receivedAtMs = receivedAtMs;

			player.targetX = state.x;
			player.targetY = state.y;
			player.targetZ = state.z;
			player.targetYaw = state.yaw * yawScale;

			player.pitch = state.pitch;
			player.animation = state.animation;

			acceptedCount++;
		}

		if (acceptedCount !== 0) {
			this.callbacks.onPlayerStates?.(this.remotePlayers);
		}
	}

	private handlePlayerJoin(dec: BinaryDecoder): void {
		const join = decodePlayerJoinInto(dec, this.playerJoinScratch);

		if (join.sessionId === this.room?.sessionId) {
			this.ownIndex = join.index;
			return;
		}

		let player = this.remotePlayers.get(join.sessionId);

		if (player !== undefined) {
			this.playersByIndex[player.index] = undefined;

			player.index = join.index;
			player.name = join.name;

			player.x = 0;
			player.y = 80;
			player.z = 0;

			player.yaw = 0;
			player.pitch = 0;
			player.animation = 0;

			player.skinPng = null;
			player.heldItemId = 0;
			player.heldItemBlockState = 0;

			player.targetX = 0;
			player.targetY = 80;
			player.targetZ = 0;
			player.targetYaw = 0;

			player.lastSequence = NO_STATE_SEQUENCE;
		} else {
			player = {
				sessionId: join.sessionId,
				index: join.index,
				name: join.name,
				x: 0,
				y: 80,
				z: 0,
				yaw: 0,
				pitch: 0,
				animation: 0,
				skinPng: null,
				heldItemId: 0,
				heldItemBlockState: 0,
				targetX: 0,
				targetY: 80,
				targetZ: 0,
				targetYaw: 0,
				lastSequence: NO_STATE_SEQUENCE,
				receivedAtMs: 0,
			};

			this.remotePlayers.set(join.sessionId, player);
			this.activeRemotePlayers.push(player);
		}

		this.playersByIndex[join.index] = player;
		this.warnedUnknownIndices.delete(join.index);

		this.callbacks.onPlayerJoin?.(player);
	}

	private handlePlayerLeave(dec: BinaryDecoder): void {
		const index = dec.readUint8();
		const existing = this.playersByIndex[index];

		if (existing === undefined) {
			this.warnedUnknownIndices.delete(index);
			return;
		}

		this.remotePlayers.delete(existing.sessionId);
		this.playersByIndex[index] = undefined;
		this.warnedUnknownIndices.delete(index);

		const activePlayers = this.activeRemotePlayers;
		const activeIndex = activePlayers.indexOf(existing);

		if (activeIndex !== -1) {
			const lastIndex = activePlayers.length - 1;
			activePlayers[activeIndex] = activePlayers[lastIndex];
			activePlayers.pop();
		}

		this.callbacks.onPlayerLeave?.(existing.sessionId, existing.name);
	}

	sendHeldItemSelection(itemId: number, blockState = 0): boolean {
		const room = this.getConnectedRoom();
		if (room === null) return false;
		if (
			!Number.isInteger(itemId) ||
			itemId < 0 ||
			itemId > 65535 ||
			!Number.isInteger(blockState) ||
			blockState < 0 ||
			blockState > 63 ||
			(itemId === 0 && blockState !== 0)
		)
			return false;
		room.sendBytes("binary", encodeHeldItemSelect({ itemId, blockState }));
		return true;
	}

	sendPlayerState(
		x: number,
		y: number,
		z: number,
		yaw: number,
		pitch: number,
		animation: number,
	): void {
		const room = this.getConnectedRoom();
		if (room === null) return;

		this.encoder.reset();
		this.encoder.writePlayerStateRaw(
			x,
			y,
			z,
			encodeYawByte(yaw),
			encodePitchByte(pitch),
			animation,
		);

		room.sendBytes("binary", this.encoder.getBytes());
	}

	sendBlockEdit(
		x: number,
		y: number,
		z: number,
		blockId: number,
		action: number,
		blockState = 0,
	): void {
		const room = this.getConnectedRoom();
		if (room === null) return;

		const edit = this.blockEditScratch;
		edit.x = x;
		edit.y = y;
		edit.z = z;
		edit.blockId = blockId;
		edit.blockState = blockState;
		edit.action = action;

		this.encoder.reset();
		this.encoder.writeBlockEdit(edit);

		room.sendBytes("binary", this.encoder.getBytes());
	}

	sendChat(message: string): void {
		const room = this.getConnectedRoom();
		if (room === null) return;

		const chat: ChatMessageData = {
			sessionId: room.sessionId,
			name: this.playerName,
			message,
		};

		this.encoder.reset();
		this.encoder.writeChatMessage(chat);
		room.sendBytes("binary", this.encoder.getBytes());

		this.callbacks.onChatMessage?.(chat);
	}

	sendChunkRequest(
		cx: number,
		cy: number,
		cz: number,
		lod: number,
		cachedVersion = 0,
	): boolean {
		const room = this.getConnectedRoom();

		if (room === null) {
			console.warn(
				`[NetClient] sendChunkRequest skipped (not connected): ${cx},${cy},${cz}`,
			);
			return false;
		}

		this.encoder.reset();
		this.encoder.writeChunkRequest(cx, cy, cz, lod, cachedVersion);

		room.sendBytes("binary", this.encoder.getBytes());
		return true;
	}

	sendChunkRequestBatch(requests: ChunkRequest[]): boolean {
		if (requests.length === 0) return true;

		const room = this.getConnectedRoom();

		if (room === null) {
			console.warn(
				`[NetClient] sendChunkRequestBatch skipped (connected=${this.connected}): ${requests.length} chunks`,
			);
			return false;
		}

		this.encoder.reset();
		this.encoder.writeChunkRequestBatch(requests);

		room.sendBytes("binary", this.encoder.getBytes());
		return true;
	}

	sendItemDrop(
		itemId: number,
		stackSize: number,
		x: number,
		y: number,
		z: number,
		vx: number,
		vy: number,
		vz: number,
	): void {
		const room = this.getConnectedRoom();
		if (room === null) return;

		room.sendBytes(
			"binary",
			encodeItemDrop({ itemId, stackSize, x, y, z, vx, vy, vz }),
		);
	}

	sendItemPickup(instanceId: number): void {
		const room = this.getConnectedRoom();
		if (room === null) return;

		room.sendBytes("binary", encodeItemPickup({ itemId: instanceId }));
	}

	sendContainerOpen(x: number, y: number, z: number): void {
		const room = this.getConnectedRoom();
		if (room === null) return;
		room.sendBytes("binary", encodeContainerOpen({ x, y, z }));
	}

	sendContainerSetSlot(
		x: number,
		y: number,
		z: number,
		row: number,
		col: number,
		itemId: number,
		stackSize: number,
	): void {
		const room = this.getConnectedRoom();
		if (room === null) return;
		room.sendBytes(
			"binary",
			encodeContainerSetSlot({ x, y, z, row, col, itemId, stackSize }),
		);
	}

	sendContainerInsert(x: number, y: number, z: number, itemId: number): void {
		const room = this.getConnectedRoom();
		if (room === null) return;
		room.sendBytes("binary", encodeContainerInsert({ x, y, z, itemId }));
	}

	sendContainerClose(x: number, y: number, z: number): void {
		const room = this.getConnectedRoom();
		if (room === null) return;
		room.sendBytes("binary", encodeContainerClose({ x, y, z }));
	}

	sendStationOpen(x: number, y: number, z: number): void {
		const room = this.getConnectedRoom();
		if (room === null) return;
		room.sendBytes("binary", encodeStationOpen({ x, y, z }));
	}

	sendStationSetSlot(
		x: number,
		y: number,
		z: number,
		slot: number,
		itemId: number,
		stackSize: number,
	): void {
		const room = this.getConnectedRoom();
		if (room === null) return;
		room.sendBytes(
			"binary",
			encodeStationSetSlot({ x, y, z, slot, itemId, stackSize }),
		);
	}

	sendStationUpgrade(x: number, y: number, z: number, capTier: number): void {
		const room = this.getConnectedRoom();
		if (room === null) return;
		room.sendBytes("binary", encodeStationUpgrade({ x, y, z, capTier }));
	}

	sendStationClaimResult(x: number, y: number, z: number): void {
		const room = this.getConnectedRoom();
		if (room === null) return;
		room.sendBytes("binary", encodeStationClaimResult({ x, y, z }));
	}

	sendMobSpawnRequest(typeId: number, x: number, y: number, z: number): void {
		const room = this.getConnectedRoom();
		if (room === null) return;

		room.sendBytes("binary", encodeMobSpawnRequest({ typeId, x, y, z }));
	}

	sendMobDamage(mobId: number, damage: number): void {
		const room = this.getConnectedRoom();
		if (room === null) return;

		room.sendBytes("binary", encodeMobDamage({ mobId, damage }));
	}

	sendArrowShoot(
		x: number,
		y: number,
		z: number,
		vx: number,
		vy: number,
		vz: number,
		arrowType: number,
	): void {
		const room = this.getConnectedRoom();
		if (room === null) return;

		room.sendBytes(
			"binary",
			encodeArrowShoot({ x, y, z, vx, vy, vz, arrowType }),
		);
	}

	sendExplosion(x: number, y: number, z: number, radius: number): void {
		const room = this.getConnectedRoom();
		if (room === null) return;

		room.sendBytes("binary", encodeExplosion({ x, y, z, radius }));
	}

	sendTntIgnite(
		x: number,
		y: number,
		z: number,
		fuse: number,
		radius: number,
	): void {
		const room = this.getConnectedRoom();
		if (room === null) return;

		room.sendBytes("binary", encodeTntIgnite({ x, y, z, fuse, radius }));
	}

	uploadSkin(png: Uint8Array): void {
		const room = this.getConnectedRoom();

		if (
			room === null ||
			png.byteLength === 0 ||
			png.byteLength > MAX_SKIN_BYTES
		) {
			return;
		}

		room.sendBytes("binary", encodeSkinUpload(png));
	}

	private async uploadOwnSkin(): Promise<void> {
		const generation = this.roomGeneration;

		try {
			const response = await fetch(PLAYER_SKIN_PATH);

			if (!response.ok || generation !== this.roomGeneration) return;

			const buffer = await response.arrayBuffer();

			if (generation !== this.roomGeneration) return;

			this.uploadSkin(new Uint8Array(buffer));
		} catch {
		}
	}

	getRemotePlayers(): Map<string, RemotePlayer> {
		return this.remotePlayers;
	}

	getRemotePlayer(sessionId: string): RemotePlayer | undefined {
		return this.remotePlayers.get(sessionId);
	}

	/**
	 * Advance remote players toward their latest authoritative sample.
	 *
	 * @deprecated Presentation smoothing belongs to the renderer, not to the
	 *   transport. This now only primes `player.x/y/z/yaw` so that a caller
	 *   which has not yet adopted `RemotePlayerInterpolationBuffer` still sees a
	 *   moving position. New code should read render snapshots instead — see
	 *   Network/RemotePlayerInterpolation.ts for why the old in-place chase was
	 *   both frame-rate dependent and jitter-prone.
	 */

	disconnect(): void {
		this.detachCurrentRoom();
		this.resetRemoteState();
	}

	get isConnected(): boolean {
		return this.connected;
	}

	get sessionId(): string {
		return this.room?.sessionId ?? "";
	}

	private detachCurrentRoom(): void {
		const room = this.room;

		this.roomGeneration++;
		this.connected = false;
		this.room = null;

		this.client = null;

		if (room !== null) {
			void room.leave();
		}
	}

	private resetRemoteState(): void {
		const listeners = this.disconnectListeners;

		for (let i = 0; i < listeners.length; i++) {
			try {
				listeners[i]();
			} catch (err) {
				console.error("[NetClient] Disconnect listener failed:", err);
			}
		}

		this.remotePlayers.clear();
		this.activeRemotePlayers.length = 0;
		this.playersByIndex.length = 0;
		this.warnedUnknownIndices.clear();
		this.batchScratch.length = 0;
		this.ownIndex = -1;
	}

	private isCurrentRoom(room: any, generation: number): boolean {
		return this.room === room && this.roomGeneration === generation;
	}

	private getConnectedRoom(): any | null {
		return this.connected ? this.room : null;
	}
}

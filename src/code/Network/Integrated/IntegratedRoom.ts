/**
 * IntegratedRoom — runs the real VoxelRoom in the tab (solo mode).
 *
 * The room class is built on IntegratedRoomBase instead of Colyseus Room;
 * one LoopbackRoomClient stands in for the network peer. Server→client
 * bytes are copied and delivered on a microtask (the room reuses encoder
 * buffers, and synchronous delivery during onJoin would re-enter the
 * NetClient mid-connect); client→server bytes call straight into the
 * room's binary handler. Loaded lazily by NetClient so the singleplayer
 * bundle never includes the server room.
 */

import { initServerConfig } from "../../../../server/src/config/ServerConfig";
import {
	createVoxelRoomClass,
	setChunkGenerationFactory,
	type VoxelRoomBase,
	type VoxelRoomClient,
	type VoxelRoomInstance,
} from "../../../../server/src/rooms/VoxelRoom";
import { ChunkGenerationService } from "../../../../server/src/world/ChunkGenerationService";
import { BrowserChunkPool } from "./BrowserChunkPool";

/** Colyseus ClientState.JOINED. */
const CLIENT_STATE_JOINED = 1;
const CLIENT_STATE_LEAVING = 4;

export class LoopbackRoomClient implements VoxelRoomClient {
	state = CLIENT_STATE_JOINED;
	onData: ((data: Uint8Array) => void) | null = null;
	onLeaveRequest: ((code: number, reason?: string) => void) | null = null;
	onErrorRequest: ((code: number, message?: string) => void) | null = null;

	constructor(readonly sessionId: string) {}

	sendBytes(_type: string, data: Uint8Array): void {
		const copy = data.slice();
		const onData = this.onData;
		if (onData !== null) queueMicrotask(() => onData(copy));
	}

	leave(code?: number, message?: string): void {
		this.state = CLIENT_STATE_LEAVING;
		this.onLeaveRequest?.(code ?? 1000, message);
	}
}

export class IntegratedRoomBase implements VoxelRoomBase {
	maxClients = 4;
	/**
	 * No wire in a loopback, so chunk bytes are sent raw instead of being
	 * deflated here and inflated in the same process. The client already
	 * decodes the raw ChunkData/ChunkDataBatch message types.
	 */
	deflateChunks = false;
	private readonly clientSet = new Set<LoopbackRoomClient>();
	private binaryHandler:
		| ((client: VoxelRoomClient, data: Uint8Array) => void)
		| null = null;

	addClient(client: LoopbackRoomClient): void {
		this.clientSet.add(client);
	}

	removeClient(client: LoopbackRoomClient): void {
		this.clientSet.delete(client);
	}

	deliver(client: LoopbackRoomClient, data: Uint8Array): void {
		this.binaryHandler?.(client, data);
	}

	onMessageBytes(
		_type: string,
		handler: (client: VoxelRoomClient, data: Uint8Array) => void,
	): void {
		this.binaryHandler = handler;
	}

	broadcastBytes(
		_type: string,
		data: Uint8Array,
		options?: { except?: VoxelRoomClient },
	): void {
		for (const client of this.clientSet) {
			if (client !== options?.except) client.sendBytes("binary", data);
		}
	}
}

export interface IntegratedRoomHost {
	client: LoopbackRoomClient;
	join(playerName: string): Promise<void>;
	deliver(data: Uint8Array): void;
	leave(): Promise<void>;
}

/**
 * Create the room for one solo session. Config is initialized from
 * defaults + this world's seed (no server.properties in a browser), and
 * generation runs on BrowserChunkPool workers. World storage lands in
 * the same IndexedDB-backed ChunkStorage singleplayer uses, under the
 * integrated world's own name.
 */
export async function startIntegratedRoom(
	worldName: string,
	seed: string,
): Promise<IntegratedRoomHost> {
	initServerConfig({
		seed,
		maxPlayers: 4,
		serverName: "b102 Integrated (solo)",
		wasmEnabled: true,
		chunkWorkerThreads: 0,
	});
	setChunkGenerationFactory(
		() => new ChunkGenerationService(async () => new BrowserChunkPool()),
	);

	const RoomClass = createVoxelRoomClass(IntegratedRoomBase);
	// The factory's return type is narrowed to the VoxelRoomBase interface,
	// so assert the concrete base methods (addClient/deliver/...) back on.
	const room = new RoomClass() as unknown as VoxelRoomInstance &
		IntegratedRoomBase;
	await room.onCreate({ worldName, seed });

	const client = new LoopbackRoomClient("integrated-local");

	return {
		client,
		async join(playerName: string): Promise<void> {
			room.addClient(client);
			await room.onJoin(client, { name: playerName });
		},
		deliver(data: Uint8Array): void {
			room.deliver(client, data);
		},
		async leave(): Promise<void> {
			try {
				client.state = CLIENT_STATE_LEAVING;
				room.removeClient(client);
				room.onLeave(client, 1000);
				await room.onDispose();
			} finally {
				setChunkGenerationFactory(null);
			}
		},
	};
}

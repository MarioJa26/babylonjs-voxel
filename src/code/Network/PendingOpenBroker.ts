import type { NetClient } from "./NetClient";

export class PendingOpenBroker<TState> {
	private pending: {
		key: string;
		resolve: (state: TState) => void;
		reject: (error: Error) => void;
		timer: ReturnType<typeof setTimeout>;
	} | null = null;

	begin(
		label: string,
		key: string,
		timeoutMs: number,
		send: () => void,
	): Promise<TState> {
		this.fail(label, "superseded");

		return new Promise<TState>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.pending?.timer === timer) this.pending = null;
				reject(new Error(`${label} open timed out`));
			}, timeoutMs);
			this.pending = { key, resolve, reject, timer };
			send();
		});
	}

	takeIfKey(key: string): {
		resolve: (state: TState) => void;
		reject: (error: Error) => void;
	} | null {
		const pending = this.pending;
		if (!pending || pending.key !== key) return null;
		this.pending = null;
		clearTimeout(pending.timer);
		return pending;
	}

	fail(label: string, reason: string): void {
		const pending = this.pending;
		if (!pending) return;
		this.pending = null;
		clearTimeout(pending.timer);
		pending.reject(new Error(`${label} open ${reason}`));
	}
}

export class ClientHandlerBinding {
	readonly handler: (data: Uint8Array) => void;
	readonly onDisconnected: () => void;

	constructor(
		client: NetClient,
		onMessage: (data: Uint8Array) => void,
		onDisconnect: () => void,
	) {
		this.handler = onMessage;
		this.onDisconnected = onDisconnect;
		client.addBinaryHandler(this.handler);
		client.addDisconnectListener(this.onDisconnected);
	}

	dispose(client: NetClient): void {
		client.removeBinaryHandler(this.handler);
		client.removeDisconnectListener(this.onDisconnected);
	}
}

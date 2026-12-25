let yieldPort: MessagePort | null = null;
let yieldResolvers: Array<() => void> = [];

export function yieldToEventLoop(): Promise<void> {
	if (typeof MessageChannel === "undefined") {
		return new Promise((resolve) => setTimeout(resolve, 0));
	}
	return new Promise((resolve) => {
		if (yieldPort === null) {
			const channel = new MessageChannel();
			channel.port1.onmessage = () => {
				const resolvers = yieldResolvers;
				yieldResolvers = [];
				for (let i = 0; i < resolvers.length; i++) resolvers[i]();
			};
			yieldPort = channel.port2;
		}
		yieldResolvers.push(resolve);
		yieldPort.postMessage(null);
	});
}

export async function mapInWaves<T, R>(
	items: readonly T[],
	waveSize: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);

	for (let start = 0; start < items.length; start += waveSize) {
		if (start > 0) await yieldToEventLoop();

		const end = Math.min(start + waveSize, items.length);
		const wave: Promise<void>[] = [];

		for (let i = start; i < end; i++) {
			wave.push(
				fn(items[i], i).then((result) => {
					results[i] = result;
				}),
			);
		}

		await Promise.all(wave);
	}

	return results;
}

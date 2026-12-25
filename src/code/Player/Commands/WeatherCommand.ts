
export type WeatherCommandAction = "show" | "rain" | "clear";

export type WeatherCommandDeps = {
	currentIntensity: () => number;

	force?: (raining: boolean) => void;

	reply: (text: string) => void;
};

export function parseWeatherAction(
	args: string[],
): WeatherCommandAction | null {
	const arg = args[0]?.toLowerCase();

	if (arg === undefined || arg === "") return "show";
	if (arg === "rain" || arg === "raining" || arg === "on") return "rain";
	if (arg === "clear" || arg === "off" || arg === "stop") return "clear";

	return null;
}

export function weatherLabel(intensity: number): string {
	if (!Number.isFinite(intensity) || intensity <= 0) return "clear";
	if (intensity < 0.34) return "light rain";
	if (intensity < 0.67) return "rain";
	if (intensity < 0.9) return "heavy rain";
	return "downpour";
}

export function runWeatherCommand(
	args: string[],
	deps: WeatherCommandDeps,
): void {
	const action = parseWeatherAction(args);

	if (action === null) {
		deps.reply("Usage: !weather [rain | clear]");
		return;
	}

	if (action === "show") {
		const intensity = deps.currentIntensity();
		deps.reply(
			`Weather: ${weatherLabel(intensity)} (${Math.round(intensity * 100)}%)`,
		);
		return;
	}

	const raining = action === "rain";

	if (!deps.force) {
		deps.reply("Weather cannot be changed here");
		return;
	}

	deps.force(raining);
	deps.reply(`Weather set to ${raining ? "rain" : "clear"}`);
}

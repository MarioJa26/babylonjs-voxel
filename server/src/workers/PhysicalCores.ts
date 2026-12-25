import { readFileSync } from "node:fs";


export function detectPhysicalCores(logicalCores: number): number {
	const logical = Math.max(1, Math.floor(logicalCores) || 1);

	if (process.platform === "linux") {
		const fromProc = readLinuxPhysicalCores();
		if (fromProc !== null && fromProc >= 1 && fromProc <= logical) {
			return fromProc;
		}
	}

	if (logical >= 8) {
		return Math.max(1, Math.round(logical / 2));
	}

	return logical;
}

function readLinuxPhysicalCores(): number | null {
	let text: string;

	try {
		text = readFileSync("/proc/cpuinfo", "utf-8");
	} catch {
		return null;
	}

	const seen = new Set<string>();
	let physicalId: string | null = null;
	let coreId: string | null = null;

	const flush = (): void => {
		if (physicalId !== null && coreId !== null) {
			seen.add(`${physicalId}:${coreId}`);
		}
		physicalId = null;
		coreId = null;
	};

	for (const line of text.split("\n")) {
		const colon = line.indexOf(":");
		if (colon < 0) {
			flush();
			continue;
		}

		const key = line.slice(0, colon).trim();
		const value = line.slice(colon + 1).trim();

		if (key === "physical id") physicalId = value;
		else if (key === "core id") coreId = value;
	}

	flush();

	return seen.size > 0 ? seen.size : null;
}

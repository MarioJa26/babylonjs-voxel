
import type { TrackedMachine } from "./MachineState";
import {
	activeMachines,
	clearPowerStructureDirty,
	isPowerStructureDirty,
	key,
	tracked,
} from "./MachineState";
import {
	GENERATOR_POWER,
	MACHINE_POWER_DEMAND,
	MachineKind,
	powerFactor,
} from "./MachineTypes";

const NEIGHBORS: ReadonlyArray<readonly [number, number, number]> = [
	[0, 0, 1],
	[1, 0, 0],
	[0, 0, -1],
	[-1, 0, 0],
	[0, 1, 0],
	[0, -1, 0],
];

type PowerComponent = {
	consumers: TrackedMachine[];
	generators: TrackedMachine[];
	demand: number;
};

let powerComponents: PowerComponent[] = [];

export function rebuildPowerStructure(): void {
	clearPowerStructureDirty();
	powerComponents = [];

	const cablePositions = new Map<number, TrackedMachine>();
	for (const machine of tracked.values()) {
		if (machine.kind === MachineKind.Cable) {
			cablePositions.set(machine.key, machine);
		}
	}
	if (cablePositions.size === 0) return;

	const visited = new Set<number>();

	for (const [startKey, start] of cablePositions) {
		if (visited.has(startKey)) continue;

		const component: TrackedMachine[] = [];
		const queue = [start];
		visited.add(startKey);
		while (queue.length > 0) {
			const cable = queue.pop() as TrackedMachine;
			component.push(cable);
			for (const [ox, oy, oz] of NEIGHBORS) {
				const nk = key(cable.x + ox, cable.y + oy, cable.z + oz);
				const next = cablePositions.get(nk);
				if (next === undefined || visited.has(nk)) continue;
				visited.add(nk);
				queue.push(next);
			}
		}

		const members = new Map<number, TrackedMachine>();
		for (const cable of component) {
			for (const [ox, oy, oz] of NEIGHBORS) {
				const nk = key(cable.x + ox, cable.y + oy, cable.z + oz);
				const machine = tracked.get(nk);
				if (machine !== undefined) members.set(nk, machine);
			}
		}

		const consumers: TrackedMachine[] = [];
		const generators: TrackedMachine[] = [];
		let demand = 0;
		for (const machine of members.values()) {
			if (machine.kind === MachineKind.Generator) {
				generators.push(machine);
				continue;
			}
			demand += MACHINE_POWER_DEMAND[machine.kind];
			if (machine.kind !== MachineKind.Cable) consumers.push(machine);
		}

		powerComponents.push({ consumers, generators, demand });
	}
}

export function updatePower(): void {
	for (let i = 0; i < activeMachines.length; i++) {
		activeMachines[i].power = 0;
		activeMachines[i].sleep = 0;
	}

	for (const component of powerComponents) {
		let supply = 0;
		for (const generator of component.generators) {
			if (generator.record.burnRemaining > 0) supply += GENERATOR_POWER;
		}
		const factor = powerFactor(supply, component.demand);
		for (const consumer of component.consumers) consumer.power = factor;
	}
}

export function refreshPower(): void {
	if (isPowerStructureDirty()) rebuildPowerStructure();
	updatePower();
}

export function clearPowerState(): void {
	powerComponents = [];
}

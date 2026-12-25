export type AttributeKey = "moveSpeed" | "jumpHeight";

type AttributeModifier = {
	source: string;
	key: AttributeKey;
	multiplier: number;
};

export class PlayerAttributes {
	#modifiers = new Map<string, AttributeModifier>();

	public set(source: string, key: AttributeKey, multiplier: number): void {
		if (!Number.isFinite(multiplier) || multiplier <= 0) {
			this.#modifiers.delete(source);
			return;
		}
		this.#modifiers.set(source, { source, key, multiplier });
	}

	public remove(source: string): void {
		this.#modifiers.delete(source);
	}

	public getMultiplier(key: AttributeKey): number {
		let result = 1;
		for (const modifier of this.#modifiers.values()) {
			if (modifier.key === key) result *= modifier.multiplier;
		}
		return result;
	}

	public apply(key: AttributeKey, base: number): number {
		return base * this.getMultiplier(key);
	}
}

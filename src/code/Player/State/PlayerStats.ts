import { PlayerAttributes } from "../Progression/PlayerAttributes";

export const enum Gamemodes {
	Survival = 0,
	Creative = 1,
	Adventure = 2,
	Spectator = 3,
}

export const REACH_DISTANCE = 64;
export const REACH_AURA = 3;
export const ITEM_PICKUP_MAX_REACH = 2.0;

export type SavedPlayerStats = {
	xp: number;
	xpLevel: number;
};

export const MAX_CHARACTER_LEVEL = 30;

export const MAX_TOTAL_DAMAGE_REDUCTION = 0.8;

export class PlayerStats {
	public gamemode: Gamemodes = Gamemodes.Creative;

	public maxHealth = 100;
	public health = 100;
	public readonly baseMaxHealth = 100;
	public modMaxHealthBonus = 0;

	public maxHunger = 100;
	public hunger = 100;

	public maxStamina = 100;
	public stamina = 100;

	public maxMana = 100;
	public mana = 100;

	public xp = 0;
	public xpLevel = 0;

	public attributes = new PlayerAttributes();

	public healthRegenRate = 1;
	public staminaRegenRate = 15;
	public manaRegenRate = 5;
	public hungerDepletionRate = 0.01;
	public climbingStaminaRegenMultiplier = 0.25;

	public update(
		deltaTime: number,
		isSprinting: boolean,
		staminaRegenScale = 1,
	): void {
		const scale = Math.max(0, staminaRegenScale);
		if (!isSprinting && this.stamina < this.maxStamina) {
			this.stamina = Math.min(
				this.maxStamina,
				this.stamina + this.staminaRegenRate * deltaTime * scale,
			);
			if (this.hunger > 0) {
				this.hunger = Math.max(
					0,
					this.hunger -
						this.staminaRegenRate *
							this.hungerDepletionRate *
							deltaTime *
							scale,
				);
			}
		}

		if (this.mana < this.maxMana) {
			this.mana = Math.min(
				this.maxMana,
				this.mana + this.manaRegenRate * deltaTime,
			);
		}

		if (this.hunger > 50 && this.health < this.maxHealth) {
			this.health = Math.min(
				this.maxHealth,
				this.health + this.healthRegenRate * deltaTime,
			);
		}

		if (this.hunger <= 0) {
			this.takeDamage(2 * deltaTime);
		}
	}

	public setModMaxHealthBonus(bonus: number): void {
		this.modMaxHealthBonus = Number.isFinite(bonus) ? Math.max(0, bonus) : 0;
		this.maxHealth = this.baseMaxHealth + this.modMaxHealthBonus;
		if (this.health > this.maxHealth) this.health = this.maxHealth;
	}

	public damageReduction = 0;

	public modDamageReduction = 0;

	public takeDamage(amount: number): void {
		const reduction = Math.min(
			MAX_TOTAL_DAMAGE_REDUCTION,
			this.damageReduction + this.modDamageReduction,
		);
		const applied = reduction > 0 ? amount * (1 - reduction) : amount;
		this.health = Math.max(0, this.health - applied);
	}

	public xpForNextLevel(): number {
		if (this.xpLevel >= MAX_CHARACTER_LEVEL) return Infinity;
		return Math.floor(100 * (this.xpLevel + 1) ** 1.5);
	}

	public addXp(amount: number): void {
		if (!(amount > 0)) return;
		this.xp += Math.floor(amount);
		let need = this.xpForNextLevel();
		while (this.xp >= need) {
			this.xp -= need;
			this.xpLevel++;
			need = this.xpForNextLevel();
		}
	}

	public getSavedStatsState(): SavedPlayerStats {
		return {
			xp: Math.max(0, Math.floor(this.xp)),
			xpLevel: Math.max(0, Math.floor(this.xpLevel)),
		};
	}

	public restoreSavedStatsState(saved: SavedPlayerStats): boolean {
		if (saved === null || typeof saved !== "object") return false;
		const xp = (saved as { xp?: unknown }).xp;
		const xpLevel = (saved as { xpLevel?: unknown }).xpLevel;
		if (
			typeof xp !== "number" ||
			typeof xpLevel !== "number" ||
			!Number.isFinite(xp) ||
			!Number.isFinite(xpLevel) ||
			xp < 0 ||
			xpLevel < 0
		) {
			return false;
		}
		this.xp = Math.floor(xp);
		this.xpLevel = Math.min(MAX_CHARACTER_LEVEL, Math.floor(xpLevel));
		return true;
	}

	public heal(amount: number): void {
		this.health = Math.min(this.maxHealth, this.health + amount);
	}

	public consumeStamina(amount: number): boolean {
		if (this.stamina >= amount) {
			this.stamina -= amount;
			return true;
		}
		return false;
	}

	public consumeMana(amount: number): boolean {
		if (this.mana >= amount) {
			this.mana -= amount;
			return true;
		}
		return false;
	}

	public eat(amount: number): void {
		this.hunger = Math.min(this.maxHunger, this.hunger + amount);
	}
}

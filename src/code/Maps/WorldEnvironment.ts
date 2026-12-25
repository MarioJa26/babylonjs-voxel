import {
	addToScene,
	createDirectionalLight,
	createMeshFromData,
	type DirectionalLight,
	type EngineContext,
	getCameraPosition,
	type Mesh,
	removeFromScene,
	type SceneContext,
	type ShaderMaterial,
	setShaderUniform,
} from "@/code/Engine";
import { clamp01 } from "../Generation/Caves/CaveCarver";
import { GLOBAL_VALUES } from "../World/Settings/GLOBAL_VALUES";
import { SETTING_PARAMS } from "../World/Settings/SETTINGS_PARAMS";
import { createSkyMaterial } from "../World/Shader/SkyShaderLite";

const DOME_MOVE_THRESHOLD = 1.25;
const SKY_BOX_FAR_SCALE = 0.5;
const MAX_SUN_ELEVATION = 1.1;
const TWO_PI = Math.PI * 2;
const MOON_CYCLE_DAYS = 8;
const TWINKLE_WRAP_SEC = Math.PI * 200;

const RAIN_WETNESS = 0.85;

const SKY_BOX_POSITIONS = new Float32Array([
	-1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1,
	-1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1,
	-1, -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1,
	1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1,
	-1, -1, -1, 1, -1, -1, 1, -1, 1, -1, -1, 1,
	-1, 1, -1, 1, 1, -1, 1, 1, 1, -1, 1, 1,
]);
const SKY_BOX_NORMALS = new Float32Array(24 * 3);
for (let face = 0; face < 6; face++) {
	const n =
		face === 0
			? [0, 0, -1]
			: face === 1
				? [0, 0, 1]
				: face === 2
					? [-1, 0, 0]
					: face === 3
						? [1, 0, 0]
						: face === 4
							? [0, -1, 0]
							: [0, 1, 0];
	for (let v = 0; v < 4; v++) {
		const i = (face * 4 + v) * 3;
		SKY_BOX_NORMALS[i] = n[0];
		SKY_BOX_NORMALS[i + 1] = n[1];
		SKY_BOX_NORMALS[i + 2] = n[2];
	}
}
const SKY_BOX_INDICES = new Uint32Array(36);
for (let face = 0; face < 6; face++) {
	const b = face * 4;
	const o = face * 6;
	SKY_BOX_INDICES[o] = b;
	SKY_BOX_INDICES[o + 1] = b + 1;
	SKY_BOX_INDICES[o + 2] = b + 2;
	SKY_BOX_INDICES[o + 3] = b;
	SKY_BOX_INDICES[o + 4] = b + 2;
	SKY_BOX_INDICES[o + 5] = b + 3;
}

export class WorldEnvironment {
	public static instance: WorldEnvironment;

	private engine: EngineContext;
	private scene: SceneContext;
	private dirLight: DirectionalLight | null = null;
	private skybox: Mesh | null = null;
	private skyMaterial: ShaderMaterial | null = null;

	private timeOfDay = 120000;
	public timeScale = 0;
	public isPaused = false;
	public wetness = 0.1;

	public rainIntensity = 0;

	private lastRainIntensity = NaN;

	private lastSunDirX = NaN;
	private lastSunDirY = NaN;
	private lastSunDirZ = NaN;
	private lastSunIntensity = NaN;

	private lastDomeX = 0;
	private lastDomeY = 0;
	private lastDomeZ = 0;
	private lastFarPlane = NaN;

	private readonly sunDirectionUniform: [number, number, number] = [0, 0, 0];
	private readonly moonDirectionUniform: [number, number, number] = [0, -1, 0];

	private moonPhase = 0.5;
	private lastMoonDirX = NaN;
	private lastMoonDirY = NaN;
	private lastMoonDirZ = NaN;
	private lastMoonIllum = NaN;

	private elapsedSec = 0;

	private forceSunUpdate = true;

	private serverTimeOfDay = NaN;
	private serverSyncAt = 0;
	private serverDayDurationMs = SETTING_PARAMS.DAY_DURATION_MS;
	private serverDayCycle = true;

	constructor(engine: EngineContext, scene: SceneContext) {
		WorldEnvironment.instance = this;
		this.engine = engine;
		this.scene = scene;
		this.createLights();
		this.createSkybox();
	}

	private createLights(): void {
		const dir = GLOBAL_VALUES.skyLightDirection;
		this.dirLight = createDirectionalLight([dir.x, dir.y, dir.z], 1.0);
	}

	private createSkybox(): void {
		const skybox = createMeshFromData(
			this.engine,
			"skyBox",
			SKY_BOX_POSITIONS,
			SKY_BOX_NORMALS,
			SKY_BOX_INDICES,
		);
		const skyMaterial = createSkyMaterial();

		skybox.material = skyMaterial;
		skybox.pickable = false;
		skybox.receiveShadows = false;
		skybox.renderOrder = 300;

		this.skybox = skybox;
		this.skyMaterial = skyMaterial;

		this.syncDome();

		this.scene.clearColor = { r: 0.5, g: 0.7, b: 0.9, a: 1.0 };

		addToScene(this.scene, skybox);
	}

	private syncDome(): void {
		const skybox = this.skybox;
		const cam = this.scene.camera;

		if (!skybox || !cam) return;

		const camPos = getCameraPosition(cam);
		const dx = camPos.x - this.lastDomeX;
		const dy = camPos.y - this.lastDomeY;
		const dz = camPos.z - this.lastDomeZ;

		if (
			Math.abs(dx) > DOME_MOVE_THRESHOLD ||
			Math.abs(dy) > DOME_MOVE_THRESHOLD ||
			Math.abs(dz) > DOME_MOVE_THRESHOLD
		) {
			skybox.position.copyFrom(camPos);
			this.lastDomeX = camPos.x;
			this.lastDomeY = camPos.y;
			this.lastDomeZ = camPos.z;
		}

		const farPlane = cam.farPlane;

		if (farPlane !== this.lastFarPlane) {
			const r = SKY_BOX_FAR_SCALE * farPlane;
			skybox.scaling.set(r, r, r);
			this.lastFarPlane = farPlane;
		}
	}

	public update(deltaMs: number): void {
		this.syncDome();

		if (this.isPaused) return;

		const skyMaterial = this.skyMaterial;

		if (skyMaterial !== null) {
			let elapsedSec = this.elapsedSec + deltaMs * 0.001;

			if (elapsedSec >= TWINKLE_WRAP_SEC) {
				elapsedSec -= TWINKLE_WRAP_SEC;

				if (elapsedSec >= TWINKLE_WRAP_SEC) {
					elapsedSec %= TWINKLE_WRAP_SEC;
				}
			}

			this.elapsedSec = elapsedSec;
			setShaderUniform(skyMaterial, "time", elapsedSec);
		}

		this.pushRainUniform(skyMaterial);

		const timeScale = this.timeScale;
		const serverSyncAt = this.serverSyncAt;
		const shouldAdvanceLocalTime = timeScale !== 0;
		const shouldAdvanceServerTime =
			!shouldAdvanceLocalTime && serverSyncAt !== 0 && this.serverDayCycle;

		if (
			!shouldAdvanceLocalTime &&
			!shouldAdvanceServerTime &&
			!this.forceSunUpdate
		) {
			return;
		}

		const dayDurationMs = SETTING_PARAMS.DAY_DURATION_MS;
		const previousTimeOfDay = this.timeOfDay;
		let timeOfDay = previousTimeOfDay;

		if (shouldAdvanceLocalTime) {
			timeOfDay += deltaMs * timeScale;

			if (timeOfDay >= dayDurationMs) {
				timeOfDay -= dayDurationMs;

				if (timeOfDay >= dayDurationMs) {
					timeOfDay %= dayDurationMs;
				}
			} else if (timeOfDay < 0) {
				timeOfDay =
					((timeOfDay % dayDurationMs) + dayDurationMs) % dayDurationMs;
			}
		} else if (shouldAdvanceServerTime) {
			const elapsedSinceSyncMs = performance.now() - serverSyncAt;
			let dayFraction =
				this.serverTimeOfDay + elapsedSinceSyncMs / this.serverDayDurationMs;

			if (dayFraction >= 1) {
				dayFraction -= 1;

				if (dayFraction >= 1) {
					dayFraction %= 1;
				}
			} else if (dayFraction < 0) {
				dayFraction = ((dayFraction % 1) + 1) % 1;
			}

			timeOfDay = dayFraction * dayDurationMs;
		}

		this.timeOfDay = timeOfDay;
		this.forceSunUpdate = false;

		const dayFraction = timeOfDay / dayDurationMs;
		const sunAngle = dayFraction * TWO_PI;

		const sinSunAngle = Math.sin(sunAngle);
		const cosSunAngle = Math.cos(sunAngle);
		const sunElevation = sinSunAngle * MAX_SUN_ELEVATION;
		const sunElevationSin = Math.sin(sunElevation);
		const sunElevationCos = Math.cos(sunElevation);

		const sx = sunElevationCos * cosSunAngle;
		const sy = sunElevationSin;
		const sz = sunElevationCos * sinSunAngle;

		const globalSunDirection = GLOBAL_VALUES.skyLightDirection;
		globalSunDirection.x = -sx;
		globalSunDirection.y = -sy;
		globalSunDirection.z = -sz;

		const sunIntensity = sinSunAngle > 0 ? sinSunAngle : 0;
		const dirLight = this.dirLight;

		if (dirLight !== null && sunIntensity !== this.lastSunIntensity) {
			dirLight.intensity = sunIntensity;
			this.lastSunIntensity = sunIntensity;
		}

		if (
			skyMaterial !== null &&
			(sx !== this.lastSunDirX ||
				sy !== this.lastSunDirY ||
				sz !== this.lastSunDirZ)
		) {
			const sunUniform = this.sunDirectionUniform;
			sunUniform[0] = sx;
			sunUniform[1] = sy;
			sunUniform[2] = sz;

			setShaderUniform(skyMaterial, "sunDirection", sunUniform);

			this.lastSunDirX = sx;
			this.lastSunDirY = sy;
			this.lastSunDirZ = sz;
		}

		const dayDelta = (timeOfDay - previousTimeOfDay) / dayDurationMs;

		if (Math.abs(dayDelta) <= 0.25) {
			let moonPhase = this.moonPhase + dayDelta / MOON_CYCLE_DAYS;

			if (moonPhase >= 1) {
				moonPhase -= 1;
			} else if (moonPhase < 0) {
				moonPhase += 1;
			}

			this.moonPhase = moonPhase;
		}

		let moonDayFraction = dayFraction + this.moonPhase;

		if (moonDayFraction >= 1) {
			moonDayFraction -= 1;
		}

		const moonAngle = moonDayFraction * TWO_PI;
		const sinMoonAngle = Math.sin(moonAngle);
		const cosMoonAngle = Math.cos(moonAngle);
		const moonElevation = sinMoonAngle * MAX_SUN_ELEVATION;
		const moonElevationSin = Math.sin(moonElevation);
		const moonElevationCos = Math.cos(moonElevation);

		const mx = moonElevationCos * cosMoonAngle;
		const my = moonElevationSin;
		const mz = moonElevationCos * sinMoonAngle;

		const moonIllum = 0.5 - 0.5 * Math.cos(this.moonPhase * TWO_PI);

		if (
			skyMaterial !== null &&
			(mx !== this.lastMoonDirX ||
				my !== this.lastMoonDirY ||
				mz !== this.lastMoonDirZ ||
				moonIllum !== this.lastMoonIllum)
		) {
			const moonUniform = this.moonDirectionUniform;
			moonUniform[0] = mx;
			moonUniform[1] = my;
			moonUniform[2] = mz;

			setShaderUniform(skyMaterial, "moonDirection", moonUniform);
			setShaderUniform(skyMaterial, "moonIllum", moonIllum);

			this.lastMoonDirX = mx;
			this.lastMoonDirY = my;
			this.lastMoonDirZ = mz;
			this.lastMoonIllum = moonIllum;
		}
	}

	public getTimeOfDayMs(): number {
		return this.timeOfDay;
	}

	public get effectiveWetness(): number {
		const total = this.wetness + this.rainIntensity * RAIN_WETNESS;
		return clamp01(total);
	}

	private pushRainUniform(skyMaterial: ShaderMaterial | null): void {
		if (this.rainIntensity === this.lastRainIntensity) return;

		this.lastRainIntensity = this.rainIntensity;

		if (skyMaterial !== null) {
			setShaderUniform(skyMaterial, "rainIntensity", this.rainIntensity);
		}
	}

	public setTime(time: number): void {
		this.timeOfDay = (time % 1) * SETTING_PARAMS.DAY_DURATION_MS;

		this.serverTimeOfDay = NaN;
		this.serverSyncAt = 0;

		this.forceSunUpdate = true;
	}

	public syncWithServer(timeOfDay: number): void {
		this.serverTimeOfDay = timeOfDay % 1;
		this.serverSyncAt = performance.now();
		this.timeOfDay = this.serverTimeOfDay * SETTING_PARAMS.DAY_DURATION_MS;
		this.forceSunUpdate = true;
	}

	public setServerDaySettings(dayDurationMs: number, dayCycle: boolean): void {
		this.serverDayDurationMs =
			Number.isFinite(dayDurationMs) && dayDurationMs > 0
				? dayDurationMs
				: SETTING_PARAMS.DAY_DURATION_MS;
		this.serverDayCycle = dayCycle;
	}

	public dispose(): void {
		if (this.skybox) {
			removeFromScene(this.scene, this.skybox);
		}

		this.skybox = null;
		this.skyMaterial = null;
		this.dirLight = null;
	}
}


export const WORLD_ROUTE_PREFIX = "/world/";

export const SERVER_ROUTE_PREFIX = "/server/";

const APP_PREFIX = "b102";
const WORLD_LOCAL_STORAGE_PREFIX = `${APP_PREFIX}.world.`;
const MP_CACHE_PREFIX = "__mp__cache__";

export function isMpCacheName(name: string): boolean {
	return name.startsWith(MP_CACHE_PREFIX);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips filesystem/path-unsafe chars
const ILLEGAL_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g;

const LEADING_DOTS_OR_SPACES = /^[. ]+/;
const TRAILING_DOTS_OR_SPACES = /[. ]+$/g;

function currentPathname(): string {
	const location = globalThis?.location;
	return typeof location?.pathname === "string" ? location.pathname : "";
}

function decodePathSegment(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

function firstRouteSegment(pathname: string, prefix: string): string | null {
	if (!pathname.startsWith(prefix)) return null;

	const start = prefix.length;
	const slash = pathname.indexOf("/", start);

	return slash === -1 ? pathname.slice(start) : pathname.slice(start, slash);
}

export function sanitizeWorldName(raw: string): string {
	return raw
		.trim()
		.replace(ILLEGAL_NAME_CHARS, "")
		.replace(LEADING_DOTS_OR_SPACES, "")
		.replace(TRAILING_DOTS_OR_SPACES, "")
		.slice(0, 64);
}

export function isValidWorldName(name: string): boolean {
	return name.length > 0 && name !== "." && name !== "..";
}

export function getWorldNameFromUrl(
	pathname: string = currentPathname(),
): string | null {
	const raw = firstRouteSegment(pathname, WORLD_ROUTE_PREFIX);
	if (raw === null || raw.length === 0) return null;

	const name = sanitizeWorldName(decodePathSegment(raw));
	return isValidWorldName(name) ? name : null;
}

export function worldPath(name: string): string {
	return WORLD_ROUTE_PREFIX + encodeURIComponent(name);
}

export function getServerNameFromUrl(
	pathname: string = currentPathname(),
): string | null {
	const raw = firstRouteSegment(pathname, SERVER_ROUTE_PREFIX);
	return raw !== null && raw.length !== 0 ? decodePathSegment(raw) : null;
}

export function serverPath(name: string): string {
	return SERVER_ROUTE_PREFIX + encodeURIComponent(name);
}

export function mpCacheNameForServer(serverName: string): string {
	const safeName = sanitizeWorldName(serverName) || "server";
	return `${MP_CACHE_PREFIX}${safeName}-${shortHash(serverName)}`;
}

function shortHash(value: string): string {
	let hash = 0x811c9dc5;

	for (let i = 0; i < value.length; i++) {
		hash ^= value.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}

	return (hash >>> 0).toString(36);
}

export function mpLocalCacheName(): string {
	return mpCacheNameForServer(getServerNameFromUrl() ?? "default");
}

export function worldSeed(name: string): string {
	return `${APP_PREFIX}:${name}`;
}

export function worldLocalStorageKey(name: string, baseKey: string): string {
	return WORLD_LOCAL_STORAGE_PREFIX + name + "." + baseKey;
}

export const WORLD_SEED_BASE_KEY = "seed.v1";

export function getStoredWorldSeed(worldName: string): string | null {
	return localStorage.getItem(
		worldLocalStorageKey(worldName, WORLD_SEED_BASE_KEY),
	);
}

export function setStoredWorldSeed(worldName: string, seed: string): void {
	localStorage.setItem(
		worldLocalStorageKey(worldName, WORLD_SEED_BASE_KEY),
		seed,
	);
}

export function removeStoredWorldSeed(worldName: string): void {
	localStorage.removeItem(worldLocalStorageKey(worldName, WORLD_SEED_BASE_KEY));
}

export function worldSeedFor(worldName: string): string {
	return getStoredWorldSeed(worldName) ?? worldSeed(worldName);
}

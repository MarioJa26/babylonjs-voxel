
let _isInCave = false;

type CaveStateListener = (inCave: boolean) => void;
const _caveStateListeners = new Set<CaveStateListener>();

export function isInCave(): boolean {
	return _isInCave;
}

export function onCaveStateChanged(listener: CaveStateListener): () => void {
	_caveStateListeners.add(listener);
	return () => {
		_caveStateListeners.delete(listener);
	};
}

export function setInCave(value: boolean): void {
	if (_isInCave === value) return;
	_isInCave = value;
	for (const listener of _caveStateListeners) listener(value);
}

let _gameTimeScale = 0;
export function getGameTimeScale(): number {
	return _gameTimeScale;
}
export function setGameTimeScale(value: number): void {
	_gameTimeScale = value;
}

export const enum UiFocus {
	pauseMenu,
	inventory,
	masonTable,
	woodCrate,
	station,
	chat,
	modLoadout,
	belt,
}

const _openUi = new Set<UiFocus>();

let _onAllUiClosed: (() => void) | null = null;


type UiFocusListener = (uiOpen: boolean, paused: boolean) => void;

const _uiFocusListeners = new Set<UiFocusListener>();
let _notifiedUiOpen = false;
let _notifiedPaused = false;

export function onUiFocusChanged(listener: UiFocusListener): () => void {
	_uiFocusListeners.add(listener);
	return () => {
		_uiFocusListeners.delete(listener);
	};
}

function notifyUiFocusChanged(): void {
	const uiOpen = _openUi.size > 0;
	const paused = _openUi.has(UiFocus.pauseMenu);

	if (uiOpen === _notifiedUiOpen && paused === _notifiedPaused) return;

	_notifiedUiOpen = uiOpen;
	_notifiedPaused = paused;

	for (const listener of _uiFocusListeners) listener(uiOpen, paused);
}

export function setOnAllUiClosed(handler: (() => void) | null): void {
	_onAllUiClosed = handler;
}

export function openUi(focus: UiFocus): void {
	_openUi.add(focus);
	notifyUiFocusChanged();
}
export function closeUi(focus: UiFocus): void {
	_openUi.delete(focus);
	if (_openUi.size === 0) _onAllUiClosed?.();
	notifyUiFocusChanged();
}
export function isUiOpen(focus?: UiFocus): boolean {
	return focus ? _openUi.has(focus) : _openUi.size > 0;
}

export function getIsPaused(): boolean {
	return _openUi.has(UiFocus.pauseMenu);
}
export function setIsPaused(value: boolean): void {
	if (value) _openUi.add(UiFocus.pauseMenu);
	else _openUi.delete(UiFocus.pauseMenu);
	notifyUiFocusChanged();
}

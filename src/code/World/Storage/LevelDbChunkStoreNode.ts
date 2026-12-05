// ---------------------------------------------------------------------------
// Node.js-only Level (rocksdb-backed) opener for LevelDbChunkStore.
//
// This file must never be imported from the browser graph: it pulls in the
// Node-only `level` package plus node:fs and node:path, which Vite would
// externalize into the web build as dead weight. The browser opener
// (IndexedDB) lives in LevelDbChunkStore.ts and is reached through a lazy
// `await import()` of this module that only executes on Node — but the
// dynamic import alone is not enough, because a static reference anywhere in
// the browser graph would still bundle the module. Keep all Node-only entry
// points in this file.
// ---------------------------------------------------------------------------

export async function openLevelDb(dbPath: string): Promise<any> {
	const { Level } = await import("level");
	const { existsSync, mkdirSync } = await import("node:fs");
	const { resolve } = await import("node:path");

	const absPath = resolve(process.cwd(), dbPath);
	if (!existsSync(absPath)) mkdirSync(absPath, { recursive: true });

	const db = new Level(absPath, {
		valueEncoding: "buffer",
		keyEncoding: "utf8",
	});

	await db.open();
	return db;
}

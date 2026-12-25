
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

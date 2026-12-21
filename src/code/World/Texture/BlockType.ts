export enum BlockType {
	Air = 0,
	Cobble = 1,
	FactoryWall = 2,
	GravellySand = 3,
	BrickWall10 = 4,
	CastleBrickRed = 5,
	Metal01 = 6,
	ConcreteTileFacade = 7,
	GrayRocks = 8,
	StoneTileWall = 9,
	BarkWillow02 = 10,
	DiagonalParquet = 11,
	OldWoodFloor = 12,
	WoodTable = 13,
	RockyTerrain02 = 14,
	Grass001 = 15,
	CheckeredPavementTiles = 16,
	WoodInlaidStoneWall = 17,
	StoneTiles02 = 18,
	CrackedConcrete = 19,
	RockWall12 = 20,
	JapaneseStoneWall = 21,
	PineBark = 22,
	MudCrackedDry03 = 23,
	MetalGrateRusty = 24,
	SlabTiles = 25,
	PatternedSlateTiles = 26,
	ConcretePanels = 27,
	BarkBrown02 = 28,
	SlateFloor = 29,
	Water = 30,
	BarkBrown01 = 31,
	BeamWall01 = 32,
	MetasequoiaBark = 33,
	MossWood = 34,
	WoodPlanks = 35,
	OldPlanks02 = 36,
	PlankFlooring02 = 37,
	RoofSlates02 = 38,
	RoughWood = 39,
	ThatchRoofAngled = 40,
	WoodPlankWall = 41,
	WoodTrunkWall = 42,
	ForestLeaves02 = 43,
	LeavesForestGround = 44,
	RocksGround02 = 45,
	CoastLandRocks01 = 46,
	AerialBeach01 = 47,
	Cobblestone03 = 48,
	AntiSlipConcrete = 49,
	ConcreteBlockWall02 = 50,
	ConcreteMoss = 51,
	FloorTiles09 = 52,
	ConcreteTiles = 53,
	GraniteWall = 54,
	PatternedBrickWall03 = 55,
	PatternedConcretePavers02 = 56,
	QuarryWall = 57,
	RectangularFacadeTiles02 = 58,
	RedSandstoneWall = 59,
	Glass01 = 60,
	Glass02 = 61,
	CraftingTable = 62,
	BoatCreator = 63,
	GrassCross = 64,
	SavannahGrass = 65,
	SavannahGrassCross = 66,
	Obsidian = 67,
	Mycelium = 68,
	Sulphur = 69,
	Peat = 70,
	MossyCobble = 71,
	AncientCrackedStone = 72,
	BirchBark = 73,
	BirchLeaves = 74,
	IceBlock = 75,
	MushroomStem = 76,
	MushroomAmanitacap = 77,
	GlacierIce = 78,
	ExposedCrystalBlock = 79,
	CrystalBlock = 80,
	BasaltBlock = 81,
	TerracottaBlock = 82,
	SaltBlock = 83,
	CoralBlock = 84,
	PalmTrunk = 85,
	PalmLeaves = 86,
	SierranConiferBark = 87,
	SierranConiferLeaves = 88,
	PineLeaves = 89,
	MasonTable = 90,
	Grass006Cross = 91,
	WoodCrate = 92,
	SequoiaLeaves = 93,
	Torch = 94,
	MangroveWood = 95,
	Cobblecoal = 96,
	Cobblecopper = 97,
	Cobblegold = 98,
	Cobbleiron = 99,
	Tnt = 100,
	RubyOre = 101,
	SapphireOre = 102,
	EmeraldOre = 103,
	/**
	 * Interactable Maya temple glyph. Right-clicking toggles the crystal ring
	 * around it; see Entities/MayaTempleGlyphs. Reuses the red sandstone
	 * texture, so it needs no new art.
	 */
	TempleGlyph = 104,
	// ─── Stations (Phase 3a) ───
	// All three reuse existing textures, following the TempleGlyph precedent, so
	// they need no new art. Swap these paths when dedicated art lands.
	/** Brick kiln. Burns fuel into charcoal; the fuel slot is the material. */
	Kiln = 105,
	/** Metal furnace. Smelts ore into ingots; needs input *and* fuel. */
	Furnace = 106,
	/** Slate grindstone. Repairs the durability of whatever tool is placed on it. */
	Whetstone = 107,
	/** Alloying station: melts scrap, mixes metals, and quick-repairs. */
	Crucible = 108,
	/** Smithing station: draws wire, weaves chain, plates, tips tools, inscribes runes. */
	Anvil = 109,
	/** T6+ alloying station for the reinforced metals. */
	Smeltery = 110,
	/**
	 * Tin ore. Shallow and rare — bronze is the first alloy, so it must not be
	 * a deep-and-late unlock. Reuses the gold ore texture family.
	 */
	TinOre = 111,

	// ─── Placed smithing tools (Phase 3c) ───
	// One block per (kind, tier) so the tier is visible in the world: a stone
	// hammer and an iron hammer that look identical would defeat the purpose of
	// placing them beside a station. Wear lives in blockState bits 0-2, which
	// costs no persistence at all — see Player/Inventory/SmithTools.ts.
	//
	// Ordered by SmithTools.SMITH_TOOL_KINDS x SMITH_TOOL_TIERS:
	//   hammer, tongs, chisel, graver, burin, rune_engraver, underworldbrand
	//   each ascending Stone, Bronze, Iron, ReinforcedIron, ReinforcedSilver,
	//   UnderworldIron.
	SmithToolHammer = 120,
	Cauldron = 162,

	// ─── Liquids (see World/Liquid/LiquidRegistry.ts) ───
	// Flowing liquids: level lives in blockState bits 0-3 (0 = source).
	// Registered in LiquidRegistry as LAVA_LIQUID / OIL_LIQUID.
	/** Glowing, damaging liquid. Atlas tile = id - 1 = 162. */
	Lava = 163,
	/** Dark, harmless liquid. Atlas tile = id - 1 = 163. */
	Oil = 164,
	/** Minecraft-style non-solid flame block. Atlas tile = id - 1 = 164. */
	Fire = 165,

	// ─── Factory machines (Phase B) ───
	// Reuse existing textures (TempleGlyph precedent); swap when art lands.
	// Facing lives in the machine record, not blockState.
	BurnerDrill = 166,
	IronDrill = 167,
	DeepDrill = 168,
	WoodenBelt = 169,
	IronBelt = 170,
	Loader = 171,
	Assembler = 172,
	BurnerGenerator = 173,
	Cable = 174,
	// Directional belt variants. Per-face textures do not rotate with block
	// state, so the arrow is baked into each direction's own block instead.
	// Order per tier is North, East, South, West (= facing 0-3).
	WoodenBeltNorth = 175,
	WoodenBeltEast = 176,
	WoodenBeltSouth = 177,
	WoodenBeltWest = 178,
	IronBeltNorth = 179,
	IronBeltEast = 180,
	IronBeltSouth = 181,
	IronBeltWest = 182,
	// Splitter: a 2-wide belt block (anchor + partner cell to its right).
	// Universal form plus directional variants, same pattern as belts.
	// Order per tier is North, East, South, West (= facing 0-3).
	Splitter = 183,
	SplitterNorth = 184,
	SplitterEast = 185,
	SplitterSouth = 186,
	SplitterWest = 187,
}

export const Hardness = {
	GLASS: 0.1,
	LEAVES: 0.2,
	//
	DIRT: 0.6,
	WOOD: 1.3,
	STONE: 1.5,
	BRICK: 2.0,

	METAL: 3.0,

	UNBREAKABLE: Infinity,
};

export function isPassThroughBlock(blockId: number): boolean {
	return (
		blockId === BlockType.Air ||
		blockId === BlockType.Water ||
		blockId === BlockType.Lava ||
		blockId === BlockType.Oil ||
		blockId === BlockType.Fire ||
		blockId === BlockType.GrassCross ||
		blockId === BlockType.SavannahGrassCross ||
		blockId === BlockType.Grass006Cross ||
		blockId === BlockType.Torch
	);
}

export function isCollidableBlock(blockId: number): boolean {
	return !isPassThroughBlock(blockId);
}

export function getMovementCost(blockId: number): number {
	if (blockId === BlockType.Water) return 15;
	if (blockId === BlockType.Lava) return 30;
	if (blockId === BlockType.Oil) return 20;
	if (isCollidableBlock(blockId)) return 1;
	return Infinity;
}

export function getWaterLevel(blockId: number, state: number): number {
	return blockId === BlockType.Water ? state & 0xf : 0;
}

export function isWaterSource(blockId: number, state: number): boolean {
	return blockId === BlockType.Water && (state & 0xf) === 0;
}


export interface Ingredient {
	itemId: number;
	count: number;
}

export interface Recipe {
	resultId: number;
	resultCount: number;
	ingredients: Ingredient[];
	station?:
		| "kiln"
		| "furnace"
		| "crucible"
		| "anvil"
		| "whetstone"
		| "smeltery";
	minTier?: number;
}

export function isHandRecipe(recipe: Recipe): boolean {
	return recipe.station === undefined;
}

export const Recipes: Recipe[] = [
	{ resultId: 35, resultCount: 4, ingredients: [{ itemId: 10, count: 1 }] },
	{ resultId: 35, resultCount: 4, ingredients: [{ itemId: 22, count: 1 }] },
	{ resultId: 35, resultCount: 4, ingredients: [{ itemId: 28, count: 1 }] },
	{ resultId: 35, resultCount: 4, ingredients: [{ itemId: 31, count: 1 }] },
	{ resultId: 35, resultCount: 4, ingredients: [{ itemId: 33, count: 1 }] },
	{ resultId: 35, resultCount: 4, ingredients: [{ itemId: 42, count: 1 }] },
	{ resultId: 35, resultCount: 4, ingredients: [{ itemId: 73, count: 1 }] },
	{ resultId: 35, resultCount: 4, ingredients: [{ itemId: 85, count: 1 }] },
	{ resultId: 35, resultCount: 4, ingredients: [{ itemId: 87, count: 1 }] },
	{ resultId: 35, resultCount: 4, ingredients: [{ itemId: 95, count: 1 }] },
	{
		resultId: 1000,
		resultCount: 1,
		ingredients: [{ itemId: 35, count: 5 }],
	},
	{
		resultId: 1001,
		resultCount: 1,
		ingredients: [{ itemId: 35, count: 5 }],
	},
	{
		resultId: 1002,
		resultCount: 1,
		ingredients: [{ itemId: 35, count: 5 }],
	},
	{
		resultId: 1003,
		resultCount: 1,
		ingredients: [{ itemId: 35, count: 5 }],
	},
	{
		resultId: 1004,
		resultCount: 1,
		ingredients: [{ itemId: 35, count: 5 }],
	},
	{
		resultId: 1005,
		resultCount: 1,
		ingredients: [
			{ itemId: 35, count: 2 },
			{ itemId: 1, count: 3 },
		],
	},
	{
		resultId: 1006,
		resultCount: 1,
		ingredients: [
			{ itemId: 35, count: 2 },
			{ itemId: 1, count: 3 },
		],
	},
	{
		resultId: 1007,
		resultCount: 1,
		ingredients: [
			{ itemId: 35, count: 2 },
			{ itemId: 1, count: 3 },
		],
	},
	{
		resultId: 1008,
		resultCount: 1,
		ingredients: [
			{ itemId: 35, count: 2 },
			{ itemId: 1, count: 3 },
		],
	},
	{
		resultId: 1009,
		resultCount: 1,
		ingredients: [
			{ itemId: 35, count: 2 },
			{ itemId: 1, count: 3 },
		],
	},
	{
		resultId: 92,
		resultCount: 1,
		ingredients: [{ itemId: 35, count: 10 }],
	},
	{
		resultId: 1023,
		resultCount: 4,
		ingredients: [{ itemId: 35, count: 1 }],
	},
	{
		resultId: 1040,
		resultCount: 4,
		ingredients: [
			{ itemId: 1021, count: 1 },
			{ itemId: 1023, count: 4 },
		],
	},
	{
		resultId: 1041,
		resultCount: 4,
		ingredients: [
			{ itemId: 1025, count: 1 },
			{ itemId: 1023, count: 4 },
		],
	},
	{
		resultId: 1042,
		resultCount: 4,
		ingredients: [
			{ itemId: 1019, count: 1 },
			{ itemId: 1023, count: 4 },
		],
	},
	{
		resultId: 1043,
		resultCount: 4,
		ingredients: [
			{ itemId: 1026, count: 1 },
			{ itemId: 1023, count: 4 },
		],
	},
	{
		resultId: 1044,
		resultCount: 4,
		ingredients: [
			{ itemId: 60, count: 1 },
			{ itemId: 1023, count: 4 },
		],
	},
	{
		resultId: 1045,
		resultCount: 1,
		ingredients: [
			{ itemId: 100, count: 1 },
			{ itemId: 1023, count: 1 },
		],
	},
	{
		resultId: 1049,
		resultCount: 1,
		ingredients: [{ itemId: 1046, count: 1 }],
	},
	{
		resultId: 1050,
		resultCount: 1,
		ingredients: [{ itemId: 1047, count: 1 }],
	},
	{
		resultId: 1051,
		resultCount: 1,
		ingredients: [{ itemId: 1048, count: 1 }],
	},
	{
		resultId: 1119,
		resultCount: 3,
		ingredients: [{ itemId: 1118, count: 1 }],
	},
	{
		resultId: 1120,
		resultCount: 1,
		ingredients: [{ itemId: 1119, count: 5 }],
	},
	{
		resultId: 1121,
		resultCount: 1,
		ingredients: [{ itemId: 1119, count: 8 }],
	},
	{
		resultId: 1122,
		resultCount: 1,
		ingredients: [{ itemId: 1119, count: 7 }],
	},
	{
		resultId: 1123,
		resultCount: 1,
		ingredients: [{ itemId: 1119, count: 4 }],
	},
	{
		resultId: 105,
		resultCount: 1,
		ingredients: [{ itemId: 1, count: 8 }],
	},
	{
		resultId: 106,
		resultCount: 1,
		ingredients: [
			{ itemId: 105, count: 1 },
			{ itemId: 1, count: 4 },
		],
	},
	{
		resultId: 107,
		resultCount: 1,
		ingredients: [
			{ itemId: 1, count: 4 },
			{ itemId: 35, count: 1 },
		],
	},
	{
		resultId: 108,
		resultCount: 1,
		ingredients: [
			{ itemId: 1, count: 8 },
			{ itemId: 1021, count: 2 },
		],
		station: "crucible",
		minTier: 3,
	},
	{
		resultId: 109,
		resultCount: 1,
		ingredients: [
			{ itemId: 1, count: 8 },
			{ itemId: 1021, count: 3 },
		],
		station: "crucible",
		minTier: 3,
	},
	{
		resultId: 110,
		resultCount: 1,
		ingredients: [
			{ itemId: 1, count: 16 },
			{ itemId: 1025, count: 4 },
		],
		station: "smeltery",
		minTier: 6,
	},
	{
		resultId: 1126,
		resultCount: 1,
		ingredients: [
			{ itemId: 1026, count: 3 },
			{ itemId: 1125, count: 1 },
		],
		station: "crucible",
		minTier: 3,
	},

	{
		resultId: 1133,
		resultCount: 2,
		ingredients: [{ itemId: 1021, count: 1 }],
	},
	{
		resultId: 1134,
		resultCount: 1,
		ingredients: [{ itemId: 1133, count: 2 }],
	},
	{
		resultId: 1135,
		resultCount: 4,
		ingredients: [{ itemId: 1026, count: 1 }],
	},
	{
		resultId: 1136,
		resultCount: 1,
		ingredients: [
			{ itemId: 1135, count: 2 },
			{ itemId: 1133, count: 1 },
		],
	},
	{
		resultId: 1137,
		resultCount: 1,
		ingredients: [
			{ itemId: 1133, count: 8 },
			{ itemId: 1134, count: 4 },
		],
	},
	{
		resultId: 1138,
		resultCount: 1,
		ingredients: [
			{ itemId: 1137, count: 1 },
			{ itemId: 1134, count: 4 },
			{ itemId: 1136, count: 2 },
		],
	},

	{
		resultId: 166,
		resultCount: 1,
		ingredients: [
			{ itemId: 1133, count: 12 },
			{ itemId: 1134, count: 6 },
			{ itemId: 1137, count: 1 },
		],
	},
	{
		resultId: 167,
		resultCount: 1,
		ingredients: [
			{ itemId: 1133, count: 20 },
			{ itemId: 1134, count: 10 },
			{ itemId: 1136, count: 4 },
		],
	},
	{
		resultId: 168,
		resultCount: 1,
		ingredients: [
			{ itemId: 1133, count: 20 },
			{ itemId: 1134, count: 10 },
			{ itemId: 1136, count: 8 },
			{ itemId: 1138, count: 2 },
		],
	},
	{
		resultId: 169,
		resultCount: 2,
		ingredients: [
			{ itemId: 35, count: 4 },
			{ itemId: 1134, count: 1 },
		],
	},
	{
		resultId: 170,
		resultCount: 2,
		ingredients: [
			{ itemId: 1133, count: 2 },
			{ itemId: 1134, count: 1 },
		],
	},
	{
		resultId: 171,
		resultCount: 1,
		ingredients: [
			{ itemId: 1133, count: 4 },
			{ itemId: 1134, count: 2 },
		],
	},
	{
		resultId: 172,
		resultCount: 1,
		ingredients: [
			{ itemId: 1133, count: 16 },
			{ itemId: 1134, count: 8 },
			{ itemId: 1136, count: 2 },
		],
	},
	{
		resultId: 173,
		resultCount: 1,
		ingredients: [
			{ itemId: 1133, count: 12 },
			{ itemId: 1134, count: 4 },
			{ itemId: 1136, count: 2 },
		],
	},
	{
		resultId: 174,
		resultCount: 4,
		ingredients: [{ itemId: 1135, count: 2 }],
	},
];

export interface MasonRecipe {
	sourceBlockId: number;
	targetShape: string;
	resultBlockId: number;
	resultBlockState: number;
}

export const MasonRecipes: MasonRecipe[] = [];

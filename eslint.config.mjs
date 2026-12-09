import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tsEslint from "typescript-eslint";

export default defineConfig([
	// 1. Global ignores
	{
		ignores: [
			"**/dist/**",
			"**/node_modules/**",
			"src/BabylonExamples/**",
			"src/code_js/**",
			"tests/**",
			"extract-footprint.cjs",
		],
	},

	// 2. Base configs
	js.configs.recommended,
	...tsEslint.configs.recommended,

	// 3. TS files
	{
		files: ["**/*.ts", "**/*.tsx"],
		languageOptions: {
			parserOptions: {
				parser: tsEslint.parser,
				ecmaVersion: "latest",
				sourceType: "module",
			},
		},
		rules: {
			"no-console": "off",
			"no-debugger": "off",
			"@typescript-eslint/no-explicit-any": "off",
			"@typescript-eslint/no-unused-expressions": "off",
			// Engine APIs are consumed through the port so a backend swap does
			// not touch game code. Only the port itself may import the backend.
			"no-restricted-imports": [
				"error",
				{
					paths: [
						{
							name: "@babylonjs/lite",
							message: "Import engine APIs from @/code/Engine instead.",
						},
					],
					patterns: ["@babylonjs/lite/*"],
				},
			],
		},
	},

	// 3b. The engine port is the one place allowed to touch the backend.
	{
		files: ["src/code/Engine/**/*.ts"],
		rules: {
			"no-restricted-imports": "off",
		},
	},

	// 4. Config / node-ish files
	{
		files: [
			"**/*.config.js",
			"**/*.config.mjs",
			"**/*.config.cjs",
			"vite.config.ts",
			"eslint.config.mjs",
		],
		languageOptions: {
			globals: {
				process: "readonly",
				__dirname: "readonly",
				module: "readonly",
				require: "readonly",
				exports: "readonly",
			},
		},
		rules: {
			"@typescript-eslint/no-require-imports": "off",
		},
	},
]);

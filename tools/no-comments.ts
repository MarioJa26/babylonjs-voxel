#!/usr/bin/env tsx
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

type Comment = {
	start: number;
	end: number;
	text: string;
	kind: "line" | "block";
};
type OnComment = (c: Comment) => void;

const DIRECTIVE_RE =
	/biome-ignore|eslint-(disable|enable)|@ts-(ignore|expect-error|nocheck|check)|@deprecated\b|@license\b|@author\b/;

function isDirectiveComment(c: Comment): boolean {
	if (c.kind === "block" && c.text.startsWith("/*!")) return true;
	return DIRECTIVE_RE.test(c.text);
}

// Short single-word block comments like `/* wgsl */` label template literals
// for IDE syntax highlighting; they are code annotations, not prose.
function isLabelComment(c: Comment): boolean {
	if (c.kind !== "block") return false;
	const inner = c.text.slice(2, -2).trim();
	return /^[a-z][a-z0-9_+-]{0,15}$/.test(inner);
}

const KEYWORDS_BEFORE_REGEX = new Set([
	"return",
	"typeof",
	"instanceof",
	"in",
	"of",
	"new",
	"delete",
	"void",
	"throw",
	"do",
	"else",
	"case",
	"yield",
	"await",
]);

function regexAllowed(prevSig: string): boolean {
	if (prevSig === "") return true;
	if (KEYWORDS_BEFORE_REGEX.has(prevSig)) return true;
	// prevSig is a single character: expression-ending chars imply division.
	return !/[A-Za-z0-9_$)\]`'"]/.test(prevSig);
}

// Scans JS/TS source for comments, tracking string/template/regex state so
// comment-like sequences inside literals are never misreported.
// `ctx` is set when scanning the JS expression inside a `${...}`; the scan
// returns at the matching `}` (depth 0).
function scanAt(
	src: string,
	i: number,
	onComment: OnComment,
	ctx: { depth: number } | null,
): number {
	const n = src.length;
	let prevSig = "";
	while (i < n) {
		const c = src[i];
		if (ctx !== null) {
			if (c === "}") {
				if (ctx.depth === 0) return i;
				ctx.depth--;
			} else if (c === "{") {
				ctx.depth++;
			}
		}

		if (c === "/" && src[i + 1] === "/") {
			let j = i + 2;
			while (j < n && src[j] !== "\n") j++;
			onComment({ start: i, end: j, text: src.slice(i, j), kind: "line" });
			prevSig = "";
			i = j;
			continue;
		}
		if (c === "/" && src[i + 1] === "*") {
			const close = src.indexOf("*/", i + 2);
			const j = close === -1 ? n : close + 2;
			onComment({ start: i, end: j, text: src.slice(i, j), kind: "block" });
			prevSig = "";
			i = j;
			continue;
		}

		if (c === '"' || c === "'") {
			const q = c;
			i++;
			while (i < n) {
				if (src[i] === "\\") {
					i += 2;
					continue;
				}
				if (src[i] === q) {
					i++;
					break;
				}
				if (src[i] === "\n") break; // unterminated; resync
				i++;
			}
			prevSig = q;
			continue;
		}

		if (c === "`") {
			i++;
			for (;;) {
				if (i >= n) break;
				const t = src[i];
				if (t === "\\") {
					i += 2;
					continue;
				}
				if (t === "`") {
					i++;
					break;
				}
				if (t === "$" && src[i + 1] === "{") {
					i += 2;
					const depth = { depth: 0 };
					i = scanAt(src, i, onComment, depth);
					i++; // skip the closing `}`
					prevSig = "}";
					continue;
				}
				i++;
			}
			prevSig = "`";
			continue;
		}

		if (c === "/") {
			if (regexAllowed(prevSig)) {
				i++;
				let inClass = false;
				while (i < n) {
					const t = src[i];
					if (t === "\\") {
						i += 2;
						continue;
					}
					if (t === "\n") break; // not a regex; resync
					if (inClass) {
						if (t === "]") inClass = false;
						i++;
						continue;
					}
					if (t === "[") {
						inClass = true;
						i++;
						continue;
					}
					i++;
					if (t === "/") break;
				}
				while (i < n && /[a-z]/.test(src[i])) i++;
				prevSig = ")"; // value position: division follows
				continue;
			}
			i++;
			prevSig = "/";
			continue;
		}

		if (/[A-Za-z_$]/.test(c)) {
			let j = i + 1;
			while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
			prevSig = src.slice(i, j);
			i = j;
			continue;
		}
		if (/\s/.test(c)) {
			i++;
			continue;
		}
		prevSig = c;
		i++;
	}
	return i;
}

function scanComments(src: string, onComment: OnComment): void {
	scanAt(src, 0, onComment, null);
}

function stripComments(src: string): { code: string; removed: number } {
	const comments: Comment[] = [];
	scanComments(src, (c) => comments.push(c));
	const del = comments.filter((c) => !isDirectiveComment(c));

	const lines = src.split("\n");
	let out = "";
	let lineStart = 0;
	for (const line of lines) {
		const ls = lineStart;
		const le = lineStart + line.length;
		let res = "";
		let p = ls;
		let hit = false;
		for (const c of del) {
			const s = Math.max(c.start, ls);
			const e = Math.min(c.end, le);
			if (e <= s) continue;
			hit = true;
			// Swallow one space before the comment so trailing comments don't
			// leave dangling whitespace.
			let cut = s;
			if (cut > ls && src[cut - 1] === " ") cut--;
			if (cut > p) res += src.slice(p, cut);
			const prevCh = cut > ls ? src[cut - 1] : "";
			const nextCh = e < le ? src[e] : "";
			// Re-insert a separator only if the neighbors would otherwise
			// fuse into a single token (both identifier-ish).
			if (/[A-Za-z0-9_$]/.test(prevCh) && /[A-Za-z0-9_$]/.test(nextCh)) {
				res += " ";
			}
			p = e;
		}
		res += src.slice(p, le);
		if (!hit || res.trim() !== "") out += res + "\n";
		lineStart = le + 1; // +1 for the \n
	}
	// A file of only comments splits into lines that all get dropped; keep
	// the trailing-newline shape in that case.
	if (out === "" && src.trim() !== "") out = "\n";
	if (out.endsWith("\n\n")) out = out.slice(0, -1);
	return { code: out, removed: del.length };
}

const SKIP_DIRS = new Set([
	"node_modules",
	".git",
	"dist",
	"wasm",
	"code_js",
	"BabylonExamples",
]);
const CODE_EXT = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);

function collectFiles(root: string): string[] {
	const found: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir)) {
			if (SKIP_DIRS.has(entry)) continue;
			const full = join(dir, entry);
			const st = statSync(full);
			if (st.isDirectory()) walk(full);
			else if (CODE_EXT.has(`.${entry.split(".").pop()}`)) found.push(full);
		}
	};
	walk(root);
	return found;
}

function checkSource(src: string): Array<{ line: number; text: string }> {
	const comments: Comment[] = [];
	scanComments(src, (c) => comments.push(c));
	const bad = comments.filter((c) => !isDirectiveComment(c) && !isLabelComment(c));
	return bad.map((c) => ({
		line: src.slice(0, c.start).split("\n").length,
		text: c.text.replace(/\s+/g, " ").slice(0, 80),
	}));
}

function selftest(): number {
	let failed = 0;
	const expect = (name: string, src: string, wantCount: number): void => {
		const found: Comment[] = [];
		scanComments(src, (c) => found.push(c));
		const ok = found.length === wantCount;
		if (!ok) failed++;
		console.log(
			`  ${ok ? "PASS" : "FAIL"} ${name} (got ${found.length}, want ${wantCount})`,
		);
	};
	const expectStrip = (name: string, src: string, want: string): void => {
		const { code } = stripComments(src);
		const ok = code === want;
		if (!ok) {
			failed++;
			console.log(
				`  FAIL ${name}\n    got:  ${JSON.stringify(code)}\n    want: ${JSON.stringify(want)}`,
			);
		} else {
			console.log(`  PASS ${name}`);
		}
	};

	console.log("selftest: scanner");
	expect("line comment", "let a = 1; // hi\n", 1);
	expect("block comment", "let a = /* x */ 1;\n", 1);
	expect("multiline block", "let a = /* x\ny */ 1;\n", 1);
	expect("no comment in string", 'let s = "// not a comment";\n', 0);
	expect("no comment in block string", 'let s = "/* nope */";\n', 0);
	expect(
		"no comment in template",
		"let s = `// nope\n/* nope */`;\n",
		0,
	);
	expect(
		"comment in template expr",
		"let s = `${1 + 2 /* c */}\n`;\n",
		1,
	);
	expect(
		"line comment in template expr (own line)",
		"let s = `${1 + 2\n// c\n}`;\n",
		1,
	);
	expect(
		"nested template (comments only count in code interpolations)",
		"let s = `${`${1 /* a */ + 2}\n// b\n${x}}`;\n",
		1,
	);
	expect(
		"nested template, two code-position comments",
		"let s = `${`${1 /* a */}\n${2 /* b */}}`;\n",
		2,
	);
	expect("division not comment", "let a = 6 / 2 / 3;\n", 0);
	expect("regex after =", "let r = /a\\/b/; // real\n", 1);
	expect("regex after return", "function f() { return /x/y; }\n", 0);
	expect("regex in call", "if (/\\//.test(x)) { /* c */ }\n", 1);
	expect("comment after division", "let a = b / c; // real\n", 1);
	expect("escaped slash in string", 'let s = "a\\/b // c";\n', 0);
	expect("wgsl label counts", "const s = /* wgsl */ `x`;\n", 1);

	console.log("selftest: stripper");
	expectStrip(
		"line comment removed",
		"let a = 1; // hi\nlet b = 2;\n",
		"let a = 1;\nlet b = 2;\n",
	);
	expectStrip(
		"inline block removed, spacing preserved",
		"let a = /* x */ 1;\n",
		"let a = 1;\n",
	);
	expectStrip(
		"inline comment between identifiers keeps one space",
		"let a = b /* x */ + c;\n",
		"let a = b + c;\n",
	);
	expectStrip(
		"own-line block removed",
		"let a = 1;\n/* x */\nlet b = 2;\n",
		"let a = 1;\nlet b = 2;\n",
	);
	expectStrip(
		"multiline block removed",
		"let a = 1;\n/* x\ny\nz */\nlet b = 2;\n",
		"let a = 1;\nlet b = 2;\n",
	);
	expectStrip(
		"directive kept",
		"// biome-ignore lint/x: reason\nlet a = 1;\n",
		"// biome-ignore lint/x: reason\nlet a = 1;\n",
	);
	expectStrip(
		"template with expr comment",
		"let s = `${1 + 2 /* c */}\n`;\n",
		"let s = `${1 + 2}\n`;\n",
	);
	expectStrip(
		"jsdoc removed",
		"/**\n * Docs.\n */\nfunction f() {}\n",
		"function f() {}\n",
	);
	expectStrip("regex untouched", "let r = /a\\/b/; // real\n", "let r = /a\\/b/;\n");

	console.log(failed === 0 ? "selftest: OK" : `selftest: ${failed} FAILED`);
	return failed === 0 ? 0 : 1;
}

function main(): number {
	const args = process.argv.slice(2);
	if (args[0] === "--selftest") return selftest();

	if (args[0] === "--file") {
		const path = args[1];
		if (!path) {
			console.error("usage: no-comments.ts --file <path>");
			return 2;
		}
		const src = readFileSync(path, "utf8");
		const { code, removed } = stripComments(src);
		writeFileSync(path, code);
		console.log(`stripped ${removed} comment(s) from ${path}`);
		return 0;
	}

	if (args[0] === "--check") {
		const targets = args.slice(1);
		const roots = targets.length > 0 ? targets : ["src"];
		let total = 0;
		let filesChecked = 0;
		for (const root of roots) {
			const files = statSync(root).isDirectory()
				? collectFiles(root)
				: [root];
			for (const file of files) {
				filesChecked++;
				const src = readFileSync(file, "utf8");
				const bad = checkSource(src);
				for (const b of bad) {
					console.log(`${relative(process.cwd(), file)}:${b.line}: ${b.text}`);
				}
				total += bad.length;
			}
		}
		console.log(
			`no-comments: ${filesChecked} file(s) checked, ${total} non-directive comment(s) found`,
		);
		return total > 0 ? 1 : 0;
	}

	console.error(
		"usage: no-comments.ts --check [paths...]\n       no-comments.ts --file <path>\n       no-comments.ts --selftest",
	);
	return 2;
}

process.exit(main());

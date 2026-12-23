// Generates the home-screen / PWA icons (public/icons/*.png).
// Plain Node, no dependencies: rasterizes a blocky diamond on the menu's
// dark background and encodes it as PNG by hand (zlib only).
//
// These are placeholders - drop real artwork over the generated files and
// keep the same sizes (180 for iOS, 192/512 for the web manifest).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "public", "icons");

// Matches the main-menu backdrop (#070b0f..#121a22) and HUD accent.
const BACKGROUND = [11, 16, 21];
const SHADES = [
	[45, 212, 191], // top face - bright
	[26, 163, 148], // left face - mid
	[14, 100, 92], // right face - dark
];

const SIZES = [
	{ file: "icon-180.png", size: 180 },
	{ file: "icon-192.png", size: 192 },
	{ file: "icon-512.png", size: 512 },
];

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
	const typeBuf = Buffer.from(type, "ascii");
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	typeBuf.copy(out, 4);
	data.copy(out, 8);
	out.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 8 + data.length);
	return out;
}

function encodePng(size, rgba) {
	const stride = size * 4;
	const raw = Buffer.alloc((stride + 1) * size);
	for (let y = 0; y < size; y++) {
		raw[y * (stride + 1)] = 0; // filter: none
		rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
	}

	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // colour type: RGBA

	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw, { level: 9 })),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

function render(size) {
	const pixels = Buffer.alloc(size * size * 4);
	const cells = 9;
	const cell = size / cells;
	const center = (cells - 1) / 2;

	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const ix = Math.floor(x / cell);
			const iy = Math.floor(y / cell);
			const diamond = Math.abs(ix - center) + Math.abs(iy - center) <= 3;

			let color = BACKGROUND;
			if (diamond) {
				if (iy < center) color = SHADES[0];
				else if (ix < center) color = SHADES[1];
				else color = SHADES[2];
			}

			const o = (y * size + x) * 4;
			pixels[o] = color[0];
			pixels[o + 1] = color[1];
			pixels[o + 2] = color[2];
			pixels[o + 3] = 255;
		}
	}

	return encodePng(size, pixels);
}

mkdirSync(outDir, { recursive: true });
for (const { file, size } of SIZES) {
	writeFileSync(join(outDir, file), render(size));
	console.log(`wrote public/icons/${file}`);
}


export function quantizeNibble(v: number): number {
	if (v >= 12) return 15;
	if (v >= 8) return 11;
	if (v >= 4) return 4;
	return 0;
}

const LIGHT_BYTE_QUANT_LUT: Uint8Array = (() => {
	const lut = new Uint8Array(256);
	for (let light = 0; light < 256; light++) {
		const block = quantizeNibble(light & 0x0f);
		const sky = quantizeNibble((light >> 4) & 0x0f);
		lut[light] = block | (sky << 4);
	}
	return lut;
})();

export function quantizeByteForLOD(light: number): number {
	return LIGHT_BYTE_QUANT_LUT[light & 0xff];
}

export function quantizeLightForLOD(
	packed: number,
	disableAO: boolean,
): number {
	const light = packed & 0xff;

	if (!disableAO) return light;

	return LIGHT_BYTE_QUANT_LUT[light];
}

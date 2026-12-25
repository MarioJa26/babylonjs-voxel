export interface VertexShaderOptions {
	fog?: boolean;
	tint?: boolean;
	meta?: boolean;
	tangent?: boolean;
	worldPosition?: boolean;
	viewDir?: boolean;
	tangentSpaceLighting?: boolean;
	vertexDiffuse?: boolean;
	rawUnits?: boolean;
	boundarySentinel?: boolean;
	boundaryFlag?: boolean;
	ao?: boolean;
	bakeShade?: boolean;
	brightness?: boolean;
	normal?: boolean;
	vertexParams?: boolean;
}

type ResolvedVertexShaderOptions = Required<VertexShaderOptions>;

function fogWGSL(enabled: boolean): string {
	if (!enabled) return "";
	return `
const LIGHT_BLUE = vec3<f32>(0.6, 0.75, 0.95);
const DEEP_BLUE = vec3<f32>(0.1, 0.2, 0.4);
const MID_SKY = vec3<f32>(0.5, 0.7, 0.9);
const DAY_SKY = vec3<f32>(0.1, 0.3, 0.6);
const DARK_SKY = vec3<f32>(0.1, 0.1, 0.2);

fn getAtmosphereColor(heightFactor : f32) -> vec3<f32> {
  let sunlight = shaderUniforms.sunLightIntensity;
  return mix(LIGHT_BLUE, DEEP_BLUE, heightFactor) * sunlight * sunlight;
}

fn getSkyboxColor(viewDirY : f32) -> vec3<f32> {
  let skyFactor = smoothstep(0.0, 0.4, max(viewDirY, 0.0));
  var skyboxColor = mix(MID_SKY, DAY_SKY, skyFactor);
  if (shaderUniforms.lightDirection.y > 0.0) {
    let darkness = clamp(shaderUniforms.lightDirection.y * 2.0, 0.0, 1.0);
    skyboxColor = mix(skyboxColor, DARK_SKY, darkness);
  }
  return skyboxColor;
}
`;
}

function vsOutFields(opts: ResolvedVertexShaderOptions): string {
	const f: string[] = [];
	f.push("  @builtin(position) pos : vec4<f32>,");
	f.push("  @location(0) vUV : vec2<f32>,");
	f.push("  @location(1) @interpolate(flat) vTileLayer : u32,");
	if (opts.worldPosition) f.push("  @location(2) vWorldPosition : vec3<f32>,");
	if (opts.tangent)
		f.push("  @location(3) @interpolate(flat) vTangent : vec3<f32>,");
	if (opts.brightness && !opts.bakeShade)
		f.push("  @location(4) @interpolate(flat) vBrightness : f32,");
	if (opts.normal)
		f.push("  @location(5) @interpolate(flat) vNormal : vec3<f32>,");
	if (opts.ao) f.push("  @location(6) vAO : f32,");
	if (!opts.bakeShade)
		f.push("  @location(7) @interpolate(flat) vLight : vec2<f32>,");
	if (opts.meta) f.push("  @location(9) @interpolate(flat) vMeta : u32,");
	if (opts.fog) {
		f.push("  @location(10) vFogFactor : f32,");
		f.push("  @location(11) vFogColor : vec3<f32>,");
	}
	if (opts.tint) f.push("  @location(12) @interpolate(flat) vTint : u32,");
	if (opts.bakeShade)
		f.push("  @location(15) @interpolate(flat) vShade : vec3<f32>,");
	else if (opts.vertexDiffuse)
		f.push("  @location(15) @interpolate(flat) vDiffuse : f32,");
	if (opts.tangentSpaceLighting) {
		f.push("  @location(13) vViewDirTS : vec3<f32>,");
		f.push("  @location(14) @interpolate(flat) vLightDirTS : vec3<f32>,");
	} else if (opts.viewDir) {
		f.push("  @location(13) vViewDir : vec3<f32>,");
	}
	return f.join("\n");
}

const AXIS_FRAME_WGSL = ` let eA = axisVec(axis);
 let eU = eA.zxy;
 let eV = eA.yzx;`;

const ATLAS_DECODE_WGSL = ` let atlasWord = select(ATLAS_PACK_HI, ATLAS_PACK_LO, axisFace < 4u);
 let atlasBits = (atlasWord >> (((axisFace & 3u) << 3u) | (corner << 1u))) & 3u;
 let atlasU = atlasBits & 1u;
 let atlasV = atlasBits >> 1u;
 let swapUV = axisFace < 4u;`;

function buildRawUnitsNormalBlock(
	needsNormal: boolean,
	needsTangent: boolean,
	needsBitangent: boolean,
): string {
	const lines: string[] = [];

	lines.push(" let cornerState = isBackFace << 1u;");

	if (needsNormal || needsTangent || needsBitangent) {
		lines.push(" let faceSign = 1.0 - 2.0 * f32(isBackFace);");
	}

	if (needsNormal || needsBitangent) {
		lines.push(" let sharedNormal = eA * faceSign;");
	}

	if (needsTangent || needsBitangent) {
		lines.push(" let sharedTangent = eU * faceSign;");
	}

	if (needsBitangent) {
		lines.push(" let sharedBitangent = cross(sharedNormal, sharedTangent);");
	}

	return lines.join("\n");
}

function buildPackedNormalBlock(
	needsNormal: boolean,
	needsTangent: boolean,
	needsBitangent: boolean,
): string {
	const lines: string[] = [];

	lines.push(" let cornerState = (isBackFace << 1u) | flip;");
	lines.push(" let faceSign = 1.0 - 2.0 * f32(isBackFace);");
	lines.push(" let isDiag = diagonalEnabled != 0u;");

	lines.push(
		" let diagonalZ = select(-DIAGONAL, DIAGONAL, diagonalVariant == 0u);",
	);

	if (needsNormal || needsBitangent) {
		lines.push(" let axisNormal = eA * faceSign;");
		lines.push(
			" let diagonalNormal = vec3<f32>(diagonalZ * faceSign, 0.0, -DIAGONAL * faceSign);",
		);
		lines.push(
			" let sharedNormal = select(axisNormal, diagonalNormal, isDiag);",
		);
	}

	if (needsTangent || needsBitangent) {
		lines.push(" let axisTangent = eU * faceSign;");
		lines.push(" let diagonalTangent = vec3<f32>(DIAGONAL, 0.0, diagonalZ);");
		lines.push(
			" let sharedTangent = select(axisTangent, diagonalTangent, isDiag);",
		);
	}

	if (needsBitangent) {
		lines.push(" let sharedBitangent = cross(sharedNormal, sharedTangent);");
	}

	return lines.join("\n");
}

function buildRawUnitsPositionBlock(): string {
	return ` let pu = cuF * faceWidth;
 let pv = cvF * faceHeight;

 position =
 vec3<f32>(baseX, baseY, baseZ) +
 eU * pu +
 eV * pv;

${ATLAS_DECODE_WGSL}

 let atlasUF = f32(atlasU);
 let atlasVF = f32(atlasV);

 let selectedUV = select(
 vec2<f32>(
 atlasUF * faceWidth,
 atlasVF * faceHeight
 ),
 vec2<f32>(
 atlasUF * faceHeight,
 atlasVF * faceWidth
 ),
 swapUV
 );

 faceU = selectedUV.x;
 faceV = selectedUV.y;
`;
}

function buildPackedPositionBlock(): string {
	return ` if (isDiag) {
 let diagonalOffset = (cuF - 0.5) * faceWidth;

 position = vec3<f32>(
 baseX + DIAGONAL * diagonalOffset,
 baseY + cvF * faceHeight,
 baseZ + diagonalZ * diagonalOffset
 );

 faceU = cuF * (1.0 - TILE_EDGE_BIAS);
 faceV = cvF * (1.0 - TILE_EDGE_BIAS);
 } else {
 // One-hot dot products pick the fractional part of the in-plane axes.
 let fractions = vec3<f32>(fract(posX), fract(baseY), fract(posZ));
 let uvOffsetU = dot(fractions, eU);
 let uvOffsetV = dot(fractions, eV);

 let pu = cuF * faceWidth;
 let pv = cvF * faceHeight;

 position =
 vec3<f32>(baseX, baseY, baseZ) +
 eU * pu +
 eV * pv;

${ATLAS_DECODE_WGSL}

 let insetU = -f32(atlasU) * TILE_EDGE_BIAS;
 let insetV = -f32(atlasV) * TILE_EDGE_BIAS;

 faceU = select(
 f32(atlasU) * faceWidth + uvOffsetU,
 f32(atlasU) * faceHeight + uvOffsetV,
 swapUV
 ) + insetU;

 faceV = select(
 f32(atlasV) * faceHeight + uvOffsetV,
 f32(atlasV) * faceWidth + uvOffsetU,
 swapUV
 ) + insetV;
 }
`;
}

function buildWorldAndCameraBlock(
	needsWorldPosition: boolean,
	needsCameraVector: boolean,
	needsFogDistance: boolean,
): string {
	const lines: string[] = [];

	if (needsWorldPosition) {
		lines.push(" let worldPos = shaderSystem.world * localPosition;");
	}

	if (needsCameraVector) {
		lines.push(" let toCamera = shaderSystem.cameraPosition - worldPos.xyz;");
		lines.push(" let distSq = dot(toCamera, toCamera);");
		lines.push(" let invDist = inverseSqrt(max(distSq, 1e-8));");
	}

	if (needsFogDistance) {
		lines.push(" let dist = distSq * invDist;");
	}

	return lines.join("\n");
}

function buildGeneralShadeAssignment(): string {
	return ` let sunI = shaderUniforms.sunLightIntensity;
 let skyScale = skyLight * shaderUniforms.shadeSunScale;

 let lightMix = clamp(
 vec3<f32>(skyScale) +
 blockLight * vec3<f32>(0.9, 0.6, 0.2),
 vec3<f32>(0.18),
 vec3<f32>(1.0)
 );

 let topBottom =
 select(0.58, 1.0, sharedNormal.y > 0.0);

 let faceShade =
 select(0.78, topBottom, abs(sharedNormal.y) > 0.5);

 let diffuseTerm = max(
 0.0,
 dot(shaderUniforms.lightDirection, sharedNormal)
 );

 let directLight =
 1.0 + diffuseTerm * sunI * skyLight;

 out.vShade =
 vec3<f32>(shaderUniforms.shadeWetBright * directLight * faceShade) *
 lightMix;`;
}

function buildRawUnitsShadeAssignment(): string {
	return ` let sunI = shaderUniforms.sunLightIntensity;
 let skyScale = skyLight * shaderUniforms.shadeSunScale;

 let lightMix = clamp(
 vec3<f32>(skyScale) +
 blockLight * vec3<f32>(0.9, 0.6, 0.2),
 vec3<f32>(0.18),
 vec3<f32>(1.0)
 );

 let faceSign =
 select(1.0, -1.0, isBackFace != 0u);

 let axisLight = select(
 select(
 shaderUniforms.lightDirection.x,
 shaderUniforms.lightDirection.z,
 axis == 2u
 ),
 shaderUniforms.lightDirection.y,
 axis == 1u
 );

 let diffuseTerm =
 max(0.0, axisLight * faceSign);

 let verticalShade =
 select(1.0, 0.58, isBackFace != 0u);

 let faceShade =
 select(0.78, verticalShade, axis == 1u);

 let directLight =
 1.0 + diffuseTerm * sunI * skyLight;

 out.vShade =
 vec3<f32>(shaderUniforms.shadeWetBright * directLight * faceShade) *
 lightMix;`;
}

function vsOutAssignments(opts: ResolvedVertexShaderOptions): string {
	const a: string[] = [];

	a.push(" out.vUV = vec2<f32>(faceU, faceV);");
	a.push(" out.vTileLayer = tileY * shaderUniforms.atlasMaxTilesU32 + tileX;");

	if (opts.worldPosition) {
		a.push(" out.vWorldPosition = worldPos.xyz;");
	}

	if (opts.tangent) {
		a.push(" out.vTangent = sharedTangent;");
	}

	if (opts.normal) {
		a.push(" out.vNormal = sharedNormal;");
	}

	if (opts.ao) {
		a.push(" out.vAO = f32(ambientOcclusion);");
	}

	if (!opts.bakeShade) {
		a.push(" out.vLight = vec2<f32>(skyLight, blockLight);");
	}

	if (opts.meta) {
		a.push(" out.vMeta = metaByte;");
	}

	if (opts.tint) {
		a.push(" out.vTint = tintBucket;");
	}

	if (opts.bakeShade) {
		a.push(
			opts.rawUnits
				? buildRawUnitsShadeAssignment()
				: buildGeneralShadeAssignment(),
		);
	} else if (opts.vertexDiffuse) {
		a.push(
			" out.vDiffuse = max(0.0, dot(shaderUniforms.lightDirection, sharedNormal));",
		);
	}

	if (opts.brightness && !opts.bakeShade) {
		a.push(" out.vBrightness = shaderUniforms.brightness;");
	}

	if (opts.fog) {
		a.push(" let infos = shaderUniforms.fogInfos;");
		a.push(" let fogStart = infos.y;");
		a.push(" let fogEnd = infos.z;");
		a.push(
			" out.vFogFactor = clamp((dist - fogStart) / max(fogEnd - fogStart, 1.0), 0.0, 1.0);",
		);
		a.push(" let heightFactor = clamp(worldPos.y * 0.003, 0.0, 1.0);");
		a.push(" let atmosphereColor = getAtmosphereColor(heightFactor);");
		a.push(
			" let baseFogColor = mix(shaderUniforms.fogColor, atmosphereColor, 0.8);",
		);
		a.push(" let viewDirY = -toCamera.y * invDist;");
		a.push(" let skyboxColor = getSkyboxColor(viewDirY);");
		a.push(" let skyBlend = clamp((dist - 1400.0) * 0.0003333, 0.0, 1.0);");
		a.push(" out.vFogColor = mix(baseFogColor, skyboxColor, skyBlend);");
	}

	if (opts.tangentSpaceLighting) {
		a.push(" let normalizedView = toCamera * invDist;");
		a.push(" out.vViewDirTS = vec3<f32>(");
		a.push(" dot(normalizedView, sharedTangent),");
		a.push(" dot(normalizedView, sharedBitangent),");
		a.push(" dot(normalizedView, sharedNormal)");
		a.push(" );");
		a.push(" out.vLightDirTS = normalize(vec3<f32>(");
		a.push(" dot(shaderUniforms.lightDirection, sharedTangent),");
		a.push(" dot(shaderUniforms.lightDirection, sharedBitangent),");
		a.push(" dot(shaderUniforms.lightDirection, sharedNormal)");
		a.push(" ));");
	} else if (opts.viewDir) {
		a.push(" out.vViewDir = toCamera * invDist;");
	}

	return a.join("\n");
}

export function buildPackedVertexWGSL(
	arenaCount: number = 1,
	opts: VertexShaderOptions = {},
): string {
	const arenas = Math.max(1, arenaCount | 0);

	const rawUnits = opts.rawUnits ?? false;
	const bakeShade = opts.bakeShade ?? false;
	const tangentSpaceLighting = opts.tangentSpaceLighting ?? false;

	const o: ResolvedVertexShaderOptions = {
		fog: opts.fog ?? true,
		tint: opts.tint ?? true,
		meta: opts.meta ?? true,
		tangent: opts.tangent ?? true,
		worldPosition: opts.worldPosition ?? true,

		viewDir: !tangentSpaceLighting && (opts.viewDir ?? true),

		tangentSpaceLighting,

		vertexDiffuse: !bakeShade && (opts.vertexDiffuse ?? false),

		rawUnits,

		boundarySentinel: !rawUnits && (opts.boundarySentinel ?? true),

		boundaryFlag: !rawUnits && (opts.boundaryFlag ?? false),

		ao: opts.ao ?? true,
		bakeShade,
		brightness: opts.brightness ?? false,

		normal: !bakeShade && (opts.normal ?? true),

		vertexParams: opts.vertexParams ?? true,
	};

	const needsCameraVector = o.fog || o.viewDir || o.tangentSpaceLighting;

	const needsWorldPosition = o.worldPosition || needsCameraVector;

	const needsNormal =
		o.normal ||
		o.tangent ||
		o.tangentSpaceLighting ||
		o.vertexDiffuse ||
		(o.bakeShade && !o.rawUnits);

	const needsTangent = o.tangent || o.tangentSpaceLighting;

	const needsBitangent = o.tangentSpaceLighting;

	const loadFaceBody =
		arenas === 1
			? ` return vec3<u32>(
 faceData0[i3],
 faceData0[i3 + 1u],
 faceData0[i3 + 2u]
);`
			: ` switch arena {
${Array.from(
	{ length: arenas },
	(_, i) => ` case ${i}u: {
 return vec3<u32>(
 faceData${i}[i3],
 faceData${i}[i3 + 1u],
 faceData${i}[i3 + 2u]
 );
}`,
).join("\n")}
 default: {
 return vec3<u32>(
 faceData0[i3],
 faceData0[i3 + 1u],
 faceData0[i3 + 2u]
 );
 }
}`;

	const boundaryRestoreBlock =
		o.boundarySentinel || o.boundaryFlag
			? `
 let restoreBoundary =
     ${o.boundarySentinel ? "(((metaByte >> 1u) & 3u) == 3u)" : "false"} ||
     ${o.boundaryFlag ? "(((metaByte >> 5u) & 1u) != 0u)" : "false"};

 let boundaryStep = select(0.0, INV_POS, restoreBoundary);
 baseX += eA.x * boundaryStep;
 baseY += eA.y * boundaryStep;
 baseZ += eA.z * boundaryStep;
`
			: "";

	const tintDecode = o.tint ? " let tintBucket = (faceX >> 27u) & 7u;" : "";

	const decodeBlock = o.rawUnits
		? `
 let metaByte = 0u;
 let localChunk = faceZ >> 24u;
${tintDecode}

 let axis = axisFace >> 1u;
 let isBackFace = axisFace & 1u;
${AXIS_FRAME_WGSL}

 let faceWidth = f32(widthByte);
 let faceHeight = f32(heightByte);

 let co = chunkOffsets[offsetBase + localChunk];

 let baseX = f32(aByte) + co.x;
 let baseY = f32(bByte) + co.y;
 let baseZ = f32(cByte) + co.z;
`
		: `
 let metaByte = (faceZ >> 16u) & 0xffu;
 let localChunk = faceZ >> 24u;
${tintDecode}

 let axis = axisFace >> 1u;
 let isBackFace = axisFace & 1u;
${AXIS_FRAME_WGSL}

 let flip = metaByte & 1u;
 let diagonalEnabled = (metaByte >> 4u) & 1u;
 let diagonalVariant = (metaByte >> 5u) & 1u;
 let rawDimensions = (metaByte >> 6u) & 1u;

 let usesRawDimensions = rawDimensions != 0u;

 let faceWidth = select(
     f32(widthByte) * INV_POS,
     f32(widthByte),
     usesRawDimensions
 );

 let faceHeight = select(
     f32(heightByte) * INV_POS,
     f32(heightByte),
     usesRawDimensions
 );

 let co = chunkOffsets[offsetBase + localChunk];

 let posX =
     f32(aByte) * INV_POS -
     f32((metaByte >> 3u) & 1u) * HALF_INV_POS;

 let posZ =
     f32(cByte) * INV_POS -
     f32((metaByte >> 7u) & 1u) * HALF_INV_POS;

 var baseX = posX + co.x;
 var baseY = f32(bByte) * INV_POS + co.y;
 var baseZ = posZ + co.z;
${boundaryRestoreBlock}`;

	const normalBlock = o.rawUnits
		? buildRawUnitsNormalBlock(needsNormal, needsTangent, needsBitangent)
		: buildPackedNormalBlock(needsNormal, needsTangent, needsBitangent);

	const positionBlock = o.rawUnits
		? buildRawUnitsPositionBlock()
		: buildPackedPositionBlock();

	const aoDecode = o.ao ? " let packedAO = faceZ & 0xffu;" : "";

	const ambientOcclusionDecode = o.ao
		? `
 let ambientOcclusion =
     (packedAO >> (corner << 1u)) & 3u;
`
		: "";

	const worldBlock = buildWorldAndCameraBlock(
		needsWorldPosition,
		needsCameraVector,
		o.fog,
	);

	return `
struct VSOut {
${vsOutFields(o)}
};

fn loadFace(
    arena : u32,
    idx : u32
) -> vec3<u32> {
    let i3 = idx * 3u;
${loadFaceBody}
}

${fogWGSL(o.fog)}

const DIAGONAL : f32 = 0.70710678;
// Nudge the tile-coordinate maximum just inside the tile (see the UV inset
// in the position block). Small enough to be invisible (0.1% of a tile) but
// keeps fract() off an exact boundary, where it would wrap to the OPPOSITE
// edge texel and draw a thin line of the wrong edge (grass crosses, fire).
const TILE_EDGE_BIAS : f32 = 0.001;
const INV_POS : f32 = 0.125;
const HALF_INV_POS : f32 = 0.0625;
const INV_LIGHT : f32 = 0.0666666667;

// Corner permutation, 2 bits per entry, index = cornerState * 4 + vertex
// (16 entries). Replaces the CORNER_LUT const array.
const CORNER_PACK : u32 = 0xB1C693E4u;

// Atlas (u | v << 1) per face corner, see ATLAS_DECODE. Replaces
// ATLAS_CORNER_LUT.
const ATLAS_PACK_LO : u32 = 0xD2782D78u;
const ATLAS_PACK_HI : u32 = 0x0000B4E1u;

fn axisVec(a : u32) -> vec3<f32> {
    return vec3<f32>(f32(a == 0u), f32(a == 1u), f32(a == 2u));
}

@vertex
fn mainVertex(
    input : VertexInput,
    @builtin(instance_index) instanceIndex : u32,
    @builtin(vertex_index) vertexIndex : u32
) -> VSOut {
    var out : VSOut;

${
	o.vertexParams
		? `    // Indirect-draw variant: constants ride the position stream.
    // firstInstance is deliberately unused (always zero in the draw args):
    // the face base travels in the stream, matching the arithmetic the
    // thin-instance path used. See writeIndirectArgs in PackedChunkMesh.
    let arena = u32(input.position.x);
    let offsetBase = u32(input.position.y);
    let faceBase = u32(input.position.z);

    let face = loadFace(arena, faceBase + instanceIndex);`
		: `    let faceBase = u32(input.instData.x);
    let arena = u32(input.instData.y);
    let offsetBase = u32(input.instData.z);

    let face = loadFace(
        arena,
        faceBase + instanceIndex
    );`
}

    let faceX = face.x;
    let faceY = face.y;
    let faceZ = face.z;

    let aByte = faceX & 0xffu;
    let bByte = (faceX >> 8u) & 0xffu;
    let cByte = (faceX >> 16u) & 0xffu;
    let axisFace = (faceX >> 24u) & 7u;

    let widthByte = faceY & 0xffu;
    let heightByte = (faceY >> 8u) & 0xffu;
    let tileX = (faceY >> 16u) & 0xffu;
    let tileY = faceY >> 24u;

${aoDecode}
    let lightByte = (faceZ >> 8u) & 0xffu;

${decodeBlock}

    let skyLight =
        f32((lightByte >> 4u) & 0x0fu) *
        INV_LIGHT;

    let blockLight =
        f32(lightByte & 0x0fu) *
        INV_LIGHT;

${normalBlock}

    let corner =
        (CORNER_PACK >> (((cornerState << 2u) | (vertexIndex & 3u)) << 1u)) & 3u;

    let cuF = f32(((corner + 1u) >> 1u) & 1u);
    let cvF = f32(corner >> 1u);

    var position : vec3<f32>;
    var faceU : f32;
    var faceV : f32;

${positionBlock}

    let localPosition =
        vec4<f32>(position, 1.0);

    out.pos =
        shaderSystem.worldViewProjection *
        localPosition;

${worldBlock}
${ambientOcclusionDecode}

${vsOutAssignments(o)}

    return out;
}
`;
}

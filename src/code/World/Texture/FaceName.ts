
export const enum FaceName {
	Top,
	Bottom,
	North,
	South,
	East,
	West,
	Side,
	PX,
	NX,
	PZ,
	NZ,
	All,
	Count,
}
const FACE_NAME_LUT: FaceName[][] = [
	[FaceName.West, FaceName.East],
	[FaceName.Top, FaceName.Bottom],
	[FaceName.South, FaceName.North],
];

export function getFaceName(axis: number, isBackFace: boolean): FaceName {
	return FACE_NAME_LUT[axis][+isBackFace];
}

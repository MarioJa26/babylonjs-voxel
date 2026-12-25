
export interface LodCurrencyView {
	readonly lodLevel: number;
	readonly appliedMeshLod: number;
}

export function isStaleLodMesh(view: LodCurrencyView): boolean {
	return view.appliedMeshLod >= 0 && view.appliedMeshLod !== view.lodLevel;
}

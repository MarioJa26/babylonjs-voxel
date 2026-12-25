import Alea from "alea";
import { getPRNGBySeed } from "./NoiseAndParameters/Squirrel13";

export function computeSeedAsInt(seed: string): number {
	return getPRNGBySeed(0, (Alea(seed)() * 0xffffffff) | 0);
}

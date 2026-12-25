
export {
	type DynamicBlockQueryOptions,
	type DynamicBlockSample,
	getBlockByWorldCoords,
	getBlockStateByWorldCoords,
	getLightByWorldCoords,
	registerChunkBoundEntity,
	registerChunkEntityLoader,
	registerDynamicBlockProvider,
	setBlock,
	unregisterChunkBoundEntity,
	unregisterDynamicBlockProvider,
	validateChunksAround,
} from "./ChunkLoadingSystem";

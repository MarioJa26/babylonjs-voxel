/**
 * `@b102/chat/protocol` — the self-contained chat wire format.
 *
 * Exporting this sub-path lets the game and the server each depend on the
 * protocol only, without pulling in the (DOM-only) client UI or the (Node-only)
 * server relay.
 */
export {
	CHAT_MESSAGE_TAG,
	ChatDecoder,
	ChatEncoder,
	encodeChatMessage,
	readChatStringsInto,
	readString,
	writeChatStrings,
	writeString,
} from "./codec";
export type {
	ChatDisplayMessage,
	ChatMessageData,
	ChatMessageType,
} from "./messages";

/**
 * Standalone binary codec for chat messages.
 *
 * Wire format:
 * - Integers are little-endian.
 * - Strings use a uint16 UTF-8 byte-length prefix.
 * - Chat frame: tag, sessionId, name, message.
 */

import type { ChatMessageData } from "./messages";

/** The 1-byte chat message tag written ahead of every chat payload. */
export const CHAT_MESSAGE_TAG = 0x18;

/** Maximum UTF-8 payload representable by the uint16 length prefix. */
const MAX_STRING_BYTES = 0xffff;
const STRING_PREFIX_BYTES = 2;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeString(str: string): Uint8Array {
	const encoded = textEncoder.encode(str);

	if (encoded.byteLength > MAX_STRING_BYTES) {
		throw new RangeError(
			`UTF-8 string is ${encoded.byteLength} bytes; ` +
				`chat protocol maximum is ${MAX_STRING_BYTES}`,
		);
	}

	return encoded;
}

function writeEncodedString(
	out: Uint8Array,
	offset: number,
	encoded: Uint8Array,
): number {
	const required = STRING_PREFIX_BYTES + encoded.byteLength;

	if (
		offset < 0 ||
		!Number.isSafeInteger(offset) ||
		offset + required > out.byteLength
	) {
		throw new RangeError(
			`Chat packet overflow at ${offset}: need ${required} bytes, ` +
				`${Math.max(0, out.byteLength - offset)} available`,
		);
	}

	const view = new DataView(
		out.buffer,
		out.byteOffset + offset,
		STRING_PREFIX_BYTES,
	);

	view.setUint16(0, encoded.byteLength, true);
	out.set(encoded, offset + STRING_PREFIX_BYTES);

	return offset + required;
}

/**
 * Write a uint16-length-prefixed UTF-8 string into `out` at `offset`.
 */
export function writeString(
	out: Uint8Array,
	offset: number,
	str: string,
): number {
	return writeEncodedString(out, offset, encodeString(str));
}

/**
 * Write the chat payload strings into `out`, starting at `offset`.
 */
export function writeChatStrings(
	out: Uint8Array,
	offset: number,
	data: ChatMessageData,
): number {
	let nextOffset = writeString(out, offset, data.sessionId);
	nextOffset = writeString(out, nextOffset, data.name);
	return writeString(out, nextOffset, data.message);
}

/**
 * Read a uint16-length-prefixed UTF-8 string from `buf` at `offset`.
 */
export function readString(
	buf: Uint8Array,
	offset: number,
): { value: string; offset: number } {
	if (
		offset < 0 ||
		!Number.isSafeInteger(offset) ||
		offset + STRING_PREFIX_BYTES > buf.byteLength
	) {
		throw new RangeError(`Chat packet underflow at ${offset}`);
	}

	const view = new DataView(
		buf.buffer,
		buf.byteOffset + offset,
		STRING_PREFIX_BYTES,
	);

	const length = view.getUint16(0, true);
	const start = offset + STRING_PREFIX_BYTES;
	const end = start + length;

	if (end > buf.byteLength) {
		throw new RangeError(
			`Chat packet underflow at ${offset}: string length ${length} ` +
				`exceeds ${buf.byteLength - start} remaining bytes`,
		);
	}

	return {
		value: textDecoder.decode(buf.subarray(start, end)),
		offset: end,
	};
}

/**
 * Read sessionId, name and message into a caller-owned target.
 */
export function readChatStringsInto(
	buf: Uint8Array,
	offset: number,
	target: ChatMessageData,
): number {
	const sessionId = readString(buf, offset);
	const name = readString(buf, sessionId.offset);
	const message = readString(buf, name.offset);

	target.sessionId = sessionId.value;
	target.name = name.value;
	target.message = message.value;

	return message.offset;
}

/**
 * Encoder for complete chat frames.
 */
export class ChatEncoder {
	private buffer: Uint8Array;
	private offset = 0;

	constructor(initialCapacity = 256) {
		if (!Number.isSafeInteger(initialCapacity) || initialCapacity < 0) {
			throw new RangeError(
				`Invalid initial chat buffer capacity: ${initialCapacity}`,
			);
		}

		this.buffer = new Uint8Array(Math.max(1, initialCapacity));
	}

	private ensure(needed: number): void {
		const required = this.offset + needed;

		if (!Number.isSafeInteger(required)) {
			throw new RangeError("Chat buffer size exceeds the safe integer range");
		}

		if (required <= this.buffer.byteLength) {
			return;
		}

		let newCapacity = Math.max(1, this.buffer.byteLength);

		while (newCapacity < required) {
			const doubled = newCapacity * 2;
			newCapacity = doubled > required ? doubled : required;

			if (!Number.isSafeInteger(newCapacity)) {
				newCapacity = required;
				break;
			}
		}

		const next = new Uint8Array(newCapacity);
		next.set(this.buffer.subarray(0, this.offset));
		this.buffer = next;
	}

	/** Write a complete chat frame. */
	writeChatMessage(data: ChatMessageData): void {
		/*
		 * Encode once so we can reserve the exact required capacity. This avoids
		 * reserving the theoretical maximum of roughly 192 KiB for every call.
		 */
		const sessionId = encodeString(data.sessionId);
		const name = encodeString(data.name);
		const message = encodeString(data.message);

		const frameSize =
			1 +
			STRING_PREFIX_BYTES * 3 +
			sessionId.byteLength +
			name.byteLength +
			message.byteLength;

		this.ensure(frameSize);

		this.buffer[this.offset++] = CHAT_MESSAGE_TAG;
		this.offset = writeEncodedString(this.buffer, this.offset, sessionId);
		this.offset = writeEncodedString(this.buffer, this.offset, name);
		this.offset = writeEncodedString(this.buffer, this.offset, message);
	}

	/** Return the written bytes as an owned copy. */
	getBytes(): Uint8Array {
		return this.buffer.slice(0, this.offset);
	}

	reset(): void {
		this.offset = 0;
	}
}

/**
 * Decoder for complete chat frames.
 */
export class ChatDecoder {
	private offset: number;

	constructor(
		private readonly buffer: Uint8Array,
		startOffset = 0,
	) {
		if (
			!Number.isSafeInteger(startOffset) ||
			startOffset < 0 ||
			startOffset > buffer.byteLength
		) {
			throw new RangeError(`Invalid chat decoder start offset: ${startOffset}`);
		}

		this.offset = startOffset;
	}

	/** Current read cursor. */
	get position(): number {
		return this.offset;
	}

	/** Read and verify a chat frame into `target`. */
	readChatMessageInto(target: ChatMessageData): ChatMessageData {
		if (this.offset >= this.buffer.byteLength) {
			throw new RangeError(`Chat packet underflow at ${this.offset}`);
		}

		const tag = this.buffer[this.offset++];

		if (tag !== CHAT_MESSAGE_TAG) {
			throw new RangeError(
				`Expected chat tag 0x${CHAT_MESSAGE_TAG.toString(16)}, ` +
					`got 0x${tag.toString(16)}`,
			);
		}

		this.offset = readChatStringsInto(this.buffer, this.offset, target);

		return target;
	}
}

/** Encode one complete chat frame into an owned buffer. */
export function encodeChatMessage(data: ChatMessageData): Uint8Array {
	const encoder = new ChatEncoder();
	encoder.writeChatMessage(data);
	return encoder.getBytes();
}

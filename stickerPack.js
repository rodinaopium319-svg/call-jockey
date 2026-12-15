/**
 * Writes the sticker pack's name into a WebP's EXIF, which is where WhatsApp reads it from.
 *
 * WhatsApp shows `sticker-pack-name` when someone adds the sticker to a pack, so the name has to be
 * in the file itself. There is no encoder for this in the image, so the EXIF block is built by hand:
 * a minimal TIFF header holding one UserComment entry, prefixed with the "ASCII" marker, wrapped in
 * an `EXIF` RIFF chunk. Nothing is re-encoded, so the animation and its sound are untouched.
 */

/** The pack's identity, as WhatsApp expects to find it. */
export const STICKER_PACK = {
	name: 'عبوديي بيحبك ♥',
	publisher: 'عبودي',
};

const RIFF_HEADER = 12;

function tiffWithUserComment(json) {
	const text = Buffer.from(json, 'utf8');
	const userComment = Buffer.concat([Buffer.from('ASCII\0\0\0', 'latin1'), text]);
	const ifdOffset = 8;
	const entryCount = 1;
	const entrySize = 12;
	const dataOffset = ifdOffset + 2 + entryCount * entrySize + 4;

	const header = Buffer.alloc(ifdOffset);
	header.write('II', 0, 'latin1');
	header.writeUInt16LE(42, 2);
	header.writeUInt32LE(ifdOffset, 4);

	const ifd = Buffer.alloc(2 + entryCount * entrySize + 4);
	ifd.writeUInt16LE(entryCount, 0);
	// 0x9286 is EXIF's UserComment, type 7 is UNDEFINED, which is how the 8-byte prefix is allowed.
	ifd.writeUInt16LE(0x9286, 2);
	ifd.writeUInt16LE(7, 4);
	ifd.writeUInt32LE(userComment.length, 6);
	ifd.writeUInt32LE(dataOffset, 10);
	ifd.writeUInt32LE(0, 14);

	return Buffer.concat([header, ifd, userComment]);
}

/** Splits a WebP into its chunks. */
function readChunks(buffer) {
	const chunks = [];
	let offset = RIFF_HEADER;
	while (offset + 8 <= buffer.length) {
		const fourcc = buffer.toString('latin1', offset, offset + 4);
		const size = buffer.readUInt32LE(offset + 4);
		const start = offset + 8;
		chunks.push({ fourcc, data: buffer.subarray(start, start + size) });
		offset = start + size + (size % 2);
	}
	return chunks;
}

function writeChunks(chunks) {
	const parts = [];
	for (const chunk of chunks) {
		const header = Buffer.alloc(8);
		header.write(chunk.fourcc, 0, 'latin1');
		header.writeUInt32LE(chunk.data.length, 4);
		parts.push(header, chunk.data);
		if (chunk.data.length % 2 === 1) parts.push(Buffer.from([0]));
	}
	const body = Buffer.concat(parts);
	const riff = Buffer.alloc(RIFF_HEADER);
	riff.write('RIFF', 0, 'latin1');
	riff.writeUInt32LE(body.length + 4, 4);
	riff.write('WEBP', 8, 'latin1');
	return Buffer.concat([riff, body]);
}

/** Returns the same sticker with the pack name in its EXIF, or the sticker unchanged if that fails. */
export function withStickerPack(buffer, pack = STICKER_PACK) {
	try {
		if (!buffer || buffer.toString('latin1', 0, 4) !== 'RIFF') return buffer;
		const json = JSON.stringify({
			'sticker-pack-id': 'com.aboody.call-jockey',
			'sticker-pack-name': pack.name,
			'sticker-pack-publisher': pack.publisher,
			emojis: ['♥'],
		});
		const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiffWithUserComment(json)]);
		const chunks = readChunks(buffer).filter((chunk) => chunk.fourcc !== 'EXIF');
		// After VP8X, so the header still describes the file before any data chunk.
		const at = chunks.findIndex((chunk) => chunk.fourcc === 'VP8X');
		chunks.splice(at === -1 ? 0 : at + 1, 0, { fourcc: 'EXIF', data: exif });
		return writeChunks(chunks);
	} catch {
		return buffer;
	}
}

/** Completeness of a compressed rollout, which Node's decoder does not report. */

/**
 * Whether the bytes are exactly one complete Zstandard frame (RFC 8878
 * section 3.1.1). Node ends the stream without an error when a frame is cut
 * short or followed by other data, so a damaged file would read as an empty
 * or shorter rollout.
 */
export function isCompleteFrame(bytes: Buffer): boolean {
  if (bytes.length < 5 || bytes.readUInt32LE(0) !== 0xfd2fb528) return false;
  const descriptor = bytes.readUInt8(4);
  const singleSegment = (descriptor & 0x20) !== 0;
  const hasChecksum = (descriptor & 0x04) !== 0;
  const contentSize = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6] ?? 0;
  const dictionaryId = [0, 1, 2, 4][descriptor & 0x03] ?? 0;
  let offset = 5 + (singleSegment ? 0 : 1) + dictionaryId + contentSize;
  for (;;) {
    if (offset + 3 > bytes.length) return false;
    const block = bytes.readUIntLE(offset, 3);
    const isLast = (block & 1) === 1;
    // A run-length block stores one byte, whatever size it expands to.
    const isRunLength = ((block >> 1) & 0x03) === 1;
    offset += 3 + (isRunLength ? 1 : block >> 3);
    if (isLast) return offset + (hasChecksum ? 4 : 0) === bytes.length;
  }
}

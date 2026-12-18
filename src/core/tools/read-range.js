export const blockSize = 16 * 1024;

// Fill the requested span even on short filesystem reads. Never consume a
// growing tail beyond the opened revision.
export async function fill(handle, buffer, start, length, signal) {
  for (let at = 0; at < length;) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, at, length - at, start + at);
    if (!bytesRead) throw new Error('File changed during read. Read it again.');
    at += bytesRead;
  }
  return buffer.subarray(0, length);
}

export function headerSize(file, header) {
  if (/\.(?:png|jpe?g|gif|webp|bmp|ico|avif|tiff?)$/i.test(file) || header.subarray(0, 3).equals(Buffer.from([255, 216, 255])) || header.subarray(0, 4).equals(Buffer.from([137, 80, 78, 71])) || /^GIF8|^RIFF.{4}WEBP/s.test(header.toString('latin1'))) throw new Error('Images are not supported by the read tool');
  if (header.length >= 26 && header.toString('ascii', 0, 2) === 'BM' && [12, 40, 52, 56, 64, 108, 124].includes(header.readUInt32LE(14))) throw new Error('Images are not supported by the read tool');
  if (header.includes(0)) throw new Error('Binary files are not supported by the read tool (NUL in first 8 KB)');
  return header[0] === 0xef && header[1] === 0xbb && header[2] === 0xbf ? 3 : 0;
}

export function queryFor({ offset = 1, limit, byteOffset, byteLimit }, maximum) {
  const part = byteOffset !== undefined;
  const maxBytes = Math.min(byteLimit ?? maximum, maximum);
  // A requested offset may land in any of the three UTF-8 continuation bytes.
  const skip = part ? Math.max(0, byteOffset - 3) : 0;
  const take = maxBytes + 1 + (part ? byteOffset - skip : 0);
  return { offset, limit, part, skip, take, maxBytes, byteOffset, lastLine: part ? offset : offset - 1 + (limit ?? Infinity) };
}

export function rangeFor({ offset, part, limit }, start, end, size, total) {
  if (start === null || (part && offset > total)) throw new Error('Offset ' + offset + ' is beyond end of file (' + total + ' lines total)');
  if (end === null || (!part && end === size - 1)) end = size;
  const selected = part ? 1 : Math.max(0, Math.min(limit ?? Infinity, total - offset + 1));
  return { start, totalBytes: end - start, selected, ...(part && offset === total && { finalNewline: end === size - 1 }) };
}

// A single pass finds the requested lines, validates the header and hashes
// all bytes for a writer. Keep only the selected window, even on a huge line.
export async function scanRange(file, handle, size, query, digest, signal, counts) {
  const { offset, lastLine, skip, take } = query;
  const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, Math.max(8192, size)));
  const chunks = [];
  if (!size) headerSize(file, buffer.subarray(0, 0));
  let bomBytes = 0, start = offset === 1 ? 0 : null, end = null;
  let lines = 0, last = -1, kept = 0, block = 0;
  for (let pos = 0; pos < size; pos += buffer.length) {
    const part = await fill(handle, buffer, pos, Math.min(buffer.length, size - pos), signal);
    if (digest) digest.update(part);
    if (!pos) {
      bomBytes = headerSize(file, part.subarray(0, 8192));
      if (offset === 1) start = bomBytes;
    }
    // A one-byte view keeps character indices aligned to UTF-8 byte positions.
    const bytes = part.toString('latin1');
    for (let at = bytes.indexOf('\n'); at >= 0; at = bytes.indexOf('\n', at + 1)) {
      if (counts) while (pos + at >= (block + 1) * blockSize) counts[block++] = lines;
      lines++;
      if (lines === offset - 1) start = pos + at + 1;
      if (lines === lastLine) end = pos + at;
    }
    last = part.at(-1);
    if (start !== null && kept < take) {
      const from = Math.max(0, start + skip - pos);
      const until = Math.min(end === null ? part.length : end + 1 - pos, from + take - kept);
      if (until > from) {
        chunks.push(Buffer.from(part.subarray(from, until)));
        kept += until - from;
      }
    }
  }
  counts?.fill(lines, block);
  const total = lines + Number(last !== 10 && size > bomBytes);
  const prefix = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, kept);
  return { prefix, total, bomBytes, ...rangeFor(query, start, end, size, total) };
}

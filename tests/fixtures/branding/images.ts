import { deflateSync } from 'node:zlib';

export const chunk = (type: string, data: Buffer): Buffer => {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  result.write(type, 4, 'ascii');
  data.copy(result, 8);
  let crc = 0xffffffff;
  for (const byte of result.subarray(4, -4)) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
};

export const createPngBuffer = (width: number, height: number): Buffer => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const compressed = deflateSync(Buffer.alloc((width * 4 + 1) * height));
  const middle = Math.floor(compressed.length / 2);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed.subarray(0, middle)),
    chunk('IDAT', compressed.subarray(middle)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

export const createIcoBuffer = (
  entries: Array<{ width: number; height: number; payload: Buffer }>,
): Buffer => {
  const header = Buffer.alloc(6 + 16 * entries.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  entries.forEach((entry, i) => {
    const p = 6 + i * 16;
    header[p] = entry.width === 256 ? 0 : entry.width;
    header[p + 1] = entry.height === 256 ? 0 : entry.height;
    header.writeUInt32LE(entry.payload.length, p + 8);
    header.writeUInt32LE(offset, p + 12);
    offset += entry.payload.length;
  });
  return Buffer.concat([header, ...entries.map((entry) => entry.payload)]);
};

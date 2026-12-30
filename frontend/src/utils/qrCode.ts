/**
 * Minimal, dependency-free QR Code (Model 2, Byte mode, ECC-L) matrix and SVG
 * generator for TOTP `otpauth://` URIs (versions 1-10, up to 271 UTF-8 bytes).
 */

interface VersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecCodewordsPerBlock: number;
  blocksGroup1: number;
  dataPerBlock1: number;
  blocksGroup2: number;
  dataPerBlock2: number;
  alignments: number[];
}

// ISO/IEC 18004 Table 9 (ECC Level L) for versions 1-10
const VERSION_SPECS: VersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 19, ecCodewordsPerBlock: 7, blocksGroup1: 1, dataPerBlock1: 19, blocksGroup2: 0, dataPerBlock2: 0, alignments: [] },
  { version: 2, size: 25, dataCodewords: 34, ecCodewordsPerBlock: 10, blocksGroup1: 1, dataPerBlock1: 34, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, ecCodewordsPerBlock: 15, blocksGroup1: 1, dataPerBlock1: 55, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, ecCodewordsPerBlock: 20, blocksGroup1: 1, dataPerBlock1: 80, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 26] },
  { version: 5, size: 37, dataCodewords: 108, ecCodewordsPerBlock: 26, blocksGroup1: 1, dataPerBlock1: 108, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 30] },
  { version: 6, size: 41, dataCodewords: 136, ecCodewordsPerBlock: 18, blocksGroup1: 2, dataPerBlock1: 68, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 34] },
  { version: 7, size: 45, dataCodewords: 156, ecCodewordsPerBlock: 20, blocksGroup1: 2, dataPerBlock1: 78, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 22, 38] },
  { version: 8, size: 49, dataCodewords: 194, ecCodewordsPerBlock: 24, blocksGroup1: 2, dataPerBlock1: 97, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 24, 42] },
  { version: 9, size: 53, dataCodewords: 232, ecCodewordsPerBlock: 30, blocksGroup1: 2, dataPerBlock1: 116, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 26, 46] },
  { version: 10, size: 57, dataCodewords: 274, ecCodewordsPerBlock: 18, blocksGroup1: 2, dataPerBlock1: 68, blocksGroup2: 2, dataPerBlock2: 69, alignments: [6, 28, 50] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

const gfMul = (a: number, b: number): number => {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
};

const rsGeneratorPoly = (degree: number): Uint8Array => {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
};

const rsComputeRemainder = (data: Uint8Array, ecCount: number): Uint8Array => {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    for (let i = 0; i < ecCount; i += 1) {
      rem[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return rem;
};

const appendBits = (bits: number[], value: number, length: number) => {
  for (let i = length - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1);
  }
};

const encodeData = (bytes: Uint8Array, spec: VersionSpec): Uint8Array => {
  const bits: number[] = [];
  const countBits = spec.version <= 9 ? 8 : 16;
  appendBits(bits, 0b0100, 4); // Byte mode
  appendBits(bits, bytes.length, countBits);
  for (const b of bytes) appendBits(bits, b, 8);

  const totalBits = spec.dataCodewords * 8;
  appendBits(bits, 0, Math.min(4, totalBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }
  let padIndex = 0;
  while (codewords.length < spec.dataCodewords) {
    codewords.push(padIndex % 2 === 0 ? 0xec : 0x11);
    padIndex += 1;
  }

  // Split into blocks & compute Reed-Solomon EC codewords
  const blocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.blocksGroup1; i += 1) {
    const slice = Uint8Array.from(codewords.slice(offset, offset + spec.dataPerBlock1));
    offset += spec.dataPerBlock1;
    blocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, spec.ecCodewordsPerBlock));
  }
  for (let i = 0; i < spec.blocksGroup2; i += 1) {
    const slice = Uint8Array.from(codewords.slice(offset, offset + spec.dataPerBlock2));
    offset += spec.dataPerBlock2;
    blocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, spec.ecCodewordsPerBlock));
  }

  const out: number[] = [];
  const maxDataLen = Math.max(spec.dataPerBlock1, spec.dataPerBlock2);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of blocks) {
      if (i < block.length) out.push(block[i]);
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (const ec of ecBlocks) out.push(ec[i]);
  }
  return Uint8Array.from(out);
};

export function generateQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSION_SPECS.find((v) => {
    const overheadBytes = v.version <= 9 ? 2 : 3;
    return bytes.length + overheadBytes <= v.dataCodewords;
  });
  if (!spec) {
    throw new Error('QR payload exceeds supported length');
  }

  const size = spec.size;
  const grid: (boolean | null)[][] = Array.from({ length: size }, () => Array(size).fill(null));
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));

  const setModule = (r: number, c: number, dark: boolean, fn = true) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    grid[r][c] = dark;
    if (fn) isFunction[r][c] = true;
  };

  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setModule(r, c, dist === 0 || dist === 1 || dist === 3);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setModule(6, i, i % 2 === 0);
    setModule(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const r of spec.alignments) {
    for (const c of spec.alignments) {
      if (isFunction[r][c]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setModule(r + dr, c + dc, dist === 0 || dist === 2);
        }
      }
    }
  }

  // Dark module & reserve format info
  setModule(size - 8, 8, true);
  for (let i = 0; i < 9; i += 1) {
    if (!isFunction[8][i]) setModule(8, i, false);
    if (!isFunction[i][8]) setModule(i, 8, false);
  }
  for (let i = 0; i < 8; i += 1) {
    if (!isFunction[8][size - 1 - i]) setModule(8, size - 1 - i, false);
    if (!isFunction[size - 1 - i][8]) setModule(size - 1 - i, 8, false);
  }

  // Reserve version info for v >= 7
  if (spec.version >= 7) {
    for (let i = 0; i < 6; i += 1) {
      for (let j = 0; j < 3; j += 1) {
        setModule(i, size - 11 + j, false);
        setModule(size - 11 + j, i, false);
      }
    }
  }

  // Place data bits
  const codewords = encodeData(bytes, spec);
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const upward = ((right + 1) & 2) === 0;
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (isFunction[r][c]) continue;
        const cwIdx = bitIdx >>> 3;
        const dark = cwIdx < codewords.length ? ((codewords[cwIdx] >>> (7 - (bitIdx & 7))) & 1) === 1 : false;
        grid[r][c] = dark;
        bitIdx += 1;
      }
    }
  }

  // Apply mask 0 ((r + c) % 2 === 0) for simplicity and write format bits (ECC-L = 01, mask 0 = 000 -> 01000)
  // Format info for (ECC=L, mask=0) after BCH + XOR 0x5412 is 0x77C4 (111011111000100)
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!isFunction[r][c] && (r + c) % 2 === 0) {
        grid[r][c] = !grid[r][c];
      }
    }
  }

  const formatBits = 0x77c4;
  for (let i = 0; i < 6; i += 1) setModule(8, i, ((formatBits >>> i) & 1) === 1);
  setModule(8, 7, ((formatBits >>> 6) & 1) === 1);
  setModule(8, 8, ((formatBits >>> 7) & 1) === 1);
  setModule(7, 8, ((formatBits >>> 8) & 1) === 1);
  for (let i = 9; i < 15; i += 1) setModule(14 - i, 8, ((formatBits >>> i) & 1) === 1);

  for (let i = 0; i < 8; i += 1) setModule(8, size - 1 - i, ((formatBits >>> i) & 1) === 1);
  for (let i = 8; i < 15; i += 1) setModule(size - 15 + i, 8, ((formatBits >>> i) & 1) === 1);

  if (spec.version >= 7) {
    let rem = spec.version;
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (spec.version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) === 1;
      setModule(Math.floor(i / 3), size - 11 + (i % 3), dark);
      setModule(size - 11 + (i % 3), Math.floor(i / 3), dark);
    }
  }

  return grid.map((row) => row.map((cell) => Boolean(cell)));
}

export function generateQrSvg(text: string, quietZone = 4): string {
  const matrix = generateQrMatrix(text);
  const size = matrix.length + quietZone * 2;
  const paths: string[] = [];
  for (let r = 0; r < matrix.length; r += 1) {
    for (let c = 0; c < matrix[r].length; c += 1) {
      if (matrix[r][c]) {
        paths.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${paths.join('')}" fill="#000000"/></svg>`;
}

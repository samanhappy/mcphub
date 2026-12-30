import { generateQrMatrix, generateQrSvg } from '../../frontend/src/utils/qrCode.js';

describe('qrCode generator', () => {
  it('generates a square QR matrix and valid SVG for otpauth URIs', () => {
    const uri =
      'otpauth://totp/MCPHub:alice?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=MCPHub&algorithm=SHA1&digits=6&period=30';
    const matrix = generateQrMatrix(uri);
    expect(matrix.length).toBeGreaterThanOrEqual(21);
    expect(matrix.every((row) => row.length === matrix.length)).toBe(true);

    const svg = generateQrSvg(uri);
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('<rect ');
    expect(svg).toContain('<path d="M');
    expect(svg.endsWith('</svg>')).toBe(true);
  });
});

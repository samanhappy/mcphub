import { formatOpenApiErrorData } from '../../src/utils/openApiResponse.js';

describe('formatOpenApiErrorData', () => {
  it('decodes UTF-16 error text containing zero bytes', () => {
    const body = Buffer.from('Invalid input', 'utf16le');
    expect(formatOpenApiErrorData(body, { 'content-type': 'text/plain; charset=utf-16le' })).toBe(
      'Invalid input',
    );
  });

  it('summarizes data containing a decoded NUL character', () => {
    expect(formatOpenApiErrorData(Buffer.from([65, 0]))).toBe(
      '[binary response: application/octet-stream, 2 bytes]',
    );
  });
});

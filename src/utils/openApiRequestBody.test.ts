import {
  buildMultipartParts,
  encodeFormUrlEncoded,
  makeMultipartBodySchemaModelFriendly,
  selectRequestBodyContent,
  serializeMultipartBody,
  type MultipartPart,
} from './openApiRequestBody.js';
import { OpenAPIV3 } from 'openapi-types';

describe('openApiRequestBody utils (#1078)', () => {
  describe('selectRequestBodyContent', () => {
    test('prefers JSON over urlencoded over multipart', () => {
      const requestBody = {
        content: {
          'multipart/form-data': { schema: { type: 'object' } },
          'application/json': { schema: { type: 'object' } },
          'application/x-www-form-urlencoded': { schema: { type: 'object' } },
        },
      } as OpenAPIV3.RequestBodyObject;

      expect(selectRequestBodyContent(requestBody)?.contentType).toBe('application/json');

      delete requestBody.content['application/json'];
      expect(selectRequestBodyContent(requestBody)?.contentType).toBe(
        'application/x-www-form-urlencoded',
      );

      delete requestBody.content['application/x-www-form-urlencoded'];
      expect(selectRequestBodyContent(requestBody)?.contentType).toBe('multipart/form-data');
    });

    test('matches media types declared with parameters or unusual case', () => {
      const selection = selectRequestBodyContent({
        content: {
          'Application/JSON; charset=utf-8': { schema: { type: 'object' } },
        },
      } as OpenAPIV3.RequestBodyObject);

      expect(selection?.contentType).toBe('application/json');
    });

    test('accepts +json types only when no other supported type is declared', () => {
      const requestBody = {
        content: {
          'application/json-patch+json': { schema: { type: 'array' } },
          'application/Merge-Patch+json; charset=utf-8': { schema: { type: 'object' } },
          'multipart/form-data': { schema: { type: 'object' } },
        },
      } as OpenAPIV3.RequestBodyObject;

      expect(selectRequestBodyContent(requestBody)?.contentType).toBe('multipart/form-data');

      delete requestBody.content['multipart/form-data'];
      expect(selectRequestBodyContent(requestBody)).toEqual({
        contentType: 'application/json',
        jsonContentType: 'application/Merge-Patch+json; charset=utf-8',
        mediaType: { schema: { type: 'object' } },
      });

      delete requestBody.content['application/Merge-Patch+json; charset=utf-8'];
      expect(selectRequestBodyContent(requestBody)?.jsonContentType).toBe(
        'application/json-patch+json',
      );
    });

    test('returns null when nothing is supported', () => {
      expect(selectRequestBodyContent(undefined)).toBeNull();
      expect(selectRequestBodyContent({} as OpenAPIV3.RequestBodyObject)).toBeNull();
      expect(
        selectRequestBodyContent({
          content: { 'text/xml': { schema: { type: 'string' } } },
        } as OpenAPIV3.RequestBodyObject),
      ).toBeNull();
    });
  });

  describe('makeMultipartBodySchemaModelFriendly', () => {
    test('rewrites binary leaves and recurses into nested keywords', () => {
      const schema = {
        type: 'object',
        properties: {
          file: { type: 'string', format: 'binary', description: 'The file' },
          meta: {
            type: 'array',
            items: { type: 'string', format: 'binary' },
          },
          union: { anyOf: [{ type: 'string', format: 'binary' }] },
        },
      };

      const result = makeMultipartBodySchemaModelFriendly(schema) as Record<string, any>;
      expect(result.properties.file.format).toBeUndefined();
      expect(result.properties.file.description).toContain('The file');
      expect(result.properties.file.description).toContain('base64');
      expect(result.properties.meta.items.format).toBeUndefined();
      expect(result.properties.meta.items.description).toContain('base64');
      expect(result.properties.union.anyOf[0].format).toBeUndefined();
    });

    test('rewrites a nullable binary type list', () => {
      const transformed = makeMultipartBodySchemaModelFriendly({
        type: 'object',
        properties: { file: { type: ['string', 'null'], format: 'binary' } },
      }) as any;

      expect(transformed.properties.file).toEqual({
        type: ['string', 'null'],
        description: expect.stringMatching(/base64/i),
      });
    });

    test('terminates on circular schemas left behind by dereference (#959)', () => {
      const node: Record<string, unknown> = {
        type: 'object',
        properties: {
          file: { type: 'string', format: 'binary' },
        },
      };
      node.allOf = [node];

      const result = makeMultipartBodySchemaModelFriendly(node) as Record<string, any>;
      // The walk terminates on cyclic input and a revisited node resolves to
      // the same memoized clone. Cycle-cutting for serialization is NOT done
      // here — extractTools wraps the final inputSchema in createSafeJSON.
      expect(result.properties.file.description).toContain('base64');
      expect(result.allOf[0]).toBe(result);
    });
  });

  describe('buildMultipartParts', () => {
    const schema = {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        comment: { type: 'string' },
      },
    } as OpenAPIV3.SchemaObject;

    test('decodes binary fields from base64 with default filename and content type', () => {
      const parts = buildMultipartParts(
        { file: Buffer.from('hi').toString('base64'), comment: 'ok' },
        schema,
      );

      expect(parts).toEqual([
        { name: 'file', value: Buffer.from('hi'), filename: 'upload', contentType: 'application/octet-stream' },
        { name: 'comment', value: 'ok' },
      ]);
    });

    test('expands array values into repeated parts and rejects invalid base64', () => {
      const parts = buildMultipartParts({ comment: ['a', 'b'], skip: null }, schema);
      expect(parts.map((p) => p.value)).toEqual(['a', 'b']);

      expect(() => buildMultipartParts({ file: '!!' }, schema)).toThrow(/'file'.*base64/i);
      expect(() => buildMultipartParts({ file: 'abcde' }, schema)).toThrow(/'file'.*base64/i);
      expect(() => buildMultipartParts({ file: 'YWJj=' }, schema)).toThrow(/'file'.*base64/i);
      expect(() => buildMultipartParts({ file: 'YWJj==' }, schema)).toThrow(/'file'.*base64/i);
      expect(() => buildMultipartParts({ file: 'YQ=' }, schema)).toThrow(/'file'.*base64/i);
      expect(() => buildMultipartParts({ file: 'ab+c-d==' }, schema)).toThrow(/'file'.*base64/i);
    });

    test('decodes valid standard and URL-safe base64 values', () => {
      const bytes = Buffer.from([0x3c, 0x3f, 0x3e, 0xff]);
      const standard = bytes.toString('base64');
      const urlSafe = bytes.toString('base64url');
      expect(standard).toContain('+');
      expect(urlSafe).toContain('-');

      expect(buildMultipartParts({ file: standard }, schema)[0].value).toEqual(bytes);
      expect(buildMultipartParts({ file: urlSafe }, schema)[0].value).toEqual(bytes);
    });

    test('ignores inherited prototype properties when checking schema properties', () => {
      const inheritedSchema = {
        type: 'object',
        properties: Object.create({
          file: { type: 'string', format: 'binary' },
        }),
      };

      const parts = buildMultipartParts({ file: 'hello' }, inheritedSchema);
      expect(parts).toEqual([{ name: 'file', value: 'hello' }]);
    });

    const file = { type: 'string', format: 'binary' };
    const files = { type: 'array', items: file };
    const nullType = { type: 'null' };

    test.each([
      ['anyOf with null', { anyOf: [file, nullType] }],
      ['oneOf with null', { oneOf: [file, nullType] }],
      ['a type list with null', { type: ['string', 'null'], format: 'binary' }],
      ['an allOf wrapper', { description: 'Avatar', allOf: [file] }],
      ['a union of one or several files', { anyOf: [file, files] }],
      ['an optional array', { anyOf: [files, nullType] }],
      ['an array with nullable items', { type: 'array', items: { anyOf: [file, nullType] } }],
    ])('decodes a file field declared as %s', (_name, upload) => {
      const bodySchema = { type: 'object', properties: { upload } } as OpenAPIV3.SchemaObject;

      expect(buildMultipartParts({ upload: 'aGk=' }, bodySchema)).toEqual([
        {
          name: 'upload',
          value: Buffer.from('hi'),
          filename: 'upload',
          contentType: 'application/octet-stream',
        },
      ]);
    });

    test('decodes file fields that the body takes from an allOf part', () => {
      const parts = buildMultipartParts({ file: 'aGk=', comment: 'aGk=', name: 'aGk=' }, {
        allOf: [schema, { type: 'object', properties: { name: { type: 'string' } } }],
      } as OpenAPIV3.SchemaObject);

      expect(parts.map((part) => part.value)).toEqual([Buffer.from('hi'), 'aGk=', 'aGk=']);
    });

    test('keeps the text of a field that accepts plain strings next to files', () => {
      const parts = buildMultipartParts({ image: 'https://example.com/a.png', note: 'hi' }, {
        type: 'object',
        properties: {
          image: { anyOf: [{ type: 'string' }, file] },
          note: { anyOf: [{ type: 'string' }, nullType] },
        },
      } as OpenAPIV3.SchemaObject);

      expect(parts).toEqual([
        { name: 'image', value: 'https://example.com/a.png' },
        { name: 'note', value: 'hi' },
      ]);
    });

    test('terminates on circular schemas left behind by dereference (#959)', () => {
      const node: Record<string, unknown> = { type: 'object' };
      node.properties = { child: { anyOf: [node, nullType] }, self: { allOf: [] } };
      node.allOf = [node];
      (node.properties as Record<string, { allOf: unknown[] }>).self.allOf.push(
        (node.properties as Record<string, unknown>).self,
      );

      const parts = buildMultipartParts({ child: 'a', self: 'b' }, node as OpenAPIV3.SchemaObject);
      expect(parts.map((part) => part.value)).toEqual(['a', 'b']);
    });

    test('requires an object body', () => {
      expect(() => buildMultipartParts('nope')).toThrow(/object of form fields/i);
    });
  });

  describe('serializeMultipartBody', () => {
    test('frames parts between the boundaries and sanitizes header tokens', () => {
      const parts: MultipartPart[] = [
        {
          name: 'file\\',
          value: Buffer.from('x'),
          filename: 'a"b\nc\\d.png\\',
          contentType: 'image/png',
        },
        { name: 'comment', value: 'hello' },
      ];

      const body = serializeMultipartBody(parts, 'BOUNDARY').toString('utf8');
      expect(body.startsWith('--BOUNDARY\r\n')).toBe(true);
      expect(body).toContain('name="file_"; filename="a_b_c_d.png_"');
      expect(body).toContain('Content-Type: image/png');
      expect(body).toContain('\r\n\r\nhello\r\n');
      expect(body.trimEnd().endsWith('--BOUNDARY--')).toBe(true);
    });

    test('rejects content types containing header line breaks', () => {
      const parts: MultipartPart[] = [
        {
          name: 'file',
          value: Buffer.from('x'),
          filename: 'upload.txt',
          contentType: 'text/plain\r\nX-MCPHub-Probe: injected',
        },
      ];

      expect(() => serializeMultipartBody(parts, 'BOUNDARY')).toThrow(
        /content type.*CR or LF/i,
      );
    });

    test('preserves quoted MIME parameters in content types', () => {
      const body = serializeMultipartBody(
        [
          {
            name: 'file',
            value: Buffer.from('x'),
            filename: 'upload.txt',
            contentType: 'text/plain; charset="utf-8"',
          },
        ],
        'BOUNDARY',
      ).toString('utf8');

      expect(body).toContain('Content-Type: text/plain; charset="utf-8"');
    });
  });

  describe('encodeFormUrlEncoded', () => {
    test('repeats array keys, JSON-stringifies objects, skips nullish values', () => {
      const encoded = encodeFormUrlEncoded({ name: 'a b', tags: ['x', 'y'], meta: { k: 1 }, skip: null });
      const expected = new URLSearchParams([
        ['name', 'a b'],
        ['tags', 'x'],
        ['tags', 'y'],
        ['meta', '{"k":1}'],
      ]).toString();
      expect(encoded).toBe(expected);
    });

    test('requires an object body', () => {
      expect(() => encodeFormUrlEncoded([1, 2])).toThrow(/object of form fields/i);
    });
  });
});

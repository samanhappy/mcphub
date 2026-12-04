import { buildSchema } from 'graphql';
import { buildOperationTool, GraphQLOperationError } from '../graphqlTools.js';

const SCHEMA = buildSchema(`
  """Lifecycle state of a thing."""
  enum Status {
    """Open for business"""
    OPEN
    """No longer accepting requests"""
    CLOSED
  }

  """A creation-date window. Omit \`before\` for an open-ended range."""
  input DateRange {
    after: String!
    before: String
  }

  """An opaque instant in time."""
  scalar DateTime

  type Thing {
    id: ID!
    name: String!
    status: Status
  }

  type Query {
    thing(id: ID!): Thing
    """List things, newest first."""
    things(
      """Only things with one of these statuses."""
      statuses: [Status!]
      range: DateRange
      """Only active (true) or inactive (false) things."""
      isActive: Boolean
      limit: Int! = 10
      ids: [Int!]
      since: DateTime
    ): [Thing!]!
  }

  type Mutation {
    createThing(name: String!): Thing!
  }

  type Subscription {
    thingAdded: Thing!
  }
`);

const STATUS_SCHEMA = {
  type: 'string',
  enum: ['OPEN', 'CLOSED'],
  description:
    'Lifecycle state of a thing.\n\nValues:\nOPEN: Open for business\nCLOSED: No longer accepting requests',
};

const DATE_RANGE_SCHEMA = {
  type: 'object',
  description: 'A creation-date window. Omit `before` for an open-ended range.',
  properties: {
    after: { type: 'string' },
    before: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
  required: ['after'],
};

describe('buildOperationTool - input schema derivation', () => {
  it('maps variables to JSON Schema types with nullability and required', () => {
    const { inputSchema } = buildOperationTool(
      SCHEMA,
      `query GetThings($statuses: [Status!], $isActive: Boolean, $limit: Int! = 10) {
         things(statuses: $statuses, isActive: $isActive, limit: $limit) { id name }
       }`,
    );

    expect(inputSchema.type).toBe('object');
    expect(inputSchema.required).toBeUndefined();
    expect(inputSchema.properties).toEqual({
      statuses: {
        description: 'Only things with one of these statuses.',
        anyOf: [{ type: 'array', items: STATUS_SCHEMA }, { type: 'null' }],
      },
      isActive: {
        description: 'Only active (true) or inactive (false) things.',
        anyOf: [{ type: 'boolean' }, { type: 'null' }],
      },
      limit: { type: 'integer', default: 10 },
    });
  });

  it('marks non-null variables without a default as required', () => {
    const { inputSchema } = buildOperationTool(
      SCHEMA,
      `query GetThings($id: ID!, $limit: Int! = 10, $range: DateRange!) {
         thing(id: $id) { id }
         things(range: $range, limit: $limit) { id }
       }`,
    );

    expect(inputSchema.required).toEqual(['id', 'range']);
    expect((inputSchema.properties as any).id).toEqual({ type: 'string' });
  });

  it('inlines named input types so the schema needs no reference resolution', () => {
    const { inputSchema } = buildOperationTool(
      SCHEMA,
      `query GetThings($statuses: [Status!], $range: DateRange) {
         things(statuses: $statuses, range: $range) { id }
       }`,
    );

    expect(inputSchema.$defs).toBeUndefined();
    expect(JSON.stringify(inputSchema)).not.toContain('$ref');
    expect((inputSchema.properties as any).statuses).toEqual({
      description: 'Only things with one of these statuses.',
      anyOf: [{ type: 'array', items: STATUS_SCHEMA }, { type: 'null' }],
    });
    expect((inputSchema.properties as any).range).toEqual({
      anyOf: [DATE_RANGE_SCHEMA, { type: 'null' }],
    });
  });

  it('breaks a recursive input type instead of expanding it forever', () => {
    const recursive = buildSchema(`
      input Filter { and: [Filter!], name: String }
      type Query { things(filter: Filter): [String!]! }
    `);

    const { inputSchema } = buildOperationTool(
      recursive,
      `query GetThings($filter: Filter) { things(filter: $filter) }`,
    );

    expect(inputSchema.$defs).toBeUndefined();
    // The cycle becomes an unconstrained schema, which accepts any value.
    expect((inputSchema.properties as any).filter).toEqual({
      anyOf: [
        {
          type: 'object',
          properties: {
            and: { anyOf: [{ type: 'array', items: {} }, { type: 'null' }] },
            name: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          },
        },
        { type: 'null' },
      ],
    });
  });

  it('breaks a mutually recursive input type at the cycle, not at the first repeat', () => {
    const mutuallyRecursive = buildSchema(`
      input A { b: B }
      input B { a: A }
      type Query { things(a: A): [String!]! }
    `);

    const { inputSchema } = buildOperationTool(
      mutuallyRecursive,
      `query GetThings($a: A) { things(a: $a) }`,
    );

    // B expands in full; only the member that re-enters A, already on the
    // resolution path, becomes unconstrained.
    expect((inputSchema.properties as any).a).toEqual({
      anyOf: [
        {
          type: 'object',
          properties: {
            b: {
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    a: { anyOf: [{}, { type: 'null' }] },
                  },
                },
                { type: 'null' },
              ],
            },
          },
        },
        { type: 'null' },
      ],
    });
  });

  it('expands a shared input type at every use instead of breaking it', () => {
    const { inputSchema } = buildOperationTool(
      SCHEMA,
      `query GetThings($first: DateRange, $second: DateRange) {
         first: things(range: $first) { id }
         second: things(range: $second) { id }
       }`,
    );

    expect((inputSchema.properties as any).first).toEqual({
      anyOf: [DATE_RANGE_SCHEMA, { type: 'null' }],
    });
    expect((inputSchema.properties as any).second).toEqual({
      anyOf: [DATE_RANGE_SCHEMA, { type: 'null' }],
    });
  });

  it('coerces defaults following GraphQL input coercion', () => {
    const { inputSchema } = buildOperationTool(
      SCHEMA,
      `query GetThings($id: ID = 123, $ids: [Int!] = 1, $isActive: Boolean = false) {
         thing(id: $id) { id }
         things(ids: $ids, isActive: $isActive) { id }
       }`,
    );

    expect((inputSchema.properties as any).id.default).toBe('123');
    expect((inputSchema.properties as any).ids.default).toEqual([1]);
    expect((inputSchema.properties as any).isActive.default).toBe(false);
  });

  it('reports custom scalars as unconstrained and warns about them', () => {
    const { inputSchema, warnings } = buildOperationTool(
      SCHEMA,
      `query GetThings($since: DateTime) { things(since: $since) { id } }`,
    );

    expect((inputSchema.properties as any).since).toEqual({
      anyOf: [{ description: 'An opaque instant in time.' }, { type: 'null' }],
    });
    expect(warnings).toEqual([
      "Variable $since uses custom scalar 'DateTime', which has no JSON Schema representation; the generated schema accepts any value.",
    ]);
  });

  it('produces an empty object schema for an operation without variables', () => {
    const { inputSchema } = buildOperationTool(SCHEMA, `query GetThings { things { id } }`);

    expect(inputSchema).toEqual({ type: 'object', properties: {} });
  });
});

describe('buildOperationTool - metadata', () => {
  it('prefers the config description override', () => {
    const { name, description } = buildOperationTool(
      SCHEMA,
      `"""
       Schema docstring
       """
       # A comment
       query GetThings { things { id } }`,
      { description: 'Configured description' },
    );

    expect(name).toBe('GetThings');
    expect(description).toBe('Configured description');
  });

  it('uses the operation docstring before leading comments', () => {
    const { description } = buildOperationTool(
      SCHEMA,
      `# Comment description
       """
       Docstring description
       """
       query GetThings { things { id } }`,
    );

    expect(description).toBe('Docstring description');
  });

  it('falls back to leading comments above the operation', () => {
    const { description } = buildOperationTool(
      SCHEMA,
      `# First line
       # Second line
       query GetThings { things { id } }`,
    );

    expect(description).toBe('First line\nSecond line');
  });

  it('falls back to schema field descriptions when the document has none', () => {
    const { description } = buildOperationTool(SCHEMA, `query GetThings { things { id } }`);

    expect(description).toBe('List things, newest first.');
  });

  it('falls back to the operation name when the schema documents nothing', () => {
    const undocumented = buildSchema(`type Query { things: [String!]! }`);

    const { description } = buildOperationTool(undocumented, `query GetThings { things }`);

    expect(description).toBe('GraphQL query GetThings');
  });

  it('prefers a variable docstring over comments and schema argument descriptions', () => {
    const { inputSchema } = buildOperationTool(
      SCHEMA,
      `query GetThings(
         """Docstring for isActive"""
         # Comment for isActive
         $isActive: Boolean
       ) { things(isActive: $isActive) { id } }`,
    );

    expect((inputSchema.properties as any).isActive.description).toBe('Docstring for isActive');
  });

  it('prefers a variable comment over the schema argument description', () => {
    const { inputSchema } = buildOperationTool(
      SCHEMA,
      `query GetThings(
         # Comment for isActive
         $isActive: Boolean
       ) { things(isActive: $isActive) { id } }`,
    );

    expect((inputSchema.properties as any).isActive.description).toBe('Comment for isActive');
  });

  it('keeps the executable document free of descriptions', () => {
    const { document } = buildOperationTool(
      SCHEMA,
      `"""
       Schema docstring
       """
       query GetThings(
         """Docstring for isActive"""
         $isActive: Boolean
       ) { things(isActive: $isActive) { id } }`,
    );

    expect(document).not.toContain('"""');
    expect(document).not.toContain('Docstring');
    expect(document).toContain('query GetThings');
  });
});

describe('buildOperationTool - read-only enforcement and validation', () => {
  it('rejects mutation operations', () => {
    expect(() =>
      buildOperationTool(SCHEMA, `mutation CreateThing($name: String!) { createThing(name: $name) { id } }`),
    ).toThrow(new GraphQLOperationError('Operation must be a query; mutation is not supported'));
  });

  it('rejects subscription operations', () => {
    expect(() => buildOperationTool(SCHEMA, `subscription ThingAdded { thingAdded { id } }`)).toThrow(
      new GraphQLOperationError('Operation must be a query; subscription is not supported'),
    );
  });

  it('rejects anonymous operations', () => {
    expect(() => buildOperationTool(SCHEMA, `query { things { id } }`)).toThrow(
      new GraphQLOperationError('Operation must be named'),
    );
  });

  it('rejects documents with more than one operation', () => {
    expect(() =>
      buildOperationTool(SCHEMA, `query A { things { id } } query B { things { name } }`),
    ).toThrow(new GraphQLOperationError('Document must contain exactly one operation, found 2'));
  });

  it('rejects documents without an operation', () => {
    expect(() => buildOperationTool(SCHEMA, `fragment ThingFields on Thing { id }`)).toThrow(
      new GraphQLOperationError('Document must contain exactly one operation, found 0'),
    );
  });

  it('rejects an operation that does not validate against the schema', () => {
    expect(() => buildOperationTool(SCHEMA, `query GetThings { things { nope } }`)).toThrow(
      /Cannot query field "nope" on type "Thing"/,
    );
  });

  it('rejects an unknown variable type', () => {
    expect(() => buildOperationTool(SCHEMA, `query GetThings($x: Nope) { things { id } }`)).toThrow(
      /Cannot query field|Unknown type "Nope"/,
    );
  });

  it('rejects a syntactically invalid document', () => {
    expect(() => buildOperationTool(SCHEMA, `query GetThings {`)).toThrow(GraphQLOperationError);
  });

  it('allows fragments alongside the single operation', () => {
    const { name, document } = buildOperationTool(
      SCHEMA,
      `query GetThings { things { ...ThingFields } }
       fragment ThingFields on Thing { id name }`,
    );

    expect(name).toBe('GetThings');
    expect(document).toContain('fragment ThingFields on Thing');
  });
});

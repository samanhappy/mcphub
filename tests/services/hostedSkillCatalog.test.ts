jest.mock('openid-client', () => ({}));

import { buildSkillSnapshot, SkillInputError } from '../../src/services/hostedSkillCatalog.js';

describe('hostedSkillCatalog frontmatter validation', () => {
  const source = { type: 'directory' as const, location: 'demo-skill' };

  it('reports YAML parse errors instead of claiming name mismatch', () => {
    const markdown = [
      '---',
      'name: demo-skill',
      'description: Give an overview: total count of items.',
      '---',
      '',
      '# Demo skill',
    ].join('\n');

    expect(() =>
      buildSkillSnapshot('demo-skill', source, [{ path: 'SKILL.md', bytes: Buffer.from(markdown) }]),
    ).toThrow(SkillInputError);

    expect(() =>
      buildSkillSnapshot('demo-skill', source, [{ path: 'SKILL.md', bytes: Buffer.from(markdown) }]),
    ).toThrow(/Invalid SKILL\.md frontmatter:/);
  });

  it('still reports name/field mismatches when YAML parses cleanly', () => {
    const markdown = [
      '---',
      'name: other-skill',
      'description: Valid description',
      '---',
      '',
      '# Other skill',
    ].join('\n');

    expect(() =>
      buildSkillSnapshot('demo-skill', source, [{ path: 'SKILL.md', bytes: Buffer.from(markdown) }]),
    ).toThrow('Invalid SKILL.md frontmatter or name does not match its directory');
  });
});

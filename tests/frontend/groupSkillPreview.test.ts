import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));

import GroupSkillPreview from '../../frontend/src/components/GroupSkillPreview';

const render = (props: Partial<React.ComponentProps<typeof GroupSkillPreview>>) =>
  renderToStaticMarkup(
    React.createElement(GroupSkillPreview, {
      id: 'skills',
      serverLabel: (name: string) => (name === 'alpha' ? 'Alpha alias' : name),
      onRetry: () => undefined,
      ...props,
    }),
  ).replace(/&quot;/g, '"');

const hosted = { uri: 'skill://hosted/SKILL.md', name: 'weekly', description: 'Weekly report' };
const upstream = {
  uri: 'skill://shared/SKILL.md',
  name: 'style',
  description: 'House style',
  server: 'alpha',
  alsoProvidedBy: ['beta', 'gamma'],
};

describe('Group Card Skill preview', () => {
  it('separates hosted from upstream Skills and names the serving server', () => {
    const html = render({ preview: { skills: [upstream, hosted], unavailableServers: [] } });
    const upstreamSection = html.indexOf('groups.upstreamSkills · 1');
    expect(html.indexOf('groups.hostedSkills · 1')).toBeLessThan(html.indexOf('weekly'));
    expect(html.indexOf('weekly')).toBeLessThan(upstreamSection);
    expect(upstreamSection).toBeLessThan(html.indexOf('>style<'));
    expect(html).toContain('>Alpha alias</span>');
    expect(html).toContain(
      'groups.skillAlsoProvidedBy:{"servers":"beta, gamma","server":"Alpha alias"}',
    );
    expect(html).not.toContain('groups.skillServersUnavailable');
  });

  it('names unavailable servers, also when no Skill is left', () => {
    const html = render({ preview: { skills: [], unavailableServers: ['alpha'] } });
    expect(html).toContain('groups.noSkillsServed');
    expect(html).toContain('groups.skillServersUnavailable:{"servers":"Alpha alias"}');
  });

  it('shows loading and failure states', () => {
    expect(render({})).toContain('app.loading');
    const html = render({ failed: true });
    expect(html).toContain('groups.skillPreviewFailed');
    expect(html).toContain('builtinPublication.retry');
    expect(html).not.toContain('app.loading');
  });

  it('omits hosted skills when hideHosted is set and renders nothing if no upstream skills or errors exist', () => {
    const withUpstream = render({
      hideHosted: true,
      preview: { skills: [upstream, hosted], unavailableServers: [] },
    });
    expect(withUpstream).not.toContain('groups.hostedSkills');
    expect(withUpstream).not.toContain('weekly');
    expect(withUpstream).toContain('groups.upstreamSkills · 1');
    expect(withUpstream).toContain('>style<');

    const hostedOnly = render({
      hideHosted: true,
      preview: { skills: [hosted], unavailableServers: [] },
    });
    expect(hostedOnly).toBe('');
  });
});

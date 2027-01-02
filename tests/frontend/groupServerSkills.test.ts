import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));

import GroupServerSkills from '../../frontend/src/components/GroupServerSkills';
import type { IGroupServerConfig, Server } from '../../frontend/src/types';
import { selectsAll, toggleSelection } from '../../frontend/src/utils/capabilitySelection';
import {
  activeSkillServer,
  allowSkill,
  requiredForAllResources,
  servesSkill,
  serverSkillItems,
  unlistedResources,
  withSkillSelection,
} from '../../frontend/src/utils/groupServerSkills';

const deploy = 'skill://alpha/deploy/SKILL.md';
const release = 'skill://shared/release/SKILL.md';
const review = 'skill://beta/review/SKILL.md';
const serverOf = (name: string, uris: string[]): Server => ({
  name,
  status: 'connected',
  upstreamSkills: uris.map((uri) => ({
    uri,
    name: uri.split('/')[3],
    description: `About ${uri}`,
  })),
});
const alpha = serverOf('alpha', [deploy, release]);
const beta = serverOf('beta', [review, release]);
const uris = (items: { value: string }[]) => items.map(({ value }) => value);

describe('Skill selection of a group server', () => {
  it('needs both the Skill and the resource selection', () => {
    expect(servesSkill({ name: 'alpha' }, deploy)).toBe(true);
    expect(servesSkill({ name: 'alpha', skills: 'all', resources: 'all' }, deploy)).toBe(true);
    expect(servesSkill({ name: 'alpha', skills: [release] }, deploy)).toBe(false);
    expect(servesSkill({ name: 'alpha', skills: [deploy], resources: [] }, deploy)).toBe(false);
    expect(servesSkill({ name: 'alpha', resources: [deploy] }, deploy)).toBe(true);
  });

  it('keeps selected Skills that the server does not list at the moment', () => {
    expect(uris(serverSkillItems(alpha, 'all'))).toEqual([deploy, release]);
    const items = serverSkillItems(alpha, ['skill://alpha/old/SKILL.md', deploy]);
    expect(uris(items)).toEqual([deploy, release, 'skill://alpha/old/SKILL.md']);
    expect(items.map(({ listed }) => listed)).toEqual([true, true, false]);
    const offline: Server = { name: 'alpha', status: 'disconnected' };
    expect(uris(serverSkillItems(offline, [deploy]))).toEqual([deploy]);
    expect(serverSkillItems(offline, 'all')).toEqual([]);
    // Deselecting such a Skill must not remove its row, or it could not be restored.
    expect(uris(serverSkillItems(offline, [], [deploy]))).toEqual([deploy]);
  });

  it('stores no selection when every Skill is selected', () => {
    const config: IGroupServerConfig = { name: 'alpha', tools: 'all', skills: [deploy] };
    expect(withSkillSelection(config, 'all')).toStrictEqual({ name: 'alpha', tools: 'all' });
    expect(withSkillSelection(config, [])).toStrictEqual({
      name: 'alpha',
      tools: 'all',
      skills: [],
    });
  });

  it('allows a blocked Skill by adding its SKILL.md to the resource selection', () => {
    const notes = 'docs://alpha/notes';
    expect(allowSkill({ name: 'alpha', resources: [notes], skills: [release] }, deploy)).toEqual({
      name: 'alpha',
      resources: [notes, deploy],
      skills: [release, deploy],
    });
    // Skills selected by default stay selected by default.
    expect(allowSkill({ name: 'alpha', resources: [] }, deploy)).toStrictEqual({
      name: 'alpha',
      resources: [deploy],
    });
    const allowed: IGroupServerConfig = { name: 'alpha', resources: [deploy], skills: [deploy] };
    expect(allowSkill(allowed, deploy)).toEqual(allowed);
    expect(allowSkill({ name: 'alpha', resources: 'all' }, deploy)).toEqual({
      name: 'alpha',
      resources: 'all',
    });
  });

  it('finds allowed resources that the server does not list', () => {
    const notes = 'docs://alpha/notes';
    const off = 'docs://alpha/off';
    const server = {
      ...alpha,
      resources: [
        { uri: notes, name: 'notes' },
        { uri: off, name: 'off', enabled: false },
      ],
    } as Server;
    expect(unlistedResources(server, [notes, off, deploy], [deploy, release])).toEqual([
      deploy,
      release,
    ]);
    expect(unlistedResources(server, 'all', undefined)).toEqual([]);
    expect(unlistedResources({ ...alpha, resources: undefined }, [deploy])).toEqual([deploy]);
  });

  it('does not count resources as complete while a Skill is blocked', () => {
    // Storing "all" would allow the blocked Skill without a confirmation.
    const notes = 'docs://alpha/notes';
    const server = { ...alpha, resources: [{ uri: notes, name: 'notes' }] } as Server;
    expect(requiredForAllResources(server, [notes])).toEqual([notes, deploy, release]);
    expect(requiredForAllResources({ ...server, upstreamSkills: undefined }, [notes])).toEqual([
      notes,
    ]);
  });

  it('never completes a resource selection by selecting an unlisted entry again', () => {
    // An offline server lists nothing, and one Skill may be all that another one shows.
    const only = { ...alpha, upstreamSkills: alpha.upstreamSkills?.slice(0, 1) } as Server;
    for (const [server, shown] of [
      [{ ...alpha, upstreamSkills: undefined } as Server, ['docs://alpha/a', 'docs://alpha/b']],
      [only, [deploy]],
    ] as const) {
      const items = [...shown];
      const required = requiredForAllResources(server, items);
      const without = toggleSelection(items, items, items[0], required);
      const again = toggleSelection(without, items, items[0], required);
      expect(again).not.toBe('all');
      expect([...again].sort()).toEqual(items);
      expect(selectsAll(again, required)).toBe(false);
      expect(selectsAll('all', required)).toBe(true);
    }
  });

  it('names the serving server of a Skill that several servers publish', () => {
    const active = (configs: IGroupServerConfig[], uri = release) =>
      activeSkillServer(uri, [alpha, beta], configs);
    expect(active([{ name: 'alpha' }, { name: 'beta' }])).toBe('alpha');
    expect(active([{ name: 'beta' }, { name: 'alpha' }])).toBe('beta');
    expect(active([{ name: 'alpha', skills: [deploy] }, { name: 'beta' }])).toBe('beta');
    expect(active([{ name: 'alpha', resources: [] }, { name: 'beta' }])).toBe('beta');
    expect(
      active([
        { name: 'alpha', skills: [] },
        { name: 'beta', skills: [] },
      ]),
    ).toBeUndefined();
    // A Skill of a single server needs no mark.
    expect(active([{ name: 'alpha' }, { name: 'beta' }], deploy)).toBeUndefined();
    expect(active([{ name: 'alpha' }])).toBeUndefined();
  });
});

describe('Skills tab of a group server', () => {
  const render = (config: Partial<IGroupServerConfig>, props: object = {}) =>
    renderToStaticMarkup(
      React.createElement(GroupServerSkills, {
        config: { name: 'alpha', ...config },
        servers: [alpha, beta],
        configs: [{ name: 'alpha', ...config }, { name: 'beta' }],
        items: serverSkillItems(alpha, config.skills ?? 'all'),
        served: true,
        onChange: () => undefined,
        onAllow: () => undefined,
        ...props,
      }),
    ).replace(/&quot;/g, '"');

  it('shows the name and URI of each Skill and which ones are selected', () => {
    const html = render({ skills: [deploy] });
    expect(html).toContain('>deploy<');
    expect(html).toContain(`>${deploy}<`);
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(html).toContain('groups.skillsSelected 1/2');
    expect(html).not.toContain('groups.skillBlockedByResources');
    expect(html).not.toContain('groups.skillNotListed');
    expect(html).not.toContain('groups.skillActiveSource');
  });

  it('shows Select None when every listed Skill is selected via array', () => {
    const html = render({ skills: [deploy, release] });
    expect(html).toContain('groups.allUpstreamSkills 2/2');
    expect(html).toContain('>groups.selectNone<');
  });

  it('marks blocked, unlisted and active Skills', () => {
    expect(
      render({ resources: [release] }).match(/groups\.skillBlockedByResources</g),
    ).toHaveLength(1);
    expect(render({ skills: [deploy, 'skill://alpha/old/SKILL.md'] })).toContain(
      'groups.skillNotListed<',
    );
    expect(render({}).match(/groups\.skillActiveSource</g)).toHaveLength(1);
  });

  it('offers to allow a selected Skill that is blocked', () => {
    expect(render({})).not.toContain('groups.skillAllowButton');
    expect(render({ resources: [] }).match(/groups\.skillAllowButton</g)).toHaveLength(2);
    // An unselected one asks when it is selected.
    expect(
      render({ resources: [], skills: [deploy] }).match(/groups\.skillAllowButton</g),
    ).toHaveLength(1);
  });

  it('says when the delivery mode of the group serves no upstream Skills', () => {
    expect(render({})).not.toContain('groups.upstreamSkillsNotServed');
    const html = render({}, { served: false });
    expect(html).toContain('groups.upstreamSkillsNotServed');
    expect(html).not.toContain('groups.skillActiveSource');
  });

  it('warns that a long list is cut off', () => {
    expect(render({})).not.toContain('groups.skillListLimit');
    const many = serverOf(
      'alpha',
      Array.from({ length: 200 }, (_, index) => `skill://alpha/s${index}/SKILL.md`),
    );
    expect(render({}, { items: serverSkillItems(many, 'all') })).toContain(
      'groups.skillListLimit:{"count":200}',
    );
  });
});

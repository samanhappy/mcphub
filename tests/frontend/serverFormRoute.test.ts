import { describe, expect, it } from '@jest/globals';
import { buildServerPayload } from '../../frontend/src/utils/serverFormPayload.js';
import {
  getAvailableServerFormTabs,
  validateServerForm,
} from '../../frontend/src/utils/serverFormUi.js';
import type { ServerFormData } from '../../frontend/src/types/index.js';

const baseFormData = (overrides: Partial<ServerFormData> = {}): ServerFormData => ({
  name: 'data_onec',
  url: '',
  command: '',
  arguments: '',
  type: 'route',
  env: [],
  headers: [],
  route: {
    primary: 'data_rt_test',
    requireIdentical: true,
    defaultRoute: '',
    members: [
      { synonym: 'rt_test', serverName: 'data_rt_test' },
      { synonym: 'ut', serverName: 'data_ut' },
    ],
  },
  ...overrides,
});

describe('route server frontend form helpers (#1961)', () => {
  it('shows only connection and access tabs for route servers', () => {
    expect(getAvailableServerFormTabs('route')).toEqual(['connection', 'access']);
  });

  it('validates route members, duplicates, primary selection, and defaultRoute', () => {
    expect(validateServerForm({ formData: baseFormData(), serverType: 'route' })).toBeNull();

    expect(
      validateServerForm({
        formData: baseFormData({
          route: { primary: '', requireIdentical: true, defaultRoute: '', members: [] },
        }),
        serverType: 'route',
      })?.messageKey,
    ).toBe('server.validationRouteMembersRequired');

    expect(
      validateServerForm({
        formData: baseFormData({
          route: {
            primary: 'data_rt_test',
            requireIdentical: true,
            defaultRoute: '',
            members: [
              { synonym: 'ut', serverName: 'data_rt_test' },
              { synonym: 'ut', serverName: 'data_ut' },
            ],
          },
        }),
        serverType: 'route',
      })?.messageKey,
    ).toBe('server.validationRouteDuplicateSynonym');

    expect(
      validateServerForm({
        formData: baseFormData({
          route: {
            primary: 'missing_primary',
            requireIdentical: true,
            defaultRoute: '',
            members: [{ synonym: 'ut', serverName: 'data_ut' }],
          },
        }),
        serverType: 'route',
      })?.messageKey,
    ).toBe('server.validationRoutePrimaryRequired');

    expect(
      validateServerForm({
        formData: baseFormData({
          route: {
            primary: 'data_rt_test',
            requireIdentical: true,
            defaultRoute: 'unknown_key',
            members: [{ synonym: 'rt_test', serverName: 'data_rt_test' }],
          },
        }),
        serverType: 'route',
      })?.messageKey,
    ).toBe('server.validationRouteDefaultInvalid');
  });

  it('builds a clean route server payload', () => {
    const payload = buildServerPayload({
      formData: baseFormData({
        route: {
          primary: 'data_rt_test',
          requireIdentical: true,
          defaultRoute: 'rt_test',
          members: [
            { synonym: ' rt_test ', serverName: ' data_rt_test ' },
            { synonym: 'ut', serverName: 'data_ut' },
          ],
        },
      }),
      serverType: 'route',
      envVars: [],
      headerVars: [],
    });

    expect(payload).toEqual({
      name: 'data_onec',
      config: expect.objectContaining({
        type: 'route',
        route: {
          primary: 'data_rt_test',
          requireIdentical: true,
          defaultRoute: 'rt_test',
          members: {
            rt_test: 'data_rt_test',
            ut: 'data_ut',
          },
        },
      }),
    });
  });

  it('rejects route keys that cannot be sent as a header value', () => {
    const formData = baseFormData();
    formData.route!.members[1].synonym = '生产';
    expect(validateServerForm({ formData, serverType: 'route' })).toMatchObject({
      messageKey: 'server.validationRouteInvalidSynonym',
      focusId: 'route-member-synonym-1',
    });
  });
});

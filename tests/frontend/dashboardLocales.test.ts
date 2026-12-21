import fs from 'fs';
import path from 'path';
import { shippedLocales } from '../utils/shippedLocales';

describe('dashboard locale strings', () => {
  const requiredKeys = {
    clientConfig: [
      'gitAdoptExisting',
      'gitBranchExists',
      'gitHint',
      'gitProxySettings',
      'gitProxyHelp',
    ],
    'pages.dashboard': ['endpoints', 'endpointsHint'],
    settings: ['bearerKeyScopeFilter'],
    skills: [
      'replaceHelp',
      'history',
      'historyTitle',
      'historyHelp',
      'historyEmpty',
      'revisionLabel',
      'revisionCurrent',
      'revisionRestoredFrom',
      'revisionActorKey',
      'revisionUnknownActor',
      'revisionRestore',
      'revisionRestoreConfirm',
      'revisionRestored',
      'revisionConflict',
      'revisionView',
      'revisionViewing',
      'revisionViewingHelp',
      'revisionBackToCurrent',
      'revisionRestoreThis',
      'revisionFileChanged',
      'revisionFileNotCurrent',
      'revisionFilesAdded',
    ],
    status: [
      'oauthAuthorizeError',
      'oauthAlreadyConnected',
      'oauthPopupBlocked',
      'oauthAskManager',
    ],
  };

  it.each(shippedLocales)('provides the required dashboard texts in %s', (locale) => {
    const localePath = path.join(process.cwd(), 'locales', `${locale}.json`);
    const translations = JSON.parse(fs.readFileSync(localePath, 'utf8'));

    const missingKeys = Object.entries(requiredKeys).flatMap(([section, keys]) => {
      const texts = section.split('.').reduce((node, name) => node?.[name], translations);
      return keys.filter((key) => !texts?.[key]).map((key) => `${section}.${key}`);
    });

    expect(missingKeys).toEqual([]);
  });
});

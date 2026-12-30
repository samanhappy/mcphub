import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18next from 'i18next';
import ar from '../../locales/ar.json';
import SkillBatchImportDialog, {
  SkillRepositoryPreview,
} from '../../frontend/src/components/SkillBatchImportDialog.js';
import { apiPost } from '../../frontend/src/utils/fetchInterceptor.js';
import type {
  RepositorySkill,
  SkillRepositoryScan,
  SkippedSkillCode,
} from '../../src/types/hostedSkill.js';

jest.mock('../../frontend/src/utils/fetchInterceptor.js', () => ({ apiPost: jest.fn() }));
jest.mock('react-i18next', () => ({ useTranslation: () => mockI18n }));

const mockI18n = i18next.createInstance();
const { batch } = ar.skills;
beforeAll(async () => {
  await mockI18n.init({
    lng: 'ar',
    resources: { ar: { translation: ar } },
    interpolation: { escapeValue: false },
  });
});

const scan: SkillRepositoryScan = {
  repo: 'example/skills',
  ref: 'feat/x',
  path: '',
  commit: 'a'.repeat(40),
  skills: [],
  skipped: [],
};
const skill: RepositorySkill = {
  name: 'review',
  path: '',
  description: 'Review pull requests',
  fileCount: 1,
  size: 42,
  conflict: false,
  tooling: false,
};
const renderPreview = (changes: Partial<SkillRepositoryScan>) =>
  renderToStaticMarkup(createElement(SkillRepositoryPreview, { scan: { ...scan, ...changes } }));

function elements(node: unknown): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children)];
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

test('makes the preview-only scope clear and accepts URLs without a scheme', () => {
  const html = renderToStaticMarkup(createElement(SkillBatchImportDialog, { onClose: jest.fn() }));
  expect(html).toContain(batch.readOnly);
  expect(html).not.toContain('type="url"');
  expect(apiPost).not.toHaveBeenCalled();
});

test('clicks on dialog padding or scrollbars stay open, clicks outside close', () => {
  const onClose = jest.fn();
  jest.spyOn(React, 'useLayoutEffect').mockImplementation(() => undefined);
  jest.spyOn(React, 'useRef').mockReturnValue({ current: null });
  jest.spyOn(React, 'useState').mockImplementation((initial?: unknown) => [initial, jest.fn()]);
  const dialog = SkillBatchImportDialog({ onClose });
  const target = { getBoundingClientRect: () => ({ left: 10, top: 20, right: 300, bottom: 240 }) };
  const click = (clientX: number, clientY: number) =>
    dialog.props.onClick({ target, currentTarget: target, clientX, clientY });
  click(14, 22);
  click(298, 120);
  expect(onClose).not.toHaveBeenCalled();
  click(305, 120);
  click(100, 10);
  expect(onClose).toHaveBeenCalledTimes(2);
});

test.each(['success', 'failure', 'exception'])(
  'submits only the URL and unlocks editing after a scan (%s)',
  async (outcome) => {
    const url = 'github.com/example/skills/tree/feat%2Fx';
    const setPreview = jest.fn();
    const setBusy = jest.fn();
    const setError = jest.fn();
    jest.spyOn(React, 'useLayoutEffect').mockImplementation(() => undefined);
    jest.spyOn(React, 'useRef').mockReturnValue({ current: null });
    jest
      .spyOn(React, 'useState')
      .mockReturnValueOnce([` ${url} `, jest.fn()])
      .mockReturnValueOnce([undefined, setPreview])
      .mockReturnValueOnce([false, setBusy])
      .mockReturnValueOnce([undefined, setError]);
    const success = outcome === 'success';
    if (outcome === 'exception') jest.mocked(apiPost).mockRejectedValueOnce(new Error('Timeout'));
    else
      jest
        .mocked(apiPost)
        .mockResolvedValueOnce(success ? { success, data: scan } : { success, message: 'Bad ref' });
    const dialog = SkillBatchImportDialog({ onClose: jest.fn() });
    const form = elements(dialog).find((node) => node.type === 'form')!;
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault: jest.fn() });
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost).toHaveBeenCalledWith('/skills/import/repository/preview', { url });
    expect(setBusy).toHaveBeenLastCalledWith(false);
    if (success) expect(setPreview).toHaveBeenCalledWith(scan);
    else {
      expect(setPreview).not.toHaveBeenCalled();
      expect(setError).toHaveBeenLastCalledWith(outcome === 'exception' ? 'Timeout' : 'Bad ref');
    }
  },
);

test.each(['GitHub API rate limit exceeded', batch.inaccessible, ''])(
  'shows localized guidance once and keeps distinct diagnostics: %s',
  (diagnostic) => {
    jest
      .spyOn(React, 'useState')
      .mockReturnValueOnce(['github.com/example/skills', jest.fn()])
      .mockReturnValueOnce([undefined, jest.fn()])
      .mockReturnValueOnce([false, jest.fn()])
      .mockReturnValueOnce([diagnostic, jest.fn()]);
    const html = renderToStaticMarkup(
      createElement(SkillBatchImportDialog, { onClose: jest.fn() }),
    );
    expect(html.split(batch.inaccessible)).toHaveLength(2);
    if (diagnostic) expect(html).toContain(diagnostic);
  },
);

test('selects the root by its empty path, leaving tooling optional and conflicts disabled', () => {
  const longPath = `.claude/skills/${'a'.repeat(128)}/check`;
  const html = renderPreview({
    skills: [
      skill,
      { ...skill, name: 'check', path: longPath, tooling: true },
      { ...skill, name: 'taken', path: 'skills/taken', conflict: true },
    ],
  });
  expect(html).toContain(batch.selected.replace('{{count}}', '1'));
  const [root, tooling, conflict] = html.split('<li ').slice(1);
  expect(root).toContain(batch.root);
  expect(root).toContain('checked=""');
  expect(tooling).toContain(longPath);
  expect(tooling).toContain(batch.tooling);
  expect(tooling).not.toMatch(/checked=""|disabled=""/);
  expect(conflict).toContain(batch.conflict);
  expect(conflict).toContain('disabled=""');
  expect(conflict).not.toContain('checked=""');
});

test('shows localized skips even without eligible Skills and distinguishes both duplicate reasons', () => {
  const duplicate = { code: 'duplicate_name', message: 'English diagnostic' } as const;
  const html = renderPreview({
    skipped: [
      { ...duplicate, path: 'one', keptPath: '', identical: true },
      { ...duplicate, path: 'two', keptPath: 'skills/review', identical: false },
      { path: 'broken', code: 'name_mismatch', message: 'English diagnostic' },
    ],
  });
  expect(html).toContain(batch.reasons.duplicate_identical.replace('{{keptPath}}', batch.root));
  expect(html).toContain(batch.reasons.duplicate_name.replace('{{keptPath}}', 'skills/review'));
  expect(html).toContain(batch.reasons.name_mismatch);
  expect(html).not.toContain(batch.empty);
  expect(html).not.toMatch(/English diagnostic|checked=""/);
  expect(html.match(/<input[^>]*type="checkbox"[^>]*disabled=""/g)).toHaveLength(4);
});

test('filters the empty path by its RTL label and shows diagnostics for newer skip codes', () => {
  jest.spyOn(React, 'useState').mockReturnValueOnce([batch.root, jest.fn()]);
  const html = renderPreview({
    skills: [{ ...skill, path: 'skills/review' }],
    skipped: [
      { path: '', code: 'new_reason' as SkippedSkillCode, message: 'Newer server diagnostic' },
    ],
  });
  expect(html).toContain(batch.root);
  expect(html).not.toContain('skills/review');
  expect(html.split('<li ')[1]).not.toContain('dir="ltr"');
  expect(html).toContain('Newer server diagnostic');
});

test('filtered select all keeps the hidden root, includes tooling and omits disabled paths', () => {
  const setSelected = jest.fn();
  jest
    .spyOn(React, 'useState')
    .mockReturnValueOnce([' KIT ', jest.fn()])
    .mockReturnValueOnce([new Set(['']), setSelected]);
  const preview = SkillRepositoryPreview({
    scan: {
      ...scan,
      skills: [
        skill,
        { ...skill, name: 'check', path: 'kit/check', tooling: true },
        { ...skill, name: 'taken', path: 'kit/taken', conflict: true },
      ],
      skipped: [{ path: 'kit/bad', code: 'unsafe_entry', message: 'Unsafe' }],
    },
  });
  const boxes = elements(preview).filter((node) => node.props.type === 'checkbox');
  expect(boxes).toHaveLength(4);
  const toggleAll = boxes[0].props.onChange as (event: unknown) => void;
  toggleAll({ target: { checked: true } });
  expect(setSelected).toHaveBeenCalledWith(new Set(['', 'kit/check']));
});

test('an empty scan still identifies the exact source and commit', () => {
  const html = renderPreview({ path: 'team/docs' });
  for (const value of [scan.repo, scan.ref, 'team/docs', scan.commit, batch.empty]) {
    expect(html).toContain(value);
  }
  expect(html).not.toContain('type="checkbox"');
});

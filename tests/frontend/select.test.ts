import {
  computeSelectMenuPosition,
  findEdgeEnabledIndex,
  findNextEnabledIndex,
  findTypeaheadIndex,
  resolveInitialActiveIndex,
  SelectOption,
} from '../../frontend/src/utils/selectHelpers.js';

describe('selectHelpers', () => {
  const options: SelectOption[] = [
    { value: '', label: 'All servers' },
    { value: 'amap', label: 'Amap' },
    { value: 'fetch', label: 'Fetch', disabled: true },
    { value: 'playwright', label: 'Playwright' },
    { value: 'slack', label: 'Slack' },
  ];

  describe('findNextEnabledIndex', () => {
    it('skips disabled options and wraps around in both directions', () => {
      expect(findNextEnabledIndex(options, 1, 1)).toBe(3);
      expect(findNextEnabledIndex(options, 3, -1)).toBe(1);
      expect(findNextEnabledIndex(options, 4, 1)).toBe(0);
      expect(findNextEnabledIndex(options, 0, -1)).toBe(4);
    });

    it('returns -1 when no options are enabled', () => {
      expect(findNextEnabledIndex([], 0, 1)).toBe(-1);
      expect(
        findNextEnabledIndex(
          [
            { value: 'a', label: 'A', disabled: true },
            { value: 'b', label: 'B', disabled: true },
          ],
          0,
          1,
        ),
      ).toBe(-1);
    });
  });

  describe('findEdgeEnabledIndex', () => {
    it('finds the first and last non-disabled option', () => {
      const list: SelectOption[] = [
        { value: 'a', label: 'A', disabled: true },
        { value: 'b', label: 'B' },
        { value: 'c', label: 'C' },
        { value: 'd', label: 'D', disabled: true },
      ];
      expect(findEdgeEnabledIndex(list, 'first')).toBe(1);
      expect(findEdgeEnabledIndex(list, 'last')).toBe(2);
    });
  });

  describe('findTypeaheadIndex', () => {
    it('matches case-insensitively, skips disabled items, and wraps around', () => {
      expect(findTypeaheadIndex(options, 'pl', 0)).toBe(3);
      expect(findTypeaheadIndex(options, 'f', 0)).toBe(-1);
      expect(findTypeaheadIndex(options, 'a', 0)).toBe(1);
      expect(findTypeaheadIndex(options, 'a', 1)).toBe(0);
      expect(findTypeaheadIndex(options, '   ', 0)).toBe(-1);
    });
  });

  describe('resolveInitialActiveIndex', () => {
    it('selects the matching enabled option including empty-string values', () => {
      expect(resolveInitialActiveIndex(options, '')).toBe(0);
      expect(resolveInitialActiveIndex(options, 'playwright')).toBe(3);
    });

    it('falls back to the first enabled option when current value is disabled or missing', () => {
      expect(resolveInitialActiveIndex(options, 'fetch')).toBe(0);
      expect(resolveInitialActiveIndex(options, 'unknown')).toBe(0);
    });
  });

  describe('computeSelectMenuPosition', () => {
    it('opens downward when there is sufficient space below', () => {
      const pos = computeSelectMenuPosition(
        { top: 100, bottom: 132, left: 40, right: 240, width: 200, height: 32 },
        1440,
        900,
      );
      expect(pos.placement).toBe('bottom');
      expect(pos.top).toBe(136);
      expect(pos.left).toBe(40);
      expect(pos.minWidth).toBe(200);
      expect(pos.maxHeight).toBe(240);
    });

    it('flips above the trigger when space below is tight', () => {
      const pos = computeSelectMenuPosition(
        { top: 820, bottom: 852, left: 40, right: 240, width: 200, height: 32 },
        1440,
        900,
      );
      expect(pos.placement).toBe('top');
      expect(pos.top).toBe(816);
      expect(pos.maxHeight).toBe(240);
    });

    it('clamps horizontal placement and maxWidth within the viewport', () => {
      const pos = computeSelectMenuPosition(
        { top: 100, bottom: 132, left: 320, right: 380, width: 60, height: 32 },
        390,
        844,
      );
      expect(pos.minWidth).toBe(120);
      expect(pos.left).toBe(390 - 8 - 120);
      expect(pos.left + pos.maxWidth).toBeLessThanOrEqual(390 - 8);

      const widePos = computeSelectMenuPosition(
        { top: 100, bottom: 132, left: 320, right: 380, width: 60, height: 32 },
        390,
        844,
        280,
      );
      expect(widePos.left).toBe(390 - 8 - 280);
      expect(widePos.left + widePos.maxWidth).toBeLessThanOrEqual(390 - 8);
    });
  });
});

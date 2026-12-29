export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectMenuPosition {
  top: number;
  left: number;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
  placement: 'bottom' | 'top';
}

export interface TriggerRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

const VIEWPORT_MARGIN = 8;
const MENU_OFFSET = 4;
const PREFERRED_MAX_HEIGHT = 240;
const MIN_MENU_WIDTH = 120;
const MAX_MENU_WIDTH = 360;

/**
 * Find the next enabled option index moving in `direction` (+1 or -1),
 * wrapping around the list. Returns -1 when no option is enabled.
 */
export function findNextEnabledIndex(
  options: readonly SelectOption[],
  startIndex: number,
  direction: 1 | -1,
): number {
  const count = options.length;
  if (count === 0) return -1;

  for (let step = 1; step <= count; step += 1) {
    const idx = (((startIndex + step * direction) % count) + count) % count;
    if (!options[idx].disabled) {
      return idx;
    }
  }
  return -1;
}

/** Find the first or last enabled option index, or -1 if all are disabled. */
export function findEdgeEnabledIndex(
  options: readonly SelectOption[],
  edge: 'first' | 'last',
): number {
  if (edge === 'first') {
    return options.findIndex((opt) => !opt.disabled);
  }
  for (let i = options.length - 1; i >= 0; i -= 1) {
    if (!options[i].disabled) return i;
  }
  return -1;
}

/**
 * Find the first enabled option whose label starts with `query` (case-insensitive),
 * searching forward from `fromIndex + 1` and wrapping around.
 */
export function findTypeaheadIndex(
  options: readonly SelectOption[],
  query: string,
  fromIndex: number,
): number {
  const normalized = query.trim().toLowerCase();
  if (!normalized || options.length === 0) return -1;

  const count = options.length;
  for (let step = 1; step <= count; step += 1) {
    const idx = (((fromIndex + step) % count) + count) % count;
    const option = options[idx];
    if (!option.disabled && option.label.toLowerCase().startsWith(normalized)) {
      return idx;
    }
  }
  return -1;
}

/**
 * Resolve the initial highlighted index when opening the menu:
 * the currently selected enabled option, or the first enabled option.
 */
export function resolveInitialActiveIndex(
  options: readonly SelectOption[],
  value: string,
): number {
  const selectedIndex = options.findIndex((opt) => opt.value === value && !opt.disabled);
  if (selectedIndex >= 0) return selectedIndex;
  return findEdgeEnabledIndex(options, 'first');
}

/**
 * Compute fixed viewport coordinates for the dropdown menu, flipping above the
 * trigger when space below is tight and clamping horizontally within the viewport.
 */
export function computeSelectMenuPosition(
  trigger: TriggerRect,
  viewportWidth: number,
  viewportHeight: number,
  measuredMenuWidth?: number,
): SelectMenuPosition {
  const spaceBelow = Math.max(0, viewportHeight - trigger.bottom - VIEWPORT_MARGIN - MENU_OFFSET);
  const spaceAbove = Math.max(0, trigger.top - VIEWPORT_MARGIN - MENU_OFFSET);

  const openAbove = spaceBelow < Math.min(PREFERRED_MAX_HEIGHT, 180) && spaceAbove > spaceBelow;
  const availableHeight = openAbove ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(96, Math.min(PREFERRED_MAX_HEIGHT, availableHeight));

  const maxViewportWidth = Math.max(MIN_MENU_WIDTH, viewportWidth - VIEWPORT_MARGIN * 2);
  const minWidth = Math.min(Math.max(trigger.width, MIN_MENU_WIDTH), maxViewportWidth);
  const upperWidth = Math.min(Math.max(trigger.width, MAX_MENU_WIDTH), maxViewportWidth);
  const effectiveWidth =
    measuredMenuWidth !== undefined
      ? Math.min(Math.max(measuredMenuWidth, minWidth), upperWidth)
      : minWidth;

  const clampedLeft = Math.max(
    VIEWPORT_MARGIN,
    Math.min(trigger.left, viewportWidth - VIEWPORT_MARGIN - effectiveWidth),
  );
  const maxWidth = Math.min(
    upperWidth,
    Math.max(minWidth, viewportWidth - VIEWPORT_MARGIN - clampedLeft),
  );

  const top = openAbove
    ? Math.max(VIEWPORT_MARGIN, trigger.top - MENU_OFFSET)
    : trigger.bottom + MENU_OFFSET;

  return {
    top,
    left: clampedLeft,
    minWidth,
    maxWidth,
    maxHeight,
    placement: openAbove ? 'top' : 'bottom',
  };
}

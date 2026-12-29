import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { cn } from '../../utils/cn';
import {
  computeSelectMenuPosition,
  findEdgeEnabledIndex,
  findNextEnabledIndex,
  findTypeaheadIndex,
  resolveInitialActiveIndex,
  SelectMenuPosition,
  SelectOption,
} from '../../utils/selectHelpers';

export type { SelectOption };

export type SelectSize = 'sm' | 'md';

export interface SelectProps {
  value: string;
  onChange: (value: string) => void;
  options: readonly SelectOption[];
  id?: string;
  name?: string;
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  size?: SelectSize;
  /** Render muted text when value is empty (useful for "All ..." toolbar filters). */
  mutedWhenEmpty?: boolean;
  className?: string;
  style?: React.CSSProperties;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  title?: string;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
}

const TYPEAHEAD_RESET_MS = 500;

export const Select: React.FC<SelectProps> = ({
  value,
  onChange,
  options,
  id,
  name,
  placeholder,
  disabled = false,
  required = false,
  size = 'md',
  mutedWhenEmpty = false,
  className,
  style,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  title,
  onClick,
}) => {
  const generatedId = useId();
  const listboxId = `${generatedId}-listbox`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const typeaheadRef = useRef<{ buffer: string; timer: ReturnType<typeof setTimeout> | null }>({
    buffer: '',
    timer: null,
  });

  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState<SelectMenuPosition | null>(null);

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value),
    [options, value],
  );

  const displayLabel = selectedOption ? selectedOption.label : placeholder ?? value;
  const isMuted = (!selectedOption && Boolean(placeholder)) || (mutedWhenEmpty && value === '');

  const closeMenu = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    setActiveIndex(-1);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const updatePosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    // Close if the trigger scrolled completely out of the viewport.
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      setIsOpen(false);
      return;
    }
    const menuEl = menuRef.current;
    const measuredWidth = menuEl ? Math.max(menuEl.offsetWidth, menuEl.scrollWidth) : undefined;
    const next = computeSelectMenuPosition(
      {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      },
      window.innerWidth,
      window.innerHeight,
      measuredWidth,
    );
    setPosition((prev) =>
      prev &&
      prev.top === next.top &&
      prev.left === next.left &&
      prev.minWidth === next.minWidth &&
      prev.maxWidth === next.maxWidth &&
      prev.maxHeight === next.maxHeight &&
      prev.placement === next.placement
        ? prev
        : next,
    );
  }, []);

  const openMenu = useCallback(
    (initialIndex?: number) => {
      if (disabled) return;
      const nextIndex =
        initialIndex !== undefined ? initialIndex : resolveInitialActiveIndex(options, value);
      setActiveIndex(nextIndex);
      updatePosition();
      setIsOpen(true);
    },
    [disabled, options, updatePosition, value],
  );

  const selectIndex = useCallback(
    (index: number) => {
      const option = options[index];
      if (!option || option.disabled) return;
      if (option.value !== value) {
        onChange(option.value);
      }
      closeMenu(true);
    },
    [closeMenu, onChange, options, value],
  );

  // Close when disabled becomes true.
  useEffect(() => {
    if (disabled && isOpen) {
      setIsOpen(false);
    }
  }, [disabled, isOpen]);

  // Clean up any pending typeahead timer on unmount.
  useEffect(() => {
    const typeahead = typeaheadRef.current;
    return () => {
      if (typeahead.timer) {
        clearTimeout(typeahead.timer);
      }
    };
  }, []);

  // Recompute position on open, resize, or ancestor scroll.
  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();

    const handleScroll = (event: Event) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) {
        return;
      }
      updatePosition();
    };

    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [isOpen, updatePosition]);

  // Close on outside click or Escape (captured before window-level modal/dialog handlers).
  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      closeMenu(false);
    };

    const handleEscapeCapture = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeMenu(true);
    };

    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleEscapeCapture, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleEscapeCapture, true);
    };
  }, [closeMenu, isOpen]);

  // Scroll the active option into view when navigating by keyboard.
  useEffect(() => {
    if (!isOpen || activeIndex < 0) return;
    optionRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, isOpen]);

  const handleTypeahead = useCallback(
    (char: string) => {
      const typeahead = typeaheadRef.current;
      if (typeahead.timer) {
        clearTimeout(typeahead.timer);
      }
      typeahead.buffer += char;
      typeahead.timer = setTimeout(() => {
        typeahead.buffer = '';
        typeahead.timer = null;
      }, TYPEAHEAD_RESET_MS);

      const startFrom = isOpen ? activeIndex : options.findIndex((opt) => opt.value === value);
      const matchIndex = findTypeaheadIndex(options, typeahead.buffer, startFrom);
      if (matchIndex >= 0) {
        if (isOpen) {
          setActiveIndex(matchIndex);
        } else {
          const matched = options[matchIndex];
          if (matched && matched.value !== value) {
            onChange(matched.value);
          }
        }
      }
    },
    [activeIndex, isOpen, onChange, options, value],
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;

    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        if (!isOpen) {
          openMenu();
        } else {
          const next = findNextEnabledIndex(options, activeIndex, 1);
          if (next >= 0) setActiveIndex(next);
        }
        return;
      }
      case 'ArrowUp': {
        event.preventDefault();
        if (!isOpen) {
          openMenu();
        } else {
          const prev = findNextEnabledIndex(options, activeIndex < 0 ? 0 : activeIndex, -1);
          if (prev >= 0) setActiveIndex(prev);
        }
        return;
      }
      case 'Home': {
        if (!isOpen) return;
        event.preventDefault();
        const first = findEdgeEnabledIndex(options, 'first');
        if (first >= 0) setActiveIndex(first);
        return;
      }
      case 'End': {
        if (!isOpen) return;
        event.preventDefault();
        const last = findEdgeEnabledIndex(options, 'last');
        if (last >= 0) setActiveIndex(last);
        return;
      }
      case 'Enter':
      case ' ': {
        event.preventDefault();
        if (!isOpen) {
          openMenu();
        } else if (activeIndex >= 0) {
          selectIndex(activeIndex);
        } else {
          closeMenu(true);
        }
        return;
      }
      case 'Escape': {
        if (!isOpen) return;
        event.preventDefault();
        event.stopPropagation();
        event.nativeEvent.stopImmediatePropagation();
        closeMenu(true);
        return;
      }
      case 'Tab': {
        if (isOpen) {
          closeMenu(false);
        }
        return;
      }
      default: {
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          handleTypeahead(event.key);
        }
      }
    }
  };

  const handleTriggerClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (event.defaultPrevented || disabled) return;
    if (isOpen) {
      closeMenu(false);
    } else {
      openMenu();
    }
  };

  const activeOptionId =
    isOpen && activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined;
  const portalContainer =
    typeof document !== 'undefined'
      ? triggerRef.current?.closest('dialog') ?? document.body
      : null;

  return (
    <span className={cn('hub-select-root', className)} style={style}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        aria-controls={isOpen ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-required={required || undefined}
        title={title}
        disabled={disabled}
        data-size={size}
        data-open={isOpen ? 'true' : undefined}
        onClick={handleTriggerClick}
        onKeyDown={handleKeyDown}
        className="hub-select-trigger"
      >
        <span className={cn('hub-select-value', isMuted && 'is-muted')}>{displayLabel}</span>
        <ChevronDown
          aria-hidden="true"
          className={cn('hub-select-chevron', isOpen && 'is-open')}
        />
      </button>

      {required && !disabled ? (
        <input
          type="text"
          name={name}
          value={value}
          required
          tabIndex={-1}
          aria-hidden="true"
          onFocus={() => triggerRef.current?.focus()}
          onChange={() => {}}
          className="hub-select-native-proxy"
        />
      ) : name ? (
        <input type="hidden" name={name} value={value} />
      ) : null}

      {isOpen &&
        position &&
        portalContainer &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            className="hub-select-menu"
            style={{
              position: 'fixed',
              top: position.top,
              left: position.left,
              minWidth: position.minWidth,
              maxWidth: position.maxWidth,
              maxHeight: position.maxHeight,
              transform: position.placement === 'top' ? 'translateY(-100%)' : undefined,
            }}
          >
            {options.map((option, index) => {
              const isSelected = option.value === value;
              const isActive = index === activeIndex;
              return (
                <button
                  key={`${option.value}-${index}`}
                  ref={(el) => {
                    optionRefs.current[index] = el;
                  }}
                  id={`${listboxId}-opt-${index}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={option.disabled}
                  data-selected={isSelected ? 'true' : undefined}
                  data-active={isActive ? 'true' : undefined}
                  className="hub-select-option"
                  onMouseEnter={() => {
                    if (!option.disabled) setActiveIndex(index);
                  }}
                  onMouseDown={(event) => {
                    event.preventDefault();
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    selectIndex(index);
                  }}
                >
                  <span className="hub-select-option-label">{option.label}</span>
                  {isSelected && <Check aria-hidden="true" className="hub-select-check" />}
                </button>
              );
            })}
          </div>,
          portalContainer,
        )}
    </span>
  );
};

export default Select;

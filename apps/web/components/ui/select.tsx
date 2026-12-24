'use client';

import {
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactElement,
  type ReactNode,
  type SelectHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';

export interface SelectOptionItem {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  options?: SelectOptionItem[];
}

interface MenuCoords {
  top: number;
  left: number;
  minWidth: number;
}

function extractOptions(children: ReactNode): SelectOptionItem[] {
  const out: SelectOptionItem[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    const el = child as ReactElement<{ value?: string | number; disabled?: boolean; children?: ReactNode }>;
    if (el.type === 'option') {
      const labelText = Children.toArray(el.props.children)
        .map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : ''))
        .join('')
        .trim();
      const val = el.props.value !== undefined ? String(el.props.value) : labelText;
      out.push({ value: val, label: labelText || val, disabled: Boolean(el.props.disabled) });
    }
  });
  return out;
}

export function Select({
  children,
  options: optionsProp,
  className,
  value,
  defaultValue,
  onChange,
  disabled,
  required,
  multiple,
  name,
  id,
  'aria-label': ariaLabel,
  ...rest
}: SelectProps) {
  const items = useMemo(() => optionsProp ?? extractOptions(children), [optionsProp, children]);
  const isControlled = value !== undefined;
  const initial = isControlled
    ? String(value ?? '')
    : defaultValue !== undefined
      ? String(defaultValue)
      : (items[0]?.value ?? '');

  const [internalValue, setInternalValue] = useState<string>(initial);
  const currentValue = isControlled ? String(value ?? '') : internalValue;

  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const listboxId = useId();

  useEffect(() => {
    if (!isControlled && defaultValue !== undefined) {
      setInternalValue(String(defaultValue));
    }
  }, [defaultValue, isControlled]);

  const updatePosition = useCallback(() => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const estimatedHeight = Math.min(260, items.length * 36 + 16);
    const placeAbove = spaceBelow < estimatedHeight && rect.top > estimatedHeight;
    setCoords({
      top: placeAbove ? Math.max(8, rect.top - estimatedHeight - 6) : rect.bottom + 6,
      left: Math.min(rect.left, Math.max(8, window.innerWidth - Math.max(rect.width, 180) - 8)),
      minWidth: rect.width,
    });
  }, [items.length]);

  useEffect(() => {
    if (!open) return;
    updatePosition();

    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onReposition = () => updatePosition();

    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onReposition, true);
    window.addEventListener('resize', onReposition);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onReposition, true);
      window.removeEventListener('resize', onReposition);
    };
  }, [open, updatePosition]);

  // Multi-select keeps native multi-select box with token styling
  if (multiple) {
    return (
      <select
        ref={selectRef}
        id={id}
        name={name}
        multiple
        disabled={disabled}
        required={required}
        value={value}
        defaultValue={defaultValue}
        onChange={onChange}
        aria-label={ariaLabel}
        className={['nx-select-multi', className].filter(Boolean).join(' ')}
        {...rest}
      >
        {children}
      </select>
    );
  }

  const selectedItem = items.find((o) => o.value === currentValue) ?? items[0];

  const handleSelect = (nextValue: string) => {
    if (!isControlled) setInternalValue(nextValue);
    setOpen(false);

    if (selectRef.current) {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      if (nativeSetter) {
        nativeSetter.call(selectRef.current, nextValue);
      } else {
        selectRef.current.value = nextValue;
      }
      if (onChange) {
        const synthetic = {
          target: selectRef.current,
          currentTarget: selectRef.current,
        } as unknown as ChangeEvent<HTMLSelectElement>;
        onChange(synthetic);
      }
    }
  };

  const menuNode = open && !disabled && coords && typeof document !== 'undefined'
    ? createPortal(
      <>
        <div className="nx-select-backdrop" aria-hidden="true" onClick={() => setOpen(false)} />
        <ul
          ref={menuRef}
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          className="nx-select-menu"
          style={{ top: coords.top, left: coords.left, minWidth: coords.minWidth }}
        >
          {items.map((item) => {
            const active = item.value === currentValue;
            return (
              <li
                key={item.value}
                role="option"
                aria-selected={active}
                aria-disabled={item.disabled || undefined}
                className={['nx-select-option', active ? 'is-selected' : '', item.disabled ? 'is-disabled' : ''].filter(Boolean).join(' ')}
                onClick={() => !item.disabled && handleSelect(item.value)}
              >
                <span className="nx-select-option-label">{item.label}</span>
                {active && (
                  <svg className="nx-select-check" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </li>
            );
          })}
        </ul>
      </>,
      document.body,
    )
    : null;

  return (
    <div ref={rootRef} className={['nx-select', open ? 'is-open' : '', disabled ? 'is-disabled' : '', className].filter(Boolean).join(' ')}>
      {/* Hidden native select preserves FormData submission, required validation, and DOM/SSR compatibility */}
      <select
        ref={selectRef}
        id={id}
        name={name}
        disabled={disabled}
        required={required}
        value={isControlled ? currentValue : undefined}
        defaultValue={!isControlled ? currentValue : undefined}
        onChange={onChange}
        tabIndex={-1}
        aria-hidden="true"
        className="nx-sr-only"
        {...rest}
      >
        {children ?? items.map((o) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
      </select>

      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-label={ariaLabel}
        className="nx-select-trigger"
        onClick={() => !disabled && setOpen((prev) => !prev)}
      >
        <span className="nx-select-value">{selectedItem?.label ?? ''}</span>
        <svg className="nx-select-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M4 6L8 10L12 6" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {menuNode}
    </div>
  );
}

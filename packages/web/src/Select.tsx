/**
 * Custom select – the web UI uses no native <select>/<datalist>. A button opens a listbox in a portal (so tables with
 * overflow and modals do not clip it); long lists (≥ 7) get a search box; `creatable` also offers the typed text as a
 * new value (environment names); options with a `group` get a heading above each group (keep a group's options together). Keyboard: ↑/↓/Home/End, Enter, Esc, typing (search or jump to the first letter).
 */
import { Fragment, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { initialLang, translate } from './i18n.js';
import { searchFocusOnOpen } from './model.js';

export type Option = string | { value: string; label?: string | undefined; hint?: string | undefined; group?: string | undefined };
type Item = { value: string; label: string; hint?: string | undefined; group?: string | undefined; create?: boolean };
type Pos = { left: number; width: number; maxH: number; top?: number; bottom?: number };

const SEARCH_FROM = 7;
const norm = (o: Option): Item => (typeof o === 'string' ? { value: o, label: o } : { ...o, label: o.label ?? o.value });

export function Select({
  value,
  onChange,
  options,
  label,
  className = '',
  mono = false,
  search,
  creatable = false,
  placeholder = '',
}: {
  value: string;
  onChange: (value: string) => void;
  options: Option[];
  /** accessible name (the visible label may wrap the select) */
  label?: string;
  /** classes of the trigger (size, border) */
  className?: string;
  mono?: boolean;
  /** search box; default on from SEARCH_FROM options */
  search?: boolean;
  creatable?: boolean;
  placeholder?: string;
}) {
  const opts = useMemo(() => options.map(norm), [options]);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<Pos | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const id = useId();
  const lang = initialLang();

  const searchable = creatable || (search ?? opts.length >= SEARCH_FROM);
  const itemsFor = (raw: string): Item[] => {
    const query = raw.trim();
    const shown = query ? opts.filter((o) => `${o.value} ${o.label} ${o.hint ?? ''}`.toLowerCase().includes(query.toLowerCase())) : opts;
    return creatable && query && !opts.some((o) => o.value === query) ? [...shown, { value: query, label: translate(lang, 'selectCreate', { q: query }), create: true }] : shown;
  };
  const items = itemsFor(q);
  const current = opts.find((o) => o.value === value);
  const text = current?.label ?? value;

  const place = () => {
    const r = trigger.current?.getBoundingClientRect();
    if (!r) return;
    const below = innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const up = below < 240 && above > below;
    const width = Math.max(r.width, 180);
    // a trigger in the right half (or near the edge) opens the list aligned to its right edge
    const left = r.left > innerWidth / 2 || r.left + width > innerWidth - 8 ? Math.max(8, r.right - width) : r.left;
    setPos({ left, width, maxH: Math.min(340, up ? above : below), ...(up ? { bottom: innerHeight - r.top + 4 } : { top: r.bottom + 4 }) });
  };
  const show = () => {
    setQ('');
    setActive(Math.max(0, opts.findIndex((o) => o.value === value)));
    place();
    setOpen(true);
  };
  const close = (focus = true) => {
    setOpen(false);
    if (focus) trigger.current?.focus();
  };
  const pick = (v: string) => {
    if (v !== value) onChange(v);
    close();
  };

  useEffect(() => {
    if (!open) return;
    // touch screens (UX-17): focusing the search would pop up the on-screen keyboard even for 2–3 items – it opens on tap
    (searchFocusOnOpen(searchable, matchMedia('(pointer: coarse)').matches) ? searchBox.current : list.current)?.focus();
    const outside = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!pop.current?.contains(t) && !trigger.current?.contains(t)) close(false);
    };
    document.addEventListener('pointerdown', outside);
    addEventListener('scroll', place, true);
    addEventListener('resize', place);
    return () => {
      document.removeEventListener('pointerdown', outside);
      removeEventListener('scroll', place, true);
      removeEventListener('resize', place);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on open/close
  }, [open]);
  useEffect(() => {
    if (open) document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: 'nearest' }); // by id: group headings are list children too
  }, [open, active]);

  const onKey = (e: KeyboardEvent) => {
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopPropagation(); // a dialog's window Escape listener must not close the dialog too
    };
    const last = items.length - 1;
    const inSearch = e.target === searchBox.current; // the list itself has focus on touch screens (or after a tap)
    if (e.key === 'Escape') (stop(), close());
    else if (e.key === 'Tab') (e.preventDefault(), close());
    else if (e.key === 'ArrowDown') (stop(), setActive((a) => Math.min(last, a + 1)));
    else if (e.key === 'ArrowUp') (stop(), setActive((a) => Math.max(0, a - 1)));
    else if (e.key === 'Enter' || (e.key === ' ' && !inSearch)) {
      stop();
      if (items[active]) pick(items[active].value);
    } else if (!inSearch && (e.key === 'Home' || e.key === 'End')) (stop(), setActive(e.key === 'Home' ? 0 : last));
    else if (searchable && !inSearch && e.key.length === 1) searchBox.current?.focus(); // the key itself lands in the search box
    else if (!searchable && e.key.length === 1) {
      const k = e.key.toLowerCase();
      const next = [...items.slice(active + 1), ...items.slice(0, active + 1)].find((o) => o.label.toLowerCase().startsWith(k));
      if (next) setActive(items.indexOf(next));
    }
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${id}-list` : undefined}
        aria-label={label ? `${label}: ${text || placeholder}` : undefined}
        className={`inline-flex items-center justify-between gap-2 text-left cursor-pointer ${className}`}
        onClick={() => (open ? close() : show())}
        onKeyDown={(e) => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) (e.preventDefault(), show());
        }}
      >
        {/* the empty value ("no environment") is a description, not a name – never monospace */}
        <span title={text || placeholder} className={`truncate ${mono && value !== '' ? 'font-mono' : ''} ${text ? '' : 'text-ink-2 font-normal'}`}>{text || placeholder}</span>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#5B6474" strokeWidth="2" aria-hidden="true" className={`shrink-0 transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}>
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={pop}
            onKeyDown={onKey}
            className="fixed z-70 flex flex-col bg-white border border-line rounded-xl shadow-[0_12px_32px_rgba(11,18,32,0.14)] overflow-hidden animate-[eg-fade_120ms_ease-out] motion-reduce:animate-none"
            style={{ left: pos.left, top: pos.top, bottom: pos.bottom, minWidth: pos.width, maxWidth: innerWidth - pos.left - 8, maxHeight: pos.maxH }}
          >
            {searchable && (
              <div className="p-2 border-b border-line-2">
                <input
                  ref={searchBox}
                  role="combobox"
                  aria-expanded="true"
                  aria-controls={`${id}-list`}
                  aria-autocomplete="list"
                  aria-activedescendant={items[active] ? `${id}-${active}` : undefined}
                  aria-label={label}
                  autoComplete="off"
                  spellCheck={false}
                  value={q}
                  onChange={(e) => {
                    const next = itemsFor(e.target.value);
                    setQ(e.target.value);
                    // exact match, else the typed value itself (Enter must not quietly take `staging-eu` for `staging`)
                    const exact = next.findIndex((o) => o.value === e.target.value.trim());
                    setActive(exact >= 0 ? exact : next.at(-1)?.create ? next.length - 1 : 0);
                  }}
                  placeholder={translate(lang, creatable ? 'selectSearchOrNew' : 'selectSearch')}
                  className={`w-full box-border min-h-9 px-3 rounded-lg border border-[#D0D5DD] bg-white text-sm text-ink focus:outline-2 focus:outline-accent placeholder:font-sans ${mono ? 'font-mono' : ''}`}
                />
              </div>
            )}
            <ul
              ref={list}
              id={`${id}-list`}
              role="listbox"
              tabIndex={-1}
              aria-label={label}
              aria-activedescendant={items[active] ? `${id}-${active}` : undefined}
              className="m-0 p-1 list-none overflow-y-auto outline-none"
            >
              {items.map((o, i) => (
                <Fragment key={`${o.create ? '+' : ''}${o.value}`}>
                {o.group && o.group !== items[i - 1]?.group && (
                  <li role="presentation" className="px-2.5 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-2">{o.group}</li>
                )}
                <li
                  id={`${id}-${i}`}
                  role="option"
                  aria-selected={!o.create && o.value === value}
                  onPointerMove={() => i !== active && setActive(i)}
                  onClick={() => pick(o.value)}
                  className={`flex items-center gap-2 px-2.5 py-2 rounded-lg cursor-pointer text-sm ${i === active ? 'bg-renamed-bg' : ''} ${o.create ? 'text-accent font-semibold' : 'text-ink'}`}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#4F46E5" strokeWidth="3" aria-hidden="true" className={`shrink-0 ${!o.create && o.value === value ? '' : 'invisible'}`}>
                    <path d="M5 12l5 5 9-10" />
                  </svg>
                  <span className={`flex-1 truncate ${mono && !o.create && o.value !== '' ? 'font-mono' : ''}`}>{o.label}</span>
                  {o.hint && <span className="text-xs text-ink-2 whitespace-nowrap">{o.hint}</span>}
                </li>
                </Fragment>
              ))}
              {!items.length && <li className="px-3 py-2 text-sm text-ink-2">{translate(lang, 'selectNoMatch')}</li>}
            </ul>
          </div>,
          document.body,
        )}
    </>
  );
}

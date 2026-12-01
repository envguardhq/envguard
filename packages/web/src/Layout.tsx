import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { Key, Lang } from './i18n.js';

export type Page = 'diff' | 'schema' | 'inspector';
export interface NavItem {
  id: string;
  href: string;
  label: string;
  icon: ReactNode;
  /** Team mode: the client picker (`top`) filters this page; such pages sit with it in a framed group. */
  byClient?: boolean;
}

/** The menu split: the client picker's framed group plus the org-level pages (empty for a Viewer); null = one plain list. */
export function navGroups(nav: NavItem[], picker: boolean): { client: NavItem[]; org: NavItem[] } | null {
  const client = nav.filter((n) => n.byClient);
  return picker && client.length ? { client, org: nav.filter((n) => !n.byClient) } : null;
}

function Logo() {
  return (
    <svg width="30" height="30" viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
      <path d="M12 2.5l8 3v6c0 5-3.4 8.6-8 10-4.6-1.4-8-5-8-10v-6l8-3z" fill="#6366F1" />
      <circle cx="12" cy="10.5" r="2.2" fill="#fff" />
      <path d="M12 12.5v3.5" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

const EDITION = { community: 'Community', enterprise: 'Enterprise' } as const;

const i = (d: ReactNode) => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    {d}
  </svg>
);
export const ICONS: Record<string, ReactNode> = {
  overview: i(<><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>),
  vault: i(<><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="12" cy="12" r="3" /><path d="M12 9v-1M12 16v-1" /></>),
  audit: i(<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>),
  tokens: i(<><circle cx="7" cy="15" r="3.5" /><path d="M9.5 12.5 20 2M16 6l3 3M14 8l2 2" /></>),
  users: i(<><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20c.8-3.5 3.5-5.5 6.5-5.5s5.7 2 6.5 5.5M16 4.5a3.5 3.5 0 0 1 0 7M18.5 14.5c1.6.8 2.6 2.7 3 5.5" /></>),
  system: i(<><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></>),
  send: i(<><path d="M22 2 11 13M22 2l-7 20-4-9-9-4 20-7z" /></>),
  approvals: i(<><circle cx="8" cy="12" r="5" /><circle cx="16" cy="12" r="5" /><path d="m6 12 1.5 1.5L10 11M14 12l1.5 1.5L18 11" /></>),
  diff: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="9" r="2.5" /><path d="M6 8.5v7M18 11.5c0 3-3 3.5-6 4.5" />
    </svg>
  ),
  schema: i(<><path d="M6 3h9l4 4v14H6z" /><path d="M14 3v5h5M9 12h6M9 16h6" /></>),
  inspector: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16" />
    </svg>
  ),
};

export function Layout(props: {
  t: (k: Key) => string;
  lang: Lang;
  setLang: (l: Lang) => void;
  page: Page;
  go: (p: Page) => void;
  project: string | null;
  children: ReactNode;
  /** Team mode: its own menu, header block and footer (user). Local mode uses the defaults. */
  nav?: NavItem[];
  active?: string;
  onNavigate?: (href: string) => void;
  top?: ReactNode;
  footer?: ReactNode;
  /** Team mode: shown as a small badge next to the wordmark. */
  edition?: 'community' | 'enterprise' | null;
}) {
  const { t, lang, setLang, page, go } = props;
  const nav: NavItem[] = props.nav ?? [
    { id: 'schema', href: '/schema', label: t('navSchema'), icon: ICONS.schema },
    { id: 'diff', href: '/', label: t('navReleaseDiff'), icon: ICONS.diff },
    { id: 'inspector', href: '/inspector', label: t('navInspector'), icon: ICONS.inspector },
  ];
  const active = props.active ?? page;
  // below 840 px the menu collapses into a top bar with a toggle (UX-13); from 840 px it is always shown
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const orgId = useId();
  const grouped = navGroups(nav, !!props.top);
  const link = (item: NavItem) => (
    <a
      key={item.id}
      href={item.href}
      aria-current={active === item.id ? 'page' : undefined}
      onClick={(e) => {
        e.preventDefault();
        if (props.onNavigate) props.onNavigate(item.href);
        else go(item.id as Page);
      }}
      className={`flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium no-underline hover:bg-navy-hover hover:text-white ${active === item.id ? 'bg-navy-active text-white' : 'text-side'}`}
    >
      {item.icon}
      {item.label}
    </a>
  );
  const menu = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const close = () => {
    if (menu.current?.contains(document.activeElement)) toggle.current?.focus(); // the link disappears; on desktop the toggle is hidden and focus stays
    setOpen(false);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- any navigation (menu, account link in the footer, back button)
  useEffect(close, [active]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      toggle.current?.focus();
      setOpen(false);
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [open]);
  return (
    <div className="flex flex-wrap max-[839px]:content-start min-h-screen bg-page">
      {/* side by side (≥ 840 px) the menu stays in view; on narrow screens it is a top bar and the menu opens below it */}
      <aside className="flex-[1_1_248px] max-[839px]:basis-full max-w-full bg-navy text-side px-4 py-6 max-[839px]:py-3 box-border flex flex-col gap-6 min-[840px]:sticky min-[840px]:top-0 min-[840px]:h-screen min-[840px]:overflow-y-auto">
        <div className="flex items-center gap-2.5 px-2">
          <Logo />
          {/* the edition sits under the wordmark: side by side it overflowed the 248 px menu and squeezed the 44 px menu button */}
          <span className="flex flex-col items-start gap-1 min-w-0">
            <span className="font-display text-xl leading-none font-bold text-white tracking-[-0.01em]">EnvGuard</span>
            {props.edition && (
              <span
                title={`${t('edition')}: ${EDITION[props.edition]}`}
                className="rounded-full border border-navy-line bg-navy-2 px-1.5 py-px text-[9px] leading-[14px] font-semibold uppercase tracking-[0.06em] text-side-dim"
              >
                <span className="sr-only">{t('edition')}: </span>
                {EDITION[props.edition]}
              </span>
            )}
          </span>
          <button
            ref={toggle}
            type="button"
            aria-expanded={open}
            aria-controls={menuId}
            aria-label={t('navMenu')}
            onClick={() => setOpen((o) => !o)}
            className="min-[840px]:hidden ml-auto shrink-0 inline-flex items-center justify-center w-11 h-11 rounded-lg border border-navy-line bg-navy-2 text-white cursor-pointer hover:bg-navy-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              {open ? <path d="M6 6l12 12M18 6 6 18" /> : <path d="M4 7h16M4 12h16M4 17h16" />}
            </svg>
          </button>
        </div>
        <div
          ref={menu}
          id={menuId}
          className={`${open ? 'flex' : 'hidden'} min-[840px]:flex flex-1 flex-col gap-6 max-[839px]:pb-3`}
          onClick={(e) => {
            if ((e.target as Element).closest('a')) close(); // also the current page and the footer links
          }}
        >
          {/* the framed group (picker + the pages it filters) only when the picker is shown; otherwise one list as before */}
          {grouped ? (
            <nav className="flex flex-col gap-[18px]" aria-label={t('navLabel')}>
              <div role="group" aria-label={t('customer')} className="flex flex-col gap-1 pt-2.5 px-2 pb-2 border border-[#243049] rounded-xl bg-[#0F1729]">
                {props.top}
                {grouped.client.map(link)}
              </div>
              {grouped.org.length > 0 && (
                <div role="group" aria-labelledby={orgId} className="flex flex-col gap-1 px-2">
                  <span id={orgId} className="px-2 pb-1 text-[11px] text-side-dim uppercase tracking-[0.06em]">{t('navOrgGroup')}</span>
                  {grouped.org.map(link)}
                </div>
              )}
            </nav>
          ) : (
            <>
              {props.top ?? (
                <div className="flex flex-col items-start gap-0.5 bg-navy-2 border border-navy-line rounded-[10px] px-3 py-2.5 text-white text-sm min-h-11 justify-center">
                  <span className="text-[11px] text-side-dim uppercase tracking-[0.06em]">{t('project')}</span>
                  <span className="font-mono font-semibold">{props.project ?? '—'}</span>
                </div>
              )}
              <nav className="flex flex-col gap-1" aria-label={t('navLabel')}>
                {nav.map(link)}
              </nav>
            </>
          )}
          <div className="mt-auto flex flex-col gap-3">
            <div role="group" aria-label={t('langLabel')} className="flex items-center justify-between gap-2 px-2">
              <span className="text-xs text-side-dim">{t('langLabel')}</span>
              <div className="flex gap-0.5 bg-navy-2 border border-navy-line rounded-lg p-0.75">
                {(['sk', 'en'] as const).map((l) => (
                  <button
                    key={l}
                    type="button"
                    aria-pressed={lang === l}
                    onClick={() => setLang(l)}
                    className={`border-0 rounded-md min-w-11 min-h-8 text-xs font-bold tracking-[0.04em] cursor-pointer ${lang === l ? 'bg-accent-2 text-white' : 'bg-transparent text-side'}`}
                  >
                    {l.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
            {props.footer ?? (
              <div className="flex items-center gap-2.5 px-2 py-3 border-t border-navy-active">
                <span className="w-2 h-2 rounded-full bg-[#12B76A] mx-3" aria-hidden="true" />
                <span className="flex flex-col">
                  <span className="text-white text-sm font-medium">{t('localMode')}</span>
                  <span className="text-xs text-side-dim">{t('localModeHint')}</span>
                </span>
              </div>
            )}
          </div>
        </div>
      </aside>
      <main className="flex-[999_1_560px] min-w-0 px-10 max-[839px]:px-5 pt-8 max-[839px]:pt-6 pb-14 box-border">
        <div className="max-w-270 mx-auto flex flex-col gap-6">{props.children}</div>
      </main>
    </div>
  );
}

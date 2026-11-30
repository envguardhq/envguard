/**
 * The customer (client) picked in the menu: a view filter of the project pages (docs/superpowers/specs/2026-11-30-customers-design.md → Web).
 * One shared store for the menu and the pages, remembered in localStorage and shown in the URL (`?customer=<slug>`,
 * `-` = without a customer). Only a filter – the server decides access.
 */
import { useSyncExternalStore } from 'react';
import { ALL_CUSTOMERS, NO_CUSTOMER, showCustomerPicker } from '../model.js';
import { api } from './api.js';

const KEY = 'envguard.customer';

export interface Customer {
  id: string;
  slug: string;
  name: string;
  projects: number;
}
interface State {
  /** what was picked (URL, localStorage or the menu) – maybe stale until checked against `customers` */
  raw: string;
  /** visible customers; null until loaded */
  customers: Customer[] | null;
  /** some visible project has no customer */
  loose: boolean;
  /** the slugs of those projects ("no customer" filters the audit, approvals and activity by them in the browser) */
  looseSlugs: string[];
  user: string | null;
}

const stored = () => {
  try {
    return globalThis.localStorage?.getItem(KEY) ?? null;
  } catch {
    return null;
  }
};
let state: State = { raw: new URLSearchParams(globalThis.location?.search ?? '').get('customer') ?? stored() ?? ALL_CUSTOMERS, customers: null, loose: false, looseSlugs: [], user: null };
const listeners = new Set<() => void>();
const emit = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The picked customer as far as it applies: ALL_CUSTOMERS while loading, when the menu hides the picker or for a stale value. */
const effective = (s: State) => {
  if (!s.customers || !showCustomerPicker(s.customers, s.loose)) return ALL_CUSTOMERS;
  if (s.raw === NO_CUSTOMER) return s.loose ? NO_CUSTOMER : ALL_CUSTOMERS;
  return s.customers.some((c) => c.slug === s.raw) ? s.raw : ALL_CUSTOMERS;
};

export function setCustomer(v: string) {
  try {
    globalThis.localStorage?.setItem(KEY, v);
  } catch {
    // private window: only this page remembers it
  }
  emit({ raw: v });
}

/** (Re)loads the visible customers – at sign-in and after the Overview changed customers or moved a project. */
export function loadCustomers(user: string) {
  if (user !== state.user) emit({ user, customers: null, loose: false, looseSlugs: [] }); // another user: nothing of the previous one applies
  void Promise.all([
    api.get<{ customers: Customer[] }>('/api/v1/customers').then((r) => r.customers, () => []),
    api.get<{ projects: { slug: string; customer: unknown }[] }>('/api/v1/projects').then((r) => r.projects.filter((p) => p.customer === null).map((p) => p.slug), () => []),
  ]).then(([customers, looseSlugs]) => state.user === user && emit({ customers, loose: looseSlugs.length > 0, looseSlugs }));
}
export function reloadCustomers() {
  if (state.user) loadCustomers(state.user);
}

/** [customer (ALL_CUSTOMERS | NO_CUSTOMER | slug), set, ready (the customers are loaded – before that nothing is filtered yet)] */
export function useCustomer(): [string, (v: string) => void, boolean] {
  const s = useSyncExternalStore(subscribe, () => state);
  return [effective(s), setCustomer, s.customers !== null];
}

/** The menu: visible customers, whether some projects have none, and whether the picker shows at all. */
export function useCustomers() {
  const s = useSyncExternalStore(subscribe, () => state);
  return { customers: s.customers ?? [], loose: s.loose, looseSlugs: s.looseSlugs, shown: !!s.customers && showCustomerPicker(s.customers, s.loose) };
}

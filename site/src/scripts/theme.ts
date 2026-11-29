// Colour theme shared with the docs: Starlight's localStorage key and values ('' = auto, follow the system).
// The inline script in src/layouts/Base.astro repeats readChoice + resolve so the theme is set before first paint.
export type ThemeChoice = 'light' | 'dark' | '';

export const STORAGE_KEY = 'starlight-theme';

export function readChoice(storage: Pick<Storage, 'getItem'>): ThemeChoice {
  try {
    const v = storage.getItem(STORAGE_KEY);
    return v === 'light' || v === 'dark' ? v : '';
  } catch {
    return ''; // storage blocked
  }
}

export function resolve(choice: ThemeChoice, prefersDark: boolean): 'light' | 'dark' {
  return choice || (prefersDark ? 'dark' : 'light');
}

export function nextChoice(c: ThemeChoice): ThemeChoice {
  return c === '' ? 'light' : c === 'light' ? 'dark' : '';
}

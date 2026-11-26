/** Tiny INI parser for .envguardrc (npmrc-like). Sections become key prefixes: [profile.prod] host → profile.prod.host */
export interface IniValue {
  key: string;
  value: string;
  line: number;
}

export interface IniResult {
  values: IniValue[];
  errors: { line: number; message: string }[];
}

function cleanValue(raw: string): string {
  const v = raw.trim();
  const q = v[0];
  if ((q === '"' || q === "'") && v.length > 1) {
    const end = v.indexOf(q, 1);
    if (end > 0) return v.slice(1, end);
  }
  return v.replace(/\s[;#].*$/, '').trim();
}

export function parseIni(text: string): IniResult {
  const result: IniResult = { values: [], errors: [] };
  let section = '';
  text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .forEach((rawLine, i) => {
      const line = i + 1;
      const t = rawLine.trim();
      if (t === '' || t.startsWith(';') || t.startsWith('#')) return;
      if (t.startsWith('[')) {
        const m = /^\[([^\]]+)\]\s*([;#].*)?$/.exec(t);
        if (!m) return void result.errors.push({ line, message: 'Expected [section]' });
        section = (m[1] as string).trim();
        return;
      }
      const eq = t.indexOf('=');
      if (eq === -1) return void result.errors.push({ line, message: 'Expected key = value' });
      const key = t.slice(0, eq).trim();
      if (!key) return void result.errors.push({ line, message: 'Missing key before =' });
      result.values.push({ key: section ? `${section}.${key}` : key, value: cleanValue(t.slice(eq + 1)), line });
    });
  return result;
}

import { describe, it, expect } from 'vitest';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';

/** Плоский список ключей словаря (ТЗ §27: ru/kk/en не должны расходиться). */
function keys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) => keys(v, prefix ? `${prefix}.${k}` : k));
}

describe('Словари администратора (ТЗ §27)', () => {
  const rk = keys(ru).sort();
  it('kk содержит те же ключи, что и ru', () => {
    expect(keys(kk).sort()).toEqual(rk);
  });
  it('en содержит те же ключи, что и ru', () => {
    expect(keys(en).sort()).toEqual(rk);
  });
  it('нет пустых значений', () => {
    [ru, kk, en].forEach((dict) => {
      const flat = (o: unknown): string[] => (o && typeof o === 'object' ? Object.values(o as Record<string, unknown>).flatMap(flat) : [String(o)]);
      expect(flat(dict).filter((v) => v.trim() === '')).toEqual([]);
    });
  });
});

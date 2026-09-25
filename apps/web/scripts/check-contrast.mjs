#!/usr/bin/env node
/**
 * Проверка контраста дизайн-токенов по WCAG 2.1 AA (ТЗ §27).
 * Запуск: node apps/web/scripts/check-contrast.mjs  (или npm run check:contrast --workspace apps/web)
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, '../../../packages/ui/src/tokens.css'), 'utf8');

const luminance = (hex) => {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const f = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};

const contrast = (a, b) => {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

const blockOf = (selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`));
  return m ? Object.fromEntries([...m[1].matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})/g)].map((x) => [x[1], x[2]])) : {};
};

const themes = {
  light: blockOf(':root'),
  dark: blockOf(':root[data-theme="dark"]'),
  contrast: blockOf(':root[data-theme="contrast"]'),
};

const CHECKS = [
  ['text', 'surface', 4.5],
  ['text', 'bg', 4.5],
  ['muted', 'surface', 4.5],
  ['primary', 'surface', 3],
  ['primary-contrast', 'primary', 4.5],
  ['success', 'surface', 4.5],
  ['warning', 'surface', 4.5],
  ['danger', 'surface', 4.5],
  ['border-strong', 'surface', 1.5],
  // Hero-панель: светлый текст на обоих концах градиента
  ['hero-text', 'hero-from', 4.5],
  ['hero-text', 'hero-to', 4.5],
];

let failures = 0;
let total = 0;
for (const [theme, vars] of Object.entries(themes)) {
  for (const [fg, bg, need] of CHECKS) {
    if (!vars[fg] || !vars[bg]) continue;
    total += 1;
    const ratio = contrast(vars[fg], vars[bg]);
    const ok = ratio >= need;
    if (!ok) failures += 1;
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${theme.padEnd(9)} ${`${fg} / ${bg}`.padEnd(30)} ${ratio.toFixed(2).padStart(6)} (нужно ≥ ${need})`);
  }
}
console.log(`\nПроверок: ${total}, не проходят: ${failures}`);
process.exit(failures ? 1 : 0);

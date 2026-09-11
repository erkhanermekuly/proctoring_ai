/**
 * Набор линейных иконок интерфейса (24×24, stroke, currentColor) — без внешних зависимостей.
 * Иконки декоративны: они сопровождают текстовую подпись и всегда `aria-hidden`,
 * поэтому не влияют на доступные имена элементов (ТЗ §27).
 */
import type { SVGProps } from 'react';

export type IconName =
  | 'dashboard' | 'exam' | 'results' | 'appeal' | 'course' | 'question' | 'grading' | 'report'
  | 'proctor' | 'incident' | 'committee' | 'admin' | 'users' | 'groups' | 'policy' | 'ai'
  | 'integration' | 'audit' | 'monitoring' | 'settings' | 'localization' | 'bell' | 'logout'
  | 'user' | 'search' | 'menu' | 'chevron-right' | 'chevron-left' | 'check' | 'close' | 'plus'
  | 'warning' | 'info' | 'success' | 'error' | 'sun' | 'moon' | 'monitor' | 'contrast'
  | 'download' | 'upload' | 'filter' | 'edit' | 'trash' | 'eye' | 'clock' | 'shield'
  | 'camera' | 'mic' | 'screen' | 'network' | 'flag' | 'send' | 'refresh' | 'external' | 'sparkles'
  | 'play' | 'pause' | 'stop' | 'calendar' | 'copy' | 'save' | 'help' | 'list' | 'grid' | 'lock'
  | 'key' | 'link' | 'chart' | 'file' | 'mail' | 'phone' | 'globe' | 'zap' | 'archive' | 'star';

const P: Record<IconName, string> = {
  dashboard: 'M4 13h7V4H4v9Zm0 7h7v-5H4v5Zm9 0h7v-9h-7v9Zm0-16v5h7V4h-7Z',
  exam: 'M8 3h8a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM9 8h6M9 12h6M9 16h4',
  results: 'M4 20h16M7 20V11m5 9V5m5 15v-6',
  appeal: 'M12 3v6m0 0-3-3m3 3 3-3M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6M8 13h8',
  course: 'M3 6.5 12 3l9 3.5-9 3.5-9-3.5Zm3 4.2V16c0 1.7 2.7 3 6 3s6-1.3 6-3v-5.3M20 8v6',
  question: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM9.5 9.2A2.6 2.6 0 0 1 12 7.5c1.5 0 2.6 1 2.6 2.3 0 2.2-2.6 2-2.6 4M12 16.6h.01',
  grading: 'M20 6 9 17l-5-5M14 4h6v6',
  report: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Zm0 0v5h5M9 13h6M9 17h4',
  proctor: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  incident: 'M12 3 2 20h20L12 3Zm0 6v5m0 3h.01',
  committee: 'M9 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm9 3a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM2 20v-1.5C2 15.4 4.9 13 9 13s7 2.4 7 5.5V20M17 20v-1c0-1.9 1-3.4 2.6-4.2',
  admin: 'M12 2.5 4 6v6c0 4.7 3.4 8.7 8 9.5 4.6-.8 8-4.8 8-9.5V6l-8-3.5Zm0 6.5v4m0 3h.01',
  users: 'M16 20v-1.6c0-2.4-2.7-4.4-6-4.4s-6 2-6 4.4V20M10 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm10 9v-1.4c0-1.9-1.4-3.5-3.4-4M15 4.3a3.5 3.5 0 0 1 0 6.6',
  groups: 'M7 10a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm10 0a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM12 20a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm-4.6-7.6L11 15m6.6-2.6L13 15',
  policy: 'M6 3h9l4 4v14H6V3Zm0 6h13M9 13h7M9 17h5',
  ai: 'M12 4v3m0 10v3M4 12h3m10 0h3M6.3 6.3l2.1 2.1m7.3 7.3 2.1 2.1m0-11.5-2.1 2.1M8.4 15.6l-2.1 2.1M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  integration: 'M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M5 9h14l-1 11a2 2 0 0 1-2 1.8H8A2 2 0 0 1 6 20L5 9Zm5 4v4m4-4v4',
  audit: 'M5 4h14v16l-3-2-2 2-2-2-2 2-2-2-3 2V4Zm3 5h8M8 13h8M8 17h5',
  monitoring: 'M3 12h4l2.5-6L14 18l2.5-6H21',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm8.4-3a8.4 8.4 0 0 0-.2-1.8l2-1.5-2-3.4-2.3 1a8.4 8.4 0 0 0-3-1.7L14.5 2h-4l-.4 2.6a8.4 8.4 0 0 0-3 1.7l-2.3-1-2 3.4 2 1.5a8.5 8.5 0 0 0 0 3.6l-2 1.5 2 3.4 2.3-1a8.4 8.4 0 0 0 3 1.7l.4 2.6h4l.4-2.6a8.4 8.4 0 0 0 3-1.7l2.3 1 2-3.4-2-1.5c.13-.6.2-1.2.2-1.8Z',
  localization: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0 0c2.5-2.4 3.8-5.4 3.8-9S14.5 5.4 12 3C9.5 5.4 8.2 8.4 8.2 12s1.3 6.6 3.8 9ZM3.3 9h17.4M3.3 15h17.4',
  bell: 'M18 9a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6ZM10.3 20a2 2 0 0 0 3.4 0',
  logout: 'M15 17l5-5-5-5m5 5H9m1 8H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4',
  user: 'M18 20v-1.6c0-2.6-2.7-4.4-6-4.4s-6 1.8-6 4.4V20M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm5.5-1.5L21 21',
  menu: 'M4 7h16M4 12h16M4 17h16',
  'chevron-right': 'M9 5l7 7-7 7',
  'chevron-left': 'M15 5l-7 7 7 7',
  check: 'M5 13l4.5 4.5L19 7',
  close: 'M6 6l12 12M18 6 6 18',
  plus: 'M12 5v14M5 12h14',
  warning: 'M12 3 2 20h20L12 3Zm0 6v5m0 3h.01',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-13h.01M11 12h1v5h1',
  success: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-4-9 3 3 5-5',
  error: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM9 9l6 6m0-6-6 6',
  sun: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10Zm0-14v2m0 14v2M3 12h2m14 0h2M5.6 5.6l1.4 1.4m10 10 1.4 1.4m0-12.8-1.4 1.4m-10 10-1.4 1.4',
  moon: 'M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z',
  monitor: 'M4 5h16v10H4V5Zm5 14h6m-3-4v4',
  contrast: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-18v18',
  download: 'M12 3v12m0 0-4-4m4 4 4-4M4 19h16',
  upload: 'M12 21V9m0 0-4 4m4-4 4 4M4 5h16',
  filter: 'M4 5h16l-6 7v6l-4 2v-8L4 5Z',
  edit: 'M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3Zm10-13 3 3',
  trash: 'M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-8 0 1 13h8l1-13M10 11v6m4-6v6',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-14v5.2l3.2 2',
  shield: 'M12 2.5 4 6v6c0 4.7 3.4 8.7 8 9.5 4.6-.8 8-4.8 8-9.5V6l-8-3.5Z',
  camera: 'M3 8.5A2 2 0 0 1 5 6.5h2.2l1.3-2h7l1.3 2H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-9Zm9 8a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z',
  mic: 'M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3Zm-6-3a6 6 0 0 0 12 0M12 18v3',
  screen: 'M3 5h18v11H3V5Zm6 15h6M12 16v4',
  network: 'M5 12.5a9.5 9.5 0 0 1 14 0M8 15.5a5.5 5.5 0 0 1 8 0M12 19h.01M2 9.5a14 14 0 0 1 20 0',
  flag: 'M5 21V4m0 0h11l-1.5 4L16 12H5',
  send: 'M21 3 3 10l7 3 3 7 8-17Zm0 0-11 10',
  refresh: 'M20 11a8 8 0 1 0-2.3 6M20 5v6h-6',
  external: 'M14 5h5v5m0-5L11 13M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4',
  sparkles: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Zm7 9 .9 2.4 2.4.9-2.4.9-.9 2.4-.9-2.4-2.4-.9 2.4-.9L19 12Z',
  play: 'M7 4.5v15l13-7.5-13-7.5Z',
  pause: 'M9 5v14M15 5v14',
  stop: 'M6 6h12v12H6z',
  calendar: 'M5 6h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Zm3-3v5m8-5v5M4 11h16',
  copy: 'M9 9h10v10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V9Zm-2 6H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2',
  save: 'M5 4h11l4 4v12H5V4Zm3 0v6h8V4M8 20v-6h8v6',
  help: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM9.5 9.2A2.6 2.6 0 0 1 12 7.5c1.5 0 2.6 1 2.6 2.3 0 2.2-2.6 2-2.6 4M12 16.6h.01',
  list: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
  grid: 'M4 4h7v7H4V4Zm9 0h7v7h-7V4ZM4 13h7v7H4v-7Zm9 0h7v7h-7v-7Z',
  lock: 'M6 11h12v9H6v-9Zm2 0V7.5a4 4 0 0 1 8 0V11',
  key: 'M14.5 10.5a4 4 0 1 0-3.4 3.9L13 16.3l2-.4.4 2 2.6-.5-.4-2 2-.4-1.4-2.9a4 4 0 0 0-3.7-1.6Z',
  link: 'M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1m-1 8a5 5 0 0 1-7 0 5 5 0 0 1 0-7l2-2a5 5 0 0 1 7 0',
  chart: 'M4 20V10m5 10V4m5 16v-7m5 7V8',
  file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Zm0 0v5h5',
  mail: 'M3 6h18v12H3V6Zm0 1 9 7 9-7',
  phone: 'M6 3h4l2 5-2.5 1.5a12 12 0 0 0 5 5L16 12l5 2v4a2 2 0 0 1-2.2 2A17 17 0 0 1 4 5.2 2 2 0 0 1 6 3Z',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0 0c2.5-2.4 3.8-5.4 3.8-9S14.5 5.4 12 3C9.5 5.4 8.2 8.4 8.2 12s1.3 6.6 3.8 9ZM3.3 9h17.4M3.3 15h17.4',
  zap: 'M13 2 4 14h7l-1 8 9-12h-7l1-8Z',
  archive: 'M3 6h18v4H3V6Zm2 4v10h14V10M10 14h4',
  star: 'm12 3 2.6 5.6 6 .8-4.4 4.2 1.1 6.1L12 16.8 6.7 19.7l1.1-6.1L3.4 9.4l6-.8L12 3Z',
};

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
  name: IconName;
  size?: number;
  title?: string;
}

export function Icon({ name, size = 20, title, className = '', ...rest }: IconProps) {
  return (
    <svg
      className={`icon ${className}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : 'true'}
      aria-label={title}
      focusable="false"
      {...rest}
    >
      {title && <title>{title}</title>}
      <path d={P[name]} />
    </svg>
  );
}

export const ICON_NAMES = Object.keys(P) as IconName[];

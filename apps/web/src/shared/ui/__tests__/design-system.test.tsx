import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ThemeSwitcher, applyTheme, readTheme } from '../ThemeSwitcher';
import { CommandPalette, type Command } from '../CommandPalette';
import { ToastProvider, useToast } from '../Toast';
import {
  OrnamentBand,
  Shanyrak,
  KazMark,
  OrnamentDivider,
  OrnamentSeal,
  OrnamentCorner,
  OrnamentFrieze,
} from '../Ornament';
import { Icon, ICON_NAMES } from '../Icon';
import { ProgressRing, ProgressBar } from '../ProgressRing';
import { Button } from '../Button';

describe('Тема (ТЗ §27: светлая, тёмная, повышенный контраст)', () => {
  beforeEach(() => {
    document.documentElement.removeAttribute('data-theme');
    localStorage.clear();
  });

  it('системная тема не выставляет data-theme, остальные — выставляют и сохраняются', () => {
    applyTheme('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(readTheme()).toBe('dark');
    applyTheme('contrast');
    expect(document.documentElement.getAttribute('data-theme')).toBe('contrast');
    applyTheme('system');
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    expect(readTheme()).toBe('system');
  });

  it('переключатель меняет тему по клику и помечает активный режим', () => {
    render(<ThemeSwitcher />);
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(4);
    fireEvent.click(buttons[2]!); // dark
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(buttons[2]).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('Орнамент ою-өрнек — декоративный слой', () => {
  it('не читается screen reader и наследует цвет темы', () => {
    const { container } = render(
      <div>
        <OrnamentBand motif="koshkar" />
        <OrnamentCorner />
        <OrnamentDivider />
        <OrnamentSeal />
        <Shanyrak />
        <KazMark />
        <OrnamentFrieze />
      </div>,
    );
    const svgs = container.querySelectorAll('svg');
    expect(svgs.length).toBeGreaterThanOrEqual(5);
    svgs.forEach((s) => expect(s.getAttribute('aria-hidden')).toBe('true'));
    expect(container.querySelectorAll('[stroke="currentColor"]').length).toBeGreaterThan(0);
  });

  it('шаңырақ с подписью доступен как изображение', () => {
    render(<Shanyrak title="Логотип" />);
    expect(screen.getByRole('img', { name: 'Логотип' })).toBeInTheDocument();
  });

  it('знак платформы с подписью доступен как изображение', () => {
    render(<KazMark title="Ботагөз" />);
    expect(screen.getByRole('img', { name: 'Ботагөз' })).toBeInTheDocument();
  });

  it('золотая лента симметрична: половина зеркалится, ось одна', () => {
    const { container } = render(<OrnamentFrieze height={40} />);
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('viewBox')).toBe('0 0 480 100');
    // две половины: вторая — зеркальная копия первой
    expect(container.querySelectorAll('g[transform="translate(480 0) scale(-1 1)"]')).toHaveLength(1);
    // золотой тон рисуется градиентом, а не currentColor
    expect(container.querySelector('linearGradient')).not.toBeNull();
  });

  it('лента в тоне темы использует currentColor', () => {
    const { container } = render(<OrnamentFrieze tone="current" />);
    expect(container.querySelector('linearGradient')).toBeNull();
    expect(container.querySelectorAll('[fill="currentColor"]').length).toBeGreaterThan(0);
  });
});

describe('Иконки', () => {
  it('все имена рендерятся и по умолчанию скрыты от screen reader', () => {
    const { container } = render(
      <div>
        {ICON_NAMES.map((n) => (
          <Icon key={n} name={n} />
        ))}
      </div>,
    );
    const paths = container.querySelectorAll('svg > path');
    expect(paths).toHaveLength(ICON_NAMES.length);
    paths.forEach((p) => expect(p.getAttribute('d')).toBeTruthy());
    expect(container.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(ICON_NAMES.length);
  });

  it('иконка в кнопке не меняет её доступное имя', () => {
    render(<Button icon="check">Сохранить</Button>);
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeInTheDocument();
  });
});

describe('Командная палитра (Ctrl+K)', () => {
  const commands: Command[] = [
    { id: 'a', label: 'Мои экзамены', group: 'Студент', run: vi.fn() },
    { id: 'b', label: 'Инциденты', group: 'Проктор', run: vi.fn() },
  ];

  it('фильтрует команды и запускает выбранную по Enter', () => {
    const onClose = vi.fn();
    render(<CommandPalette commands={commands} open onClose={onClose} />);
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'инцид' } });
    expect(screen.queryByText('Мои экзамены')).not.toBeInTheDocument();
    expect(screen.getByText('Инциденты')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(commands[1]!.run).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('закрывается по Escape и показывает сообщение о пустом результате', () => {
    const onClose = vi.fn();
    render(<CommandPalette commands={commands} open onClose={onClose} />);
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'ничего-такого' } });
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});

describe('Уведомления (Toast)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function Demo() {
    const toast = useToast();
    return (
      <button type="button" onClick={() => toast.success('Сохранено', 'Ответ записан')}>
        показать
      </button>
    );
  }

  it('показывает и автоматически скрывает уведомление', () => {
    render(
      <ToastProvider>
        <Demo />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'показать' }));
    expect(screen.getByText('Сохранено')).toBeInTheDocument();
    expect(screen.getByText('Ответ записан')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(4500);
    });
    expect(screen.queryByText('Сохранено')).not.toBeInTheDocument();
  });

  it('вне провайдера хук не падает', () => {
    render(<Demo />);
    fireEvent.click(screen.getByRole('button', { name: 'показать' }));
    expect(screen.queryByText('Сохранено')).not.toBeInTheDocument();
  });
});

describe('Индикаторы прогресса', () => {
  it('кольцо и полоса сообщают значение доступно', () => {
    render(
      <div>
        <ProgressRing value={0.42} ariaLabel="Осталось времени" label="12:00" />
        <ProgressBar value={0.75} ariaLabel="Отвечено" />
      </div>,
    );
    expect(screen.getByRole('meter', { name: 'Осталось времени' })).toHaveAttribute('aria-valuenow', '42');
    expect(screen.getByRole('progressbar', { name: 'Отвечено' })).toHaveAttribute('aria-valuenow', '75');
    expect(screen.getByText('12:00')).toBeInTheDocument();
  });

  it('значение вне диапазона обрезается', () => {
    render(<ProgressRing value={2} ariaLabel="Тест" />);
    expect(screen.getByRole('meter', { name: 'Тест' })).toHaveAttribute('aria-valuenow', '100');
  });
});

describe('Modal', () => {
  it('рендерится в <body>, а не внутри страницы, и блокирует прокрутку фона', async () => {
    const { Modal } = await import('../Modal');
    const { unmount } = render(
      <div style={{ transform: 'translateY(0)' }} data-testid="page">
        <Modal open title="Окно" onClose={() => undefined}>
          содержимое
        </Modal>
      </div>,
    );
    const dialog = screen.getByRole('dialog');
    // предок с transform больше не влияет на позиционирование окна
    expect(screen.getByTestId('page').contains(dialog)).toBe(false);
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(document.body.classList.contains('modal-open')).toBe(true);
    unmount();
    expect(document.body.classList.contains('modal-open')).toBe(false);
  });
});

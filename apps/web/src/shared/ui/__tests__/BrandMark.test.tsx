import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { BrandMark } from '../BrandMark';

describe('Знак платформы Proctoring AI', () => {
  it('без подписи декоративен: скрыт от screen reader и наследует цвет темы', () => {
    const { container } = render(<BrandMark />);
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('role')).toBeNull();
    // цвет берётся от родителя (.brand__mark → var(--primary)), а не зашит в разметку
    expect(container.querySelectorAll('[stroke="currentColor"]').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('[fill="currentColor"]').length).toBeGreaterThan(0);
  });

  it('с подписью доступен как изображение', () => {
    render(<BrandMark title="Proctoring AI" />);
    expect(screen.getByRole('img', { name: 'Proctoring AI' })).toBeInTheDocument();
  });

  it('gradient раскрашивает знак фирменным переходом, а не currentColor', () => {
    const { container } = render(<BrandMark gradient />);
    expect(container.querySelector('linearGradient')).not.toBeNull();
    expect(container.querySelectorAll('[stroke="currentColor"]').length).toBe(0);
  });
});

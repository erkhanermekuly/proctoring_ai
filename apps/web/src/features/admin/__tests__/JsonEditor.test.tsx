import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { JsonEditor } from '../JsonEditor';
import { registerBundle } from '@/shared/i18n';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';

registerBundle('admin', { ru, kk, en });

describe('JsonEditor', () => {
  it('передаёт валидный JSON и показывает ошибку для невалидного', () => {
    const onChange = vi.fn();
    render(<JsonEditor id="j" label="cfg" value={{ a: 1 }} onChange={onChange} />);
    const ta = screen.getByLabelText('cfg') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: '{"a": 2}' } });
    expect(onChange).toHaveBeenLastCalledWith({ a: 2 });
    fireEvent.change(ta, { target: { value: '{"a": ' } });
    expect(screen.getByText(/Некорректный JSON/)).toBeInTheDocument();
  });
});

import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import i18n from '../shared/i18n';

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

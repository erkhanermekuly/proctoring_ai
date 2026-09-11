/**
 * Тестовое окружение: jsdom + fake-indexeddb + WebCrypto из Node (jsdom не реализует crypto.subtle).
 */
import 'fake-indexeddb/auto';

interface NodeCryptoModule {
  webcrypto: Crypto;
}

const current = (globalThis as { crypto?: Partial<Crypto> }).crypto;
if (!current || typeof current.subtle === 'undefined') {
  const specifier = 'node:crypto';
  const mod = (await import(/* @vite-ignore */ specifier)) as NodeCryptoModule;
  Object.defineProperty(globalThis, 'crypto', { value: mod.webcrypto, configurable: true, writable: true });
}

// jsdom не реализует canvas: getContext печатает "not implemented" в virtual console — глушим, код умеет работать без canvas.
if (typeof HTMLCanvasElement !== 'undefined') {
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { value: () => null, configurable: true, writable: true });
}

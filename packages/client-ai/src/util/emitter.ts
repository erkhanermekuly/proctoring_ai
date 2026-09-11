/** Минимальный типизированный event emitter (без Node `events`). */
export type Handler<T> = (payload: T) => void;

export class Emitter<M extends Record<string, unknown>> {
  private readonly handlers = new Map<keyof M, Set<Handler<never>>>();
  private errorHook: ((error: unknown, event: keyof M) => void) | null = null;

  on<K extends keyof M>(event: K, handler: Handler<M[K]>): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as Handler<never>);
    return () => this.off(event, handler);
  }

  off<K extends keyof M>(event: K, handler: Handler<M[K]>): void {
    this.handlers.get(event)?.delete(handler as Handler<never>);
  }

  emit<K extends keyof M>(event: K, payload: M[K]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        (handler as Handler<M[K]>)(payload);
      } catch (error) {
        if (this.errorHook && event !== 'error') this.errorHook(error, event);
      }
    }
  }

  listenerCount(event: keyof M): number {
    return this.handlers.get(event)?.size ?? 0;
  }

  onHandlerError(hook: (error: unknown, event: keyof M) => void): void {
    this.errorHook = hook;
  }

  removeAll(): void {
    this.handlers.clear();
  }
}

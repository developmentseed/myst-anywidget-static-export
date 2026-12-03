// A small Backbone-style event bus: space-separated event names, an optional
// `this` context per listener, and variadic arguments on emit.

interface Listener {
  fn: Function;
  ctx: unknown;
}

function splitEvents(events: string): string[] {
  return String(events).split(/\s+/).filter(Boolean);
}

export class Emitter {
  private _listeners = new Map<string, Listener[]>();

  on(events: string, fn: ((...args: any[]) => void) | undefined, ctx?: unknown): void {
    if (typeof fn !== "function") return;
    for (const name of splitEvents(events)) {
      const list = this._listeners.get(name) ?? [];
      list.push({ fn, ctx });
      this._listeners.set(name, list);
    }
  }

  // off(events, fn) removes that listener; off(events) removes every listener
  // for those events; off() removes everything.
  off(events?: string, fn?: Function): void {
    const names = events == null ? Array.from(this._listeners.keys()) : splitEvents(events);
    for (const name of names) {
      const rest = fn ? (this._listeners.get(name) ?? []).filter((l) => l.fn !== fn) : [];
      if (rest.length > 0) this._listeners.set(name, rest);
      else this._listeners.delete(name);
    }
  }

  // Listeners are snapshotted before dispatch (a handler may add or remove
  // listeners) and isolated from each other (one throwing does not stop the rest).
  emit(event: string, ...args: unknown[]): void {
    for (const { fn, ctx } of (this._listeners.get(event) ?? []).slice()) {
      try {
        fn.apply(ctx, args);
      } catch (e) {
        console.error("[myst-host] listener error", e);
      }
    }
  }
}

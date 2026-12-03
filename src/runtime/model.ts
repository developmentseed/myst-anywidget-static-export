// The model object widgets see: the one passed to `render`/`initialize` and the
// one returned by `host.getModel` / `widget_manager.get_model`. There is exactly
// one per model id per page, so state, listeners and custom messages are shared
// by every view and every widget that references it. It implements the subset of
// the Backbone/ipywidgets WidgetModel API that anywidget front ends use.

import { applyBuffers, BufferRecord } from "./buffers.js";
import { Emitter } from "./emitter.js";

export interface ModelEntry {
  state?: Record<string, any>;
  buffers?: BufferRecord[];
  model_name?: string;
  model_module?: string;
}

function isPlain(value: any): boolean {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Copy arrays and plain objects (the JSON skeleton of the exported state) so a
// model never shares mutable containers with the page data it was built from.
function clone(value: any): any {
  if (Array.isArray(value)) return value.map(clone);
  if (!isPlain(value)) return value;
  const out: Record<string, any> = {};
  for (const key of Object.keys(value)) out[key] = clone(value[key]);
  return out;
}

function bytesOf(value: any): Uint8Array | null {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

// Value equality as Backbone's `set` applies it (`_.isEqual`): JSON-like values
// and binary buffers compare by content, everything else by identity.
export function isEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (a !== a && b !== b) return true; // NaN
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => isEqual(v, b[i]));
  }
  const bytesA = bytesOf(a);
  if (bytesA) {
    const bytesB = bytesOf(b);
    return !!bytesB && bytesA.length === bytesB.length && bytesA.every((v, i) => v === bytesB[i]);
  }
  if (!isPlain(a) || !isPlain(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && isEqual(a[k], b[k]));
}

export class Model {
  readonly model_id: string;
  readonly name?: string;
  readonly module?: string;
  widget_manager: any;
  private _state: Record<string, any>;
  private _events = new Emitter();

  constructor(id: string, entry: ModelEntry, widgetManager?: any) {
    this.model_id = id;
    this._state = clone(entry.state ?? {});
    applyBuffers(this._state, entry.buffers ?? []);
    this.name = entry.model_name ?? this._state._model_name;
    this.module = entry.model_module ?? this._state._model_module;
    this.widget_manager = widgetManager;
  }

  get(key: string): any {
    return this._state[key];
  }

  // set(key, value) or set({ key: value, ... }). Like Backbone, `change:<key>`
  // fires only for keys whose value actually changed, then `change` fires once.
  // Mutating a value in place and setting the same object back is not a change.
  set(key: string | Record<string, any>, value?: any, options?: any): this {
    const attrs = key && typeof key === "object" ? key : { [key as string]: value };
    const opts = key && typeof key === "object" ? value : options;
    const changed: string[] = [];
    for (const name of Object.keys(attrs)) {
      if (!isEqual(this._state[name], attrs[name])) changed.push(name);
      this._state[name] = attrs[name];
    }
    for (const name of changed) {
      this._events.emit("change:" + name, this, this._state[name], opts);
    }
    if (changed.length > 0) this._events.emit("change", this, opts);
    return this;
  }

  on(events: string, fn: (...args: any[]) => void, ctx?: unknown): this {
    this._events.on(events, fn, ctx);
    return this;
  }

  off(events?: string, fn?: Function): this {
    this._events.off(events, fn);
    return this;
  }

  trigger(event: string, ...args: unknown[]): this {
    this._events.emit(event, ...args);
    return this;
  }

  // There is no kernel: nothing to save to and nowhere to send.
  save_changes(): void {}
  send(): void {}

  // Deliver a custom message to this model's `msg:custom` listeners, as if it
  // had arrived from the kernel. Alias of trigger("msg:custom", content, buffers).
  receiveCustomMessage(content: any, buffers?: any): void {
    this.trigger("msg:custom", content, buffers);
  }
}

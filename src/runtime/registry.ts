// The per-page widget registry: the static stand-in for Jupyter's widget manager.
//
// It owns one canonical `Model` per model id, runs each anywidget's `initialize`
// once, installs jslink/jsdlink bindings, and backs the `host` object widgets
// receive. Models are looked up by model id, by a user-set `widget_id`, or by
// the aliases in `keysForState`.
//
// Every wrapper module carries its own copy of this runtime; the registry is the
// shared part, found through a page-global map. That map is private: widgets use
// `host` (or `model.widget_manager`), never the global.

import { TEXT_REF_PREFIX } from "../constants.js";
import { ensureShadowCss } from "./css.js";
import { Emitter } from "./emitter.js";
import { Model, ModelEntry } from "./model.js";
import { keysForState, normalizeRef, uniqueKeys } from "./refs.js";

export const HOST_PROTOCOL = 1;
// How long a page's models outlive its last mounted widget. Long enough for a
// remount (React re-running an effect) to find its state again.
export const TEARDOWN_GRACE_MS = 1000;

const MODEL_REGISTERED_EVENT = "model:registered";
const WIDGET_REGISTERED_EVENT = "widget:registered";

export interface GetModelOptions {
  timeout?: number;
}

/** The `host` argument of `render` / `initialize`. Protocol 1 is the first three members. */
export interface Host {
  protocol: number;
  getModel(ref: any, options?: GetModelOptions): Promise<Model>;
  renderChild(ref: any, el: Element): Promise<() => void>;
  // Deprecated, kept for widgets written against 0.3.
  waitForModel(ref: any, options?: GetModelOptions): Promise<Model>;
  getWidget(ref: any): Promise<{ exports: any; render: (opts: { el: Element }) => Promise<() => void> }>;
  on(event: string, fn: (detail: any) => void): void;
  off(event: string, fn: Function): void;
  emit(event: string, detail?: any): void;
}

/** The state source of a displayed widget: the theme's model over `node.model`. */
interface StateSource {
  get(key: string): any;
}

interface Widget {
  def: any;
  exports: any;
}

export interface Registry extends Omit<Host, "protocol"> {
  host: Host;
  adoptRoot(source: StateSource, esm: string): Model;
  ensureWidget(model: Model): Promise<Widget>;
  renderInto(model: Model, el: Element): Promise<() => void>;
  hold(): () => void;
  teardownIfIdle(): void;
  // Deprecated lookups, kept for code that read the global registry in 0.3.
  get(key: any): Model | undefined;
  findFirst(pred: (m: Model) => boolean): Model | undefined;
  filter(pred: (m: Model) => boolean): Model[];
  all(): Model[];
}

declare global {
  interface Window {
    __myst_anywidget_hosts?: Map<string, Registry>;
  }
}

function createRegistry(onTeardown: () => void): Registry {
  const byKey = new Map<string, Model>();
  const all: Model[] = [];
  const links = new Map<string, any>();
  const boundLinks = new Set<string>();
  const modules = new Map<string, Promise<any>>();
  const widgets = new Map<Model, Promise<Widget>>();
  const cleanups: Function[] = [];
  const events = new Emitter();
  let holders = 0;
  let teardownTimer: ReturnType<typeof setTimeout> | null = null;
  let tornDown = false;

  // ---- models ----

  function getModel(ref: any, options?: GetModelOptions): Promise<Model> {
    const key = normalizeRef(ref);
    const found = byKey.get(key);
    if (found) return Promise.resolve(found);
    const timeout = options && typeof options.timeout === "number" ? options.timeout : 5000;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onRegistered = (detail: any) => {
        if (detail.key !== key) return;
        events.off(MODEL_REGISTERED_EVENT, onRegistered);
        if (timer) clearTimeout(timer);
        resolve(detail.model);
      };
      events.on(MODEL_REGISTERED_EVENT, onRegistered);
      // A negative timeout waits forever.
      if (timeout >= 0) {
        timer = setTimeout(() => {
          events.off(MODEL_REGISTERED_EVENT, onRegistered);
          reject(new Error("[myst-host] no model on this page for: " + String(ref)));
        }, timeout);
      }
    });
  }

  const widgetManager = {
    get_model: (id: string) => getModel(id),
    resolve_url: (url: string) => Promise.resolve(url),
  };

  // Create the model for `id` unless the page already has it (the same widget
  // can arrive with several displayed widgets; the first copy wins).
  function addModel(id: string, entry: ModelEntry): Model {
    const existing = byKey.get(id);
    if (existing && existing.model_id === id) return existing;
    const model = new Model(id, entry, widgetManager);
    all.push(model);
    for (const key of uniqueKeys(keysForState(entry.state, id))) {
      if (byKey.has(key) && key !== id) continue; // shared aliases: first one wins
      byKey.set(key, model);
      events.emit(MODEL_REGISTERED_EVENT, { key, model });
    }
    return model;
  }

  // Add a bundle of referenced models. `texts` holds `_esm`/`_css` strings the
  // transform stored once because several models share them.
  function addBundle(bundle: Record<string, ModelEntry> | undefined, texts: Record<string, string>) {
    for (const [id, entry] of Object.entries(bundle ?? {})) {
      const state: Record<string, any> = { ...entry.state };
      for (const key of ["_esm", "_css"]) {
        const value = state[key];
        if (typeof value === "string" && value.startsWith(TEXT_REF_PREFIX)) {
          state[key] = texts[value.slice(TEXT_REF_PREFIX.length)];
        }
      }
      addModel(id, { ...entry, state });
    }
  }

  // Register a displayed widget and everything that travelled with it, then
  // start whatever became possible: link bindings and `initialize` calls.
  function adoptRoot(source: StateSource, esm: string): Model {
    const id = source.get("_myst_root_id");
    if (!id) throw new Error("[myst-host] widget state has no _myst_root_id");
    const state: Record<string, any> = {};
    for (const key of source.get("_myst_state_keys") ?? []) state[key] = source.get(key);
    state._esm = esm;
    if (source.get("_myst_css_text")) state._css = source.get("_myst_css_text");
    // Deprecated: 0.3 exposed these private keys on displayed widgets.
    state._myst_root_id = id;
    state._myst_anywidget_id = source.get("_myst_anywidget_id");
    const model = addModel(id, { state, buffers: source.get("_myst_buffers") });

    const texts = source.get("_myst_texts") ?? {};
    addBundle(source.get("_myst_submodels"), texts);
    addBundle(source.get("_myst_page_models"), texts);
    for (const link of source.get("_myst_links") ?? []) {
      if (link && link.id && !links.has(link.id)) links.set(link.id, link);
    }
    bindReadyLinks();
    for (const m of all.slice()) {
      if (m.get("_esm")) ensureWidget(m).catch((e) => console.error("[myst-host] widget failed", e));
    }
    return model;
  }

  // ---- jslink / jsdlink ----

  function bindReadyLinks(): void {
    for (const link of links.values()) {
      const source = byKey.get(normalizeRef(link.sourceId));
      const target = byKey.get(normalizeRef(link.targetId));
      if (!source || !target || boundLinks.has(link.id)) continue;
      boundLinks.add(link.id);
      let updating = false;
      const copy = (from: Model, fromAttr: string, to: Model, toAttr: string) => () => {
        if (updating) return;
        updating = true;
        try {
          to.set(toAttr, from.get(fromAttr));
        } finally {
          updating = false;
        }
      };
      const forward = copy(source, link.sourceAttr, target, link.targetAttr);
      source.on("change:" + link.sourceAttr, forward);
      forward(); // like LinkModel.updateBindings(): start with source → target
      if (link.bidirectional) {
        target.on("change:" + link.targetAttr, copy(target, link.targetAttr, source, link.sourceAttr));
      }
    }
  }

  // ---- widget code ----

  // One module instance per distinct ESM text on the page.
  function importModule(esm: string): Promise<any> {
    let promise = modules.get(esm);
    if (!promise) {
      const url = URL.createObjectURL(new Blob([esm], { type: "text/javascript" }));
      promise = import(/* @vite-ignore */ url);
      modules.set(esm, promise);
    }
    return promise;
  }

  // Load a model's widget definition and run its `initialize`, once per model
  // per page however many times it is displayed (or if it never is).
  function ensureWidget(model: Model): Promise<Widget> {
    let promise = widgets.get(model);
    if (!promise) {
      promise = (async () => {
        const mod = await importModule(model.get("_esm"));
        let def = mod && mod.default !== undefined ? mod.default : mod;
        if (typeof def === "function") def = await def();
        def = def || {};
        let exports: any;
        if (typeof def.initialize === "function") {
          const result = await def.initialize({ model, host });
          if (typeof result === "function") {
            if (tornDown) result();
            else cleanups.push(result);
          } else if (result && typeof result === "object") {
            exports = result;
          }
        }
        events.emit(WIDGET_REGISTERED_EVENT, { key: model.model_id, model });
        return { def, exports };
      })();
      widgets.set(model, promise);
    }
    return promise;
  }

  // Render one view of `model` into `el`; resolves to its dispose function.
  async function renderInto(model: Model, el: Element): Promise<() => void> {
    if (!model.get("_esm")) {
      throw new Error("[myst-host] not an anywidget (no _esm): " + model.model_id);
    }
    ensureShadowCss(el, model.get("_css"));
    const { def } = await ensureWidget(model);
    const cleanup =
      typeof def.render === "function" ? await def.render({ model, el, host }) : undefined;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (typeof cleanup === "function") return cleanup();
    };
  }

  // ---- lifetime ----

  // Each mounted top-level widget holds the page open. When the last one lets
  // go, the page's models are torn down after a grace period.
  function hold(): () => void {
    holders += 1;
    if (teardownTimer) clearTimeout(teardownTimer);
    teardownTimer = null;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holders -= 1;
      if (holders === 0) teardownTimer = setTimeout(teardown, TEARDOWN_GRACE_MS);
    };
  }

  function teardown(): void {
    if (teardownTimer) clearTimeout(teardownTimer);
    teardownTimer = null;
    tornDown = true;
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup();
      } catch (e) {
        console.error("[myst-host] cleanup error", e);
      }
    }
    onTeardown();
  }

  const host: Host = {
    protocol: HOST_PROTOCOL,
    getModel,
    renderChild: async (ref, el) => renderInto(await getModel(ref), el),
    waitForModel: getModel,
    getWidget: async (ref) => {
      const model = byKey.get(normalizeRef(ref));
      const widget = model && widgets.get(model);
      if (!model || !widget) throw new Error("[myst-host] unknown widget: " + String(ref));
      const { exports } = await widget;
      return { exports, render: (opts) => renderInto(model, opts.el) };
    },
    on: (event, fn) => events.on(event, fn),
    off: (event, fn) => events.off(event, fn),
    emit: (event, detail) => events.emit(event, detail),
  };

  return {
    ...host,
    host,
    adoptRoot,
    ensureWidget,
    renderInto,
    hold,
    teardownIfIdle: () => {
      if (teardownTimer) teardown();
    },
    get: (key) => byKey.get(normalizeRef(key)),
    findFirst: (pred) => all.find(pred),
    filter: (pred) => all.filter(pred),
    all: () => all.slice(),
  };
}

// The registry is scoped per page so widgets on different pages of a client-side
// routed site never see each other. The scope is the document URL *without* its
// query string and fragment: both change under `history.pushState/replaceState`
// (MyST TOC anchor clicks, widgets that write `?fullscreen=...`), and a scope
// that included them would hand later lookups a fresh, empty registry.
export function registryScope(baseURI: string | undefined | null): string {
  if (!baseURI) return "default";
  const cut = baseURI.search(/[?#]/);
  return cut === -1 ? baseURI : baseURI.slice(0, cut);
}

export function registry(): Registry {
  const hosts = (window.__myst_anywidget_hosts ??= new Map());
  const scope = registryScope(typeof document !== "undefined" ? document.baseURI : undefined);
  let reg = hosts.get(scope);
  if (!reg) {
    // Arriving on a new page: pages left behind need not wait out their grace period.
    for (const other of Array.from(hosts.values())) other.teardownIfIdle();
    const created = createRegistry(() => {
      if (hosts.get(scope) === created) hosts.delete(scope);
    });
    hosts.set(scope, created);
    reg = created;
  }
  return reg;
}

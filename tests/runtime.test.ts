// @vitest-environment jsdom
//
// Browser-runtime tests: static host protocol 1, bullet by bullet.
//
// Each test builds a page the way the transform does (the real
// buildInitialModel / buildPageModels / shareRepeatedTexts over a hand-written
// widget state), hands the result to the runtime through a stand-in for the MyST
// theme's model, and drives the widgets' own ESM. The conformance suite
// (tests/conformance) checks the same behaviour in a real browser, against a
// static build and against JupyterLab.

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";

import { Emitter } from "../src/runtime/emitter.js";
import { initializeStaticWidget, renderStaticWidget } from "../src/runtime/index.js";
import { isEqual, Model } from "../src/runtime/model.js";
import { registry, registryScope, TEARDOWN_GRACE_MS } from "../src/runtime/registry.js";
import {
  buildInitialModel,
  buildPageModels,
  collectJsLinks,
  shareRepeatedTexts,
} from "../src/transform/widget-state.js";
import type { InitialModel, WidgetState } from "../src/types.js";

// ---- scaffolding ----

// Widgets report what happens to them here.
const log: any[] = [];
(globalThis as any).__log = log;

// The runtime imports widget ESM through a Blob URL, which Node cannot import.
// Serve the same text through a data: URL instead.
beforeAll(() => {
  const texts = new WeakMap<object, string>();
  class TextBlob {
    constructor(parts: string[]) {
      texts.set(this, parts.join(""));
    }
  }
  (globalThis as any).Blob = TextBlob;
  URL.createObjectURL = (blob: any) =>
    "data:text/javascript;base64," + Buffer.from(texts.get(blob)!).toString("base64");
});

let pageNumber = 0;
beforeEach(() => {
  log.length = 0;
  // A fresh page (the registry is scoped by document URL), and no pages left
  // over from tests that never unmounted their widgets.
  window.__myst_anywidget_hosts = undefined;
  window.history.replaceState(null, "", `/page-${++pageNumber}`);
});
afterEach(() => {
  vi.useRealTimers();
});

// A widget whose render shows `value`, and which logs its lifecycle.
const COUNTER_ESM = `
export default {
  initialize({ model, host }) {
    __log.push(["initialize", model.model_id, typeof host]);
    return () => __log.push(["initialize-cleanup", model.model_id]);
  },
  render({ model, el, host }) {
    __log.push(["render", model.model_id]);
    el.textContent = String(model.get("value"));
    return () => __log.push(["render-cleanup", model.model_id]);
  },
};
`;

function anywidget(state: Record<string, unknown>, esm = COUNTER_ESM) {
  return {
    model_module: "anywidget",
    model_name: "AnyModel",
    state: { _esm: esm, _anywidget_id: "tests.Counter", _model_name: "AnyModel", ...state },
  };
}

// What the transform puts on the page for these displayed widgets.
function exportPage(widgetState: WidgetState, displayed: string[]): Record<string, InitialModel> {
  const links = collectJsLinks(widgetState);
  const payloads: Record<string, InitialModel> = {};
  const shipped = new Set<string>(displayed);
  for (const id of displayed) {
    payloads[id] = buildInitialModel(id, widgetState, links);
    const css = (widgetState[id].state as any)._css;
    if (css) payloads[id]._myst_css_text = css;
    for (const sub of Object.keys(payloads[id]._myst_submodels ?? {})) shipped.add(sub);
  }
  const pageModels = buildPageModels(widgetState, shipped);
  if (Object.keys(pageModels).length > 0) payloads[displayed[0]]._myst_page_models = pageModels;
  for (const payload of Object.values(payloads)) {
    shareRepeatedTexts(payload, (text) => "t" + text.length);
  }
  // The page data is JSON.
  return JSON.parse(JSON.stringify(payloads));
}

// Stand-in for the theme's MystAnyModel: only `get` is usable.
function themeModel(payload: InitialModel): any {
  const fail = (name: string) => () => {
    throw new Error(`MystAnyModel.${name} not implemented yet.`);
  };
  return {
    get: (key: string) => payload[key],
    set: fail("set"),
    on: fail("on"),
    off: fail("off"),
    save_changes: fail("save_changes"),
    send: fail("send"),
  };
}

// Mount one view the way the theme does: import wrapper, initialize, render
// into a div inside a shadow root. Returns what the widget's render received.
async function mount(widgetState: WidgetState, payload: InitialModel) {
  const esm = (widgetState[payload._myst_root_id!].state as any)._esm;
  const outer = document.createElement("div");
  document.body.appendChild(outer);
  const el = document.createElement("div");
  const shadow = outer.attachShadow({ mode: "open" });
  shadow.appendChild(el);
  const args = { model: themeModel(payload), el };
  const releaseInit = await initializeStaticWidget(esm, args);
  const disposeRender = await renderStaticWidget(esm, args);
  const reg = registry();
  return {
    el,
    shadow,
    reg,
    host: reg.host,
    model: reg.get(payload._myst_root_id)!,
    // The theme calls render's cleanup, then initialize's.
    unmount: async () => {
      await disposeRender();
      await releaseInit();
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

// ---- the event bus ----

describe("Emitter", () => {
  it("passes every argument through, by reference", () => {
    const e = new Emitter();
    const got: any[] = [];
    e.on("msg:custom", (content, buffers) => got.push([content, buffers]));
    const buffers = [new DataView(new ArrayBuffer(2))];
    e.emit("msg:custom", { type: "fly-to" }, buffers);
    expect(got).toEqual([[{ type: "fly-to" }, buffers]]);
    expect(got[0][1]).toBe(buffers);
  });

  it("splits space-separated names on both on and off", () => {
    const e = new Emitter();
    let n = 0;
    const fn = () => n++;
    e.on("a b", fn);
    e.emit("a");
    e.emit("b");
    expect(n).toBe(2);
    e.off("a b", fn);
    e.emit("a");
    e.emit("b");
    expect(n).toBe(2);
  });

  it("off(event) drops all listeners of the event, off() drops everything", () => {
    const e = new Emitter();
    let n = 0;
    e.on("a", () => n++);
    e.on("a", () => n++);
    e.on("b", () => n++);
    e.off("a");
    e.emit("a");
    expect(n).toBe(0);
    e.off();
    e.emit("b");
    expect(n).toBe(0);
  });

  it("isolates a throwing listener and snapshots listeners before dispatch", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const e = new Emitter();
    const calls: string[] = [];
    e.on("x", () => {
      e.on("x", () => calls.push("late"));
      throw new Error("boom");
    });
    e.on("x", () => calls.push("second"));
    expect(() => e.emit("x")).not.toThrow();
    expect(calls).toEqual(["second"]);
    errSpy.mockRestore();
  });
});

// ---- protocol 1: models ----

describe("model: get / set / on / off", () => {
  const make = (state: Record<string, any>) => new Model("m1", { state });

  it("set(key, value) and set({ ... }) both update state", () => {
    const m = make({ a: 1, b: 2 });
    m.set("a", 10);
    m.set({ a: 11, b: 12 });
    expect([m.get("a"), m.get("b")]).toEqual([11, 12]);
  });

  it("fires change:<key> then change, only for keys whose value changed", () => {
    const m = make({ a: 1, b: 2 });
    const events: string[] = [];
    m.on("change:a", () => events.push("a"));
    m.on("change:b", () => events.push("b"));
    m.on("change", () => events.push("any"));

    m.set("a", 1); // unchanged
    expect(events).toEqual([]);

    m.set({ a: 5, b: 2 }); // only a changed; `change` fires once
    expect(events).toEqual(["a", "any"]);
  });

  it("does not fire for an in-place mutation set back, nor for an equal copy", () => {
    const m = make({ items: [1, 2], view: { zoom: 3 } });
    let n = 0;
    m.on("change:items change:view", () => n++);

    const items = m.get("items");
    items.push(3);
    m.set("items", items); // same object: Backbone sees no change
    m.set("items", [1, 2, 3]); // equal by value: no change either
    m.set("view", { zoom: 3 });
    expect(n).toBe(0);

    m.set("items", [...items, 4]); // the way to change a list
    m.set("view", { zoom: 4 });
    expect(n).toBe(2);
  });

  it("isEqual compares JSON-like values and buffers by content", () => {
    expect(isEqual({ a: [1, { b: null }] }, { a: [1, { b: null }] })).toBe(true);
    expect(isEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(isEqual([1, 2], [1, 2, 3])).toBe(false);
    expect(isEqual(NaN, NaN)).toBe(true);
    expect(isEqual(null, {})).toBe(false);
    const bytes = (...v: number[]) => new DataView(new Uint8Array(v).buffer);
    expect(isEqual(bytes(1, 2), bytes(1, 2))).toBe(true);
    expect(isEqual(bytes(1, 2), bytes(1, 3))).toBe(false);
  });

  it("change listeners can re-read the value and also get Backbone's arguments", () => {
    const m = make({ a: 1 });
    const seen: any[] = [];
    m.on("change:a", (...args: any[]) => seen.push([m.get("a"), ...args]));
    m.set("a", 2);
    expect(seen).toEqual([[2, m, 2, undefined]]);
  });

  it("on/off take space-separated names; off removes the listener", () => {
    const m = make({ a: 1, b: 1 });
    let n = 0;
    const fn = () => n++;
    m.on("change:a change:b", fn);
    m.set({ a: 2, b: 2 });
    expect(n).toBe(2);
    m.off("change:a change:b", fn);
    m.set({ a: 3, b: 3 });
    expect(n).toBe(2);
  });

  it("save_changes() and send() do nothing and never throw", () => {
    const m = make({});
    expect(() => {
      m.save_changes();
      (m as any).send({ any: "thing" }, undefined, []);
    }).not.toThrow();
  });

  it("trigger('msg:custom') and receiveCustomMessage reach msg:custom listeners", () => {
    const m = make({});
    const got: any[] = [];
    m.on("msg:custom", (content, buffers) => got.push([content, buffers]));
    const buffers = [new DataView(new ArrayBuffer(1))];
    m.trigger("msg:custom", { type: "fly-to" }, buffers);
    m.receiveCustomMessage({ type: "again" }, []);
    expect(got).toEqual([
      [{ type: "fly-to" }, buffers],
      [{ type: "again" }, []],
    ]);
    expect(got[0][1]).toBe(buffers);
  });

  it("copies its initial state and splices buffers in as DataViews", () => {
    const state = { table: [null], nested: { list: [1] } };
    const m = new Model("m1", {
      state,
      buffers: [{ path: ["table", 0], data: "AAECAwQF" }],
    });
    expect(m.get("table")[0]).toBeInstanceOf(DataView);
    expect(m.get("table")[0].byteLength).toBe(6);
    m.get("nested").list.push(2);
    expect(state).toEqual({ table: [null], nested: { list: [1] } }); // page data untouched
  });
});

// ---- protocol 1: one model per widget, host, lifecycle ----

describe("a displayed widget", () => {
  const state = (): WidgetState => ({
    w1: anywidget({ value: 3, widget_id: "my_counter", _css: ".c { color: red; }" }),
  });

  it("gets { model, el, host } with host.protocol 1 and a model_id", async () => {
    const ws = state();
    ws.w1.state!._esm = `
      export default {
        initialize(args) { __log.push(["init-args", Object.keys(args).sort(), args.host.protocol]); },
        render(args) { __log.push(["render-args", Object.keys(args).sort(), args.host.protocol, args.model.model_id]); },
      };`;
    const { model, host } = await mount(ws, exportPage(ws, ["w1"]).w1);
    expect(log).toEqual([
      ["init-args", ["host", "model"], 1],
      ["render-args", ["el", "host", "model"], 1, "w1"],
    ]);
    expect(host.protocol).toBe(1);
    expect(model.model_id).toBe("w1");
  });

  it("keeps _-prefixed keys readable: _esm, _css, _anywidget_id", async () => {
    const ws = state();
    const { model } = await mount(ws, exportPage(ws, ["w1"]).w1);
    expect(model.get("_esm")).toBe(COUNTER_ESM);
    expect(model.get("_css")).toBe(".c { color: red; }");
    expect(model.get("_anywidget_id")).toBe("tests.Counter");
  });

  it("puts its CSS in the shadow root, once", async () => {
    const ws = state();
    const page = exportPage(ws, ["w1"]);
    const { shadow, reg, model } = await mount(ws, page.w1);
    await reg.renderInto(model, shadow.appendChild(document.createElement("div")));
    const styles = shadow.querySelectorAll("style");
    expect(styles).toHaveLength(1);
    expect(styles[0].textContent).toBe(".c { color: red; }");
  });

  it("hydrates its buffers", async () => {
    const ws = state();
    ws.w1.state!.table = [null];
    ws.w1.state!.blob = null;
    ws.w1.buffers = [
      { path: ["table", 0], data: "AAECAwQF", encoding: "base64" },
      { path: ["blob"], data: "AAEC", encoding: "base64" },
    ];
    const { model } = await mount(ws, exportPage(ws, ["w1"]).w1);
    expect(model.get("table")[0].byteLength).toBe(6);
    expect(model.get("blob").byteLength).toBe(3);
  });

  it("is one model for two views: state, listeners and messages are shared", async () => {
    const ws = state();
    const page = exportPage(ws, ["w1"]);
    const first = await mount(ws, page.w1);
    const second = await mount(ws, page.w1);
    expect(second.model).toBe(first.model);
    // initialize ran once for the model, render once per view.
    expect(log.filter((e) => e[0] === "initialize")).toHaveLength(1);
    expect(log.filter((e) => e[0] === "render")).toHaveLength(2);
  });

  it("an object returned by initialize is not handed to the theme as a cleanup", async () => {
    const ws = state();
    ws.w1.state!._esm = `export default { initialize() { return { api: 1 }; }, render() {} };`;
    const esm = ws.w1.state!._esm as string;
    const args = { model: themeModel(exportPage(ws, ["w1"]).w1), el: document.createElement("div") };
    const fromInitialize = await initializeStaticWidget(esm, args);
    const fromRender = await renderStaticWidget(esm, args);
    expect(typeof fromInitialize).toBe("function");
    expect(typeof fromRender).toBe("function");
    expect(() => {
      fromRender();
      fromInitialize();
    }).not.toThrow();
    // Deprecated 0.3 API: the object is still offered as the widget's exports.
    expect((await registry().host.getWidget("w1")).exports).toEqual({ api: 1 });
  });

  it("supports a default export that is a function returning the widget", async () => {
    const ws = state();
    ws.w1.state!._esm = `export default async () => ({ render({ el }) { el.textContent = "made"; } });`;
    const { el } = await mount(ws, exportPage(ws, ["w1"]).w1);
    expect(el.textContent).toBe("made");
  });
});

describe("host.getModel", () => {
  const state = (): WidgetState => ({
    a: anywidget({ value: 1, widget_id: "first" }),
    b: anywidget({ value: 2, widget_id: "second" }),
  });

  it("resolves a model id, an IPY_MODEL_ string and a widget_id to the same object", async () => {
    const ws = state();
    const { host, model } = await mount(ws, exportPage(ws, ["a"]).a);
    expect(await host.getModel("a")).toBe(model);
    expect(await host.getModel("IPY_MODEL_a")).toBe(model);
    expect(await host.getModel("first")).toBe(model);
  });

  it("waits for a widget that registers later", async () => {
    const ws = state();
    const page = exportPage(ws, ["a", "b"]);
    const { host } = await mount(ws, page.a);
    const pending = host.getModel("second");
    const late = await mount(ws, page.b);
    expect(await pending).toBe(late.model);
  });

  it("rejects after the timeout when the page has no such model", async () => {
    const ws = state();
    const { host } = await mount(ws, exportPage(ws, ["a"]).a);
    await expect(host.getModel("nope", { timeout: 10 })).rejects.toThrow(/no model on this page/);
  });
});

describe("widget references", () => {
  // `panel` references `target` through a trait; `target` is also displayed.
  const PANEL_ESM = `
    export default {
      async render({ model, el, host }) {
        const ref = model.get("target");
        const viaManager = await model.widget_manager.get_model(ref.slice("IPY_MODEL_".length));
        const viaHost = await host.getModel(ref);
        __log.push(["panel", ref, viaManager === viaHost, viaManager.model_id]);
        globalThis.__target = viaManager;
      },
    };`;
  const state = (): WidgetState => ({
    target: anywidget({ value: 1 }),
    panel: anywidget({ target: "IPY_MODEL_target" }, PANEL_ESM),
  });

  for (const order of [["target", "panel"], ["panel", "target"], ["panel"]]) {
    it(`reference and displayed widget are one object (mounted: ${order.join(", ")})`, async () => {
      const ws = state();
      const page = exportPage(ws, order);
      const mounted: Record<string, Awaited<ReturnType<typeof mount>>> = {};
      for (const id of order) mounted[id] = await mount(ws, page[id]);

      // The trait is still the reference string, as in live anywidget.
      expect(log.find((e) => e[0] === "panel")).toEqual(["panel", "IPY_MODEL_target", true, "target"]);
      const target = (globalThis as any).__target as Model;
      expect(target).toBe(mounted.panel.reg.get("target"));
      if (mounted.target) expect(target).toBe(mounted.target.model);

      // set / on / custom message through the reference reach every holder.
      const seen: any[] = [];
      mounted.panel.reg.get("target")!.on("change:value", () => seen.push("change"));
      mounted.panel.reg.get("target")!.on("msg:custom", (content) => seen.push(content));
      target.set("value", 99);
      target.trigger("msg:custom", { type: "ping" }, []);
      expect(seen).toEqual(["change", { type: "ping" }]);
    });
  }

  it("widget_manager.get_model waits for a model another widget brings", async () => {
    const ws: WidgetState = {
      a: anywidget({ value: 1 }),
      b: anywidget({ value: 2 }),
    };
    const page = exportPage(ws, ["a", "b"]);
    const first = await mount(ws, page.a);
    const pending = first.model.widget_manager.get_model("b");
    const second = await mount(ws, page.b);
    expect(await pending).toBe(second.model);
  });

  it("referenced models keep their buffers and identity fields", async () => {
    const ws: WidgetState = {
      map: anywidget({ layers: ["IPY_MODEL_layer"] }),
      layer: {
        model_module: "@jupyter-widgets/base",
        model_name: "LayerModel",
        state: { table: [null], _layer_type: "scatter" },
        buffers: [{ path: ["table", 0], data: "AAECAwQF", encoding: "base64" }],
      },
    };
    const { host } = await mount(ws, exportPage(ws, ["map"]).map);
    const layer = await host.getModel("layer");
    expect(layer.get("table")[0].byteLength).toBe(6);
    expect(layer.name).toBe("LayerModel");
    expect(layer.get("_layer_type")).toBe("scatter");
    expect(layer.widget_manager).toBe((await host.getModel("map")).widget_manager);
  });
});

describe("host.renderChild", () => {
  const CHILD_ESM = (name: string) => `
    export default {
      initialize({ model }) { __log.push(["child-init", model.model_id]); },
      render({ model, el, host }) {
        el.textContent = "${name}:" + model.get("value") + ":" + host.protocol;
        return () => __log.push(["child-dispose", model.model_id]);
      },
    };`;
  const ROW_ESM = `
    export default {
      async render({ model, el, host }) {
        globalThis.__disposers = [];
        for (const ref of model.get("children")) {
          const cell = el.appendChild(document.createElement("div"));
          globalThis.__disposers.push(await host.renderChild(ref, cell));
        }
      },
    };`;
  // Two different stylesheets of the SAME length (the 0.3 de-dupe bug).
  const state = (): WidgetState => ({
    row: anywidget({ children: ["IPY_MODEL_c1", "IPY_MODEL_c2"] }, ROW_ESM),
    c1: anywidget({ value: 1, _css: ".a { color: red }" }, CHILD_ESM("one")),
    c2: anywidget({ value: 2, _css: ".b { color: tan }" }, CHILD_ESM("two")),
  });

  it("renders each child, injects each child's CSS, and returns a dispose", async () => {
    const ws = state();
    const { el, shadow } = await mount(ws, exportPage(ws, ["row"]).row);
    expect(Array.from(el.children).map((c) => c.textContent)).toEqual(["one:1:1", "two:2:1"]);
    const css = Array.from(shadow.querySelectorAll("style")).map((s) => s.textContent);
    expect(css.sort()).toEqual([".a { color: red }", ".b { color: tan }"]);

    for (const dispose of (globalThis as any).__disposers) dispose();
    expect(log.filter((e) => e[0] === "child-dispose")).toEqual([
      ["child-dispose", "c1"],
      ["child-dispose", "c2"],
    ]);
  });

  it("runs a child's initialize once, however often it is rendered", async () => {
    const ws = state();
    const { host } = await mount(ws, exportPage(ws, ["row"]).row);
    await host.renderChild("IPY_MODEL_c1", document.createElement("div"));
    await host.renderChild("c1", document.createElement("div"));
    expect(log.filter((e) => e[0] === "child-init" && e[1] === "c1")).toHaveLength(1);
  });

  it("rejects for a model that is not an anywidget", async () => {
    const ws: WidgetState = {
      row: anywidget({ children: ["IPY_MODEL_plain"] }, `export default { render() {} };`),
      plain: { model_module: "@jupyter-widgets/controls", model_name: "IntSliderModel", state: { value: 1 } },
    };
    const { host } = await mount(ws, exportPage(ws, ["row"]).row);
    await expect(host.renderChild("plain", document.createElement("div"))).rejects.toThrow(/no _esm/);
  });
});

describe("widgets that are not displayed", () => {
  // `linker` is created but never displayed; it copies a → b in its initialize.
  const LINKER_ESM = `
    export default {
      async initialize({ model, host }) {
        const [a, b] = await Promise.all(model.get("ends").map((ref) => host.getModel(ref)));
        const copy = () => b.set("value", a.get("value"));
        a.on("change:value", copy);
        __log.push(["linker-init", model.model_id]);
        return () => { a.off("change:value", copy); __log.push(["linker-cleanup"]); };
      },
    };`;
  const state = (): WidgetState => ({
    a: anywidget({ value: 1 }),
    b: anywidget({ value: 2 }),
    linker: anywidget({ ends: ["IPY_MODEL_a", "IPY_MODEL_b"] }, LINKER_ESM),
    helper: anywidget({ note: "IPY_MODEL_note" }, `export default {};`),
    note: { model_module: "@jupyter-widgets/base", model_name: "NoteModel", state: { text: "hi" } },
    unrelated: { model_module: "@jupyter-widgets/controls", model_name: "IntSliderModel", state: {} },
  });

  it("travel on one displayed widget, with what they reference, without repeating shipped models", () => {
    const ws = state();
    const page = exportPage(ws, ["a", "b"]);
    expect(Object.keys(page.a._myst_page_models!).sort()).toEqual(["helper", "linker", "note"]);
    expect(page.b._myst_page_models).toBeUndefined();
  });

  it("run initialize once and can reach displayed widgets", async () => {
    const ws = state();
    const page = exportPage(ws, ["a", "b"]);
    const a = await mount(ws, page.a);
    const b = await mount(ws, page.b);
    await mount(ws, page.a); // a second view of `a` must not re-run anything
    await flush();
    expect(log.filter((e) => e[0] === "linker-init")).toEqual([["linker-init", "linker"]]);

    a.model.set("value", 41);
    expect(b.model.get("value")).toBe(41);
    expect((await a.host.getModel("note")).get("text")).toBe("hi");
  });
});

describe("jslink / jsdlink", () => {
  const state = (): WidgetState => ({
    a: anywidget({ value: 1 }),
    b: anywidget({ value: 2 }),
    c: anywidget({ value: 3 }),
    both: {
      model_module: "@jupyter-widgets/controls",
      model_name: "LinkModel",
      state: { source: ["IPY_MODEL_a", "value"], target: ["IPY_MODEL_b", "value"] },
    },
    oneWay: {
      model_module: "@jupyter-widgets/controls",
      model_name: "DirectionalLinkModel",
      state: { source: ["IPY_MODEL_b", "value"], target: ["IPY_MODEL_c", "value"] },
    },
  });

  for (const order of [["a", "b", "c"], ["c", "b", "a"]]) {
    it(`binds when both ends exist (mounted: ${order.join(", ")})`, async () => {
      const ws = state();
      const page = exportPage(ws, ["a", "b", "c"]);
      const m: Record<string, Model> = {};
      for (const id of order) m[id] = (await mount(ws, page[id])).model;

      // Binding starts by pushing source → target.
      expect([m.a.get("value"), m.b.get("value"), m.c.get("value")]).toEqual([1, 1, 1]);

      m.a.set("value", 5); // jslink forward, then jsdlink onward
      expect([m.b.get("value"), m.c.get("value")]).toEqual([5, 5]);
      m.b.set("value", 6); // jslink backward
      expect(m.a.get("value")).toBe(6);
      m.c.set("value", 7); // jsdlink is one-way
      expect(m.b.get("value")).toBe(6);
    });
  }
});

describe("lifetime", () => {
  const CLEANUP_ESM = `
    export default {
      initialize({ model }) {
        __log.push(["initialize", model.model_id]);
        return () => __log.push(["initialize-cleanup", model.model_id]);
      },
      render({ model }) { return () => __log.push(["render-cleanup", model.model_id]); },
    };`;
  const state = (): WidgetState => ({
    w: anywidget({ value: 1 }, CLEANUP_ESM),
    hidden: anywidget({}, CLEANUP_ESM),
  });

  it("a remount reuses the model: state survives, initialize does not run again", async () => {
    vi.useFakeTimers();
    const ws = state();
    const page = exportPage(ws, ["w"]);
    const first = await mount(ws, page.w);
    first.model.set("value", 2);
    await first.unmount();
    expect(log).toContainEqual(["render-cleanup", "w"]);

    vi.advanceTimersByTime(TEARDOWN_GRACE_MS / 2);
    const second = await mount(ws, page.w);
    expect(second.model).toBe(first.model);
    expect(second.model.get("value")).toBe(2);
    vi.advanceTimersByTime(TEARDOWN_GRACE_MS * 2); // the pending teardown was cancelled
    expect(log.filter((e) => e[0] === "initialize" && e[1] === "w")).toHaveLength(1);
    expect(log.filter((e) => e[0] === "initialize-cleanup")).toHaveLength(0);
  });

  it("tears the page down after its last widget unmounts: cleanups run, models go", async () => {
    vi.useFakeTimers();
    const ws = state();
    const page = exportPage(ws, ["w"]);
    const one = await mount(ws, page.w);
    const two = await mount(ws, page.w);
    await vi.advanceTimersByTimeAsync(0); // let the non-displayed widget initialize
    const scope = registryScope(document.baseURI);

    await one.unmount();
    vi.advanceTimersByTime(TEARDOWN_GRACE_MS * 2);
    expect(window.__myst_anywidget_hosts!.has(scope)).toBe(true); // one view still mounted

    await two.unmount();
    vi.advanceTimersByTime(TEARDOWN_GRACE_MS + 1);
    expect(log.filter((e) => e[0] === "initialize-cleanup").sort()).toEqual([
      ["initialize-cleanup", "hidden"],
      ["initialize-cleanup", "w"],
    ]);
    expect(window.__myst_anywidget_hosts!.has(scope)).toBe(false);

    // Coming back builds the page afresh from the exported state.
    const again = await mount(ws, page.w);
    expect(again.model).not.toBe(one.model);
    expect(again.model.get("value")).toBe(1);
  });

  it("arriving on another page tears down an idle page at once", async () => {
    const ws = state();
    const page = exportPage(ws, ["w"]);
    const first = await mount(ws, page.w);
    const scope = registryScope(document.baseURI);
    await first.unmount();

    window.history.replaceState(null, "", "/another-page");
    await mount(ws, page.w);
    expect(window.__myst_anywidget_hosts!.has(scope)).toBe(false);
    expect(Array.from(window.__myst_anywidget_hosts!.keys())).toEqual([registryScope(document.baseURI)]);
  });
});

describe("page weight: shared _esm/_css text", () => {
  it("is stored once per payload and restored on the model", async () => {
    const ws: WidgetState = {
      row: anywidget({ children: ["IPY_MODEL_c1", "IPY_MODEL_c2"] }, `export default {};`),
      c1: anywidget({ value: 1, _css: ".same {}" }),
      c2: anywidget({ value: 2, _css: ".same {}" }),
    };
    const payload = exportPage(ws, ["row"]).row;
    expect(Object.values(payload._myst_texts!).sort()).toEqual([".same {}", COUNTER_ESM].sort());
    expect(JSON.stringify(payload).split("initialize-cleanup").length - 1).toBe(1);
    // The notebook's own state is left alone.
    expect(ws.c1.state!._esm).toBe(COUNTER_ESM);

    const { host } = await mount(ws, payload);
    expect((await host.getModel("c2")).get("_esm")).toBe(COUNTER_ESM);
    expect((await host.getModel("c2")).get("_css")).toBe(".same {}");
  });
});

// ---- registry scope, and what 0.3 consumers still rely on ----

describe("registry scope ignores query string and fragment", () => {
  it("strips ?query and #fragment, keeps origin + path", () => {
    expect(registryScope("https://example.org/docs/page")).toBe("https://example.org/docs/page");
    expect(registryScope("https://example.org/docs/page#section-2")).toBe("https://example.org/docs/page");
    expect(registryScope("https://example.org/docs/page?fullscreen=map_1")).toBe("https://example.org/docs/page");
    expect(registryScope("https://example.org/docs/page?x=1#y")).toBe("https://example.org/docs/page");
    expect(registryScope("https://example.org/docs/other")).toBe("https://example.org/docs/other");
    expect(registryScope(undefined)).toBe("default");
  });

  it("returns the same registry before and after a hash or query change", () => {
    const before = registry();
    window.history.replaceState(null, "", location.pathname + "#heading");
    expect(registry()).toBe(before);
    window.history.replaceState(null, "", location.pathname + "?fullscreen=w1");
    expect(registry()).toBe(before);
    window.history.replaceState(null, "", "/somewhere-else");
    expect(registry()).not.toBe(before);
  });
});

describe("deprecated 0.3 surface (kept for one minor version)", () => {
  it("the page-global registry still answers get / filter / all with the canonical models", async () => {
    const ws: WidgetState = {
      map: anywidget({ layers: ["IPY_MODEL_layer"], widget_id: "map_1" }),
      layer: { model_module: "@jupyter-widgets/base", model_name: "LayerModel", state: { visible: true } },
    };
    const { model } = await mount(ws, exportPage(ws, ["map"]).map);
    // How manywidgets <= 0.3.0 finds models.
    const reg: any = Array.from((globalThis as any).__myst_anywidget_hosts.values())[0];
    expect(reg.get("map_1")).toBe(model);
    expect(reg.filter((m: any) => m.model_id === "layer")).toEqual([reg.get("layer")]);
    expect(reg.all().map((m: any) => m.model_id).sort()).toEqual(["layer", "map"]);

    const layer = reg.get("layer");
    const got: any[] = [];
    layer.on("msg:custom", (content: any) => got.push(content));
    layer.receiveCustomMessage({ type: "fly-to" }, []);
    layer.set("visible", false);
    layer.save_changes();
    expect(got).toEqual([{ type: "fly-to" }]);
  });

  it("host.waitForModel and host.getWidget still work", async () => {
    const ws: WidgetState = { w: anywidget({ value: 4, widget_id: "the_widget" }) };
    const { host, model } = await mount(ws, exportPage(ws, ["w"]).w);
    expect(await host.waitForModel("the_widget", { timeout: 50 })).toBe(model);
    const widget = await host.getWidget("the_widget");
    const el = document.createElement("div");
    await widget.render({ el });
    expect(el.textContent).toBe("4");
    await expect(host.getWidget("nope")).rejects.toThrow(/unknown widget/);
  });
});

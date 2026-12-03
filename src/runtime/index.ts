// Runtime for MyST static anywidget exports.
//
// This module is bundled to a string at build time (scripts/build.mjs) and
// prepended to every generated wrapper module. The MyST theme imports a wrapper
// per displayed widget and calls its `initialize({ model })` and
// `render({ model, el })` with its own model object. We use that object only as
// the source of the initial state: the widget's code receives the page's
// canonical model for that widget (see registry.ts) and a `host`.

import type { Model } from "./model.js";
import { registry, type Registry } from "./registry.js";

interface ThemeArgs {
  model: { get(key: string): any };
  el: Element;
}

const adopted = new WeakMap<object, { reg: Registry; model: Model }>();

function adopt(esm: string, args: ThemeArgs): { reg: Registry; model: Model } {
  let entry = adopted.get(args.model);
  if (!entry) {
    const reg = registry();
    entry = { reg, model: reg.adoptRoot(args.model, esm) };
    adopted.set(args.model, entry);
  }
  return entry;
}

// Resolves to a function the theme calls when the view unmounts.
export async function initializeStaticWidget(esm: string, args: ThemeArgs): Promise<() => void> {
  const { reg, model } = adopt(esm, args);
  const release = reg.hold();
  try {
    await reg.ensureWidget(model);
  } catch (e) {
    release();
    throw e;
  }
  return release;
}

export async function renderStaticWidget(esm: string, args: ThemeArgs): Promise<() => void> {
  const { reg, model } = adopt(esm, args);
  return reg.renderInto(model, args.el);
}

// Pure-logic helpers that read the notebook's widget-state map. No I/O.

import { IPY_MODEL_PREFIX, TEXT_REF_PREFIX } from "../constants.js";
import type {
  InitialModel,
  JsLink,
  SubModelBundle,
  SubModelEntry,
  WidgetState,
  WidgetStateEntry,
} from "../types.js";

// Returns the list of model_ids reachable via IPY_MODEL_<id> strings, walking
// nested arrays/objects.
export function collectIpyRefs(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    if (value.startsWith(IPY_MODEL_PREFIX)) out.push(value.slice(IPY_MODEL_PREFIX.length));
    return out;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectIpyRefs(v, out);
    return out;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectIpyRefs(v, out);
    return out;
  }
  return out;
}

// Walk children of a container (jupyter-widgets/controls VBox/HBox) to find the
// first descendant whose state has `_anywidget_id`. Returns its model_id, or null.
export function findAnywidgetDescendant(
  modelId: string,
  widgetState: WidgetState,
  visited: Set<string> = new Set(),
): string | null {
  if (visited.has(modelId)) return null;
  visited.add(modelId);
  const entry = widgetState[modelId];
  if (!entry) return null;
  if (entry.model_module === "anywidget") return modelId;
  const children = (entry.state as any)?.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      if (typeof child === "string" && child.startsWith(IPY_MODEL_PREFIX)) {
        const found = findAnywidgetDescendant(
          child.slice(IPY_MODEL_PREFIX.length),
          widgetState,
          visited,
        );
        if (found) return found;
      }
    }
  }
  return null;
}

// Scan top-level state for LinkModel/DirectionalLinkModel entries produced by
// widgets.jslink / widgets.jsdlink. These are siblings of the cell-output roots,
// so buildSubModels' BFS never finds them; we surface them here so the plugin
// can synthesize a client-side binding without a connector widget.
export function collectJsLinks(widgetState: WidgetState): JsLink[] {
  const out: JsLink[] = [];
  for (const [id, entry] of Object.entries(widgetState)) {
    const name = entry?.model_name;
    if (name !== "LinkModel" && name !== "DirectionalLinkModel") continue;
    const src = (entry.state as any)?.source;
    const tgt = (entry.state as any)?.target;
    if (!Array.isArray(src) || src.length !== 2) continue;
    if (!Array.isArray(tgt) || tgt.length !== 2) continue;
    const [sourceRef, sourceAttr] = src;
    const [targetRef, targetAttr] = tgt;
    if (typeof sourceRef !== "string" || !sourceRef.startsWith(IPY_MODEL_PREFIX)) continue;
    if (typeof targetRef !== "string" || !targetRef.startsWith(IPY_MODEL_PREFIX)) continue;
    out.push({
      id,
      bidirectional: name === "LinkModel",
      sourceId: sourceRef.slice(IPY_MODEL_PREFIX.length),
      sourceAttr,
      targetId: targetRef.slice(IPY_MODEL_PREFIX.length),
      targetAttr,
    });
  }
  return out;
}

export function isAnywidget(entry: WidgetStateEntry | undefined): boolean {
  return !!entry && entry.model_module === "anywidget" && !!(entry.state as any)?._esm;
}

// Collect every widget reachable from `seeds` via IPY_MODEL_<id> strings into a
// flat bundle, skipping (and not walking through) the ids in `skip`.
function collectBundle(
  seeds: string[],
  widgetState: WidgetState,
  skip: Iterable<string>,
): SubModelBundle {
  const out: SubModelBundle = {};
  const queue = [...seeds];
  const seen = new Set<string>(skip);
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = widgetState[id];
    if (!entry) continue;
    out[id] = {
      state: entry.state ?? {},
      buffers: entry.buffers ?? [],
      model_module: entry.model_module,
      model_name: entry.model_name,
    };
    queue.push(...collectIpyRefs(entry.state));
  }
  return out;
}

// Build a flat sub-model bundle: every widget reachable transitively from rootId
// via IPY_MODEL_<id> strings. rootId itself is NOT included (its state lives in
// node.model).
export function buildSubModels(rootId: string, widgetState: WidgetState): SubModelBundle {
  return collectBundle(collectIpyRefs(widgetState[rootId]?.state), widgetState, [rootId]);
}

// The anywidget models no displayed widget reaches (a link or controller widget
// that is created but never shown), plus what they reference. `shipped` holds
// the ids that already travel with a displayed widget; they are not repeated.
export function buildPageModels(widgetState: WidgetState, shipped: Iterable<string>): SubModelBundle {
  const seeds = Object.keys(widgetState).filter((id) => isAnywidget(widgetState[id]));
  return collectBundle(seeds, widgetState, shipped);
}

// Several models of one class carry the same `_esm`/`_css` text. Within one
// widget's payload, store each repeated text once under `_myst_texts` and leave
// a reference in its place. `hash` names the text.
export function shareRepeatedTexts(model: InitialModel, hash: (text: string) => string): void {
  const bundles = [model._myst_submodels, model._myst_page_models];
  const count = new Map<string, number>();
  const eachText = (visit: (entry: SubModelEntry, key: string, text: string) => void) => {
    for (const bundle of bundles) {
      for (const entry of Object.values(bundle ?? {})) {
        for (const key of ["_esm", "_css"]) {
          const text = entry.state[key];
          if (typeof text === "string" && text.length > 0) visit(entry, key, text);
        }
      }
    }
  };
  eachText((_entry, _key, text) => count.set(text, (count.get(text) ?? 0) + 1));
  const texts: Record<string, string> = {};
  eachText((entry, key, text) => {
    if ((count.get(text) ?? 0) < 2) return;
    const name = hash(text);
    texts[name] = text;
    // Copy before editing: the state object is shared with the notebook's widget state.
    entry.state = { ...entry.state, [key]: TEXT_REF_PREFIX + name };
  });
  if (Object.keys(texts).length > 0) model._myst_texts = texts;
}

// Build the AST `node.model` payload: the root widget's state, plus our private
// _myst_* keys for the runtime to consume.
export function buildInitialModel(
  rootId: string,
  widgetState: WidgetState,
  links: JsLink[] = [],
): InitialModel {
  const rootEntry = widgetState[rootId];
  if (!rootEntry) return {};
  const state = rootEntry.state || {};
  const model: InitialModel = {};
  for (const [key, value] of Object.entries(state)) {
    // The widget's code and CSS travel separately (wrapper module, _myst_css_text).
    if (key === "_esm" || key === "_css") continue;
    model[key] = value; // IPY_MODEL_<id> strings stay as they are, as in live anywidget
  }
  // The theme's model only offers get(key), so the runtime needs the key list.
  model._myst_state_keys = Object.keys(model);
  model._myst_buffers = rootEntry.buffers ?? [];
  model._myst_submodels = buildSubModels(rootId, widgetState);
  if (links.length > 0) model._myst_links = links;
  model._myst_root_id = rootId;
  if ((state as any)._anywidget_id) model._myst_anywidget_id = (state as any)._anywidget_id;
  return model;
}

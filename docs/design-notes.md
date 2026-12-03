# `anywidget-static-export.mjs` — what's actually happening here

> Ported verbatim from the origin repo
> [`developmentseed/anywidget-experiments`](https://github.com/developmentseed/anywidget-experiments).
> File references below (e.g. `src/runtime/…` paths, `docs/upstream-*.md`) point at
> that repo's layout; the detailed upstream-bug write-ups it mentions live there.

This is a `mystmd` AST-transform plugin that makes notebook-cell anywidget outputs
render in MyST's static HTML build. The default `myst-theme` pipeline strips
widgets and shows a kernel-required "Loading…" placeholder; this plugin rewrites
those output nodes into `anywidget`-typed nodes the `@myst-theme/anywidget`
renderer already knows how to mount, with extra pieces bolted on for binary
buffers and cross-widget references.

The high-level shape is roughly fine. The implementation, however, is held
together by a stack of workarounds against quirks in three different upstreams
(mystmd, myst-theme, `@jupyter-widgets/base`) plus one quirk of how lonboard
ships its frontend. Each of those workarounds is documented below so the
next person reading this can tell which lines are load-bearing and which are
incidental.

If you only want a five-second summary: notebook outputs go in → `anywidget`
AST nodes come out, with `_esm` source wrapped by a small runtime that plays the
part of Jupyter's widget manager: it keeps one model object per widget per page,
hydrates Parquet/binary buffers from base64 into `DataView`s, and answers
`widget_manager.get_model` from the exported model graph. That's it. Everything
else is the cost of getting that to work in practice.

> **Changed in 0.4.** The runtime no longer patches the theme's `MystAnyModel`.
> It reads the initial state from it and hands the widget its own model object
> (`src/runtime/model.ts`), one per model id per page. Hacks #4 and #6 below are
> therefore history; they are kept because they explain why the theme's model is
> not used. The current behaviour is described in
> [Models and the host](#models-and-the-host-04).

---

## How this fits into the build

```
notebook (.ipynb)
   │   contains executed widget state with binary buffers
   │   only if you ran nbclient (see prebuild script in package.json);
   │   JLab "Save Widget State" silently strips buffers — see
   │   docs/upstream-widget-buffer-serialization.md.
   ▼
mystmd reads the notebook, builds an AST, runs project-stage plugins
   │
   ▼
plugins/anywidget-static-export.mjs   ← us
   │   For each cell-output node carrying widget-view+json:
   │     1. Resolve the model_id, walking into VBox/HBox containers if needed.
   │     2. Read the source notebook's metadata.widgets and pull
   │        the root widget + every transitively-referenced sub-model.
   │     3. Wrap the widget's _esm with the shim (see below).
   │     4. Mutate the AST node into {type:'anywidget', esm, model, ...}.
   │   The runtime shim lives inside the wrapped _esm string.
   ▼
mystmd's transformWidgetStaticAssetsToDisk copies referenced ESM files into
_build/html/build/<hash>-<hash>.mjs and rewrites node.esm to that URL.
   │   We do NOT use this for CSS — see hack #5.
   ▼
@myst-theme/anywidget renders <AnyWidgetRenderer> in the browser:
attaches a shadow DOM, dynamically imports node.esm, calls
initialize/render({model, el}). Our shim intercepts both.
```

`npm run prebuild` (in `package.json`) runs `jupyter nbconvert --execute --inplace`
on the lonboard demo notebook. This is required because mystmd's own executor
drops widget comm messages — see `docs/upstream-mystmd-comm-capture.md`.

---

## The hacks, indexed

| # | What                                              | Why                                                                 | Upstream-able? |
|---|---------------------------------------------------|---------------------------------------------------------------------|----------------|
| 1 | Walk into VBox/HBox to find anywidget descendant  | Lonboard's `Map` displays as a VBox; cell output points to the VBox | Probably myst-theme could surface this              |
| 2 | Bundle `_myst_submodels` recursively              | Lonboard `Map` references its layers via `IPY_MODEL_<id>`           | No — needed by widget protocol                      |
| 3 | Inline buffers as base64 + JS port of `put_buffers` | `metadata.widgets` is JSON-only; binary lives in a parallel `buffers` array | Mostly upstream-able  |
| 4 | (until 0.3) `Object.defineProperty` to install `widget_manager` | `MystAnyModel` exposes `widget_manager` as a getter-only prop that throws | Yes, see below                                |
| 5 | Inline CSS as `<style>` in shadow root, not `<link>` in `el` | React `createRoot()` wipes children; `<link>` injected by renderer dies | Yes, see below                                |
| 6 | (until 0.3) No-op `model.off`, `model.send`, `model.save_changes` | `MystAnyModel` stubs them all to throw "not implemented yet"          | Yes — small upstream PR                            |
| 7 | Standalone wrapper module around untouched widget ESM | The static host must intercept `initialize`/`render` without rewriting user code | Yes — belongs in the asset pipeline               |
| 8 | What goes into `node.model` (state minus `_esm`/`_css`, refs kept as strings) | The code travels in the wrapper; references resolve in the browser | No                                                |
| 9 | Pre-execute notebook with nbclient to capture buffers | mystmd's executor drops comm messages                              | Yes — see docs/upstream-mystmd-comm-capture.md     |

Pick one number, ctrl-F it below.

---

### Hack #1 — VBox/HBox container unwrap

**File**: `findAnywidgetDescendant` in `anywidget-static-export.mjs`.

When you do `m  # display the map` in a notebook cell, lonboard's `Map`
doesn't display as itself — its `_repr_mimebundle_` (or rather, ipywidgets'
default display logic) wraps it in a `VBoxModel` whose `children` includes the
Map and a status footer. The cell-output's `widget-view+json` therefore points
to the VBox's `model_id`, not the Map's. The VBox is `@jupyter-widgets/controls`
not `anywidget`, and has no `_esm` of its own — nothing to mount.

We walk `state.children` recursively until we find a model whose `model_module === "anywidget"`,
emit the `anywidget` node for *that*, and lose any sibling children (status
footers, controls). Acceptable for now; not generally correct.

**Better long-term**: `@myst-theme/anywidget` could expose a hook for a
container renderer that mounts each anywidget child individually.

### Hack #2 — Sub-model bundling

**File**: `buildSubModels` + `node.model._myst_submodels` in `anywidget-static-export.mjs`.

Lonboard's Map's frontend code does `await widget_manager.get_model(layerId)`
to pull each layer's model — that's how the widget protocol works.
Layer widgets are separate models (`@jupyter-widgets/base`, not anywidget) with
their own state and their own buffers. So in addition to the root widget's
state, we have to ship every transitively-referenced sub-model too.

`buildSubModels(rootId, widgetState)` BFS-walks `IPY_MODEL_<id>` strings (any
that appear in the root's state or any transitive sub-model's state) and
returns a flat `{id: {state, buffers, model_module, model_name}}` map. We stash
that under `node.model._myst_submodels`. The runtime creates one model per id
from the first bundle that brings it, and `widget_manager.get_model(id)` resolves
to that model.

Anywidget models that no displayed widget reaches (a link or controller widget
that is created but never shown) are collected the same way by `buildPageModels`
and attached, as `_myst_page_models`, to **one** displayed widget per page. Models
already travelling with a displayed widget are not repeated there.

**Page weight**: For our demo, six sub-models came along: layers, basemap,
NavigationControl, ScaleControl, FullscreenControl, layout. The bundling is
recursive — if a layer references another widget, that gets pulled in too.
Watch this if pages get heavy. A model referenced by several displayed widgets
is bundled with each of them (so each works on its own), and a notebook saved
from a long interactive session exports every anywidget still alive in the
kernel, displayed or not; execute notebooks top to bottom (nbclient) to avoid
shipping stale ones. One thing is de-duplicated: within one widget's payload, an
`_esm` or `_css` text shared by several bundled models (ten children of one
class) is stored once under `_myst_texts` (`shareRepeatedTexts`).

### Hack #3 — Buffer hydration via base64 + `put_buffers` port

**File**: `__mystApplyBuffers` / `__mystPutBuffers` / `__mystBase64ToArrayBuffer` in `anywidget-static-export.mjs` (the SHIM_HEADER).

The widget protocol stores binary data (lonboard ships Apache Parquet bytes per
record-batch via the `table` trait) out-of-band. In `metadata.widgets`, this
becomes `state.table = [null]` plus a sibling `buffers: [{path: ['table', 0], data: '<base64>', encoding: 'base64'}]`.
The browser-side widget runtime is supposed to splice `DataView`s back into
state at the `path` locations before `render()` runs.

We port `put_buffers` (~20 LOC) from `@jupyter-widgets/base/src/utils.ts`.
The implementation is straightforward; the *reason it's needed at all* is the
real story — see `docs/upstream-widget-buffer-serialization.md`.

Since 0.4 this runs in one place, the `Model` constructor
(`src/runtime/model.ts`): copy the JSON skeleton of the state, then splice the
`DataView`s in. Displayed widgets and referenced models go through the same code.

### Hack #4 — Object.defineProperty for `widget_manager` (history: not needed since 0.4)

**File**: `__mystSetupModel` in `anywidget-static-export.mjs`.

```js
Object.defineProperty(model, 'widget_manager', {
  configurable: true,
  writable: true,
  value: wm,
});
```

`MystAnyModel` (the runtime model class in `@myst-theme/anywidget`) defines
`widget_manager` as a **getter-only** property on the prototype:

```js
get widget_manager(){throw new Error("MystAnyModel.widget_manager does not exist.")}
```

A plain `model.widget_manager = wm` is silently ignored (no setter; non-strict
mode). The fix is to install a **data property on the instance** that shadows
the prototype getter via `defineProperty`. We spent ~30 minutes on this one
specifically because the assignment looked like it should work.

**Upstream fix**: change the prototype to allow a setter, or have
`MystAnyModel`'s constructor accept a `widgetManager` option.

### Hack #5 — CSS injected as `<style>` into shadow root, not `<link>` into `el`

**File**: `__mystEnsureShadowCss` + `node.model._myst_css_text` in `anywidget-static-export.mjs`.

The longest detective story in the file. Documented in detail in
`docs/lonboard-shadow-dom-height.md`. TL;DR:

- `@myst-theme/anywidget` renderer appends a `<link rel="stylesheet">` *into the
  user's render-target div `R`*, then calls `user.render({model, el: R})`.
- Lonboard's render uses React `createRoot(R).render(...)`, which wipes `R`'s
  children. The link goes with them.
- Tailwind utility classes (`.h-full`, `.w-full`, `.flex`) baked into lonboard's
  HTML now don't apply. Deck.gl's container can't compute its height correctly
  and grows unboundedly to ~234,000 pixels.

We bypass the renderer's CSS injection entirely (deliberately don't set
`node.css`), inline the CSS text into `node.model._myst_css_text` at plugin
time, and have the shim attach a `<style>` element to the **shadow root**
(sibling of `R`) where React can't reach it.

The CSS lands in the page JSON as a string. For lonboard that's ~330 KB per
map, which is fine for a demo; revisit if pages get plural in lonboard maps.

**Upstream fix**: the renderer should append CSS to the shadow root, not into
the user's render target. Or use Constructable Stylesheets via
`shadowRoot.adoptedStyleSheets`.

### Hack #6 — Stub broken MystAnyModel methods (history: not needed since 0.4)

**File**: `__mystSetupModel` in `anywidget-static-export.mjs`.

`MystAnyModel` stubs three methods to throw `"not implemented yet"`:
- `off(name, fn)` — event unsubscribe
- `save_changes()` — push state to kernel
- `send(content, callbacks, buffers)` — send a comm message

In a kernelless static page, these are all no-ops. We assign `model.off = () => {}`
etc. directly — these are regular methods on the prototype (data properties),
so plain assignment shadows them on the instance. Only `widget_manager` needs
`defineProperty` because it's a getter (hack #4).

**Upstream fix**: implement these as no-ops, or at least don't throw — let
widgets that call them work in static contexts. ~5 lines of TypeScript.

### Hack #7 — Wrapper module around untouched widget ESM

**File**: `buildWrapperModule` in `anywidget-static-export.mjs`.

The static host must intercept `initialize`/`render`, but it should not edit the
widget author's JavaScript. Earlier versions tried to capture `export default`
with regexes and then append our own default export. That broke down quickly:
hand-written widgets and bundled lonboard modules use different export shapes.

The current version writes the original `_esm` to a `.source.mjs` sidecar and
generates a separate `.wrapper.mjs`. The wrapper carries the original source as
a string and delegates to the static host, which imports it (once per distinct
source per page) and calls the widget's own `initialize`/`render`:

```js
export default {
  initialize(args) {
    return initializeStaticWidget(userModuleSource, args);
  },
  render(args) {
    return renderStaticWidget(userModuleSource, args);
  },
};
```

The wrapper embeds the source (imported through a Blob URL) because MyST only
copies the `node.esm` file it sees in the AST. A cleaner upstream version should
register both the wrapper and source module as first-class build assets and use
normal relative ESM imports.

### Hack #8 — what goes into `node.model`

**File**: `buildInitialModel` in `src/transform/widget-state.ts`.

`node.model` carries the widget's own state at the top level, minus `_esm` and
`_css` (the code is in the wrapper module, the CSS in `_myst_css_text`), plus the
plugin's private `_myst_*` keys. Other `_`-prefixed keys (`_anywidget_id`,
`_model_name`, …) are kept since 0.4 so `model.get("_anywidget_id")` works on a
displayed widget as it does live; the runtime restores `_esm` and `_css` on the
model from the wrapper. `_myst_state_keys` lists the widget's own keys, because
the theme's model offers `get(key)` but no way to enumerate.

`IPY_MODEL_<id>` strings stay in their original positions (e.g. `Map.layers`,
`Map.basemap`, `Map.layout`), exactly as anywidget leaves them in a live front
end. The widget resolves them with `widget_manager.get_model`.

### Hack #9 — nbclient pre-execute (the prebuild script)

`package.json` runs `jupyter nbconvert --to notebook --execute --inplace
notebooks/06_lonboard_static.ipynb` before `myst build`.

Why it's necessary: mystmd's own executor (`packages/myst-execute/src/kernel.ts`)
silently drops every comm message, so even with `project.execute: true` the
build captures **zero** widget state. Worse, JupyterLab's "Save Widget State
Automatically" only captures non-buffer state due to a deeper upstream bug
(see `docs/upstream-widget-buffer-serialization.md`). nbclient is the one path
that captures comm messages losslessly because it snoops at the wire-protocol
level.

**Upstream fix**: detailed in `docs/upstream-mystmd-comm-capture.md`.

---

## Adding support for a new widget that breaks

A rough debugging order:

1. Build, open the page, look at the console. `[myst-host]` messages come from the runtime (`src/runtime/`).
2. If the wrapper never runs, inspect the emitted `.wrapper.mjs` and confirm the page JSON points at it.
3. If the widget renders but is wrong size / styles missing, it's probably a CSS-not-applied-in-shadow-DOM issue (hack #5).
4. If `widget_manager.get_model(id)` is called with an id you don't have in `_myst_submodels`, the BFS in `buildSubModels` missed a reference path (e.g. the widget references something through a non-`children` field whose name we don't recognize).
5. If `model.X is undefined`, `Model` (`src/runtime/model.ts`) is missing a method or property that the live Backbone model has — add it, and add a case to `tests/conformance`.

Use the chrome-devtools MCP to introspect React fiber + shadow DOM directly.
Notes from when we did this:
- Widget content is rendered into a shadow DOM under `.myst-anywidget`. Most queries need `host.shadowRoot.querySelector(...)`.
- Lonboard exposes its deck instance via `window.__deck` but only at first mount; useless for current state.
- Walking the React fiber tree finds custom hook state. `Object.keys(el).find(k => k.startsWith('__reactFiber'))` gives the fiber key.

## Models and the host (0.4)

The runtime behaves like JupyterLab's widget manager for anywidgets. The public
contract ("static host protocol 1") is documented in the README; this is how it
is built.

- **One model per widget per page.** `src/runtime/registry.ts` keeps a registry
  per page (the scope is the document URL without query string and fragment).
  It creates a `Model` for a model id the first time any displayed widget brings
  that id, whether as the widget itself or inside its `_myst_submodels` /
  `_myst_page_models`, and never a second one. The object the theme passes to the
  wrapper is used only to read the initial state.
- **Lookup keys.** Every model is registered under its model id. The first model
  with a given `widget_id` (a convention: a user-set trait) also answers to it,
  and so do the aliases in `keysForState` (`_anywidget_id`, lonboard's
  `_layer_type:` / `_control_type:`), which are not part of the public contract.
- **`initialize` once per model.** `ensureWidget` imports the model's `_esm`
  (one module instance per distinct ESM text on the page), resolves the default
  export (calling it if it is a function) and runs `initialize` once. It runs
  for every anywidget model on the page as soon as the model is known, displayed
  or not. A returned function is kept as a cleanup.
- **Views.** `renderInto` injects the model's CSS next to `el` and calls
  `render({ model, el, host })`. `host.renderChild(ref, el)` is the same thing
  for a referenced widget, so containers nest.
- **Lifetime.** Each mounted top-level widget holds its page's registry. When
  the last one unmounts, the registry is torn down after a one-second grace
  period (or at once, when the user arrives on another page): `initialize`
  cleanups run and the models are dropped. A remount within the grace period
  (React re-running an effect) finds the same models, state included.
- **Links.** `jslink`/`jsdlink` state is lifted into `_myst_links` on every
  displayed widget; the registry binds each link once, when both ends exist.
- **Events.** `set` compares with Backbone's rule (`_.isEqual`: JSON-like values
  and buffers by content), fires `change:<key>` with `(model, value, options)`
  for each changed key and then `change` once. Mutating a list in place and
  setting it back is therefore not a change, exactly as in a live front end.

The registry sits behind the page-global `__myst_anywidget_hosts` map because
each wrapper module carries its own copy of the runtime and they have to find
the same registry. That global is private.

## Known limitations

- **Page weight: mystmd duplicates the widget state as `page.widgets`.** For an
  executed notebook, myst-cli keeps `metadata.widgets` at load time
  (`pre.widgets`) and, *after* all plugin transforms have run, copies it into the
  page data (`postData.widgets = pre.widgets`, `myst-cli/dist/process/mdast.js`)
  so the theme can render ipywidgets outputs live. That block holds every
  model's full state — each anywidget's `_esm` bundle and any inlined data — so
  on a page where this plugin exported all the widgets it is pure dead weight
  (a 6.2 MB page with 3.8 MB of it `widgets`, for a MapLibre-based map widget).
  The transform cannot drop it: project-stage plugins are invoked as
  `plugin(undefined, { select, selectAll })(tree, vfile)` with no access to the
  session/cache, and mystmd 1.10 has no setting to omit `widgets`. Workaround:
  a post-build step over `_build/html/*.json` that sets `widgets` to `{}` on
  pages whose AST contains `anywidget` nodes and no remaining `widget-view`
  output (example: `docs/widgets/strip_page_widgets.py` in
  MAAP-Project/maap-documentation). Upstream fix: mystmd should skip
  `page.widgets` when the outputs that reference it were transformed away.
- Models that are never displayed ride on one displayed widget. A page with
  anywidget models but no displayed anywidget exports nothing, and if the
  carrying widget's module fails to load, those models never arrive (lookups
  for them time out).
- One module instance is shared by all models with the same ESM text. In a live
  front end anywidget imports the ESM once per model, so module-level variables
  are per model there and per class here.
- A widget whose `render` returns no cleanup leaves its listeners on the model
  when its view unmounts. The model outlives the view (as in live Jupyter), so
  the listeners stay until the page is torn down.
- `host.waitForModel`, `host.getWidget` and `host.on/off/emit` (0.3) still work
  but are deprecated; `host.getModel` and `host.renderChild` are the API.
- No widgets with complex serializers (custom `to_json` on the Python side that
  we'd need to mirror in JS) have been tested.
- The CSS injection is unconditional — every anywidget that ships a `_css`
  gets a `<style>` element in its shadow root. For widgets where the renderer's
  default `<link>` would have worked fine (e.g. CounterWidget), this is mildly
  redundant.
- `package.json`'s `prebuild` script only re-executes `06_lonboard_static.ipynb`
  right now. Generalize the glob (or remove the scoping) when adding more
  buffer-bearing notebooks.

## See also

- `docs/upstream-mystmd-comm-capture.md` — the prebuild step we want to delete
- `docs/upstream-widget-buffer-serialization.md` — deeper upstream bug under #3 / #9
- `docs/lonboard-shadow-dom-height.md` — the long form of hack #5

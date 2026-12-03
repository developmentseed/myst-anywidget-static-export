**Note**: This plugin is extracted out from initial experiments with this idea in [batpad/anywidget-experiments](https://github.com/batpad/anywidget-experiments). To read a human-written note about the background of the project and the motivation, please see [here](https://batpad.github.io/anywidget-experiments/what-is-this/).

This repository is made with heavy AI-assistance. The idea is to provide a MyST plugin that will render anywidget-based widgets in Python notebooks in its static exports.

# myst-anywidget-static-export

A [MyST](https://mystmd.org) plugin that renders [anywidget](https://anywidget.dev)
notebook outputs as **static, kernel-free interactive widgets**.

**🔗 [Live demo](https://developmentseed.org/myst-anywidget-static-export/)** — a
counter widget rendered in static HTML, interactive with no Jupyter kernel.

When MyST builds your site, this plugin reads each executed notebook's embedded
widget state, writes the widget's ESM/CSS and a small browser host runtime to disk,
and rewrites the output AST node so the `@myst-theme/anywidget` renderer can mount
it client-side — with no running Jupyter kernel. It handles the hard cases too:
binary buffers, transitively-referenced sub-models, cross-widget interop, and
`jslink`/`jsdlink` bindings.

This repo extracts and hardens the plugin first proven in
[`developmentseed/anywidget-experiments`](https://github.com/developmentseed/anywidget-experiments),
which remains the home of the deeper experiments and provenance.

## Usage

Reference the released plugin asset from your project `myst.yml`:

```yaml
version: 1
project:
  plugins:
    - https://github.com/developmentseed/myst-anywidget-static-export/releases/latest/download/plugin.mjs
```

Execute your notebook (so anywidget embeds its widget state into the notebook
metadata), then build your site as usual. Any cell whose output is an anywidget
view is rendered statically. See the [live demo](https://developmentseed.org/myst-anywidget-static-export/)
and [`docs/`](./docs) for a minimal working example.

## How it works

- A single `project`-stage **transform** walks the AST for `output` nodes carrying
  `application/vnd.jupyter.widget-view+json` and rewrites them to `anywidget` nodes.
- Widget ESM/CSS, model state, and a shared **host runtime** are emitted as sidecar
  files under `_widget_assets/` next to each notebook.
- The host runtime plays the part of Jupyter's widget manager in the page: one
  model object per widget, base64 buffers hydrated into `DataView`s, CSS injected
  into the shadow root, `jslink`/`jsdlink` bindings, and a `host` object for
  reaching other widgets (see [Host API](#host-api-protocol-1)).

### Page weight: strip `page.widgets` after the build

mystmd also copies the executed notebook's whole `metadata.widgets` block into
each page's JSON as `widgets` (for its own live-kernel ipywidgets rendering), and
it does so *after* plugin transforms run, so this plugin cannot remove it. On a
page where every widget output was exported, that block only duplicates the
widget bundles and data already carried by the `anywidget` nodes — e.g. 3.8 MB of
a 6.2 MB page for a MapLibre map widget. Until mystmd skips it for transformed
outputs, add a post-build step that sets `widgets` to `{}` in every
`_build/html/*.json` whose `mdast` contains `anywidget` nodes and no remaining
`application/vnd.jupyter.widget-view+json` output. A reference implementation
(Python, ~40 lines) is
[`docs/widgets/strip_page_widgets.py`](https://github.com/MAAP-Project/maap-documentation/blob/develop/docs/widgets/strip_page_widgets.py)
in the MAAP documentation repo; see
[`docs/design-notes.md`](./docs/design-notes.md#known-limitations) for the details.

The load-bearing workarounds are documented in
[`docs/design-notes.md`](./docs/design-notes.md) (the "9 hacks"). Detailed
upstream-bug write-ups live in the origin repo
[`developmentseed/anywidget-experiments`](https://github.com/developmentseed/anywidget-experiments/tree/main/docs).

## Host API (protocol 1)

The aim is that a widget written for JupyterLab runs unchanged in a static page.
Everything in the [anywidget docs](https://anywidget.dev) that does not need a
kernel works: `model.get/set/on/off`, `model.widget_manager.get_model`, an
`initialize` hook, a cleanup returned from `render`.

On top of that, a widget in a static page receives a `host`: `render` is called
with `{ model, el, host }` and `initialize` with `{ model, host }`. In a live
kernel there is no `host`, so `if (host)` tells the two apart. This section is
the stable public surface. Anything not listed here, including the
`globalThis.__myst_anywidget_hosts` map, is private and may change in any release.

### `host`

| Member | |
| --- | --- |
| `host.protocol` | The integer `1`. Check `host.protocol >= 1` before relying on this section. |
| `host.getModel(ref, { timeout = 5000 } = {})` | `Promise<Model>`. `ref` is a model id, an `"IPY_MODEL_<id>"` string, or a `widget_id` (the value of a widget's `widget_id` trait, if it has one). Waits for a widget that has not loaded yet and rejects after `timeout` ms. Always resolves to the one model object for that widget on the page. |
| `host.renderChild(ref, el)` | Renders the anywidget `ref` into `el`, with its CSS. `Promise<() => void>`; call the function to dispose of the view. |

```js
export default {
  async render({ model, el, host }) {
    // model.get("map") is "IPY_MODEL_<id>", as in live anywidget.
    const map = host
      ? await host.getModel(model.get("map"))
      : await model.widget_manager.get_model(model.get("map").slice("IPY_MODEL_".length));
    map.on("change:view_state", () => { /* … */ });

    const dispose = host ? await host.renderChild(model.get("map"), el) : undefined;
    return () => dispose?.();
  },
};
```

### Models

This describes the object passed to `render` and `initialize` and every object
returned by `host.getModel` or `widget_manager.get_model`.

- **One object per model id per page.** A widget displayed twice, referenced by
  three others and looked up by id is the same object everywhere, so state,
  listeners and custom messages are shared. A remount reuses it: models outlive
  views, as in live Jupyter.
- `model_id` is set on every model.
- `get(key)`; `set(key, value)` and `set({ key: value, … })`.
- Change events fire only when the value changed, by Backbone's rule: JSON-like
  values and buffers are compared by content. Setting the current value, or
  mutating a list in place and setting it back, fires nothing. Set a new list
  (`[...items, x]`) to change one.
- `on(events, fn)` / `off(events, fn)` take space-separated event names:
  `change:<key>`, `change`, `msg:custom`. Do not rely on the arguments of a
  change listener; read the value with `get`.
- `save_changes()` and `send()` do nothing and never throw. There is no kernel.
- `trigger("msg:custom", content, buffers)` delivers a custom message to the
  model's `on("msg:custom", (content, buffers) => …)` listeners.
  `receiveCustomMessage(content, buffers)` is an alias.
- `widget_manager.get_model(id)` resolves any model on the page (the same
  objects as `host.getModel`).
- Traits that hold a widget stay `"IPY_MODEL_<id>"` strings.
- Keys beginning with `_` are readable: `_esm`, `_css`, `_anywidget_id`.

### Lifecycle

- `initialize` runs once per anywidget model per page, not once per view, and
  also for anywidget models that are never displayed. A function it returns is
  called when the page's widgets are torn down (when the reader leaves the page).
- Every anywidget model in the notebook's widget state is on the page, displayed
  or not, together with everything it references. At least one anywidget must be
  displayed on the page for any of this to run.
- `ipywidgets.jslink` / `jsdlink` work between any two models on the page.

### Compatibility

| Plugin | `host.protocol` | Notes |
| --- | --- | --- |
| 0.4.x | `1` | This section. |
| 0.1.0 – 0.3.2 | not set | `host` exists but has no `protocol`. Models can exist as several objects per widget. |

`manywidgets` up to 0.3.0 reads the 0.3 surface and keeps working with plugin
0.4 (see below). Later `manywidgets` versions state the `host.protocol` they need.

## Upgrading to 0.4

Change the plugin line in `myst.yml` and rebuild:

```yaml
project:
  plugins:
    - https://github.com/developmentseed/myst-anywidget-static-export/releases/download/v0.4.0/plugin.mjs
```

Pages built with an older version are not affected: each built page carries the
runtime it was built with.

What changes for widget authors:

- **`set` with an unchanged value no longer fires a change event** (0.3 fired on
  every `set`). Code that called `set` with the same value to force a redraw must
  call its redraw function instead; code that mutates a list or object in place
  must set a new one.
- **A widget is one model object.** In 0.3 a widget could exist as a displayed
  model plus one proxy per widget that referenced it. Workarounds for that
  (writing to every copy, polling for changes, re-sending custom messages to each
  copy) can be deleted; they are harmless if left in.
- **`model_id` is set on displayed widgets** (it was empty in 0.3).
- **`host.getModel(ref)` waits** for a widget that has not loaded yet instead of
  rejecting at once, so `host.waitForModel` is no longer needed.
- **`initialize` runs once per model**, also for anywidgets that are never
  displayed, and a cleanup function it returns is now kept and called. In 0.3 it
  ran once per view and once more per `renderChild`.
- **Change listeners are called with `(model, value, options)`**, as in a live
  front end. In 0.3 a displayed widget's listener received a DOM `CustomEvent`.
- **`_myst_child_traits` is not needed** and was never read. Children are found
  from the widget references in the state. Delete the trait.
- **`globalThis.__myst_anywidget_hosts` is private.** Use `host.getModel` and
  `host.renderChild`. To deliver a custom message to another widget, call
  `(await host.getModel(ref)).trigger("msg:custom", content, buffers)`.

Still working in 0.4, deprecated, and due to go in 0.5: `host.waitForModel`
(same as `host.getModel`), `host.getWidget`, `host.on/off/emit`, the registry
methods `get`, `filter`, `all`, `findFirst` behind `__myst_anywidget_hosts`, and
`model.get("_myst_root_id")` / `model.get("_myst_anywidget_id")` on displayed
widgets. See [`CHANGELOG.md`](./CHANGELOG.md) for the full list.

## Development

Requires Node 22, plus [`uv`](https://docs.astral.sh/uv/) for the docs/CI sessions.

```bash
npm install
npm test            # builds the plugin, then runs the vitest suite (transform + runtime)
npm run build       # two-pass esbuild → dist/plugin.mjs
npm run typecheck   # tsc --noEmit

nox -s test         # build + test, as CI runs it
nox -s docs-live    # serve the demo MyST site with live reload
nox -s docs         # static HTML build → docs/_build/html
```

`tests/conformance/` holds a browser suite that runs the same checks against a
static build and against live JupyterLab; see its
[README](./tests/conformance/README.md). It needs a browser and network access,
so it is not part of `npm test` or CI.

The plugin source is TypeScript under `src/`. The browser host runtime
(`src/runtime/`) is bundled to a string at build time and embedded into the
node-side transform (`src/transform/`); see [`CLAUDE.md`](./CLAUDE.md) for the
architecture and the build gotcha.

## Releasing

See [`RELEASE.md`](./RELEASE.md) and [`CHANGELOG.md`](./CHANGELOG.md). Publishing a GitHub Release builds `dist/plugin.mjs`
and attaches it as an asset that users pin by URL. There is no npm package.

## License

MIT

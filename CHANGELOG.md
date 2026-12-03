# Changelog

## 0.4.0 (unreleased)

The static runtime now behaves like JupyterLab's widget manager for anywidgets,
and its `host` object has a documented, versioned contract: static host
protocol 1 (see "Host API" in the README). Upgrade notes are in the README under
"Upgrading to 0.4".

### Added

- `host.protocol` (the integer `1`).
- Every model has a `model_id`, including displayed widgets.
- `model.trigger(event, ...args)`; `trigger("msg:custom", content, buffers)`
  delivers a custom message locally.
- `set({ key: value, ... })` on every model, and `off(events)` / `off()`.
- Keys beginning with `_` (`_esm`, `_css`, `_anywidget_id`, ...) are readable on
  displayed widgets.
- Anywidget models that are never displayed are exported (with what they
  reference) and their `initialize` runs. They travel on one displayed widget
  per page.
- A page's models are torn down when its last widget unmounts, after a
  one-second grace period, and cleanups returned from `initialize` are called.
- `tests/conformance/`: a browser suite that runs the same checks against a
  static build and live JupyterLab.
- This changelog.

### Changed

- **One model object per widget per page.** A widget used to exist as a
  displayed model plus one proxy per referencing widget, kept in step for `set`
  only. State, listeners, custom messages and buffers are now shared.
- **`set` fires change events only when the value changed** (Backbone's rule:
  JSON-like values and buffers compare by content). It used to fire on every call.
- **Change listeners receive `(model, value, options)`.** A displayed widget's
  listener used to receive a DOM `CustomEvent`, a referenced model's nothing.
- **`host.getModel(ref, { timeout })` waits** for a model that is not there yet
  and rejects after the timeout (default 5000 ms). It used to reject at once.
  `widget_manager.get_model(id)` resolves any model on the page the same way; it
  used to know only the models its own widget referenced.
- **`initialize` runs once per model per page**, as soon as the model is known.
  It used to run once per displayed view and again on every `renderChild`.
- The model passed to `render`/`initialize` is the plugin's own object, not the
  theme's `MystAnyModel`.
- A default export that is a function is called with no arguments, once per
  model, as anywidget does. It used to be called with `{ model, el, host }`.
- `node.model` keeps the widget's `_`-prefixed state keys (except `_esm` and
  `_css`) and gains `_myst_state_keys`. Within one widget's payload, an `_esm`
  or `_css` text shared by several bundled models is stored once
  (`_myst_texts`), which makes pages with many children of one class smaller.

### Fixed

- Two children with different CSS of the same length: the second stylesheet was
  skipped (the de-duplication key was the text length).
- A cleanup function returned from `initialize` was dropped, and an object
  returned from `initialize` was later called as a function by the theme when
  the widget unmounted.
- Custom messages and listeners were not shared between the copies of a widget.
- Nothing was ever unregistered: on a client-side routed site the models of
  every visited page stayed in memory.
- Dead links to `docs/split-anywidget-static-export-plan.md`.

### Deprecated (still working, to be removed in 0.5)

- `host.waitForModel` (use `host.getModel`), `host.getWidget`,
  `host.on/off/emit`.
- Reading `globalThis.__myst_anywidget_hosts`. It is private from this version
  on. Its registries still answer `get`, `filter`, `all` and `findFirst`, which
  is what `manywidgets` up to 0.3.0 uses.
- `model.receiveCustomMessage(content, buffers)` stays as an alias of
  `model.trigger("msg:custom", content, buffers)` and is not deprecated.
- `model.get("_myst_root_id")` and `model.get("_myst_anywidget_id")` on
  displayed widgets (use `model.model_id` and `model.get("_anywidget_id")`).

### Removed

- The `_myst_child_traits` convention from the docs and the demo. The plugin
  never read it; children are found from the widget references in the state.
- Registry internals reachable through `__myst_anywidget_hosts`: `register`,
  `registerBinding`, `getBinding`, `installLinks`, and the private
  `__mystUserWidget` / `__mystUserExports` / `__mystSetupDone` / `__mystMirrors`
  properties on models. Other private `_myst_*` keys (`_myst_submodels`,
  `_myst_buffers`, `_myst_links`, `_myst_css_text`) are no longer readable
  through `model.get`.

### Compatibility

| Plugin | `host.protocol` |
| --- | --- |
| 0.4.x | `1` |
| 0.1.0 – 0.3.2 | not set |

## 0.3.2 (2026-10-07)

- The per-page widget registry is keyed by the page URL without its query string
  and fragment, so lookups keep working after a TOC anchor click or a widget
  writing `?fullscreen=...` (#4).

## 0.3.1 (2026-06-17)

- Copies of the same model (a displayed widget and the proxies made for widgets
  referencing it) mirror `set` calls, so a binder works whichever copy it
  resolved (#2).

## 0.3.0 (2026-06-09)

- Custom messages without a kernel: `model.receiveCustomMessage(content,
  buffers)` fires the model's `msg:custom` listeners locally, for example to
  drive lonboard's fly-to (#1).

## 0.2.0 (2026-06-06)

- Nested widgets: `host.renderChild(ref, el)` renders a referenced anywidget
  inside a container widget.
- `model.on` accepts space-separated event names; `model.off` removes listeners.

## 0.1.0 (2026-06-05)

- First release: the plugin as TypeScript, built with esbuild to a single
  `plugin.mjs` attached to the GitHub release. Static rendering of anywidget
  outputs, binary buffers, referenced sub-models, VBox/HBox unwrapping, CSS in
  the shadow root, `jslink`/`jsdlink`.

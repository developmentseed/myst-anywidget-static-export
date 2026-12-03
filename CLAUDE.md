# CLAUDE.md

Guidance for agents working in this repo.

## What this repo is

A standalone [MyST](https://mystmd.org) plugin that renders [anywidget](https://anywidget.dev)
notebook outputs as static, kernel-free interactive widgets. It was extracted from
[`developmentseed/anywidget-experiments`](https://github.com/developmentseed/anywidget-experiments)
(the frozen origin — do **not** modify that repo). The single deliverable is
`dist/plugin.mjs`, distributed as a **GitHub Release asset** (no npm publish).

Background reading: `docs/design-notes.md` (the "9 hacks" — the load-bearing
workarounds — and "Models and the host", how the browser runtime is built).
Detailed upstream-bug write-ups live in the origin `anywidget-experiments` repo's
`docs/`. The public contract of the browser runtime is the "Host API (protocol 1)"
section of `README.md`; `manywidgets` builds against it, so change it only with a
protocol bump and a `CHANGELOG.md` entry.

## Architecture

- `src/plugin.ts` — the default export `{ name, transforms: [...] }`. One
  `project`-stage transform; no directives or roles.
- `src/transform/` — **node-side**. Walks the MyST AST, reads notebook widget
  state, emits sidecar assets under `_widget_assets/`, rewrites `output` nodes to
  `anywidget` nodes. `walk.ts` (AST traversal), `widget-state.ts` (pure helpers),
  `emit.ts` (I/O + manifest + wrapper), `rewrite.ts` (node mutation).
- `src/runtime/` — **browser-side**. The host runtime mounted in the page; it
  stands in for Jupyter's widget manager. `model.ts` is the model object widgets
  see (one per model id per page; Backbone-style `get/set/on/off/trigger`).
  `registry.ts` is the per-page registry: it creates the models, runs each
  anywidget's `initialize` once, binds jslinks, renders views, backs the `host`
  object and tears the page down when its last widget unmounts. `buffers.ts`
  (base64→DataView), `emitter.ts` (event bus), `css.ts` (shadow-DOM CSS
  injection) and `refs.ts` (lookup keys) are helpers. `index.ts` exports
  `initializeStaticWidget` / `renderStaticWidget`, which the wrapper modules call.
  The theme's `MystAnyModel` is only read for initial state, never patched or
  passed to widget code.
- `src/types.ts`, `src/constants.ts` — local typings and constants. No MyST runtime
  imports; the package has **zero non-dev dependencies**. Prefer local typings over
  adding deps.

## The build gotcha (read this before changing the runtime)

The transform needs the runtime as a **string** (it writes it to disk and prepends
it into each per-widget wrapper), but we author it as type-checked TypeScript.
`scripts/build.mjs` is a **two-pass** build:

1. esbuild bundles `src/runtime/index.ts` (browser target) to a string.
2. It writes `src/generated/runtime-source.ts` exporting that string as `RUNTIME_SOURCE`.
3. esbuild bundles `src/plugin.ts` (which imports the generated module) → `dist/plugin.mjs`.

Rules:
- **Never edit `src/generated/runtime-source.ts`** — it is derived and gitignored.
  Edit the runtime in `src/runtime/*.ts`.
- Always `npm run build` before `npm run typecheck` or `npm test` — `src/plugin.ts`
  imports the generated module, so it must exist. `npm test` runs the build first.
- The runtime needs **DOM** lib types; the transform is **node**-only. `tsconfig.json`
  enables both libs globally.

## Conventions worth preserving

- Do **not** set `node.css` in the rewrite. CSS is inlined onto the model
  (`_myst_css_text`) and injected into the shadow root by the runtime — a `<link>`
  inside the render target gets wiped by React's `createRoot` (e.g. lonboard).
- Asset filenames are content-hashed and written via `writeFileIfChanged`, so
  rebuilds are idempotent (stable mtimes). A test asserts this — keep it true.
- The widget-state contract: read from
  `notebook.metadata.widgets["application/vnd.jupyter.widget-state+json"].state`.
- Page weight: a model's state is large (ESM bundles, base64 buffers). Do not
  attach the same state to more nodes than today; undisplayed models go on one
  displayed widget per page (`_myst_page_models`).
- Every wrapper module carries its own copy of the runtime; shared state lives
  only in the registry object behind `globalThis.__myst_anywidget_hosts`
  (private). Code that must be consistent across widgets belongs in the registry.

## How to work

```bash
npm test            # build + vitest: tests/transform.test.ts, tests/runtime.test.ts (jsdom)
npm run typecheck   # tsc --noEmit
nox -s docs-live    # the real MyST demo site, live reload
nox -s docs         # static HTML → docs/_build/html
nox -s gen-demos    # regenerate demo notebooks' committed widget state
```

Demo notebooks (`docs/*-demo.ipynb`) carry their widget state in
`metadata.widgets` because the docs build does **not** run a kernel. That state is
generated from the widget source in `docs/widgets/` by `docs/generate_demos.py`
(deterministic — random model UUIDs are remapped to stable slugs, so re-running is
a git no-op when widgets are unchanged). `nox -s docs` / `docs-live` regenerate it
automatically; run `nox -s gen-demos` after editing a demo widget. Widget dep
versions are pinned in `noxfile.py` (`WIDGET_DEPS`) for reproducibility.

`tests/transform.test.ts` covers the input→output contract of the transform
(node rewrite, VBox unwrap, buffers, submodels, undisplayed models, CSS inlining,
no-op, manifest, jslink, idempotency) and deliberately avoids asserting on hashes
or runtime internals. `tests/runtime.test.ts` covers host protocol 1 bullet by
bullet: it builds a page with the real transform helpers and drives the runtime
under jsdom. Refactor freely as long as both stay green.

`tests/conformance/` runs the same Playwright checks against a static build and
against live JupyterLab (see its README). It needs a browser and network access,
so it is not in `npm test` or CI; run it when you change `src/runtime/`. When
static and live behaviour differ, live is right.

The true end-to-end check is loading the built docs site (`nox -s docs` then serve
`docs/_build/html`, or `nox -s docs-live`) and confirming the counter renders and
its buttons work **with no kernel**. Only drill into `_widget_assets/` artifacts if
that fails.

## Guardrails

- Do not modify the source `anywidget-experiments` repo.
- Do not `git push` or cut a GitHub Release unless explicitly asked — releases are
  user-triggered (see `RELEASE.md`).
- Use Node 22.

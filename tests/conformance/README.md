# Conformance suite

Checks that a widget behaves the same in a static export as in JupyterLab.
`run.py` opens the same notebooks in both and runs the same assertions.

The notebooks in `notebooks/` use plain anywidget (the widgets are in
`notebooks/conformance_widgets.py`). Each widget writes what it observes into
the DOM, and one function per notebook in `run.py` reads it there.

| Notebook | What it checks |
| --- | --- |
| `inline` | `get`/`set`/`on`/`off`; a widget displayed twice stays in sync and is initialized once; `set` of an unchanged value, an in-place list mutation, and an equal copy fire no change event; `set({ … })`; space-separated events; `_`-prefixed keys; reference traits are strings |
| `links` | `jslink` in both directions, `jsdlink` in one |
| `references` | a widget reference resolved with `model.widget_manager.get_model`, then `set`, `on` and a custom message through it, with the target displayed after the referencing widget, before it, and never |
| `children` | a container rendering child widgets (with `host.renderChild` in a static page, by hand in JupyterLab), the child's CSS, and a child that is also displayed on its own |
| `not-displayed` | `initialize` runs, once, for an anywidget that is never displayed |

## Running

You need Python with `playwright` (and its Chromium: `playwright install
chromium`), `jupyterlab`, `nbconvert`, `ipykernel`, `anywidget` and
`ipywidgets`; Node 22 on `PATH` (the static half runs `npx mystmd@1.10.1`); and
a built plugin (`npm run build`).

```bash
npm run build
python tests/conformance/run.py both        # or: static | live
python tests/conformance/run.py static links references   # only some notebooks
```

Options: `--plugin PATH` (default `dist/plugin.mjs`; point it at another build
to test that), `--myst "CMD"` (default `npx -y mystmd@1.10.1`), `--workdir DIR`
(default `tests/conformance/.work`, git-ignored).

The static half executes the notebooks with nbconvert, builds a MyST site from
them with the plugin, and serves the HTML on a free local port. The live half
starts JupyterLab on `127.0.0.1` with a random token and its own settings
directory, opens each notebook, and runs all cells. Both shut down what they
started.

This suite is not part of `npm test` or CI: it needs a browser, a Jupyter
environment, and network access (the MyST theme is downloaded on the first
build). A run takes about a minute per half.

## Adding a check

Add the behaviour to a widget in `conformance_widgets.py` using only what works
in a live front end, show the result in the DOM, and assert on it in `run.py`.
A check must pass in JupyterLab first: live behaviour is the reference. The
only place the notebooks may branch on `host` is where a live front end has no
equivalent (rendering a child widget).

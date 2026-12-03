"""Conformance suite: the same checks against a static build and JupyterLab.

    python run.py static     # execute the notebooks, build a MyST site, check it
    python run.py live       # open the notebooks in JupyterLab, run them, check them
    python run.py both

See README.md for what must be installed.
"""

import argparse
import contextlib
import functools
import http.server
import json
import os
import pathlib
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request

from playwright.sync_api import Page, expect, sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent.parent
NOTEBOOKS = HERE / "notebooks"
THEME = (
    "https://github.com/jupyter-book/myst-theme/releases/download/"
    "myst-to-react%401.4.1/book-theme.zip"
)

# ---- the checks: one function per notebook, written once for both hosts ----


def counter(page: Page, name: str, view: int = 0):
    return page.locator(f'.conf-counter[data-name="{name}"]').nth(view)


def value(page: Page, name: str, view: int = 0):
    return counter(page, name, view).locator(".value")


def check_inline(page: Page):
    # An inline widget renders, reads its state (get) and reacts to its own set/on.
    expect(value(page, "twice", 0)).to_have_text("3")
    expect(page.locator('.conf-counter[data-name="twice"]')).to_have_count(2)
    # Displayed twice: one model, so both views stay in sync, in both directions.
    counter(page, "twice", 0).locator(".inc").click()
    expect(value(page, "twice", 0)).to_have_text("4")
    expect(value(page, "twice", 1)).to_have_text("4")
    counter(page, "twice", 1).locator(".inc").click()
    expect(value(page, "twice", 0)).to_have_text("5")
    # initialize ran once for the model, not once per view.
    expect(counter(page, "twice", 0).locator(".inits")).to_have_text("1")
    expect(counter(page, "twice", 1).locator(".inits")).to_have_text("1")

    probe = json.loads(page.locator(".conf-probe").text_content())
    expected = {
        "get": 1,
        "set_changed": 1,
        "get_after_set": 2,
        "set_unchanged": 0,  # set() of the current value fires nothing
        "in_place_mutation": 0,  # mutate a list in place, set it back: no event
        "equal_copy": 0,  # a new list with equal content: no event
        "new_list": 1,
        "two_events": 2,  # "change:a change:b" registers both
        "any_change": 1,
        "object_form": 2,  # set({ a, b })
        "object_form_values": [5, "c"],
        "after_off": 0,
        "underscore_keys": ["string", "conformance_widgets.Probe"],
        "reference_trait": "IPY_MODEL_<id>",  # a reference trait stays a string
        "save_changes": "ok",
    }
    assert probe == expected, f"probe: {probe}"


def check_links(page: Page):
    # Binding starts by copying source to target: a → b (jslink), b → c (jsdlink).
    for name in "abc":
        expect(value(page, name)).to_have_text("1")
    counter(page, "a").locator(".inc").click()  # jslink forward, jsdlink onward
    for name in "abc":
        expect(value(page, name)).to_have_text("2")
    counter(page, "b").locator(".inc").click()  # jslink backward
    for name in "abc":
        expect(value(page, name)).to_have_text("3")
    counter(page, "c").locator(".inc").click()  # jsdlink does not go backward
    expect(value(page, "c")).to_have_text("4")
    expect(value(page, "b")).to_have_text("3")
    expect(value(page, "a")).to_have_text("3")


def check_references(page: Page):
    for name, start, displayed in [("after", 10, True), ("before", 20, True), ("never", 30, False)]:
        panel = page.locator(f'.conf-panel[data-name="p-{name}"]')
        # The trait is a reference string; widget_manager.get_model resolved it.
        expect(panel.locator(".ref")).to_contain_text("IPY_MODEL_")
        expect(panel.locator(".target")).to_have_text(str(start))
        # set through the reference; the panel's own listener (on) sees it ...
        panel.locator(".bump").click()
        expect(panel.locator(".target")).to_have_text(str(start + 1))
        # ... and a custom message sent through the reference is heard through it.
        panel.locator(".ping").click()
        expect(panel.locator(".heard")).to_have_text("1")
        if displayed:
            # The reference and the displayed widget are the same model.
            expect(value(page, name)).to_have_text(str(start + 1))
            expect(counter(page, name).locator(".pings")).to_have_text("1")
            counter(page, name).locator(".inc").click()
            expect(panel.locator(".target")).to_have_text(str(start + 2))
        else:
            expect(page.locator(f'.conf-counter[data-name="{name}"]')).to_have_count(0)


def check_children(page: Page):
    row = page.locator(".conf-row")
    expect(row).to_have_attribute("data-rendered", "2")
    in_row = row.locator(".conf-counter")
    expect(in_row).to_have_count(2)
    expect(in_row.nth(0).locator(".value")).to_have_text("1")
    expect(in_row.nth(1).locator(".value")).to_have_text("2")
    # The child's CSS came with it.
    border = in_row.nth(0).locator(".inc").evaluate("b => getComputedStyle(b).borderTopColor")
    assert border == "rgb(1, 2, 3)", f"child CSS not applied: {border}"
    # `right` is also displayed on its own: the child view and that view are one model.
    alone = page.locator('.conf-counter[data-name="right"]').nth(1)
    in_row.nth(1).locator(".inc").click()
    expect(alone.locator(".value")).to_have_text("3")
    alone.locator(".inc").click()
    expect(in_row.nth(1).locator(".value")).to_have_text("4")
    expect(in_row.nth(0).locator(".value")).to_have_text("1")


def check_not_displayed(page: Page):
    # The Linker is never displayed, yet its initialize ran, exactly once ...
    expect(value(page, "target")).to_have_text("100")
    # ... and what it set up works.
    counter(page, "source").locator(".inc").click()
    expect(value(page, "source")).to_have_text("2")
    expect(value(page, "target")).to_have_text("20")


CHECKS = {
    "inline": check_inline,
    "links": check_links,
    "references": check_references,
    "children": check_children,
    "not-displayed": check_not_displayed,
}

# ---- hosts ----


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def fresh_copy(workdir: pathlib.Path, name: str) -> pathlib.Path:
    target = workdir / name
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(NOTEBOOKS, target, ignore=shutil.ignore_patterns("__pycache__", ".ipynb_checkpoints"))
    return target


@contextlib.contextmanager
def static_site(workdir: pathlib.Path, plugin: pathlib.Path, myst: str):
    """Execute the notebooks, build them with the plugin, serve the HTML."""
    site = fresh_copy(workdir, "static")
    notebooks = sorted(str(p.name) for p in site.glob("*.ipynb"))
    subprocess.run(
        [sys.executable, "-m", "jupyter", "nbconvert", "--to", "notebook", "--execute", "--inplace", *notebooks],
        cwd=site,
        check=True,
    )
    toc = "".join(f"    - file: {name}\n" for name in ["index.md", *notebooks])
    (site / "index.md").write_text("# Conformance notebooks\n")
    (site / "myst.yml").write_text(
        f"version: 1\nproject:\n  plugins:\n    - {plugin}\n  toc:\n{toc}site:\n  template: {THEME}\n"
    )
    subprocess.run([*myst.split(), "build", "--html"], cwd=site, check=True)

    handler = functools.partial(QuietHandler, directory=str(site / "_build" / "html"))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", free_port()), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield lambda name: f"http://127.0.0.1:{server.server_address[1]}/{name}/"
    finally:
        server.shutdown()


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


@contextlib.contextmanager
def jupyterlab(workdir: pathlib.Path):
    """Start JupyterLab on the notebooks; yields (url for a notebook, run-all)."""
    root = fresh_copy(workdir, "live")
    settings = workdir / "live-settings"
    tracker = settings / "@jupyterlab" / "notebook-extension"
    tracker.mkdir(parents=True, exist_ok=True)
    # Render every cell, not only those in the viewport.
    (tracker / "tracker.jupyterlab-settings").write_text('{"windowingMode": "none"}')
    port, token = free_port(), secrets.token_hex(16)
    env = {
        **os.environ,
        "JUPYTER_TOKEN": token,
        "JUPYTERLAB_SETTINGS_DIR": str(settings),
        "JUPYTERLAB_WORKSPACES_DIR": str(workdir / "live-workspaces"),
    }
    server = subprocess.Popen(
        [
            sys.executable, "-m", "jupyterlab", "--no-browser", "--ip", "127.0.0.1",
            f"--port={port}", "--ServerApp.port_retries=0", f"--ServerApp.root_dir={root}",
            "--LabApp.expose_app_in_browser=True",
        ],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        base = f"http://127.0.0.1:{port}"
        for _ in range(100):
            with contextlib.suppress(OSError):
                urllib.request.urlopen(f"{base}/api/status?token={token}", timeout=1)
                break
            time.sleep(0.3)
        else:
            raise RuntimeError("JupyterLab did not start")
        yield lambda name: f"{base}/doc/tree/{name}.ipynb?token={token}"
    finally:
        server.terminate()
        server.wait(timeout=20)


def run_all_cells(page: Page):
    """In JupyterLab: wait for the kernel, run the notebook, wait until it is done."""
    page.wait_for_function(
        "() => window.jupyterapp?.shell.currentWidget?.sessionContext?.session?.kernel?.status === 'idle'",
        timeout=90000,
    )
    page.evaluate("() => window.jupyterapp.commands.execute('notebook:run-all-cells')")
    page.wait_for_function(
        """() => {
          const cells = window.jupyterapp.shell.currentWidget.content.widgets;
          return cells.filter((c) => c.model.type === 'code').every((c) => c.model.executionCount > 0)
            && window.jupyterapp.shell.currentWidget.sessionContext.session.kernel.status === 'idle';
        }""",
        timeout=90000,
    )


def run_checks(mode: str, open_notebook, only: list[str]) -> list[str]:
    failures = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for name, check in CHECKS.items():
            if only and name not in only:
                continue
            page = browser.new_page(viewport={"width": 1300, "height": 2400})
            errors: list[str] = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            try:
                page.goto(open_notebook(name))
                if mode == "live":
                    run_all_cells(page)
                check(page)
                assert not errors, f"page errors: {errors}"
                print(f"  ok    {mode:6} {name}")
            except Exception as e:  # noqa: BLE001 - report every notebook
                failures.append(f"{mode} {name}")
                print(f"  FAIL  {mode:6} {name}\n{e}\n")
            finally:
                page.close()
        browser.close()
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("mode", choices=["static", "live", "both"])
    parser.add_argument("only", nargs="*", help="notebook names to run (default: all)")
    parser.add_argument("--workdir", type=pathlib.Path, default=HERE / ".work")
    parser.add_argument("--plugin", type=pathlib.Path, default=REPO / "dist" / "plugin.mjs")
    parser.add_argument("--myst", default="npx -y mystmd@1.10.1", help="command that runs the myst CLI")
    args = parser.parse_args()
    args.workdir.mkdir(parents=True, exist_ok=True)
    expect.set_options(timeout=15000)

    failures = []
    if args.mode in ("static", "both"):
        with static_site(args.workdir.resolve(), args.plugin.resolve(), args.myst) as url:
            failures += run_checks("static", url, args.only)
    if args.mode in ("live", "both"):
        with jupyterlab(args.workdir.resolve()) as url:
            failures += run_checks("live", url, args.only)
    if failures:
        sys.exit("failed: " + ", ".join(failures))
    print("conformance: all checks passed")


if __name__ == "__main__":
    main()

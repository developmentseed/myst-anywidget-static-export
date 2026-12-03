"""Widgets for the conformance notebooks: plain anywidget, nothing else.

Their JavaScript uses only what anywidget documents (`model.get/set/on/off`,
`model.widget_manager.get_model`), so the same code runs in JupyterLab and in a
static export. The one exception is `Row`, which mounts child widgets: it uses
`host.renderChild` where there is a host and does the same by hand where there
is not.

Every widget writes what it observes into the DOM, and `run.py` reads it there.
"""

import anywidget
import traitlets
from ipywidgets import Widget, widget_serialization


class Counter(anywidget.AnyWidget):
    """Shows `value`; its button adds one. Counts custom messages it receives."""

    _esm = """
    const inits = (globalThis.__conformance_inits ??= {});

    export default {
      initialize({ model }) {
        inits[model.get("name")] = (inits[model.get("name")] ?? 0) + 1;
      },
      render({ model, el }) {
        const root = document.createElement("div");
        root.className = "conf-counter";
        root.dataset.name = model.get("name");
        root.innerHTML =
          '<button class="inc">+1</button> value=<span class="value"></span>' +
          ' pings=<span class="pings">0</span> inits=<span class="inits"></span>';
        root.querySelector(".inits").textContent = inits[model.get("name")];
        const draw = () => {
          root.querySelector(".value").textContent = model.get("value");
        };
        const onMessage = (content) => {
          if (content.type !== "ping") return;
          const pings = root.querySelector(".pings");
          pings.textContent = Number(pings.textContent) + 1;
        };
        root.querySelector(".inc").onclick = () => {
          model.set("value", model.get("value") + 1);
          model.save_changes();
        };
        model.on("change:value", draw);
        model.on("msg:custom", onMessage);
        draw();
        el.appendChild(root);
        return () => {
          model.off("change:value", draw);
          model.off("msg:custom", onMessage);
        };
      },
    };
    """
    _css = ".conf-counter .inc { border: 2px solid rgb(1, 2, 3); }"

    name = traitlets.Unicode("").tag(sync=True)
    value = traitlets.Int(0).tag(sync=True)


class Probe(anywidget.AnyWidget):
    """Exercises the model API on itself and prints what happened as JSON."""

    _esm = """
    export default {
      render({ model, el }) {
        const out = {};
        const count = (events, act) => {
          let n = 0;
          const fn = () => n++;
          model.on(events, fn);
          act();
          model.off(events, fn);
          return n;
        };

        out.get = model.get("number");
        out.set_changed = count("change:number", () => model.set("number", 2));
        out.get_after_set = model.get("number");
        out.set_unchanged = count("change:number", () => model.set("number", 2));

        // Mutating a list in place and setting it back is not a change.
        out.in_place_mutation = count("change:items", () => {
          const items = model.get("items");
          items.push(4);
          model.set("items", items);
        });
        // Neither is a new list with the same content.
        out.equal_copy = count("change:items", () => model.set("items", [1, 2, 3, 4]));
        // A list with different content is.
        out.new_list = count("change:items", () => model.set("items", [1, 2, 3, 4, 5]));

        // Space-separated event names, and `change` itself.
        out.two_events = count("change:number change:text", () => {
          model.set("number", 3);
          model.set("text", "b");
        });
        out.any_change = count("change", () => model.set("number", 4));
        // The object form sets several keys.
        out.object_form = count("change:number change:text", () => {
          model.set({ number: 5, text: "c" });
        });
        out.object_form_values = [model.get("number"), model.get("text")];

        // off() really removes the listener.
        let afterOff = 0;
        const fn = () => afterOff++;
        model.on("change:number", fn);
        model.off("change:number", fn);
        model.set("number", 6);
        out.after_off = afterOff;

        out.underscore_keys = [typeof model.get("_esm"), model.get("_anywidget_id")];
        out.reference_trait = String(model.get("friend")).replace(/[0-9a-f]{32}$/, "<id>");
        try {
          model.save_changes();
          out.save_changes = "ok";
        } catch (e) {
          out.save_changes = String(e);
        }

        const pre = document.createElement("pre");
        pre.className = "conf-probe";
        pre.textContent = JSON.stringify(out);
        el.appendChild(pre);
      },
    };
    """

    number = traitlets.Int(1).tag(sync=True)
    text = traitlets.Unicode("a").tag(sync=True)
    items = traitlets.List([1, 2, 3]).tag(sync=True)
    friend = traitlets.Instance(Widget, allow_none=True).tag(sync=True, **widget_serialization)


class Panel(anywidget.AnyWidget):
    """Holds a reference to another widget and works on it through the reference.

    Resolves `target` with `model.widget_manager.get_model`, mirrors its value
    (`on`), bumps it (`set`), and sends it custom messages (`trigger`).
    """

    _esm = """
    export default {
      async render({ model, el }) {
        const root = document.createElement("div");
        root.className = "conf-panel";
        root.dataset.name = model.get("name");
        root.innerHTML =
          '<button class="bump">bump target</button> <button class="ping">ping target</button>' +
          ' ref=<span class="ref"></span> target=<span class="target">?</span>' +
          ' heard=<span class="heard">0</span>';
        el.appendChild(root);

        const ref = model.get("target");
        root.querySelector(".ref").textContent = ref;
        const target = await model.widget_manager.get_model(ref.slice("IPY_MODEL_".length));
        const draw = () => {
          root.querySelector(".target").textContent = target.get("value");
        };
        target.on("change:value", draw);
        target.on("msg:custom", (content) => {
          if (content.type !== "ping") return;
          const heard = root.querySelector(".heard");
          heard.textContent = Number(heard.textContent) + 1;
        });
        root.querySelector(".bump").onclick = () => {
          target.set("value", target.get("value") + 1);
          target.save_changes();
        };
        root.querySelector(".ping").onclick = () => {
          target.trigger("msg:custom", { type: "ping" }, []);
        };
        draw();
      },
    };
    """

    name = traitlets.Unicode("").tag(sync=True)
    target = traitlets.Instance(Widget).tag(sync=True, **widget_serialization)


class Row(anywidget.AnyWidget):
    """Renders its child widgets inside its own element."""

    _esm = """
    // What a live front end has to do by hand to mount another anywidget.
    async function renderChildLive(model, ref, el) {
      const child = await model.widget_manager.get_model(ref.slice("IPY_MODEL_".length));
      const url = URL.createObjectURL(new Blob([child.get("_esm")], { type: "text/javascript" }));
      const widget = (await import(url)).default;
      return widget.render({ model: child, el });
    }

    export default {
      async render({ model, el, host }) {
        const root = document.createElement("div");
        root.className = "conf-row";
        el.appendChild(root);
        const disposers = [];
        for (const ref of model.get("children")) {
          const cell = document.createElement("div");
          cell.className = "conf-row-cell";
          root.appendChild(cell);
          disposers.push(
            host ? await host.renderChild(ref, cell) : await renderChildLive(model, ref, cell),
          );
        }
        root.dataset.rendered = String(disposers.length);
        return () => disposers.forEach((dispose) => dispose && dispose());
      },
    };
    """

    children = traitlets.List(trait=traitlets.Instance(Widget)).tag(
        sync=True, **widget_serialization
    )


class Linker(anywidget.AnyWidget):
    """Never displayed. Its `initialize` adds 100 to target.value, once, and from
    then on keeps target.value at ten times source.value."""

    _esm = """
    export default {
      async initialize({ model }) {
        const get = (ref) => model.widget_manager.get_model(ref.slice("IPY_MODEL_".length));
        const source = await get(model.get("source"));
        const target = await get(model.get("target"));
        target.set("value", target.get("value") + 100);
        const copy = () => target.set("value", source.get("value") * 10);
        source.on("change:value", copy);
        return () => source.off("change:value", copy);
      },
    };
    """

    source = traitlets.Instance(Widget).tag(sync=True, **widget_serialization)
    target = traitlets.Instance(Widget).tag(sync=True, **widget_serialization)

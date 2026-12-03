// Rewrites notebook `output` nodes that carry application/vnd.jupyter.widget-view+json
// into `anywidget` AST nodes that the @myst-theme/anywidget renderer can render
// without a Jupyter kernel.
//
// For each displayed anywidget the transform writes the widget's ESM/CSS and a
// wrapper module to disk and puts the widget's state on the node, together with
// the state (and buffers) of every model it references. A cell output that is a
// non-anywidget container (VBox/HBox) is searched for its first anywidget
// descendant. Anywidget models that are never displayed ride along on one
// displayed widget, so the browser runtime can offer every model on the page.

import fs from "node:fs";
import path from "node:path";

import { WIDGET_STATE_MIME, WIDGET_VIEW_MIME } from "./constants.js";
import {
  emitStaticWidgetAssets,
  ensureStaticAssetDir,
  shortHash,
  writeManifest,
  type ManifestEntry,
} from "./transform/emit.js";
import { rewriteOutputNodeToAnywidget, suppressJslinkReprs } from "./transform/rewrite.js";
import { findOutputsWithParent, parseViewMime } from "./transform/walk.js";
import {
  buildInitialModel,
  buildPageModels,
  collectJsLinks,
  findAnywidgetDescendant,
  isAnywidget,
  shareRepeatedTexts,
} from "./transform/widget-state.js";
import type { InitialModel, MystNode, MystPlugin, VFile, WidgetState } from "./types.js";

const transformPlugin = () => async (tree: MystNode, file: VFile): Promise<void> => {
  const sourcePath = file?.path ?? file?.history?.[0];
  if (!sourcePath || !sourcePath.endsWith(".ipynb")) return;
  if (!fs.existsSync(sourcePath)) return;

  let notebook: any;
  try {
    notebook = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
  } catch {
    return;
  }

  const widgetState: WidgetState | undefined =
    notebook?.metadata?.widgets?.[WIDGET_STATE_MIME]?.state;
  if (!widgetState) return;

  const assetDir = ensureStaticAssetDir(sourcePath);
  const links = collectJsLinks(widgetState);

  // Pass 1: find the displayed anywidgets and build each one's payload.
  const roots: { node: MystNode; rootId: string; model: InitialModel; hidden: boolean }[] = [];
  for (const { node, parent } of findOutputsWithParent(tree)) {
    const data = node?.jupyter_data?.data;
    const viewMime = data?.[WIDGET_VIEW_MIME];
    if (!viewMime) continue;

    const view = parseViewMime(viewMime);
    const cellViewModelId = view?.model_id;
    if (!cellViewModelId) continue;

    // If the cell output points at a container (VBox/HBox), walk into children
    // for the first anywidget descendant. Plain anywidgets resolve to themselves.
    const rootId = findAnywidgetDescendant(cellViewModelId, widgetState);
    if (!rootId || !isAnywidget(widgetState[rootId])) continue;

    const model = buildInitialModel(rootId, widgetState, links);
    const css = (widgetState[rootId].state as any)._css;
    if (css) {
      model._myst_css_text = css;
      model._myst_css_key = shortHash(css);
    }
    const hidden = [node, parent].some((n) => n?.visibility === "remove");
    roots.push({ node, rootId, model, hidden });
  }

  // Anywidgets that are never displayed (link and controller widgets) still have
  // to exist on the page. They ride on one displayed widget, not on all of them.
  const shipped = new Set<string>();
  for (const { rootId, model } of roots) {
    shipped.add(rootId);
    for (const id of Object.keys(model._myst_submodels ?? {})) shipped.add(id);
  }
  const pageModels = buildPageModels(widgetState, shipped);
  const carrier = roots.find((root) => !root.hidden) ?? roots[0];
  if (carrier && Object.keys(pageModels).length > 0) carrier.model._myst_page_models = pageModels;

  // Pass 2: write the assets and rewrite the nodes.
  const manifestEntries: ManifestEntry[] = [];
  for (const { node, rootId, model } of roots) {
    shareRepeatedTexts(model, shortHash);
    const state = widgetState[rootId].state as any;
    const assets = emitStaticWidgetAssets(assetDir, state._esm, state._css, model);
    rewriteOutputNodeToAnywidget(node, rootId, model, assets);
    manifestEntries.push({
      id: rootId,
      ...assets,
      buffers: model._myst_buffers?.length ?? 0,
      submodels: Object.keys(model._myst_submodels ?? {}).length,
    });
  }

  // jslink lifting: the page's links are attached to each rewritten widget model
  // under `_myst_links`; the host registry installs each binding once and binds
  // it when both of its models exist.
  if (links.length > 0) {
    suppressJslinkReprs(tree);
  }

  if (roots.length > 0) {
    writeManifest(assetDir, sourcePath, manifestEntries, links);
    const extras = Object.keys(pageModels).length;
    const summary =
      (links.length > 0 ? `, ${links.length} jslink(s)` : "") +
      (extras > 0 ? `, ${extras} model(s) that are not displayed` : "");
    console.log(
      `[anywidget-static-export] exported ${roots.length} widget(s)${summary} in ${path.basename(sourcePath)}`,
    );
  }
};

const plugin: MystPlugin = {
  name: "anywidget-static-export",
  transforms: [
    {
      name: "anywidget-from-notebook-outputs",
      stage: "project",
      plugin: transformPlugin,
    },
  ],
};

export default plugin;

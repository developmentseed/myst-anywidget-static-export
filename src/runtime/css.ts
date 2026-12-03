// React's createRoot() wipes el's children when mounting, so a CSS <link> the
// renderer appended into el gets blown away (visible with lonboard.Map, where
// Tailwind's .h-full / .flex / .w-full stop applying and deck.gl's container
// expands unbounded). Workaround: inject our own <style> as a sibling of el
// (directly into the shadow root). The CSS text travels with the model state, so
// no URL is involved.

// Content key for de-duplicating identical stylesheets within one shadow root.
function cssKey(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36) + "-" + text.length.toString(36);
}

export function ensureShadowCss(
  el: Element | null | undefined,
  cssText: string | null | undefined,
): void {
  if (!el || !cssText) return;
  const root = el.getRootNode && el.getRootNode();
  if (!root || root === document) return;
  const key = cssKey(cssText);
  if ((root as ParentNode).querySelector('style[data-myst-css="' + key + '"]')) return;
  const style = document.createElement("style");
  style.setAttribute("data-myst-css", key);
  style.textContent = cssText;
  (root as Node).appendChild(style);
}

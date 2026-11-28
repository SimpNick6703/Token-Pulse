(() => {
  const TP = /** @type {TokenPulseNamespace} */ (/** @type {unknown} */ (window.TP = window.TP || /** @type {TokenPulseNamespace} */ ({})));
  const SVG_NS = 'http://www.w3.org/2000/svg';

  /** Lookup element by DOM ID. Example: TP.$('shell') */
  TP.$ = (id) => document.getElementById(id);

  /** Build an HTML element with optional class and text. Example: TP.el('span', 'badge', 'Live') */
  TP.el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  };

  TP.svgEl = (tag, attrs = {}) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
    return node;
  };

  TP.fmtTokens = (n) => {
    const v = Number(n || 0);
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 10_000) return `${(v / 1_000).toFixed(1)}k`;
    return v.toLocaleString();
  };

  TP.fmtUsd = (n) => {
    const v = Number(n || 0);
    return v >= 10 ? `$${v.toFixed(2)}` : `$${v.toFixed(4)}`;
  };

  TP.fmtRate = (n) => {
    const v = Number(n || 0);
    if (v >= 1) return `$${v.toFixed(2).replace(/\.00$/, '')}`;
    return `$${v.toFixed(3).replace(/0$/, '')}`;
  };
})();

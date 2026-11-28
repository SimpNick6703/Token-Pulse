(() => {
  const TP = /** @type {TokenPulseNamespace} */ (/** @type {unknown} */ (window.TP = window.TP || /** @type {TokenPulseNamespace} */ ({})));
  const { el, fmtTokens, fmtUsd, svgEl } = TP;

  /**
   * Render an inline SVG radial ring displaying KV cache hit percentage.
   * Example: container.append(TP.buildCacheRing(82.4, false));
   */
  TP.buildCacheRing = (pct, isOutputOnly) => {
    const r = 7;
    const c = 2 * Math.PI * r;
    const val = isOutputOnly ? 0 : Math.max(0, Math.min(100, Number(pct || 0)));
    const dash = (val / 100) * c;

    const svg = svgEl('svg', {
      class: 'tp-ring',
      width: 18,
      height: 18,
      viewBox: '0 0 18 18',
      'aria-hidden': 'true',
    });
    svg.append(svgEl('circle', { class: 'trk', cx: 9, cy: 9, r, fill: 'none', 'stroke-width': 2.5 }));
    if (val > 0) {
      svg.append(
        svgEl('circle', {
          class: 'seg ok',
          cx: 9,
          cy: 9,
          r,
          fill: 'none',
          'stroke-width': 2.5,
          'stroke-dasharray': `${dash.toFixed(2)} ${c.toFixed(2)}`,
          'stroke-linecap': 'round',
        }),
      );
    }
    return svg;
  };

  TP.buildProportionBar = (totals) => {
    const gt = Math.max(1, Number(totals.grandTotal || 0));
    const bar = el('div', 'tp-mbar');
    /** @type {Array<[string, number]>} */
    const segs = [
      ['cache', Number(totals.cacheReadTokens || 0)],
      ['write', Number(totals.cacheWriteTokens || 0)],
      ['fresh', Number(totals.inputTokens || 0)],
      ['output', Number(totals.outputTokens || 0)],
    ];
    for (const [cls, val] of segs) {
      if (val <= 0) continue;
      const i = document.createElement('i');
      i.className = cls;
      i.style.width = `${Math.max(2, (val / gt) * 100).toFixed(2)}%`;
      bar.append(i);
    }
    return bar;
  };

  TP.renderKpis = (container, totals, extraLabel) => {
    const isOutputOnly = totals.totalInput === 0 && totals.outputTokens > 0;
    const cacheVal = isOutputOnly ? '—' : `${totals.cacheHitPct.toFixed(1)}%`;

    let cacheSub = 'Output-only log (no input/cache telemetry)';
    if (!isOutputOnly) {
      if ((totals.cacheWrite1hTokens || 0) > 0 && (totals.cacheWrite5mTokens || 0) === 0) {
        cacheSub = `${fmtTokens(totals.cacheReadTokens)} read · ${fmtTokens(totals.cacheWrite1hTokens)} 1h write`;
      } else if ((totals.cacheWrite1hTokens || 0) > 0 || (totals.cacheWrite5mTokens || 0) > 0) {
        cacheSub = `${fmtTokens(totals.cacheReadTokens)} read · ${fmtTokens(totals.cacheWrite5mTokens)} 5m / ${fmtTokens(totals.cacheWrite1hTokens)} 1h`;
      } else if ((totals.cacheWriteTokens || 0) > 0) {
        cacheSub = `${fmtTokens(totals.cacheReadTokens)} read · ${fmtTokens(totals.cacheWriteTokens)} write`;
      } else {
        cacheSub = `${fmtTokens(totals.cacheReadTokens)} cached / ${fmtTokens(totals.inputTokens)} fresh`;
      }
    }

    const outSub =
      (totals.thinkingTokens || 0) > 0
        ? `${fmtTokens(totals.thinkingTokens)} thinking · ${fmtTokens(totals.totalInput)} in`
        : `${fmtTokens(totals.totalInput)} total input`;

    const cards = [
      {
        label: 'Grand Total',
        value: fmtTokens(totals.grandTotal),
        sub: `${totals.turns.toLocaleString()} turns${extraLabel ? ` · ${extraLabel}` : ''}`,
      },
      { label: 'KV Cache Hit', value: cacheVal, sub: cacheSub },
      { label: 'Output Tokens', value: fmtTokens(totals.outputTokens), sub: outSub },
      {
        label: 'Direct API Cost',
        value: fmtUsd(totals.costWithCache),
        sub: `Saved ${fmtUsd(totals.cacheSavings)} via cache`,
      },
    ];

    const nodes = cards.map((c) => {
      const card = el('div', 'kpi');
      card.append(el('div', 'kpi-label', c.label), el('div', 'kpi-value', c.value), el('div', 'kpi-sub', c.sub));
      return card;
    });
    container.replaceChildren(...nodes);
  };

  TP.renderStackedChart = (box, items, labelFn) => {
    const W = 460;
    const H = 136;
    const padL = 6;
    const padR = 6;
    const padT = 10;
    const padB = labelFn ? 22 : 16;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxVal = Math.max(
      1,
      ...items.map((t) => t.inputTokens + (t.cacheWriteTokens || 0) + t.cacheReadTokens + t.outputTokens),
    );
    const slotW = plotW / items.length;
    const barW = labelFn ? Math.min(34, slotW * 0.6) : Math.max(2, slotW - 2);

    const svg = svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`,
      width: '100%',
      role: 'img',
      'aria-label': 'Stacked token breakdown chart',
    });

    items.forEach((t, i) => {
      const cx = padL + i * slotW + slotW / 2;
      const x = labelFn ? cx - barW / 2 : padL + i * slotW;
      const cacheH = (t.cacheReadTokens / maxVal) * plotH;
      const writeH = ((t.cacheWriteTokens || 0) / maxVal) * plotH;
      const freshH = (t.inputTokens / maxVal) * plotH;
      const outH = (t.outputTokens / maxVal) * plotH;

      const yCache = padT + plotH - cacheH;
      const yWrite = yCache - writeH;
      const yFresh = yWrite - freshH;
      const yOut = yFresh - outH;

      const g = svgEl('g');
      const tip = svgEl('title');
      tip.textContent = labelFn
        ? `${t.label}: ${fmtTokens(t.grandTotal)} tokens (${fmtUsd(t.costWithCache)} Direct API)`
        : `Turn ${t.idx} (${t.model}): ${fmtTokens(t.cacheReadTokens)} read (${t.cacheHitPct}%), ${fmtTokens(t.cacheWriteTokens || 0)} write, ${fmtTokens(t.inputTokens)} fresh, ${fmtTokens(t.outputTokens)} out (${fmtUsd(t.costWithCache || 0)})`;
      g.append(tip);

      if (cacheH > 0) g.append(svgEl('rect', { x, y: yCache, width: barW, height: cacheH, fill: 'var(--tp-cache)', rx: 1.5 }));
      if (writeH > 0) g.append(svgEl('rect', { x, y: yWrite, width: barW, height: writeH, fill: 'var(--tp-cache-write)', rx: 1.5 }));
      if (freshH > 0) g.append(svgEl('rect', { x, y: yFresh, width: barW, height: freshH, fill: 'var(--tp-fresh)', rx: 1.5 }));
      if (outH > 0) g.append(svgEl('rect', { x, y: yOut, width: barW, height: outH, fill: 'var(--tp-output)', rx: 1.5 }));

      if (labelFn) {
        const lbl = svgEl('text', {
          x: cx,
          y: H - 5,
          'text-anchor': 'middle',
          fill: 'var(--tp-fg-muted)',
          'font-size': '10',
        });
        lbl.textContent = labelFn(t);
        g.append(lbl);
      }
      svg.append(g);
    });

    const legend = el('div', 'chart-legend');
    for (const [label, color] of [
      ['KV Cache Read', 'var(--tp-cache)'],
      ['Cache Write', 'var(--tp-cache-write)'],
      ['Fresh Input', 'var(--tp-fresh)'],
      ['Output', 'var(--tp-output)'],
    ]) {
      const item = el('span', 'legend-item');
      const sw = el('span', 'swatch');
      sw.style.background = color;
      item.append(sw, document.createTextNode(label));
      legend.append(item);
    }

    box.replaceChildren(svg, legend);
  };
})();

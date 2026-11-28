(() => {
  const TP = /** @type {TokenPulseNamespace} */ (/** @type {unknown} */ (window.TP = window.TP || /** @type {TokenPulseNamespace} */ ({})));
  const { $, el, fmtRate } = TP;

  /**
   * Populate the Model API Rate Card drawer from /api/pricing data and search query.
   * Example: TP.renderRatesTab(pricing, 'claude');
   */
  TP.renderRatesTab = (pricingData, searchQuery) => {
    const list = $('rates-list');
    const metaEl = $('rates-meta');
    if (!pricingData || !pricingData.models) {
      metaEl.textContent = 'Rate catalog not loaded yet.';
      list.replaceChildren();
      return;
    }

    const q = String(searchQuery || '').trim().toLowerCase();
    const entries = Object.entries(pricingData.models)
      .filter(([id, spec]) => {
        if (!q) return true;
        return id.toLowerCase().includes(q) || String(spec.provider || '').toLowerCase().includes(q);
      })
      .sort((a, b) => a[0].localeCompare(b[0]));

    const verifiedLabel = pricingData.verifiedAt ? new Date(pricingData.verifiedAt).toLocaleString() : 'bundled';
    metaEl.textContent = `${entries.length} of ${pricingData.modelCount || entries.length} models · Source: ${pricingData.source || 'models.dev'} · Verified ${verifiedLabel}${pricingData.fromCache ? ' (live cache)' : ''}`;

    if (entries.length === 0) {
      list.replaceChildren(el('p', 'muted-meta', 'No models match your filter.'));
      return;
    }

    const nodes = entries.map(([id, s]) => {
      const row = el('div', 'row-card');
      const top = el('div', 'row-top');
      const left = el('div', 'row-name');
      left.append(el('span', 'badge', s.provider || 'api'), el('span', 'mono row-title', id));
      if (s.contextTier?.threshold) {
        left.append(el('span', 'badge rate-fallback', `>${Math.round(s.contextTier.threshold / 1000)}k tier`));
      }
      top.append(left, el('span', 'badge mono', `${fmtRate(s.input)} / ${fmtRate(s.output)}`));

      const stats = el('div', 'row-stats');
      stats.append(
        el('span', '', `In ${fmtRate(s.input)}/M`),
        el('span', '', `Cache Read ${fmtRate(s.cacheRead ?? s.input * 0.1)}/M`),
        el('span', '', `5m Write ${fmtRate(s.cacheWrite5m ?? s.input * 1.25)}/M`),
        el('span', '', `1h Write ${fmtRate(s.cacheWrite1h ?? s.input * 2.0)}/M`),
        el('span', '', `Out ${fmtRate(s.output)}/M`),
      );
      if (s.contextTier?.threshold) {
        stats.append(
          el(
            'span',
            '',
            `>${Math.round(s.contextTier.threshold / 1000)}k: ${fmtRate(s.contextTier.input)} in / ${fmtRate(s.contextTier.output)} out`,
          ),
        );
      }
      row.append(top, stats);
      return row;
    });

    list.replaceChildren(...nodes);
  };
})();

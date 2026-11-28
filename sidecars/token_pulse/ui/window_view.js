(() => {
  const TP = /** @type {TokenPulseNamespace} */ (/** @type {unknown} */ (window.TP = window.TP || /** @type {TokenPulseNamespace} */ ({})));
  const { $, el, fmtRate, fmtTokens, fmtUsd, renderKpis, renderStackedChart } = TP;

  /**
   * Render the Window & API tab (KPIs, prorated ROI banner, harnesses, workspaces, models).
   * Example: TP.renderWindowTab(snapshot, { onSelectWorkspace: (ws) => applyWs(ws) });
   */
  TP.renderWindowTab = (snap, { onSelectWorkspace } = {}) => {
    const w = snap.windowSummary;
    const pm = snap.pricingMeta || {};
    const verifiedLabel = pm.verifiedAt ? new Date(pm.verifiedAt).toLocaleDateString() : 'bundled';
    $('pricing-meta').textContent = `Rates: ${pm.source || 'models.dev'} (${pm.modelCount || 0} models · verified ${verifiedLabel}${pm.fromCache ? ' · live cache' : ''})`;
    $('rates-summary-meta').textContent = `${pm.modelCount || 0} models`;

    renderKpis($('window-kpis'), w, `${w.conversations} sessions`);

    const roiBanner = $('plan-roi-banner');
    if (w.planUsd > 0 && w.proratedPlanUsd > 0) {
      const mult = w.apiValueMultiple || 0;
      const net = w.netSavingsVsPlan || 0;
      const daysLabel = w.planWindowDays < 1 ? `${Math.round(w.planWindowDays * 24)}h` : `${w.planWindowDays.toFixed(w.planWindowDays % 1 === 0 ? 0 : 1)}d`;
      const prefix = net >= 0 ? `Saved ${fmtUsd(net)}` : `${fmtUsd(Math.abs(net))} below`;
      const pace = w.projectedMonthlyUsd ? ` · ${fmtUsd(w.projectedMonthlyUsd)}/mo pace` : '';
      roiBanner.replaceChildren(
        el(
          'span',
          '',
          `${daysLabel} Direct API: ${fmtUsd(w.costWithCache)} vs ${fmtUsd(w.proratedPlanUsd)} prorated ($${w.planUsd}/mo plan) → ${mult.toFixed(2)}x value (${prefix}${pace}).`,
        ),
      );
      roiBanner.classList.remove('hidden');
    } else {
      roiBanner.classList.add('hidden');
    }

    const caveatEl = $('window-caveat');
    const caveats = [];
    if ((w.unknownModelTurns || 0) > 0) {
      caveats.push(`${w.unknownModelTurns.toLocaleString()} turns lack a logged model ID (${fmtTokens(w.unknownModelTokens)} tokens estimated at fallback rates)`);
    }
    if ((w.outputOnlyTurns || 0) > 0) {
      caveats.push(`${w.outputOnlyTurns.toLocaleString()} output-only turns (${fmtUsd(w.outputOnlyCost)}) exclude unlogged input/cache tokens`);
    }
    if (caveats.length > 0) {
      caveatEl.replaceChildren(el('span', '', caveats.join(' · ')));
      caveatEl.classList.remove('hidden');
    } else {
      caveatEl.classList.add('hidden');
    }

    const dailyBox = $('daily-chart');
    if (w.dailySeries?.length) {
      renderStackedChart(dailyBox, w.dailySeries, (d) => d.label);
    } else {
      dailyBox.replaceChildren();
    }

    const hList = $('harness-breakdown');
    if (!w.byHarness?.length) {
      hList.replaceChildren(el('p', 'muted-meta', 'No usage in this window.'));
    } else {
      const hNodes = w.byHarness.map((h) => {
        const row = el('div', 'row-card');
        const top = el('div', 'row-top');
        top.append(
          el('span', `badge harness-${h.harness}`, h.harnessLabel),
          el('span', 'badge mono', fmtTokens(h.grandTotal)),
        );
        const stats = el('div', 'row-stats');
        const hOutputOnly = h.inputTokens + h.cacheWriteTokens + h.cacheReadTokens === 0 && h.outputTokens > 0;
        stats.append(
          el('span', '', `${h.sessions} sessions`),
          el('span', '', `${h.turns} turns`),
          el('span', '', hOutputOnly ? 'output-only' : `${h.cacheHitPct.toFixed(1)}% cache hit`),
          ...(h.thinkingTokens > 0 ? [el('span', '', `${fmtTokens(h.thinkingTokens)} thinking`)] : []),
          el('span', '', `Direct API ${fmtUsd(h.costWithCache)}`),
        );
        row.append(top, stats);
        return row;
      });
      hList.replaceChildren(...hNodes);
    }

    const wsList = $('workspace-breakdown');
    if (!w.byWorkspace?.length) {
      wsList.replaceChildren(el('p', 'muted-meta', 'No workspace data in this window.'));
    } else {
      const wsNodes = w.byWorkspace.slice(0, 12).map((ws) => {
        const row = el('div', 'row-card');
        const top = el('div', 'row-top');
        const btn = el('button', 'agent-link', ws.workspace);
        btn.type = 'button';
        btn.title = `Filter by workspace: ${ws.workspace}`;
        btn.addEventListener('click', () => onSelectWorkspace?.(ws.workspace === '(unassigned)' ? '' : ws.workspace));
        top.append(btn, el('span', 'badge mono', fmtUsd(ws.costWithCache)));
        const stats = el('div', 'row-stats');
        stats.append(
          el('span', '', `${ws.sessions} sessions`),
          el('span', '', `${ws.turns} turns`),
          el('span', '', `${fmtTokens(ws.grandTotal)} tokens`),
          el('span', '', `${ws.cacheHitPct.toFixed(1)}% cache hit`),
        );
        row.append(top, stats);
        return row;
      });
      wsList.replaceChildren(...wsNodes);
    }

    const mList = $('model-breakdown');
    if (!w.byModel?.length) {
      mList.replaceChildren(el('p', 'muted-meta', 'No model usage in this window.'));
    } else {
      const mNodes = w.byModel.map((m) => {
        const row = el('div', 'row-card');
        const top = el('div', 'row-top');
        const left = el('div', 'row-name');
        left.append(el('span', 'mono row-title', m.model));
        if (m.rateSample) {
          const isExact = m.exactRateTurns > 0;
          const rateText = isExact
            ? `${fmtRate(m.rateSample.input)}/${fmtRate(m.rateSample.cacheRead)}/${fmtRate(m.rateSample.output)}`
            : 'estimated fallback';
          left.append(el('span', `badge ${isExact ? 'rate-exact' : 'rate-fallback'}`, rateText));
          if (m.contextCliffTurns > 0) {
            left.append(el('span', 'badge', `${m.contextCliffTurns} >ctx tier`));
          }
        }
        top.append(left, el('span', 'badge mono', fmtTokens(m.grandTotal)));

        const stats = el('div', 'row-stats');
        stats.append(
          el('span', '', `${m.turns} turns`),
          el('span', '', `${fmtTokens(m.inputTokens)} fresh`),
          el('span', '', `${fmtTokens(m.cacheReadTokens)} read (${m.cacheHitPct.toFixed(1)}%)`),
          ...(m.cacheWriteTokens > 0 ? [el('span', '', `${fmtTokens(m.cacheWriteTokens)} write`)] : []),
          el('span', '', `${fmtTokens(m.outputTokens)} out`),
          ...(m.thinkingTokens > 0 ? [el('span', '', `${fmtTokens(m.thinkingTokens)} think`)] : []),
          el('span', '', `Direct API ${fmtUsd(m.costWithCache)} (no-cache ${fmtUsd(m.costWithoutCache)})`),
        );
        row.append(top, stats);
        return row;
      });
      mList.replaceChildren(...mNodes);
    }
  };
})();

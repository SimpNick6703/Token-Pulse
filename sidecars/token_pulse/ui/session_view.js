(() => {
  const TP = /** @type {TokenPulseNamespace} */ (/** @type {unknown} */ (window.TP = window.TP || /** @type {TokenPulseNamespace} */ ({})));
  const { $, buildCacheRing, buildProportionBar, el, fmtRate, fmtTokens, fmtUsd, renderKpis, renderStackedChart } = TP;

  function renderModelRow(m) {
    const row = el('div', 'row-card');
    const top = el('div', 'row-top');
    const left = el('div', 'row-name');
    left.append(el('span', 'mono row-title', m.model));
    if (m.rateSample) {
      const isExact = m.exactRateTurns > 0;
      const rateLabel = isExact
        ? `${fmtRate(m.rateSample.input)}/${fmtRate(m.rateSample.cacheRead)}/${fmtRate(m.rateSample.output)} per 1M`
        : 'estimated fallback';
      left.append(el('span', `badge ${isExact ? 'rate-exact' : 'rate-fallback'}`, rateLabel));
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
      ...(m.thinkingTokens > 0 ? [el('span', '', `${fmtTokens(m.thinkingTokens)} thinking`)] : []),
      el('span', '', `Direct API ${fmtUsd(m.costWithCache)} (no-cache ${fmtUsd(m.costWithoutCache)})`),
    );
    row.append(top, stats);
    return row;
  }

  function renderAgentTree(container, rows, { onInspect, onOpenChat }) {
    if (!rows?.length) {
      container.replaceChildren(el('p', 'muted-meta', 'None recorded.'));
      return;
    }

    const root = rows.find((r) => r.isCoordinator) || rows[0];
    const children = rows.filter((r) => r !== root);

    const buildNode = (r, isChild) => {
      const card = el('div', isChild ? 'row-card tp-branch-card' : 'row-card tp-root-card');
      const top = el('div', 'row-top');
      const left = el('div', 'row-name');
      left.append(el('span', `badge harness-${r.harness}`, r.harnessLabel || r.harness));
      if (r.role && r.role !== 'main') left.append(el('span', 'badge', r.role));
      if (r.status && r.status !== 'active') left.append(el('span', `badge status-${r.status}`, r.status));
      if ((r.modelsUsed?.length || 0) > 1) {
        left.append(el('span', 'badge model-switch', `${r.modelsUsed.length} models`));
      }

      const btn = el('button', 'agent-link', r.title || r.conversationId.slice(0, 8));
      btn.type = 'button';
      btn.title = `Inspect ${r.title} (${r.conversationId})`;
      btn.addEventListener('click', () => onInspect(r));
      left.append(btn);

      const right = el('div', 'row-actions');
      if (r.harness === 'antigravity_app' && r.status === 'active' && window.sidecar?.ui?.toggleConversation) {
        const openBtn = el('button', 'ghost-btn sm', 'Open');
        openBtn.type = 'button';
        openBtn.title = 'Open conversation in Antigravity';
        openBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          onOpenChat?.(r);
        });
        right.append(openBtn);
      }
      right.append(el('span', 'badge mono', fmtTokens(r.grandTotal)));

      top.append(left, right);

      const stats = el('div', 'row-stats');
      if (r.telemetryMode === 'output_only') {
        stats.append(
          el('span', '', `${r.turns} turns`),
          el('span', '', `${fmtTokens(r.outputTokens)} out (output-only)`),
          el('span', '', fmtUsd(r.costWithCache)),
        );
      } else {
        stats.append(
          el('span', '', `${r.turns} turns`),
          el('span', '', `${fmtTokens(r.inputTokens)} fresh`),
          el('span', '', `${fmtTokens(r.cacheReadTokens)} read (${r.cacheHitPct.toFixed(1)}%)`),
          ...(r.cacheWriteTokens > 0 ? [el('span', '', `${fmtTokens(r.cacheWriteTokens)} write`)] : []),
          el('span', '', `${fmtTokens(r.outputTokens)} out`),
          ...(r.thinkingTokens > 0 ? [el('span', '', `${fmtTokens(r.thinkingTokens)} think`)] : []),
          el('span', '', `API ${fmtUsd(r.costWithCache)}`),
        );
      }
      card.append(top, stats);
      return card;
    };

    const nodes = [buildNode(root, false)];
    if (children.length > 0) {
      const branch = el('div', 'tp-br');
      const cards = el('div', 'tp-br-cards');
      for (const c of children) cards.append(buildNode(c, true));
      branch.append(cards);
      nodes.push(branch);
    }

    container.replaceChildren(...nodes);
  }

  TP.renderSessionTab = (snap, { onResetInspect, onInspectSession, onOpenChat, onOpenHistory }) => {
    const s = snap.currentSession;
    const banner = $('session-banner');
    const hero = $('session-hero');
    const caveat = $('session-caveat');
    const modelsCard = $('session-models-card');
    const timelineEl = $('session-model-timeline');
    const kpis = $('session-kpis');
    const chartCard = $('turn-chart-card');
    const agentsSec = $('agents-section');
    const concCard = $('concurrent-card');

    if (!s) {
      banner.classList.add('hidden');
      caveat.classList.add('hidden');
      modelsCard.classList.add('hidden');
      kpis.replaceChildren();
      chartCard.classList.add('hidden');
      agentsSec.classList.add('hidden');
      concCard.classList.add('hidden');

      const title = snap.waitingForFirstTurn
        ? 'Watching this chat for the first response…'
        : 'No sessions match the current filters';
      const sub = snap.waitingForFirstTurn
        ? `Conversation ${String(snap.convId || '').slice(0, 8)} has no completed turns logged yet. Telemetry appears as soon as the first turn finishes.`
        : 'Switch to Window & API or All Sessions to view history across your agents.';
      const browseBtn = el('button', 'ghost-btn sm', 'Browse All Sessions');
      browseBtn.type = 'button';
      browseBtn.addEventListener('click', () => onOpenHistory?.());
      const foot = el('div', 'tp-goal-prog');
      foot.append(el('span', 'tp-goal-stat', sub), browseBtn);
      hero.replaceChildren(el('span', 'tp-glbl', 'Current Chat'), el('b', 'tp-goal-title', title), foot);
      return;
    }

    chartCard.classList.remove('hidden');
    agentsSec.classList.remove('hidden');

    if (s.isPinnedInspect) {
      const msg = el('span', '', `Inspecting ${s.harnessLabel} session (${s.status})`);
      const actions = el('div', 'row-actions');
      if (s.harness === 'antigravity_app' && s.status === 'active' && window.sidecar?.ui?.toggleConversation) {
        const openBtn = el('button', 'ghost-btn sm', 'Open Chat');
        openBtn.type = 'button';
        openBtn.addEventListener('click', () => onOpenChat?.(s));
        actions.append(openBtn);
      }
      const resetBtn = el('button', 'ghost-btn sm', 'Back to Current');
      resetBtn.type = 'button';
      resetBtn.addEventListener('click', onResetInspect);
      actions.append(resetBtn);
      banner.replaceChildren(msg, actions);
      banner.classList.remove('hidden');
    } else if (s.isFallback) {
      banner.replaceChildren(el('span', '', 'Showing your most recent session (opened outside an active chat).'));
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    const labelRow = el('div', 'tp-glbl-row');
    const metaParts = [s.harnessLabel];
    if (s.workspace) metaParts.push(s.workspace);
    metaParts.push(s.conversationId.slice(0, 8));
    const glbl = el('span', 'tp-glbl', metaParts.join(' · '));

    const badges = el('div', 'session-badges');
    if (s.modelSwitches > 0) {
      badges.append(el('span', 'badge model-switch', `${s.modelSwitches} model switch${s.modelSwitches === 1 ? '' : 'es'}`));
    }
    if (s.status !== 'active') badges.append(el('span', `badge status-${s.status}`, s.status));
    labelRow.append(glbl, badges);

    const titleEl = el('b', 'tp-goal-title', s.title);

    const isOutputOnly = s.totals.totalInput === 0 && s.totals.outputTokens > 0;
    const progRow = el('div', 'tp-goal-prog');
    progRow.append(
      buildCacheRing(s.totals.cacheHitPct, isOutputOnly),
      el(
        'span',
        'tp-goal-stat',
        isOutputOnly
          ? `${fmtTokens(s.totals.grandTotal)} output-only`
          : `${s.totals.cacheHitPct.toFixed(1)}% KV hit · ${fmtUsd(s.totals.costWithCache)} Direct API`,
      ),
      buildProportionBar(s.totals),
    );
    hero.replaceChildren(labelRow, titleEl, progRow);

    renderKpis(kpis, s.totals, `${s.totals.agents} agent${s.totals.agents === 1 ? '' : 's'}`);

    const caveats = [];
    if ((s.totals.unknownModelTurns || 0) > 0) {
      caveats.push(`${s.totals.unknownModelTurns} turns lack a logged model ID (estimated with fallback rates)`);
    }
    if ((s.totals.outputOnlyTurns || 0) > 0 && s.telemetryMode !== 'full') {
      caveats.push(`${s.totals.outputOnlyTurns} turns are output-only (prompt/cache tokens not logged by client)`);
    }
    if (caveats.length > 0) {
      caveat.replaceChildren(el('span', '', caveats.join(' · ')));
      caveat.classList.remove('hidden');
    } else {
      caveat.classList.add('hidden');
    }

    if (s.byModel?.length) {
      modelsCard.classList.remove('hidden');
      const switchNote =
        s.modelSwitches > 0
          ? `${s.byModel.length} models · ${s.modelSwitches} mid-session switch${s.modelSwitches === 1 ? '' : 'es'}`
          : `${s.byModel.length} model${s.byModel.length === 1 ? '' : 's'}`;
      $('session-models-meta').textContent = switchNote;

      if ((s.modelTimeline?.length || 0) > 1) {
        const pills = s.modelTimeline.map((seg) => {
          const range = seg.startTurn === seg.endTurn ? `T${seg.startTurn}` : `T${seg.startTurn}–${seg.endTurn}`;
          return el('span', 'badge mono', `${range}: ${seg.model}`);
        });
        timelineEl.replaceChildren(...pills);
        timelineEl.classList.remove('hidden');
      } else {
        timelineEl.classList.add('hidden');
      }

      $('session-models-list').replaceChildren(...s.byModel.map(renderModelRow));
    } else {
      modelsCard.classList.add('hidden');
    }

    const turnBox = $('turn-chart');
    if (s.turnSeries?.length) {
      const recent = s.turnSeries.slice(-40);
      $('turn-chart-meta').textContent = `Last ${recent.length} of ${s.turnSeries.length} turns`;
      renderStackedChart(turnBox, recent, null);
    } else {
      $('turn-chart-meta').textContent = '0 turns';
      turnBox.replaceChildren(el('p', 'muted-meta', 'No turns recorded yet.'));
    }

    $('agents-meta').textContent = `${s.agents.length} total`;
    renderAgentTree($('agents-list'), s.agents, { onInspect: onInspectSession, onOpenChat });

    if (s.concurrent?.length) {
      concCard.classList.remove('hidden');
      const concNodes = s.concurrent.map((c) => {
        const card = el('div', 'row-card');
        const top = el('div', 'row-top');
        const left = el('div', 'row-name');
        left.append(el('span', `badge harness-${c.harness}`, c.harnessLabel));
        const btn = el('button', 'agent-link', c.title);
        btn.type = 'button';
        btn.addEventListener('click', () => onInspectSession(c));
        left.append(btn);
        top.append(left, el('span', 'badge mono', fmtTokens(c.grandTotal)));
        const stats = el('div', 'row-stats');
        stats.append(el('span', '', `${c.turns} turns`), el('span', '', fmtUsd(c.costWithCache)));
        card.append(top, stats);
        return card;
      });
      $('concurrent-list').replaceChildren(...concNodes);
    } else {
      concCard.classList.add('hidden');
    }
  };
})();

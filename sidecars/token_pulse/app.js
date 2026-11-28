(() => {
  /** @type {TokenPulseNamespace} */
  const TP = /** @type {TokenPulseNamespace} */ (/** @type {unknown} */ (window.TP = window.TP || /** @type {TokenPulseNamespace} */ ({})));
  const { $, apiFetch, createSessionsTable, currentConvId, el, renderRatesTab, renderSessionTab, renderWindowTab } = TP;

  const POLL_MS = 12_000;
  const PLAN_STORAGE_KEY = 'tokenPulse.planUsd';
  const PRESET_PLANS = new Set(['0', '20', '100', '200']);

  const savedPlan = Number(localStorage.getItem(PLAN_STORAGE_KEY) || 0) || 0;
  const state = {
    activeTab: 'session',
    windowKey: '24h',
    tier: 'auto',
    planUsd: savedPlan,
    harness: 'all',
    statusFilter: 'all',
    workspaceFilter: 'all',
    inspectKey: '',
    search: '',
    ratesSearch: '',
    sessionEtag: '',
    sessionSnap: null,
    globalSnap: null,
    pricing: null,
    purgeConfirmArmed: false,
    firstLoaded: false,
    lastSyncSeq: -1,
  };

  function initPlanControl() {
    const sel = /** @type {HTMLSelectElement} */ ($('plan-select'));
    const customInput = /** @type {HTMLInputElement} */ ($('plan-custom-input'));
    const str = String(state.planUsd);
    if (PRESET_PLANS.has(str)) {
      sel.value = str;
      customInput.classList.add('hidden');
    } else if (state.planUsd > 0) {
      sel.value = 'custom';
      customInput.value = str;
      customInput.classList.remove('hidden');
    } else {
      sel.value = '0';
      customInput.classList.add('hidden');
    }
    sel.classList.toggle('set', state.planUsd > 0);
  }
  initPlanControl();

  let toastTimer = 0;
  /** Display a transient status toast message. */
  function showToast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => t.classList.add('hidden'), 2600);
  }

  function revealShell() {
    if (!state.firstLoaded) {
      state.firstLoaded = true;
      $('loading').classList.add('hidden');
      $('shell').classList.remove('hidden');
    }
  }

  function setLiveState(mode, syncing = false) {
    const live = $('live');
    const label = $('live-label');
    if (mode === 'stale') {
      live.classList.add('stale');
      live.classList.remove('flash');
      label.textContent = 'Stale';
      return;
    }
    live.classList.remove('stale');
    label.textContent = syncing ? 'Syncing' : 'Live';
    if (mode === 'flash') {
      live.classList.add('flash');
      window.setTimeout(() => live.classList.remove('flash'), 650);
    }
  }

  // ---------- Tabs (focusgroup + keyboard fallback + hidden=until-found) ----------
  /** @type {HTMLElement[]} */
  const tabButtons = /** @type {HTMLElement[]} */ ([...document.querySelectorAll('.tabs [role="tab"]')]);
  /** @type {HTMLElement[]} */
  const tabPanels = /** @type {HTMLElement[]} */ ([...document.querySelectorAll('[role="tabpanel"]')]);

  /** Activate a top-level view tab and lazily load global metrics when needed. */
  function selectTab(tabName) {
    state.activeTab = tabName;
    for (const btn of tabButtons) {
      const selected = btn.dataset.tab === tabName;
      btn.setAttribute('aria-selected', String(selected));
      btn.toggleAttribute('focusgroupstart', selected);
      if (selected) {
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
    for (const panel of tabPanels) {
      const active = panel.id === `panel-${tabName}`;
      if (active) {
        panel.removeAttribute('hidden');
        panel.setAttribute('tabindex', '0');
      } else {
        panel.setAttribute('hidden', 'until-found');
        panel.removeAttribute('tabindex');
      }
    }

    const showGlobalBar = tabName === 'window' || tabName === 'sessions';
    $('global-toolbar').classList.toggle('hidden', !showGlobalBar);

    if (showGlobalBar) {
      void loadGlobalSnapshot();
    }
  }

  for (const btn of tabButtons) {
    btn.addEventListener('click', () => selectTab(btn.dataset.tab || 'session'));
  }

  if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) {
    const tablist = document.querySelector('.tabs');
    tablist?.addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
      const idx = tabButtons.indexOf(/** @type {HTMLElement} */ (document.activeElement));
      if (idx === -1) return;
      let next = -1;
      if (e.key === 'ArrowRight') next = (idx + 1) % tabButtons.length;
      else if (e.key === 'ArrowLeft') next = (idx - 1 + tabButtons.length) % tabButtons.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabButtons.length - 1;
      if (next !== -1) {
        e.preventDefault();
        tabButtons[next].focus();
        selectTab(tabButtons[next].dataset.tab || 'session');
      }
    });
  }

  for (const panel of tabPanels) {
    panel.addEventListener('beforematch', () => {
      selectTab(panel.id.replace('panel-', ''));
    });
  }

  // ---------- Header & Navigation ----------
  function inspectSessionInPane(row) {
    state.inspectKey = row.sessionKey;
    state.sessionEtag = '';
    selectTab('session');
    void loadSessionFast();
  }

  function openChatInHost(row) {
    if (row?.harness === 'antigravity_app' && row?.status === 'active' && window.sidecar?.ui?.toggleConversation) {
      window.sidecar.ui.toggleConversation(row.conversationId);
    }
  }

  const sessionsTable = createSessionsTable({ onInspect: inspectSessionInPane });

  function renderSharedCounts(snap, fromGlobal = false) {
    const sc = snap.statusCounts || { active: 0, deleted: 0, archived: 0 };
    const deadTotal = sc.deleted + sc.archived;
    const totalTracked = sc.active + deadTotal;

    const pill = $('ledger-pill');
    if (totalTracked > 0) {
      pill.textContent = `${totalTracked} tracked`;
      pill.classList.remove('hidden');
    }
    $('global-ledger-summary').textContent = `${sc.active} active · ${deadTotal} deleted/archived`;

    const purgeBtn = $('purge-btn');
    if (deadTotal > 0) {
      purgeBtn.classList.remove('hidden');
      if (!state.purgeConfirmArmed) {
        purgeBtn.classList.remove('danger');
        purgeBtn.textContent = `Purge (${deadTotal})`;
      }
    } else {
      purgeBtn.classList.add('hidden');
      state.purgeConfirmArmed = false;
    }

    const wsBtn = $('ws-clear-btn');
    if (state.workspaceFilter && state.workspaceFilter !== 'all') {
      wsBtn.textContent = `Project: ${state.workspaceFilter} ×`;
      wsBtn.classList.remove('hidden');
    } else {
      wsBtn.classList.add('hidden');
    }

    // Only overwrite harness chip counts from global snapshot or when statusFilter is 'all'.
    if (fromGlobal || state.statusFilter === 'all') {
      const hc = snap.harnessCounts || {};
      for (const btn of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#harness-bar .chip'))) {
        const h = btn.dataset.harness;
        const countEl = btn.querySelector('.chip-count');
        if (countEl) countEl.textContent = String(hc[h] ?? 0);
        btn.classList.toggle('on', h === state.harness);
      }
    }

    if (fromGlobal && typeof snap.filteredSessionCount === 'number') {
      $('tab-count-sessions').textContent = String(snap.filteredSessionCount);
    } else if (!state.globalSnap && totalTracked > 0) {
      $('tab-count-sessions').textContent = String(totalTracked);
    }
  }

  function renderSessionFast(snap) {
    state.sessionSnap = snap;
    revealShell();

    const cs = snap.currentSession;
    $('back-current-btn').classList.toggle('hidden', !cs?.isPinnedInspect);
    $('tab-count-session').textContent = cs ? String(cs.totals.turns) : '';

    renderSharedCounts(snap, false);
    renderSessionTab(snap, {
      onResetInspect: () => {
        state.inspectKey = '';
        state.sessionEtag = '';
        void loadSessionFast();
      },
      onInspectSession: inspectSessionInPane,
      onOpenChat: openChatInHost,
      onOpenHistory: () => selectTab('sessions'),
    });
  }

  function renderGlobalViews(snap) {
    state.globalSnap = snap;
    renderSharedCounts(snap, true);
    $('tab-count-window').textContent = snap.windowSummary ? String(snap.windowSummary.conversations) : '';
    renderWindowTab(snap, {
      onSelectWorkspace: (ws) => {
        state.workspaceFilter = ws || 'all';
        void loadGlobalSnapshot();
      },
    });
    if (state.activeTab === 'sessions') {
      sessionsTable.render(snap.sessions, state.search);
    }
  }

  function renderLoadError(err) {
    revealShell();
    setLiveState('stale');
    const banner = $('session-banner');
    const retry = el('button', 'ghost-btn sm', 'Retry');
    retry.type = 'button';
    retry.addEventListener('click', () => void loadSessionFast());
    banner.replaceChildren(
      el('span', '', `Unable to reach Token Pulse backend (${err?.message || 'timeout'}). Retrying automatically…`),
      retry,
    );
    banner.classList.remove('hidden');
  }

  async function loadSessionFast() {
    try {
      const conv = encodeURIComponent(currentConvId());
      const insp = encodeURIComponent(state.inspectKey);
      const t = encodeURIComponent(state.tier);
      const etag = encodeURIComponent(state.sessionEtag);
      const snap = await apiFetch(
        `/api/session?conversationId=${conv}&inspectKey=${insp}&tier=${t}&etag=${etag}`,
      );
      if (snap.unchanged) {
        revealShell();
        setLiveState('ok', Boolean(snap.syncStatus?.syncing));
        return;
      }
      state.sessionEtag = snap.etag || '';
      setLiveState('flash', Boolean(snap.syncStatus?.syncing));
      renderSessionFast(snap);

      const nextSeq = Number(snap.syncStatus?.syncSeq || 0);
      if (state.lastSyncSeq !== -1 && nextSeq !== state.lastSyncSeq && (state.activeTab === 'window' || state.activeTab === 'sessions')) {
        void loadGlobalSnapshot();
      }
      state.lastSyncSeq = nextSeq;
    } catch (err) {
      if (!state.firstLoaded) {
        renderLoadError(err);
      } else {
        setLiveState('stale');
      }
    }
  }

  async function loadGlobalSnapshot() {
    try {
      const conv = encodeURIComponent(currentConvId());
      const insp = encodeURIComponent(state.inspectKey);
      const w = encodeURIComponent(state.windowKey);
      const t = encodeURIComponent(state.tier);
      const h = encodeURIComponent(state.harness);
      const st = encodeURIComponent(state.statusFilter);
      const ws = encodeURIComponent(state.workspaceFilter);
      const plan = encodeURIComponent(String(state.planUsd));
      const includeSessions = state.activeTab === 'sessions' ? '1' : '0';
      const snap = await apiFetch(
        `/api/snapshot?conversationId=${conv}&inspectKey=${insp}&window=${w}&tier=${t}&harness=${h}&status=${st}&workspace=${ws}&planUsd=${plan}&includeSessions=${includeSessions}`,
      );
      setLiveState('flash', Boolean(snap.syncStatus?.syncing));
      renderGlobalViews(snap);
    } catch {
      setLiveState('stale');
    }
  }

  async function loadPricing() {
    try {
      state.pricing = /** @type {PricingResponse} */ (/** @type {unknown} */ (await apiFetch('/api/pricing')));
      renderRatesTab(state.pricing, state.ratesSearch);
    } catch {
      // Keep existing pricing on transient error.
    }
  }

  async function triggerPricingRefresh(btn) {
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = 'Checking…';
    try {
      const res = /** @type {PricingRefreshResponse} */ (/** @type {unknown} */ (
        await apiFetch('/api/pricing/refresh', { method: 'POST', body: '{}' }, 12_000)
      ));
      if (res.rateLimited) {
        showToast(`Rate limited by models.dev — retry in ${res.retryAfterSec || 60}s`);
      } else if (res.throttled) {
        showToast('Rates checked recently — using cached catalog');
      } else if (res.notModified) {
        showToast('Live rates already up to date (304 Not Modified)');
      } else if (res.ok) {
        showToast(`Verified ${res.updatedModels} model rates from models.dev`);
      } else {
        showToast(`Offline — using cached rates (${res.error || 'network unavailable'})`);
      }
      state.sessionEtag = '';
      await Promise.all([
        loadPricing(),
        loadSessionFast(),
        ...(state.activeTab === 'window' || state.activeTab === 'sessions' ? [loadGlobalSnapshot()] : []),
      ]);
    } catch {
      showToast('Unable to reach models.dev; using cached rates');
    } finally {
      btn.textContent = orig;
      btn.disabled = false;
    }
  }

  // ---------- Controls ----------
  $('manual-refresh-btn').addEventListener('click', async () => {
    const btn = /** @type {HTMLButtonElement} */ ($('manual-refresh-btn'));
    btn.disabled = true;
    state.sessionEtag = '';
    try {
      await apiFetch('/api/sync/refresh', { method: 'POST', body: '{}' }).catch(() => null);
      if (state.activeTab === 'session') {
        await loadSessionFast();
      } else {
        await Promise.all([loadSessionFast(), loadGlobalSnapshot()]);
      }
      showToast('Refreshed');
    } finally {
      btn.disabled = false;
    }
  });

  $('back-current-btn').addEventListener('click', () => {
    state.inspectKey = '';
    state.sessionEtag = '';
    void loadSessionFast();
  });

  $('ws-clear-btn').addEventListener('click', () => {
    state.workspaceFilter = 'all';
    void loadGlobalSnapshot();
  });

  for (const btn of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#harness-bar .chip'))) {
    btn.addEventListener('click', () => {
      state.harness = btn.dataset.harness || 'all';
      void loadGlobalSnapshot();
    });
  }

  $('status-filter').addEventListener('change', (e) => {
    const target = /** @type {HTMLSelectElement} */ (e.target);
    state.statusFilter = target.value;
    target.classList.toggle('set', state.statusFilter !== 'all');
    void loadGlobalSnapshot();
  });

  $('purge-btn').addEventListener('click', async () => {
    const btn = /** @type {HTMLButtonElement} */ ($('purge-btn'));
    if (!state.purgeConfirmArmed) {
      state.purgeConfirmArmed = true;
      btn.classList.add('danger');
      btn.textContent = 'Confirm Purge?';
      window.setTimeout(() => {
        if (state.purgeConfirmArmed) {
          state.purgeConfirmArmed = false;
          if (state.globalSnap) renderSharedCounts(state.globalSnap, true);
        }
      }, 4000);
      return;
    }
    state.purgeConfirmArmed = false;
    btn.disabled = true;
    try {
      const res = /** @type {PurgeResponse} */ (/** @type {unknown} */ (
        await apiFetch('/api/ledger/purge-deleted', { method: 'POST', body: '{}' })
      ));
      state.inspectKey = '';
      state.sessionEtag = '';
      showToast(`Purged ${res.purgedSessions || 0} deleted/archived sessions`);
      await Promise.all([loadSessionFast(), loadGlobalSnapshot()]);
    } catch (err) {
      showToast(`Purge failed: ${err?.message || 'error'}`);
    } finally {
      btn.disabled = false;
    }
  });

  const segButtons = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.seg-btn'));
  for (const btn of segButtons) {
    btn.addEventListener('click', () => {
      for (const b of segButtons) b.classList.remove('on');
      btn.classList.add('on');
      state.windowKey = btn.dataset.window || '24h';
      void loadGlobalSnapshot();
    });
  }

  $('tier-select').addEventListener('change', (e) => {
    const target = /** @type {HTMLSelectElement} */ (e.target);
    state.tier = target.value;
    target.classList.toggle('set', state.tier !== 'auto');
    state.sessionEtag = '';
    void loadSessionFast();
    if (state.activeTab === 'window' || state.activeTab === 'sessions') {
      void loadGlobalSnapshot();
    }
  });

  $('plan-select').addEventListener('change', (e) => {
    const target = /** @type {HTMLSelectElement} */ (e.target);
    const val = target.value;
    const customInput = /** @type {HTMLInputElement} */ ($('plan-custom-input'));
    if (val === 'custom') {
      customInput.classList.remove('hidden');
      customInput.focus();
      const num = Number(customInput.value || 0);
      if (num > 0) {
        state.planUsd = num;
        localStorage.setItem(PLAN_STORAGE_KEY, String(num));
        void loadGlobalSnapshot();
      }
      target.classList.add('set');
      return;
    }
    customInput.classList.add('hidden');
    state.planUsd = Number(val) || 0;
    target.classList.toggle('set', state.planUsd > 0);
    localStorage.setItem(PLAN_STORAGE_KEY, String(state.planUsd));
    void loadGlobalSnapshot();
  });

  $('plan-custom-input').addEventListener('input', (e) => {
    const num = Math.max(0, Number(/** @type {HTMLInputElement} */ (e.target).value || 0));
    state.planUsd = num;
    localStorage.setItem(PLAN_STORAGE_KEY, String(num));
    void loadGlobalSnapshot();
  });

  $('refresh-pricing-btn').addEventListener('click', (e) => void triggerPricingRefresh(/** @type {HTMLButtonElement} */ (e.currentTarget)));

  $('rates-drawer').addEventListener('toggle', (e) => {
    if (/** @type {HTMLDetailsElement} */ (e.currentTarget).open && !state.pricing) {
      void loadPricing();
    }
  });

  $('session-search').addEventListener('input', (e) => {
    state.search = /** @type {HTMLInputElement} */ (e.target).value;
    if (state.globalSnap) sessionsTable.render(state.globalSnap.sessions, state.search);
  });

  $('rates-search').addEventListener('input', (e) => {
    state.ratesSearch = /** @type {HTMLInputElement} */ (e.target).value;
    renderRatesTab(state.pricing, state.ratesSearch);
  });

  function syncThemeFromHost() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.append(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length >= 3) {
      const scale = c.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
    }
  }
  syncThemeFromHost();
  new MutationObserver(syncThemeFromHost).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  void loadSessionFast();
  setTimeout(() => void loadPricing(), 400);

  setInterval(() => {
    if (document.hidden) return;
    if (state.activeTab === 'window' || state.activeTab === 'sessions') {
      void loadGlobalSnapshot();
    } else {
      void loadSessionFast();
    }
  }, POLL_MS);
})();

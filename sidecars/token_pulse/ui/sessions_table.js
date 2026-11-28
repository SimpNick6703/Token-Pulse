(() => {
  /** @type {TokenPulseNamespace} */
  const TP = /** @type {TokenPulseNamespace} */ (/** @type {unknown} */ (window.TP = window.TP || /** @type {TokenPulseNamespace} */ ({})));
  const { $, el, fmtTokens, fmtUsd } = TP;
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  /**
   * Initialize the sortable, searchable All Sessions table controller.
   * Example: const table = TP.createSessionsTable({ onInspect: inspectRow });
   *
   * @param {{ onInspect: (row: SessionListRow) => void }} opts
   */
  TP.createSessionsTable = ({ onInspect }) => {
    const table = /** @type {HTMLTableElement & { startViewTransition?: (cb: () => void) => void }} */ ($('sessions-table'));
    const tbody = /** @type {HTMLTableSectionElement & { moveBefore?: (node: Node, child: Node | null) => void }} */ ($('sessions-tbody'));
    const sortStatus = $('sort-status');
    let sortCol = 4;
    let sortDir = 'descending';

    function applySort(colIdx, type, direction) {
      const rows = [...tbody.rows];
      const factor = direction === 'ascending' ? 1 : -1;
      rows.sort((a, b) => {
        const av = a.cells[colIdx]?.dataset.value ?? a.cells[colIdx]?.textContent.trim() ?? '';
        const bv = b.cells[colIdx]?.dataset.value ?? b.cells[colIdx]?.textContent.trim() ?? '';
        if (type === 'number') return factor * (Number(av) - Number(bv));
        return factor * collator.compare(av, bv);
      });

      const moveRows = () => {
        for (const r of rows) {
          if (typeof tbody.moveBefore === 'function') tbody.moveBefore(r, null);
          else tbody.appendChild(r);
        }
      };
      if (typeof table.startViewTransition === 'function') {
        table.startViewTransition(moveRows);
      } else {
        moveRows();
      }
    }

    function sortByButton(button) {
      const th = button.closest('th');
      const dir = th.getAttribute('aria-sort') === 'ascending' ? 'descending' : 'ascending';
      for (const h of table.tHead.rows[0].cells) h.removeAttribute('aria-sort');
      th.setAttribute('aria-sort', dir);
      sortCol = th.cellIndex;
      sortDir = dir;
      applySort(th.cellIndex, th.dataset.type, dir);
      sortStatus.textContent = `Sorted by ${button.textContent.trim()}, ${dir}, ${tbody.rows.length} rows`;
    }

    table.addEventListener('command', (e) => {
      const cmdEv = /** @type {Event & { command?: string, source?: HTMLButtonElement }} */ (e);
      if (cmdEv.command === '--sort' && cmdEv.source) sortByButton(cmdEv.source);
    });

    if (!('commandForElement' in HTMLButtonElement.prototype)) {
      for (const btn of table.tHead.querySelectorAll('button[command="--sort"]')) {
        btn.addEventListener('click', () => sortByButton(btn));
      }
    }

    function render(sessions, searchQuery) {
      const q = String(searchQuery || '').trim().toLowerCase();
      const filtered = (sessions || []).filter((s) => {
        if (!q) return true;
        return (
          s.title.toLowerCase().includes(q) ||
          (s.workspace || '').toLowerCase().includes(q) ||
          s.primaryModel.toLowerCase().includes(q) ||
          (s.modelsUsed || []).some((m) => m.toLowerCase().includes(q)) ||
          s.conversationId.toLowerCase().includes(q) ||
          s.harnessLabel.toLowerCase().includes(q) ||
          s.status.toLowerCase().includes(q)
        );
      });

      $('sessions-count').textContent = `All-time · ${filtered.length} of ${(sessions || []).length}`;

      const existing = new Map([...tbody.rows].map((r) => [r.dataset.sessionKey, r]));
      const nextRows = filtered.map((s) => {
        let tr = existing.get(s.sessionKey);
        if (!tr) {
          tr = document.createElement('tr');
          tr.dataset.sessionKey = s.sessionKey;

          const cTitle = document.createElement('td');
          cTitle.dataset.label = 'Session';
          const inner = el('div', 'cell-title-inner');
          const hBadge = el('span', 'badge');
          const sBadge = el('span', 'badge');
          const mBadge = el('span', 'badge model-switch');
          const btn = el('button', 'agent-link');
          btn.type = 'button';
          inner.append(hBadge, sBadge, mBadge, btn);
          cTitle.append(inner);

          const cTurns = el('td', 'num');
          cTurns.dataset.label = 'Turns';
          const cTotal = el('td', 'num mono');
          cTotal.dataset.label = 'Total';
          const cCache = el('td', 'num');
          cCache.dataset.label = 'Cache %';
          const cCost = el('td', 'num mono');
          cCost.dataset.label = 'Direct API $';

          tr.append(cTitle, cTurns, cTotal, cCache, cCost);
        }

        const [cTitle, cTurns, cTotal, cCache, cCost] = tr.cells;
        cTitle.dataset.value = s.title;
        const inner = cTitle.firstElementChild;
        const [hBadge, sBadge, mBadge, btn] = /** @type {[HTMLElement, HTMLElement, HTMLElement, HTMLButtonElement]} */ ([...inner.children]);
        hBadge.className = `badge harness-${s.harness}`;
        hBadge.textContent = s.harnessLabel;

        if (s.status !== 'active') {
          sBadge.className = `badge status-${s.status}`;
          sBadge.textContent = s.status;
          sBadge.classList.remove('hidden');
        } else {
          sBadge.classList.add('hidden');
        }

        if ((s.modelsUsed?.length || 0) > 1) {
          mBadge.textContent = `${s.modelsUsed.length}m`;
          mBadge.title = s.modelsUsed.join(' → ');
          mBadge.classList.remove('hidden');
        } else {
          mBadge.classList.add('hidden');
        }

        btn.textContent = s.workspace ? `${s.title} (${s.workspace})` : s.title;
        btn.title = `${s.harnessLabel} · ${s.title}${s.workspace ? ` [${s.workspace}]` : ''} (${(s.modelsUsed || [s.primaryModel]).join(', ')}, ${s.conversationId})`;
        btn.onclick = () => onInspect(s);

        cTurns.dataset.value = String(s.turns);
        cTurns.textContent = String(s.turns);

        cTotal.dataset.value = String(s.grandTotal);
        cTotal.textContent = fmtTokens(s.grandTotal);

        const outputOnly = s.telemetryMode === 'output_only';
        cCache.dataset.value = outputOnly ? '-1' : s.cacheHitPct.toFixed(2);
        cCache.textContent = outputOnly ? '—' : `${s.cacheHitPct.toFixed(1)}%`;

        cCost.dataset.value = s.costWithCache.toFixed(6);
        cCost.textContent = fmtUsd(s.costWithCache);

        return tr;
      });

      tbody.replaceChildren(...nextRows);
      const activeTh = table.tHead.rows[0].cells[sortCol];
      if (activeTh) {
        for (const h of table.tHead.rows[0].cells) h.removeAttribute('aria-sort');
        activeTh.setAttribute('aria-sort', sortDir);
        applySort(sortCol, activeTh.dataset.type, sortDir);
      }
    }

    return { render };
  };
})();

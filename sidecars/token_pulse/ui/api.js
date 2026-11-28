(() => {
  const TP = /** @type {TokenPulseNamespace} */ (/** @type {unknown} */ (window.TP = window.TP || /** @type {TokenPulseNamespace} */ ({})));

  /**
   * Fetch JSON from sidecar HTTP endpoints via window.sidecar.fetch with timeout.
   * Example: const data = await TP.apiFetch('/api/session');
   */
  TP.apiFetch = async (path, options = {}, timeoutMs = 4500) => {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? window.setTimeout(() => controller.abort(), timeoutMs) : 0;
    try {
      const res = await f(path, {
        ...options,
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res.ok) throw new Error(`${path}: ${res.status}`);
      return await res.json();
    } finally {
      if (timer) window.clearTimeout(timer);
    }
  };

  /** Return the active Antigravity conversationId from sidecar bridge or URL query. */
  TP.currentConvId = () => {
    const params = new URLSearchParams(window.location.search);
    return window.sidecar?.conversationId || params.get('conversationId') || '';
  };
})();

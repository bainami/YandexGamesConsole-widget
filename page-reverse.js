(() => {
  if (window.__ygPageReverseInstalled) return;
  window.__ygPageReverseInstalled = true;

  const LS_KEY = 'ygReverseOrderV1';
  const origFetch = window.fetch;

  function isReverseEnabled() {
    const ds = document.documentElement?.dataset?.ygReverse;
    if (ds === '1') return true;
    if (ds === '0') return false;
    try {
      const v = localStorage.getItem(LS_KEY);
      if (v === '0') return false;
      if (v === '1') return true;
    } catch (_) {}
    return false;
  }

  function buildFetchInit(origInput, origInit) {
    const merged = {};
    if (origInput && typeof origInput !== 'string') {
      if (origInput.headers) merged.headers = new Headers(origInput.headers);
      if (origInput.credentials) merged.credentials = origInput.credentials;
      if (origInput.mode) merged.mode = origInput.mode;
      if (origInput.referrer) merged.referrer = origInput.referrer;
      if (origInput.referrerPolicy) merged.referrerPolicy = origInput.referrerPolicy;
    }
    if (origInit) {
      if (origInit.headers) {
        const h = merged.headers ? new Headers(merged.headers) : new Headers();
        new Headers(origInit.headers).forEach((v, k) => h.set(k, v));
        merged.headers = h;
      }
      if (origInit.credentials) merged.credentials = origInit.credentials;
      if (origInit.mode) merged.mode = origInit.mode;
      if (origInit.signal) merged.signal = origInit.signal;
      if (origInit.referrer) merged.referrer = origInit.referrer;
      if (origInit.referrerPolicy) merged.referrerPolicy = origInit.referrerPolicy;
    }
    merged.method = 'GET';
    merged.cache = 'no-store';
    if (!merged.credentials) merged.credentials = 'include';
    return merged;
  }

  async function fetchJsonPage(origInput, origInit, baseUrl, pageNum) {
    const u = new URL(baseUrl.toString());
    u.searchParams.set('pageNumber', String(pageNum));
    const res = await origFetch.call(window, u.toString(), buildFetchInit(origInput, origInit));
    if (!res.ok) return null;
    return res.json();
  }

  window.fetch = async function patchedFetch(input, init) {
    const urlStr = typeof input === 'string' ? input : (input && input.url) || '';
    const method = (init && init.method) || (input && typeof input !== 'string' && input.method) || 'GET';

    if (method.toUpperCase() !== 'GET' || !urlStr.includes('/console/api/games')) {
      return origFetch.apply(this, arguments);
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(urlStr, location.origin);
    } catch (_) {
      return origFetch.apply(this, arguments);
    }

    if (!parsedUrl.searchParams.has('pageNumber')) {
      return origFetch.apply(this, arguments);
    }

    // Mark immediately (before awaiting network) so content.js never double-reverses in DOM
    try {
      document.documentElement.dataset.ygReverseActive = '1';
    } catch (_) {}

    const res = await origFetch.apply(this, arguments);
    if (!res.ok) return res;

    try {
      const data = await res.clone().json();
      if (!data || !Array.isArray(data.rows)) return res;

      document.documentElement.dataset.ygReverseActive = '1';

      if (!isReverseEnabled()) {
        return res;
      }

      const pageNum = Math.max(
        0,
        Number.isFinite(Number(data.pageNumber))
          ? Number(data.pageNumber)
          : parseInt(parsedUrl.searchParams.get('pageNumber'), 10) || 0
      );
      const pageSize = Math.max(
        1,
        Number(data.pageSize) ||
          parseInt(parsedUrl.searchParams.get('pageSize'), 10) ||
          Number(data.pagination?.pageSize) ||
          data.rows.length ||
          10
      );
      const total = Number(
        data.totalItems ?? data.pagination?.totalItems ?? data.totalCount ?? data.total ?? data.rows.length
      );

      if (!Number.isFinite(total) || total <= 1) {
        return res;
      }

      if (total <= pageSize) {
        data.rows = data.rows.slice().reverse();
      } else {
        // Exact cross-page reversal across ALL pages [0 .. total - 1]:
        // Reversed page `pageNum` displays reversed indices [revStart .. revEnd],
        // which correspond to original indices [origHigh down to origLow].
        const revStart = pageNum * pageSize;
        if (revStart >= total) {
          data.rows = [];
        } else {
          const revEnd = Math.min(total - 1, revStart + pageSize - 1);
          const origHigh = total - 1 - revStart;
          const origLow = total - 1 - revEnd;
          const pLow = Math.floor(origLow / pageSize);
          const pHigh = Math.floor(origHigh / pageSize);

          const neededPages = pLow === pHigh ? [pLow] : [pLow, pHigh];
          let mirrorFailed = false;
          const fetched = await Promise.all(
            neededPages.map(async (p) => {
              if (p === pageNum) return { p, rows: data.rows };
              const j = await fetchJsonPage(input, init, parsedUrl, p);
              if (!j || !Array.isArray(j.rows)) {
                mirrorFailed = true;
                return { p, rows: [] };
              }
              return { p, rows: j.rows };
            })
          );
          if (mirrorFailed) return res;

          const byIndex = new Map();
          for (const { p, rows } of fetched) {
            const base = p * pageSize;
            for (let i = 0; i < rows.length; i++) {
              byIndex.set(base + i, rows[i]);
            }
          }

          const out = [];
          for (let idx = origHigh; idx >= origLow; idx--) {
            if (byIndex.has(idx)) out.push(byIndex.get(idx));
          }
          if (out.length) data.rows = out;
        }
      }

      const headers = new Headers(res.headers);
      headers.delete('content-length');
      headers.set('content-type', 'application/json; charset=utf-8');
      return new Response(JSON.stringify(data), {
        status: res.status,
        statusText: res.statusText,
        headers
      });
    } catch (_) {
      return res;
    }
  };
})();

(() => {
  const ext = typeof browser !== 'undefined' ? browser : chrome;
  const HOST_ID = 'yg-revenue-subbar-v14';
  const STYLE_ID = 'yg-console-enhancer-styles-v14';

  const KEY_PINS_BY_SCOPE = 'ygPinnedGamesByScopeV1';
  const KEY_SETTINGS = 'ygWidgetSettingsV14';
  const KEY_CACHE = 'ygRevenueCacheV146';
  const KEY_CONSOLE_DARK = 'ygConsoleDarkTheme';
  const KEY_RESTORE_VIEW = 'ygRestoreGamesViewV1';

  if (document.getElementById(HOST_ID)) return;

  let isMutatingList = false;
  let pendingEnhancement = false;
  const client = ygRevenueClient(location.origin);
  const { getPeriods, fmtShortRuDate, shiftIsoDate, fetchClassicRange, fetchNewConsoleDailyRange } = client;
  let scope = null;
  let lastResizeAt = 0;
  const reports = new Map();

  let state = {
    loading: true,
    pendingDays: new Set(),
    error: null,
    currency: 'RUB',
    isDark: false,
    settingsOpen: false,
    selectedDate: null, // 'YYYY-MM-DD'
    latestAvailableDate: null,
    data: {
      byDate: {}, // { 'YYYY-MM-DD': { date, earn, adv, inapp } }
      thismonth: null,
      lastmonth: null
    },
    pinnedIds: [],
    pinnedMeta: {},
    pinsByScope: {},
    settings: {
      reverseOrder: false,
      showThisMonth: true,
      showLastMonth: false,
      showAverage: false,
      showForecast: false
    }
  };

  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        ext.storage.local.get(keys, (res) => resolve(res || {}));
      } catch (_) {
        resolve({});
      }
    });
  }

  function storageSet(obj) {
    return new Promise((resolve) => {
      try {
        ext.storage.local.set(obj, () => resolve());
      } catch (_) {
        resolve();
      }
    });
  }

  // --- AUTOMATIC CONSOLE THEME DETECTION (LIGHT / DARK) ---
  function parseRgbLuminance(colorStr) {
    const m = String(colorStr || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (!m) return null;
    const alpha = m[4] === undefined ? 1 : Number(m[4]);
    if (alpha < 0.15) return null;
    return 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
  }

  function detectConsoleDarkTheme() {
    const bgTargets = [
      document.body,
      document.documentElement,
      document.querySelector('main'),
      document.querySelector('header'),
      document.querySelector('#root')
    ].filter(Boolean);

    for (const el of bgTargets) {
      if (el.id === HOST_ID) continue;
      try {
        const lum = parseRgbLuminance(window.getComputedStyle(el).backgroundColor);
        if (lum !== null) return lum < 128;
      } catch (_) {}
    }

    const themeEls = [
      document.documentElement,
      document.body,
      document.querySelector('[class*="g-root_theme_"]'),
      document.querySelector('[data-theme]')
    ].filter(Boolean);

    for (const el of themeEls) {
      const cls = String(el.className || '').toLowerCase();
      const dt = String(el.getAttribute('data-theme') || el.getAttribute('data-color-scheme') || '').toLowerCase();
      if (/g-root_theme_dark|theme[_-]dark|dark[_-]theme/.test(cls) || dt.includes('dark')) return true;
      if (/g-root_theme_light|theme[_-]light|light[_-]theme/.test(cls) || dt.includes('light')) return false;
    }

    try {
      return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch (_) {
      return false;
    }
  }

  function syncConsoleTheme(forceRender = false) {
    const dark = detectConsoleDarkTheme();
    if (document.documentElement.classList.contains('yg-console-dark') !== dark) {
      document.documentElement.classList.toggle('yg-console-dark', dark);
    }
    if (dark !== state.isDark) {
      state.isDark = dark;
      storageSet({ [KEY_CONSOLE_DARK]: dark });
      render();
    } else if (forceRender) {
      render();
    }
  }

  // --- Moscow Date Helpers (UTC+3) ---
  function getRelationContext() {
    const src = `${window.location.search || ''}&${window.location.hash || ''}`;
    const match = src.match(/[?&#]relation_context=([^&#]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  }

  function getOrgParam() {
    const src = `${window.location.search || ''}&${window.location.hash || ''}`;
    const orgMatch = src.match(/[?&#](?:organization|org_?id|partner_?id)=([^&#]+)/i);
    return orgMatch ? decodeURIComponent(orgMatch[1]) : '';
  }

  function getHeaderAccountParts() {
    if (!consoleHeader || !consoleHeader.isConnected) return { partner: '', avatar: '' };
    const partnerParts = [];
    const seen = new Set();
    const STATIC_NAV_RE = /^(консоль|игры|финансы|организация|помощь|уведомления|поддержка|документация|ещё|еще|меню|профиль|console|games|finance|finances|organization|help|notifications|support|docs|more|menu|profile)$/i;
    const orgSelectors = '.header-organization button, .header-organization [role="combobox"], [class*="organization" i] button, [class*="organization" i] [role="combobox"], .g-select-control__button';
    for (const el of consoleHeader.querySelectorAll(orgSelectors)) {
      if (el.closest(`#${HOST_ID}`)) continue;
      const txt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 60 || STATIC_NAV_RE.test(txt) || seen.has(txt)) continue;
      seen.add(txt);
      partnerParts.push(txt);
    }
    const avatarParts = [];
    const avatarImgs = consoleHeader.querySelectorAll('img[class*="Avatar" i][src], [class*="UserID" i] img[src], [class*="avatar" i] img[src]');
    for (const img of avatarImgs) {
      if (img.closest(`#${HOST_ID}`)) continue;
      const src = img.getAttribute('src') || '';
      if (src) avatarParts.push(src);
    }
    if (!avatarParts.length) {
      for (const img of consoleHeader.querySelectorAll('img[src]')) {
        if (img.closest(`#${HOST_ID}`)) continue;
        const r = img.getBoundingClientRect();
        if (r.width >= 16 && r.width <= 64 && r.height >= 16 && r.height <= 64) {
          avatarParts.push(img.getAttribute('src') || '');
        }
      }
    }
    if (!avatarParts.length) {
      for (const el of consoleHeader.querySelectorAll('[class*="Avatar" i], [class*="UserID" i]')) {
        if (el.closest(`#${HOST_ID}`)) continue;
        const bg = getComputedStyle(el).backgroundImage;
        if (bg && bg !== 'none' && bg.includes('url(')) {
          avatarParts.push(bg);
          break;
        }
      }
    }
    return {
      partner: partnerParts.join('|'),
      avatar: avatarParts.join('|')
    };
  }

  function getAccountKey(relation, orgParam = getOrgParam(), parts = getHeaderAccountParts()) {
    const headerSig = [orgParam ? '' : parts.partner, parts.avatar].filter(Boolean).join('|');
    return JSON.stringify([relation || '', orgParam || '', headerSig]);
  }

  function selectedGame() {
    const route = location.pathname + '/' + location.hash.slice(1);
    const path = route.match(/(?:^|[/!#])(?:applications?|apps?|games?)[/:=]+(\d+)(?=[/?&#]|$)/i);
    if (path) return path[1];
    const param = (location.search + '&' + location.hash).match(/[?&#](?:game|app|application)(?:_?id)?=(\d+)(?=[&#/]|$)/i);
    if (param) return param[1];
    if (/\/console\/?(?:games\/?)?$/i.test(location.pathname) && !location.hash &&
        document.querySelector('main table,main [role="table"]')) return null;
    for (const menu of document.querySelectorAll('aside,nav,[role="navigation"],[class*="sidebar" i],[class*="side-menu" i]')) {
      if (!menu.offsetWidth || !/Версии игры|Панель управления|Game versions|Dashboard/i.test(menu.textContent)) continue;
      const id = menu.textContent.match(/\bID\s*:?\s*(\d{4,10})/i);
      if (id) return id[1];
    }
    return null;
  }

  async function ensureDateLoaded(isoDate) {
    if (!isoDate || state.data.byDate[isoDate]) return;
    if (state.pendingDays.has(isoDate)) return;
    const ctx = scope;
    state.pendingDays.add(isoDate);
    render();
    try {
      if (ctx.mode === 'classic') {
        const res = await fetchClassicRange(isoDate, isoDate, ctx);
        if (ctx !== scope) return;
        state.data.byDate[isoDate] = { date: isoDate, earn: res.earn, adv: res.adv, inapp: res.inapp };
      } else if (ctx.mode === 'new' && ctx.api) {
        const from = shiftIsoDate(isoDate, -7);
        const to = isoDate;
        const { byDate } = await fetchNewConsoleDailyRange(
          ctx.api.orgId,
          ctx.api.contextKey,
          ctx.api.epoch,
          from,
          to,
          ctx.api.allGameIds || ctx.api.gameIds
        );
        if (ctx !== scope) return;
        state.data.byDate = { ...state.data.byDate, ...byDate };
        if (!state.data.byDate[isoDate]) {
          state.data.byDate[isoDate] = { date: isoDate, earn: 0, adv: 0, inapp: 0 };
        }
      }
      if (!ctx.game) await storageSet({
        [KEY_CACHE]: {
          origin: location.origin, relation: ctx.relation,
          organization: ctx.organization || ctx.api?.orgId || null,
          accountKey: ctx.accountKey,
          currency: state.currency,
          latestAvailableDate: state.latestAvailableDate,
          data: state.data
        }
      });
    } catch (_) {
    } finally {
      if (ctx !== scope) return;
      state.pendingDays.delete(isoDate);
      render();
    }
  }

  async function selectDate(isoDate) {
    if (!isoDate) return;
    const maxDate = state.latestAvailableDate || getPeriods().todayStr;
    if (isoDate > maxDate) isoDate = maxDate;
    state.selectedDate = isoDate;
    if (state.data.byDate[isoDate] || state.pendingDays.has(isoDate)) render();
    else await ensureDateLoaded(isoDate);
  }

  function useReport(report) {
    const followLatest = !state.selectedDate || state.selectedDate === state.latestAvailableDate;
    state.currency = report.currency || 'RUB';
    state.latestAvailableDate = report.latestAvailableDate;
    state.data = report.data;
    if (followLatest || state.selectedDate > state.latestAvailableDate) {
      state.selectedDate = state.latestAvailableDate;
    }
  }

  function getPinScopeKey() {
    const org = scope?.api?.orgId || scope?.organization || getOrgParam();
    if (org) return `org:${org}`;
    const rel = scope?.relation || getRelationContext();
    if (rel) return `rel:${rel}`;
    const parts = scope?.headerParts || getHeaderAccountParts();
    const sig = [parts.partner, parts.avatar].filter(Boolean).join('|');
    return sig ? `hdr:${sig}` : null;
  }

  function applyPinsForCurrentScope() {
    const pKey = getPinScopeKey();
    const bucket = pKey && state.pinsByScope && state.pinsByScope[pKey] ? state.pinsByScope[pKey] : null;
    state.pinnedIds = Array.isArray(bucket?.ids) ? [...bucket.ids] : [];
    state.pinnedMeta = bucket?.meta && typeof bucket.meta === 'object' ? { ...bucket.meta } : {};
  }

  function saveCurrentScopePins() {
    const pKey = getPinScopeKey();
    if (!pKey) return Promise.resolve();
    const nextMap = { ...(state.pinsByScope || {}), [pKey]: { ids: [...state.pinnedIds], meta: { ...state.pinnedMeta } } };
    state.pinsByScope = nextMap;
    return storageSet({ [KEY_PINS_BY_SCOPE]: nextMap });
  }

  function switchReport() {
    if (!consoleHeader || !consoleHeader.isConnected) mountWidgetInHeaderGap();
    const game = selectedGame();
    const relation = getRelationContext();
    const orgParam = getOrgParam();
    const headerParts = getHeaderAccountParts();
    const accountKey = getAccountKey(relation, orgParam, headerParts);
    const key = JSON.stringify([accountKey, game]);

    // If header elements finish mounting progressively (e.g. partner pill first, avatar later),
    // or if Yandex Console appends ?organization=<id> matching the orgId we already loaded from bootstrap,
    // adopt the updated scope metadata without wiping loaded numbers back to skeletons.
    const sameOrg = scope && (
      scope.orgParam === orgParam ||
      (orgParam && scope.api?.orgId && String(scope.api.orgId) === String(orgParam))
    );
    if (scope && scope.game === game && scope.relation === relation && sameOrg) {
      if (Date.now() - lastResizeAt < 1500) return;
      const prev = scope.headerParts || { partner: '', avatar: '' };
      const partnerChanged = !orgParam && Boolean(prev.partner && headerParts.partner && prev.partner !== headerParts.partner);
      const avatarChanged = !orgParam && Boolean(prev.avatar && headerParts.avatar && prev.avatar !== headerParts.avatar);
      if (!partnerChanged && !avatarChanged) {
        const merged = {
          partner: headerParts.partner || prev.partner,
          avatar: headerParts.avatar || prev.avatar
        };
        const mergedOrg = orgParam || scope.orgParam;
        const mergedAccountKey = getAccountKey(relation, mergedOrg, merged);
        if (mergedAccountKey !== scope.accountKey || mergedOrg !== scope.orgParam) {
          scope.orgParam = mergedOrg;
          scope.organization = mergedOrg || null;
          scope.headerParts = merged;
          scope.accountKey = mergedAccountKey;
          scope.key = JSON.stringify([mergedAccountKey, game]);
          storageSet({ ygLastConsole: { origin: location.origin, relation, organization: mergedOrg || null, accountKey: mergedAccountKey } });
        }
        return;
      }
    }

    if (scope?.key === key) return;

    mountWidgetInHeaderGap(true);
    const accountChanged = Boolean(scope && scope.accountKey !== accountKey);
    if (accountChanged) {
      reports.clear();
    }

    scope = { game, relation, orgParam, organization: orgParam || null, headerParts, accountKey, key };
    applyPinsForCurrentScope();
    if (accountChanged) applyGameListEnhancements(true);
    storageSet({ ygLastConsole: { origin: location.origin, relation, organization: orgParam || null, accountKey } });
    state.data = { byDate: {}, thismonth: null, lastmonth: null };
    state.pendingDays.clear();
    state.selectedDate = state.latestAvailableDate = state.error = calendarMonth = null;
    state.settingsOpen = false;
    const saved = reports.get(key);
    if (saved) {
      Object.assign(scope, saved.api, { loadedAt: saved.loadedAt || 0 });
      useReport(saved.report);
      state.loading = false;
      render();
    } else {
      void loadRevenue(scope);
    }
  }

  async function loadRevenue(ctx) {
    state.loading = true;
    state.error = null;
    render();

    try {
      const result = await client.readReport(ctx);
      if (scope !== ctx) return;
      ctx.loadedAt = Date.now();
      applyPinsForCurrentScope();
      reports.set(ctx.key, { report: result, loadedAt: ctx.loadedAt, api: { mode: ctx.mode, api: ctx.api } });
      useReport(result);
      state.error = null;

      if (!ctx.game) await storageSet({
        [KEY_CACHE]: {
          origin: location.origin, relation: ctx.relation,
          organization: ctx.organization || ctx.api?.orgId || null,
          accountKey: ctx.accountKey,
          currency: state.currency,
          latestAvailableDate: state.latestAvailableDate,
          data: state.data
        }
      });
    } catch (err) {
      if (scope !== ctx) return;
      state.error = ctx.game ? 'Доход этой игры пока недоступен' : 'Не удалось загрузить доход';
    } finally {
      if (scope !== ctx) return;
      state.loading = false;
      render();
      applyGameListEnhancements(true);
    }
  }

  // --- SECTION, TAB & CATEGORY DETECTION ---
  function isOnFinanceSection() {
    return /\/console\/finance/i.test(window.location.pathname || '');
  }

  function isOnExcludedSection() {
    return /\/console\/(?:organization|settings|profile|support)/i.test(window.location.pathname || '');
  }

  const TAB_PATTERNS = [
    { key: 'all', re: /^(все игры|all games)$/i },
    { key: 'published', re: /^(опубликованы|опубликовано|published)$/i },
    { key: 'draft', re: /^(с черновиком|черновик|черновики|with draft|drafts?)$/i },
    { key: 'moderation', re: /^(на проверке|на модерации|модерация|in review|under review|moderation)$/i },
    { key: 'unpublished', re: /^(сняты с публикации|снято с публикации|снята с публикации|unpublished|removed)$/i }
  ];

  function matchTabKeyByText(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > 40) return null;
    for (const t of TAB_PATTERNS) {
      if (t.re.test(clean)) return t.key;
    }
    return null;
  }

  function inferCategoryFromStatusText(statusText) {
    const s = String(statusText || '').toLowerCase().trim();
    if (!s) return null;
    if (/снят|удален|unpublish|removed/.test(s)) return 'unpublished';
    if (/на проверке|модерац|review|moderation/.test(s)) return 'moderation';
    if (/черновик|draft/.test(s)) return 'draft';
    if (/опубликован|published/.test(s)) return 'published';
    return null;
  }

  function isElementMarkedActive(el) {
    if (!el) return false;
    if (el.getAttribute('aria-selected') === 'true') return true;
    if (el.getAttribute('aria-checked') === 'true') return true;
    if (el.getAttribute('aria-pressed') === 'true') return true;
    const ac = el.getAttribute('aria-current');
    if (ac && ac !== 'false') return true;
    if (el.dataset && (el.dataset.state === 'active' || el.dataset.active === 'true' || el.dataset.checked === 'true')) {
      return true;
    }
    const radio = el.matches('input[type="radio"]') ? el : el.querySelector('input[type="radio"]');
    if (radio && radio.checked) return true;
    const cls = String(el.className || '');
    if (/(^|[\s_-])(active|checked|selected|current)([\s_-]|$)/i.test(cls)) return true;
    return false;
  }

  function hasBlueHighlight(el) {
    try {
      const cs = window.getComputedStyle(el);
      const checkRgb = (str) => {
        const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
        if (!m) return false;
        const r = Number(m[1]);
        const g = Number(m[2]);
        const b = Number(m[3]);
        const a = m[4] === undefined ? 1 : Number(m[4]);
        if (a < 0.05) return false;
        return b > r + 18 && b >= 140;
      };
      return checkRgb(cs.backgroundColor) || checkRgb(cs.borderColor) || checkRgb(cs.borderTopColor);
    } catch (_) {
      return false;
    }
  }

  function detectActiveTab() {
    if (isOnFinanceSection()) return 'finance';

    const candidates = document.querySelectorAll('label, button, a, [role="tab"], [role="radio"]');
    const matched = [];

    for (const el of candidates) {
      if (el.closest(`#${HOST_ID}`)) continue;
      if (el.closest('tbody')) continue;
      const key = matchTabKeyByText(el.textContent);
      if (!key) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      matched.push({ el, key });
    }

    for (const item of matched) {
      if (isElementMarkedActive(item.el) || isElementMarkedActive(item.el.parentElement)) {
        return item.key;
      }
    }

    for (const item of matched) {
      if (hasBlueHighlight(item.el) || hasBlueHighlight(item.el.parentElement)) {
        return item.key;
      }
    }

    const urlStr = `${window.location.search} ${window.location.hash}`.toLowerCase();
    if (/(?:filter|status|tab)=unpublished|removed/.test(urlStr)) return 'unpublished';
    if (/(?:filter|status|tab)=moderation|review/.test(urlStr)) return 'moderation';
    if (/(?:filter|status|tab)=draft/.test(urlStr)) return 'draft';
    if (/(?:filter|status|tab)=published/.test(urlStr)) return 'published';
    if (/(?:filter|status|tab)=all/.test(urlStr)) return 'all';

    return null;
  }

  function getSearchQuery() {
    const inputs = document.querySelectorAll('input[type="text"], input[type="search"], input:not([type])');
    for (const inp of inputs) {
      if (inp.closest(`#${HOST_ID}`)) continue;
      const ph = String(inp.placeholder || '').toLowerCase();
      if (/поиск|search|назван/i.test(ph)) {
        return String(inp.value || '').trim().toLowerCase();
      }
    }
    return '';
  }

  function isGameEligibleForTab(meta, activeTab, searchQuery) {
    if (!meta) return false;

    if (searchQuery) {
      const titleMatch = String(meta.title || '').toLowerCase().includes(searchQuery);
      const idMatch = String(meta.id || '').toLowerCase().includes(searchQuery);
      if (!titleMatch && !idMatch) return false;
    }

    if (!activeTab) return false;

    if (activeTab === 'finance') {
      return Array.isArray(meta.financeCells) && meta.financeCells.length > 0;
    }

    const tabs = Array.isArray(meta.tabs) ? meta.tabs : [];
    const statusCat = meta.statusCategory || inferCategoryFromStatusText(meta.status);

    if (activeTab === 'all') {
      if (statusCat === 'unpublished' && !tabs.includes('all')) {
        return false;
      }
      return Array.isArray(meta.cells) && meta.cells.length > 0;
    }

    const hasGamesCells = Array.isArray(meta.cells) && meta.cells.length > 0;
    if (!hasGamesCells) return false;
    if (tabs.includes(activeTab)) return true;
    if (statusCat && statusCat === activeTab) return true;
    return false;
  }

  // --- GAME LIST ENHANCER ---
  function injectEnhancerStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = `
      .yg-list-flex {
        display: flex !important;
        flex-direction: column !important;
      }
      tr.yg-game-row-pinned > td,
      tr.yg-synthetic-pinned-row > td {
        background-color: rgba(255, 204, 0, 0.08) !important;
      }
      html.yg-console-dark tr.yg-game-row-pinned > td,
      html.yg-console-dark tr.yg-synthetic-pinned-row > td {
        background-color: rgba(255, 204, 0, 0.13) !important;
      }
      tr.yg-game-row-pinned > td:first-child,
      tr.yg-synthetic-pinned-row > td:first-child {
        box-shadow: inset 3px 0 0 #ffcc00 !important;
      }
      tr.yg-synthetic-pinned-row {
        cursor: pointer;
      }
      div.yg-game-row-pinned,
      div.yg-synthetic-pinned-card {
        box-shadow: inset 3px 0 0 #ffcc00 !important;
        background-color: rgba(255, 204, 0, 0.08) !important;
      }
      html.yg-console-dark div.yg-game-row-pinned,
      html.yg-console-dark div.yg-synthetic-pinned-card {
        background-color: rgba(255, 204, 0, 0.13) !important;
      }
      td.yg-star-cell {
        position: relative !important;
      }
      .yg-pin-star {
        position: absolute;
        right: 16px;
        top: 50%;
        transform: translateY(-50%);
        background: transparent !important;
        border: none !important;
        box-shadow: none !important;
        outline: none !important;
        padding: 4px;
        margin: 0;
        font-size: 20px;
        line-height: 1;
        color: #c4c9d4;
        cursor: pointer;
        user-select: none;
        z-index: 2;
        transition: transform 0.12s ease, color 0.15s ease;
      }
      html.yg-console-dark .yg-pin-star {
        color: #6b7280;
      }
      .yg-pin-star:hover {
        transform: translateY(-50%) scale(1.18);
        color: #eab308;
      }
      .yg-pin-star.pinned {
        color: #eab308;
      }
      html.yg-console-dark .yg-pin-star.pinned {
        color: #facc15;
      }
    `;
    (document.head || document.documentElement).appendChild(st);
  }

  const GAME_URL_RE = /\/console\/(?:application|games?)\/(\d+)/i;

  function extractRowTitle(el, isTable) {
    const firstCell = isTable && el.cells && el.cells[0] ? el.cells[0] : el;
    const rawLines = (firstCell.innerText || firstCell.textContent || '')
      .split('\n')
      .map((s) => s.replace(/[★☆]/g, '').trim())
      .filter((s) => s && !/^ID\s+\d+$/i.test(s));
    return rawLines[0] || '';
  }

  function extractGameIdFromEl(el, isFinance = false, isTable = true) {
    if (!el || (el.classList && (el.classList.contains('yg-synthetic-pinned-row') || el.classList.contains('yg-synthetic-pinned-card')))) {
      return null;
    }
    const link = el.matches && el.matches('a[href*="/console/"]')
      ? el
      : el.querySelector && el.querySelector('a[href*="/console/"]');
    if (link) {
      const m = (link.getAttribute('href') || '').match(GAME_URL_RE);
      if (m) return m[1];
    }
    const txt = el.textContent || '';
    const idMatch = txt.match(/\bID\s+(\d{4,9})\b/);
    if (idMatch) return idMatch[1];

    if (isFinance) {
      const title = extractRowTitle(el, isTable);
      if (!title || /^(итого|всего|total|период|дата|игра)$/i.test(title)) return null;
      const lower = title.toLowerCase();
      for (const [gid, meta] of Object.entries(state.pinnedMeta || {})) {
        if (meta && meta.title && meta.title.toLowerCase() === lower) {
          return gid;
        }
      }
      return `fin:${lower}`;
    }

    return null;
  }

  const FORBIDDEN_SNAP_TAGS = 'script,iframe,frame,frameset,object,embed,applet,style,link,meta,base,form';
  function isSafeUrlAttr(val, allowDataImg = false) {
    const trimmed = String(val || '').replace(/[\u0000-\u0020]+/g, '').toLowerCase();
    if (!trimmed) return true;
    if (trimmed.startsWith('javascript:') || trimmed.startsWith('vbscript:')) return false;
    if (trimmed.startsWith('data:')) {
      return allowDataImg && /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico)[;,]/i.test(trimmed);
    }
    return true;
  }

  function sanitizeStyleAttr(rawStyle) {
    const s = String(rawStyle || '');
    if (!s) return '';
    if (/expression\s*\(|javascript\s*:|url\s*\(\s*['"]?\s*(?:javascript|vbscript|data\s*:\s*text)/i.test(s)) return '';
    return s;
  }

  function parseSanitizedFragment(rawHtml) {
    const frag = document.createDocumentFragment();
    if (!rawHtml || typeof rawHtml !== 'string') return frag;
    const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
    doc.body.querySelectorAll(FORBIDDEN_SNAP_TAGS + ',.yg-pin-star').forEach((n) => n.remove());
    for (const el of doc.body.querySelectorAll('*')) {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on') || name === 'srcdoc') {
          el.removeAttribute(attr.name);
        } else if (name === 'href' || name === 'action' || name === 'formaction' || name === 'xlink:href') {
          if (!isSafeUrlAttr(attr.value, false)) el.removeAttribute(attr.name);
        } else if (name === 'src') {
          if (!isSafeUrlAttr(attr.value, el.tagName === 'IMG')) el.removeAttribute(attr.name);
        } else if (name === 'style') {
          const clean = sanitizeStyleAttr(attr.value);
          if (!clean) el.removeAttribute(attr.name);
        }
      }
    }
    while (doc.body.firstChild) {
      frag.appendChild(document.adoptNode(doc.body.firstChild));
    }
    return frag;
  }

  function sanitizeSnapshotHtml(rawHtml) {
    if (!rawHtml || typeof rawHtml !== 'string') return '';
    const wrap = document.createElement('div');
    wrap.appendChild(parseSanitizedFragment(rawHtml));
    return wrap.innerHTML;
  }

  function sanitizeConsoleHref(rawHref) {
    if (!rawHref || typeof rawHref !== 'string') return '';
    try {
      const u = new URL(rawHref, window.location.origin);
      if (u.origin !== window.location.origin) return '';
      if (!/^\/(?:games\/)?console(?:\/|$|\?)/i.test(u.pathname)) return '';
      return u.pathname + u.search + u.hash;
    } catch (_) {
      return '';
    }
  }

  function snapshotTableCells(el, isFinance) {
    const cloneTr = el.cloneNode(true);
    cloneTr.querySelectorAll('.yg-pin-star').forEach((b) => b.remove());
    return Array.from(cloneTr.cells).map((td, idx) => {
      const isLastActionCell =
        !isFinance &&
        idx === cloneTr.cells.length - 1 &&
        idx >= 4 &&
        (td.textContent || '').replace(/[.\u2026\u22EF\u22EE\s]/g, '').length === 0;
      const cleanCls = (td.className || '').replace(/\byg-star-cell\b/g, '').replace(/\s+/g, ' ').trim();
      return {
        className: cleanCls,
        style: sanitizeStyleAttr(td.getAttribute('style') || ''),
        html: isLastActionCell ? '' : sanitizeSnapshotHtml(td.innerHTML)
      };
    });
  }

  function extractRowMeta(el, gameId, isTable, activeTab, existingMeta = null) {
    const isFinance = activeTab === 'finance';
    const link = el.querySelector && el.querySelector('a[href*="/console/"]');
    const defaultHref = /^\d+$/.test(gameId) ? `/console/games/${gameId}` : '';
    const rawHref = (link && link.getAttribute('href')) || (existingMeta && existingMeta.href) || defaultHref;
    const href = sanitizeConsoleHref(rawHref) || sanitizeConsoleHref(defaultHref);

    const title = extractRowTitle(el, isTable) || (existingMeta && existingMeta.title) || `Игра #${gameId}`;

    let status = (existingMeta && existingMeta.status) || '';
    if (!isFinance && isTable && el.cells && el.cells.length >= 4) {
      status = (el.cells[3].textContent || '').trim() || status;
    }

    const statusCategory =
      inferCategoryFromStatusText(status) ||
      (!isFinance && activeTab && activeTab !== 'all' ? activeTab : null) ||
      (existingMeta && existingMeta.statusCategory) ||
      null;

    const tabsSet = new Set(Array.isArray(existingMeta && existingMeta.tabs) ? existingMeta.tabs : []);
    if (activeTab && !isFinance) tabsSet.add(activeTab);
    if (statusCategory) tabsSet.add(statusCategory);

    const trClass = (el.className || '')
      .replace(/\byg-game-row-pinned\b/g, '')
      .replace(/\byg-synthetic-pinned-row\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const trStyle = sanitizeStyleAttr(el.getAttribute('style') || '');

    let cells = existingMeta && Array.isArray(existingMeta.cells) ? existingMeta.cells : null;
    let financeCells = existingMeta && Array.isArray(existingMeta.financeCells) ? existingMeta.financeCells : null;
    let cardHtml = existingMeta && existingMeta.cardHtml ? sanitizeSnapshotHtml(existingMeta.cardHtml) : '';

    if (isTable && el.cells && el.cells.length > 0) {
      const snap = snapshotTableCells(el, isFinance);
      if (isFinance) {
        financeCells = snap;
      } else {
        cells = snap;
      }
    } else if (!isTable) {
      const cloneCard = el.cloneNode(true);
      cloneCard.querySelectorAll('.yg-pin-star').forEach((b) => b.remove());
      cardHtml = sanitizeSnapshotHtml(cloneCard.innerHTML);
    }

    return {
      id: gameId,
      title,
      href,
      status,
      statusCategory,
      tabs: Array.from(tabsSet),
      trClass,
      trStyle,
      cells,
      financeCells,
      cardHtml
    };
  }

  function attachStar(el, gameId, isPinned, isTable) {
    const starHost = isTable && el.cells && el.cells[0] ? el.cells[0] : el;
    const existing = starHost.querySelector(':scope > .yg-pin-star');


    if (isTable) {
      starHost.classList.add('yg-star-cell');
    } else {
      starHost.style.position = 'relative';
    }

    let star = existing;
    if (!star) {
      star = document.createElement('span');
      star.setAttribute('role', 'button');
      star.setAttribute('tabindex', '0');
      star.className = 'yg-pin-star';
      star.dataset.gameId = gameId;

      const onToggle = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const gid = star.dataset.gameId;
        const rowEl = isTable ? star.closest('tr') : el;
        const isSyn = rowEl && (rowEl.classList.contains('yg-synthetic-pinned-row') || rowEl.classList.contains('yg-synthetic-pinned-card'));
        const meta = isSyn ? null : extractRowMeta(rowEl || el, gid, isTable, detectActiveTab(), state.pinnedMeta[gid]);
        togglePin(gid, meta);
      };

      star.addEventListener('click', onToggle);
      star.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') onToggle(e);
      });

      starHost.appendChild(star);
    } else {
      star.dataset.gameId = gameId;
    }

    star.textContent = isPinned ? '★' : '☆';
    star.title = isPinned ? 'Открепить игру' : 'Закрепить игру наверху';
    star.classList.toggle('pinned', isPinned);
  }

  function buildSyntheticTableRow(meta, templateRow, isFinance) {
    const cellList = isFinance ? meta.financeCells : meta.cells;
    if (!Array.isArray(cellList) || cellList.length === 0) return null;

    const tr = document.createElement('tr');
    const baseClass = meta.trClass || (templateRow ? templateRow.className.replace(/\byg-game-row-pinned\b/g, '').trim() : '');
    tr.className = `${baseClass} yg-synthetic-pinned-row`.trim();
    const cleanTrStyle = sanitizeStyleAttr(meta.trStyle);
    if (cleanTrStyle) tr.setAttribute('style', cleanTrStyle);
    tr.dataset.ygSynId = meta.id;

    cellList.forEach((cell) => {
      const td = document.createElement('td');
      if (cell.className) td.className = cell.className;
      const cleanTdStyle = sanitizeStyleAttr(cell.style);
      if (cleanTdStyle) td.setAttribute('style', cleanTdStyle);
      td.replaceChildren(parseSanitizedFragment(cell.html || ''));
      tr.appendChild(td);
    });

    attachStar(tr, meta.id, true, true);

    const safeHref = sanitizeConsoleHref(meta.href);
    tr.addEventListener('click', (e) => {
      if (e.target.closest('.yg-pin-star') || e.target.closest('a[href]')) return;
      if (safeHref) window.location.href = safeHref;
    });

    return tr;
  }

  function buildSyntheticCard(meta, orderIdx) {
    if (!meta.cardHtml) return null;
    const frag = parseSanitizedFragment(meta.cardHtml);
    if (!frag.childNodes.length) return null;
    const div = document.createElement('div');
    div.className = `${meta.trClass || ''} yg-synthetic-pinned-card`.trim();
    const cleanCardStyle = sanitizeStyleAttr(meta.trStyle);
    if (cleanCardStyle) div.setAttribute('style', cleanCardStyle);
    div.dataset.ygSynId = meta.id;
    div.style.order = String(-20000 + orderIdx);
    div.replaceChildren(frag);
    attachStar(div, meta.id, true, false);
    const safeHref = sanitizeConsoleHref(meta.href);
    div.addEventListener('click', (e) => {
      if (e.target.closest('.yg-pin-star') || e.target.closest('a[href]')) return;
      if (safeHref) window.location.href = safeHref;
    });
    return div;
  }

  function findGameTableOrList() {
    if (isOnExcludedSection()) return null;
    const isFinance = isOnFinanceSection();

    const tbodies = Array.from(document.querySelectorAll('tbody'));
    for (const tbody of tbodies) {
      if (tbody.closest(`#${HOST_ID}`)) continue;
      const trs = Array.from(tbody.children).filter(
        (c) => c.tagName === 'TR' && !c.classList.contains('yg-synthetic-pinned-row')
      );
      const rows = [];
      const seen = new Set();
      for (const tr of trs) {
        const gid = extractGameIdFromEl(tr, isFinance, true);
        if (gid && !seen.has(gid)) {
          seen.add(gid);
          rows.push({ el: tr, gameId: gid });
        }
      }
      if (rows.length >= 1) {
        return { container: tbody, rows, isTable: true };
      }
    }

    if (isFinance) return null;

    const links = Array.from(document.querySelectorAll('a[href*="/console/"]'));
    const byId = new Map();
    for (const a of links) {
      if (a.closest(`#${HOST_ID}`) || a.closest('.yg-synthetic-pinned-card') || a.closest('table')) continue;
      const m = (a.getAttribute('href') || '').match(GAME_URL_RE);
      if (m && !byId.has(m[1])) byId.set(m[1], a);
    }
    if (byId.size < 2) return null;

    const ancestorCounts = new Map();
    for (const [, linkEl] of byId) {
      const seenAnc = new Set();
      let cur = linkEl.parentElement;
      for (let d = 0; d < 8 && cur && cur !== document.body; d++) {
        if (!seenAnc.has(cur)) {
          seenAnc.add(cur);
          ancestorCounts.set(cur, (ancestorCounts.get(cur) || 0) + 1);
        }
        cur = cur.parentElement;
      }
    }

    let bestContainer = null;
    let bestCount = 0;
    for (const [el, count] of ancestorCounts) {
      if (count >= 2 && el.tagName !== 'TBODY' && el.tagName !== 'TABLE') {
        if (!bestContainer || count > bestCount || (count === bestCount && bestContainer.contains(el))) {
          bestContainer = el;
          bestCount = count;
        }
      }
    }
    if (!bestContainer) return null;

    const rows = [];
    const seen = new Set();
    for (const child of Array.from(bestContainer.children)) {
      if (child.classList && child.classList.contains('yg-synthetic-pinned-card')) continue;
      const gid = extractGameIdFromEl(child, false, false);
      if (gid && !seen.has(gid)) {
        seen.add(gid);
        rows.push({ el: child, gameId: gid });
      }
    }
    if (rows.length < 1) return null;
    return { container: bestContainer, rows, isTable: false };
  }

  async function togglePin(gameId, rowMeta = null) {
    const pKey = getPinScopeKey();
    if (!pKey) return;
    const fresh = await storageGet([KEY_PINS_BY_SCOPE]);
    const allScopes = { ...(fresh[KEY_PINS_BY_SCOPE] || state.pinsByScope || {}) };
    const bucket = allScopes[pKey] || {};
    const list = Array.isArray(bucket.ids) ? [...bucket.ids] : [...state.pinnedIds];
    const metaMap = { ...(bucket.meta || state.pinnedMeta || {}) };

    const idx = list.indexOf(gameId);
    if (idx >= 0) {
      list.splice(idx, 1);
      delete metaMap[gameId];
    } else {
      list.unshift(gameId);
      if (rowMeta) {
        metaMap[gameId] = rowMeta;
      }
    }

    state.pinnedIds = list;
    state.pinnedMeta = metaMap;
    allScopes[pKey] = { ids: list, meta: metaMap };
    state.pinsByScope = allScopes;
    await storageSet({ [KEY_PINS_BY_SCOPE]: allScopes });
    applyGameListEnhancements(true);
  }

  function applyGameListEnhancements(force = false) {
    syncConsoleTheme(false);
    mountWidgetInHeaderGap();
    if (selectedGame()) return;
    if (isMutatingList) {
      if (force) pendingEnhancement = true;
      return;
    }
    injectEnhancerStyles();
    const found = findGameTableOrList();
    if (!found) return;

    const { container, rows, isTable } = found;
    const activeTab = detectActiveTab();
    const isFinance = activeTab === 'finance';
    const searchQuery = getSearchQuery();
    const nativeReversed = document.documentElement?.dataset?.ygReverseActive === '1';
    const reverse = Boolean(state.settings.reverseOrder) && !nativeReversed;
    const presentIds = new Set(rows.map((r) => r.gameId));
    let metaUpdated = false;

    // Reset original row indices whenever the tab or rendered set of game IDs changes
    // (prevents React key-reused <tr> elements from retaining stale indices across tab switches).
    const listSig = `${activeTab || ''}|${rows.map((r) => r.gameId).slice().sort().join(',')}`;
    const listChanged = container.dataset.ygListSig !== listSig;
    if (listChanged) {
      container.dataset.ygListSig = listSig;
    }

    rows.forEach(({ el, gameId }, idx) => {
      if (listChanged || el.dataset.ygOrigIdx === undefined || el.dataset.ygOrigGameId !== gameId) {
        el.dataset.ygOrigIdx = String(idx);
        el.dataset.ygOrigGameId = gameId;
      }
    });

    rows.forEach(({ el, gameId }) => {
      const isPinned = state.pinnedIds.includes(gameId);
      el.classList.toggle('yg-game-row-pinned', isPinned);

      if (isPinned) {
        const old = state.pinnedMeta[gameId];
        const freshMeta = extractRowMeta(el, gameId, isTable, activeTab, old);
        const oldTabs = Array.isArray(old && old.tabs) ? old.tabs.join(',') : '';
        const newTabs = Array.isArray(freshMeta.tabs) ? freshMeta.tabs.join(',') : '';
        const needsSnap = isFinance
          ? !Array.isArray(old && old.financeCells)
          : !Array.isArray(old && old.cells);
        if (
          !old ||
          needsSnap ||
          old.title !== freshMeta.title ||
          old.status !== freshMeta.status ||
          oldTabs !== newTabs
        ) {
          state.pinnedMeta[gameId] = freshMeta;
          metaUpdated = true;
        }
      }

      attachStar(el, gameId, isPinned, isTable);
    });

    if (metaUpdated) {
      saveCurrentScopePins();
    }

    const eligibleMissingPinnedIds = state.pinnedIds.filter((gid) => {
          if (presentIds.has(gid)) return false;
          const meta = state.pinnedMeta[gid];
          return isGameEligibleForTab(meta, activeTab, searchQuery);
        });

    const sortedNativeRows = [...rows].sort((a, b) => {
      const pinA = state.pinnedIds.indexOf(a.gameId);
      const pinB = state.pinnedIds.indexOf(b.gameId);
      if (pinA >= 0 && pinB >= 0) return pinA - pinB;
      if (pinA >= 0) return -1;
      if (pinB >= 0) return 1;
      const origA = Number(a.el.dataset.ygOrigIdx) || 0;
      const origB = Number(b.el.dataset.ygOrigIdx) || 0;
      return reverse ? origB - origA : origA - origB;
    });

    isMutatingList = true;
    try {
      const existingSyn = Array.from(
        container.querySelectorAll(':scope > .yg-synthetic-pinned-row, :scope > .yg-synthetic-pinned-card')
      );
      const existingSynById = new Map();
      for (const el of existingSyn) {
        const sid = el.dataset.ygSynId;
        if (!eligibleMissingPinnedIds.includes(sid)) {
          el.remove();
        } else {
          existingSynById.set(sid, el);
        }
      }

      if (isTable) {
        const templateRow = rows[0] ? rows[0].el : null;
        const finalTrs = [];

        for (const pid of state.pinnedIds) {
          const nativeMatch = rows.find((r) => r.gameId === pid);
          if (nativeMatch) {
            finalTrs.push(nativeMatch.el);
          } else if (eligibleMissingPinnedIds.includes(pid)) {
            let synTr = existingSynById.get(pid);
            if (!synTr) {
              const meta = state.pinnedMeta[pid];
              synTr = buildSyntheticTableRow(meta, templateRow, isFinance);
            }
            if (synTr) finalTrs.push(synTr);
          }
        }

        for (const r of sortedNativeRows) {
          if (!state.pinnedIds.includes(r.gameId)) {
            finalTrs.push(r.el);
          }
        }

        const currentTrs = Array.from(container.children).filter((c) => c.tagName === 'TR');
        const needsReorder =
          finalTrs.length !== currentTrs.length ||
          finalTrs.some((tr, idx) => currentTrs[idx] !== tr);

        if (needsReorder) {
          for (const tr of finalTrs) {
            container.appendChild(tr);
          }
        }
      } else {
        container.classList.add('yg-list-flex');
        state.pinnedIds.forEach((pid, idx) => {
          const nativeMatch = rows.find((r) => r.gameId === pid);
          if (nativeMatch) {
            nativeMatch.el.style.order = String(-20000 + idx);
          } else if (eligibleMissingPinnedIds.includes(pid)) {
            let synCard = existingSynById.get(pid);
            if (!synCard) {
              const meta = state.pinnedMeta[pid];
              synCard = buildSyntheticCard(meta, idx);
              if (synCard) container.insertBefore(synCard, container.firstChild);
            } else {
              synCard.style.order = String(-20000 + idx);
            }
          }
        });
        sortedNativeRows.forEach((r, idx) => {
          if (!state.pinnedIds.includes(r.gameId)) {
            r.el.style.order = String(idx);
          }
        });
      }
    } finally {
      setTimeout(() => {
        isMutatingList = false;
        if (pendingEnhancement) {
          pendingEnhancement = false;
          applyGameListEnhancements();
        }
      }, 60);
    }
  }

  // --- Formatting ---
  function escHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtMoney(val, currency = 'RUB') {
    const num = Number(val) || 0;
    const str = new Intl.NumberFormat('ru-RU', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(num);
    if (currency === 'USD') return `$${str}`;
    if (currency === 'EUR') return `€${str}`;
    return `${str} ₽`;
  }

  const RU_MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  function fmtFullRuDate(isoDate) {
    const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return fmtShortRuDate(isoDate);
    return `${Number(m[3])} ${RU_MONTHS_GEN[Number(m[2]) - 1] || m[2]}`;
  }

  function fmtTooltip(item, currency) {
    if (!item) return '';
    return `Реклама: ${fmtMoney(item.adv, currency)} | Покупки: ${fmtMoney(item.inapp, currency)}`;
  }

  // --- MOUNT DIRECTLY BELOW "Я Консоль" HEADER (BETWEEN HEADER AND "Добавить игру") ---
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'display:flow-root; width:100%; max-width:100%; overflow-x:clip; position:relative; box-sizing:border-box; min-width:0; flex:none; grid-column:1/-1;';

  function stacksVertically(el) {
    const css = getComputedStyle(el);
    if (css.display.includes('flex')) return css.flexDirection === 'column';
    return ['block', 'flow-root'].includes(css.display);
  }

  let consoleHeader = null;
  // Keep the fixed strip below the console header and push any fixed/sticky left game sidebar
  // (including Gravity UI AsideHeader) strictly below the strip and behind our popovers.
  let gameMenu = null;
  const SIDEBAR_TEXT_RE = /^(привлечение игроков|развитие игры|версии игры|продвижение|метрики|панель управления|game versions|dashboard|player acquisition)$/i;

  function effectiveZIndex(el) {
    for (let cur = el; cur && cur !== document.body; cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      const z = parseInt(cs.zIndex, 10);
      if (cs.position !== 'static' && Number.isFinite(z)) return z;
    }
    return NaN;
  }

  function findGameSidebar() {
    if (!selectedGame()) return null;
    const candidates = [
      ...document.querySelectorAll('[class*="gn-aside-header__aside" i], aside, nav, [role="navigation"], [class*="sidebar" i], [class*="side-menu" i]')
    ];
    const direct = candidates.find(el => {
      if (el === consoleHeader || el.contains(host) || host.contains(el)) return false;
      const cls = String(el.className || '');
      if (/popup-anchor/i.test(cls)) return false;
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'sticky') return false;
      const r = el.getBoundingClientRect();
      return r.left <= 10 && r.width >= 40 && r.width < 480 && r.height > 150;
    });
    if (direct) return direct;

    // Fallback: locate the sidebar by game-navigation item text (independent of class names or position)
    for (const el of document.querySelectorAll('a,button,span,div')) {
      if (el.children.length > 0 || el.closest(`#${HOST_ID}`)) continue;
      const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 40 || !SIDEBAR_TEXT_RE.test(t)) continue;
      const lr = el.getBoundingClientRect();
      if (!lr.width || lr.left > 360) continue;
      let best = null;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (p === consoleHeader || p.contains(host)) break;
        const r = p.getBoundingClientRect();
        if (r.width >= 480) break;
        if (r.left <= 10 && r.width >= 120 && r.height > 150) best = p;
      }
      if (best) return best;
    }
    return null;
  }

  function restoreGameMenu() {
    if (!gameMenu) return;
    for (const item of gameMenu.patched) {
      item.el.style.top = item.top;
      item.el.style.height = item.height;
      item.el.style.maxHeight = item.maxHeight;
      item.el.style.zIndex = item.zIndex;
    }
    gameMenu = null;
  }

  function collectSidebarLayers(menu) {
    const set = new Set([menu]);
    for (let p = menu.parentElement; p && p !== document.body; p = p.parentElement) {
      if (p === consoleHeader || p.contains(host)) break;
      const r = p.getBoundingClientRect();
      if (r.width >= 480) break;
      set.add(p);
    }
    for (const child of menu.querySelectorAll('*')) {
      const cs = getComputedStyle(child);
      if (cs.position === 'fixed' || cs.position === 'sticky' || Number.isFinite(parseInt(cs.zIndex, 10))) {
        const r = child.getBoundingClientRect();
        if (r.width >= 40 && r.width < 480 && r.height > 120) set.add(child);
      }
    }
    return [...set].map(el => {
      const cs = getComputedStyle(el);
      return {
        el,
        top: el.style.top,
        height: el.style.height,
        maxHeight: el.style.maxHeight,
        zIndex: el.style.zIndex,
        basePos: cs.position,
        baseZ: parseInt(cs.zIndex, 10)
      };
    });
  }

  function syncStackingOrder() {
    const hz = consoleHeader ? effectiveZIndex(consoleHeader) : NaN;
    const hostZ = Number.isFinite(hz) && hz > 1 ? hz - 1 : 90;
    host.style.zIndex = String(hostZ);
    if (gameMenu) {
      const maxSideZ = Math.max(1, hostZ - 1);
      for (const item of gameMenu.patched) {
        if (Number.isFinite(item.baseZ) && item.baseZ >= hostZ) {
          item.el.style.zIndex = String(maxSideZ);
        } else if (item.el === gameMenu.el && !Number.isFinite(item.baseZ)) {
          item.el.style.zIndex = String(Math.min(1, maxSideZ));
        }
      }
    }
  }

  function updateMenu() {
    const top = Math.max(0, Math.round(consoleHeader?.getBoundingClientRect().bottom || 0));
    const barH = Math.round(root.offsetHeight || 50);
    const menu = findGameSidebar();
    if (gameMenu?.el !== menu) {
      restoreGameMenu();
      if (menu) {
        gameMenu = { el: menu, patched: collectSidebarLayers(menu) };
      }
    }
    if (gameMenu) {
      const shiftedTop = top + barH;
      for (const item of gameMenu.patched) {
        if (item.basePos === 'fixed' || item.basePos === 'sticky') {
          item.el.style.top = shiftedTop + 'px';
          item.el.style.height = `calc(100vh - ${shiftedTop}px)`;
        }
      }
    }
    syncStackingOrder();
  }

  function alignRevenueBar() {
    const bottom = consoleHeader?.getBoundingClientRect().bottom || 0;
    root.style.top = Math.max(0, bottom) + 'px';

  }
  const headerSize = new ResizeObserver(alignRevenueBar);
  window.addEventListener('scroll', alignRevenueBar, { passive: true, capture: true });

  function mountWidgetInHeaderGap(forceFull = false) {
    if (!document.body) return;
    if (!forceFull && host.isConnected && consoleHeader && consoleHeader.isConnected && consoleHeader.offsetWidth > 0) {
      alignRevenueBar();
      updateMenu();
      return;
    }
    const width = document.documentElement.clientWidth;
    const main = [...document.querySelectorAll('main,[role="main"]')].find(el => el.offsetWidth);
    // The console sometimes renders its navigation as plain divs.
    const links = document.querySelectorAll('a,button,[role="tab"],[role="link"],[class*="Tab"],[class*="tab"]');
    const finance = [...links].find(el => /^(финансы|finance|finances)$/i.test(el.textContent.trim()) && el.offsetWidth);
    const candidates = [...document.querySelectorAll('header,[role="banner"],nav,[class*="Header"],[class*="header"]')];
    for (let el = finance; el && el !== document.body; el = el.parentElement) candidates.push(el);
    const header = candidates.filter(el => {
      if (el.closest('aside,dialog') || el.contains(main) || el.matches('thead,th,tr')) return false;
      const r = el.getBoundingClientRect();
      return r.width >= width * .55 && r.height >= 36 && r.height <= 130 &&
        r.top <= 25 && (el.contains(finance) || el.matches('header,[role="banner"]') ||
        /консоль|финансы|console|finance/i.test(el.textContent));
    }).sort((a,b) => Number(b.contains(finance)) - Number(a.contains(finance)) ||
      b.offsetHeight - a.offsetHeight)[0];

    // Mount outside the constrained games list, immediately after the navigation.
    const heading = !header && !main && [...document.querySelectorAll('h1,h2,[role="heading"]')]
      .find(el => el.offsetWidth && !el.closest('aside,nav,dialog'));
    let anchor = header || main || heading;
    if (heading && anchor) {
      while (anchor.parentElement !== document.body &&
             anchor.parentElement.getBoundingClientRect().top > 25) anchor = anchor.parentElement;
    }
    const after = !!header;
    while (anchor && anchor !== document.body) {
      const box = anchor.parentElement;
      if (stacksVertically(box) && !box.matches('header,nav,[role="banner"]') &&
          getComputedStyle(box).position !== 'fixed' &&
          (!after || box === document.body || box.contains(main) ||
            box.offsetHeight > anchor.offsetHeight + (host.parentElement === box ? host.offsetHeight : 0) + 12)) break;
      if (!after && stacksVertically(box) && box.querySelector('header,nav,[role="banner"]')) break;
      anchor = box;
    }
    let parent = anchor && anchor !== document.body ? anchor.parentElement : document.body;
    let before = parent === anchor || !anchor ? parent.firstElementChild :
      after ? anchor.nextElementSibling : anchor;
    // Never insert host into a horizontal flex/grid container (causes horizontal scrollbar on games list).
    while (parent && parent !== document.body && !stacksVertically(parent)) {
      before = after ? parent.nextElementSibling : parent;
      parent = parent.parentElement || document.body;
    }
    if (before === host) before = host.nextElementSibling;
    if (host.parentElement !== parent || host.nextElementSibling !== before) {
      parent.insertBefore(host, before);
    }
    if (consoleHeader !== header) {
      headerSize.disconnect();
      consoleHeader = header;
      if (header) headerSize.observe(header);
    }
    alignRevenueBar();
    updateMenu();
    const rect = host.getBoundingClientRect();
    if (!window.scrollY && !parent.scrollTop) {
      // Measure in normal flow, without the previous relative displacement.
      const flowTop = rect.top - (parseFloat(host.style.top) || 0);
      const gap = header ? header.getBoundingClientRect().bottom - flowTop : 0;
      host.style.paddingTop = Math.max(0, gap) + 'px';
      host.style.top = Math.min(0, gap) + 'px';
      host.style.marginBottom = Math.min(0, gap) + 'px';

      // A fixed header may already have a spacer in the page content.
      // Reclaim only the overlapping reservation, retaining the page gutter.
      if (gap > 0 && header) {
        const barBottom = host.getBoundingClientRect().bottom;
        const content = main && !main.contains(host) ? main : host.nextElementSibling;
        const scope = main && !main.contains(host) ? main : parent;
        if (content) {
          const controls = scope.querySelectorAll('h1,h2,[role="heading"],button,a,[role="button"],[class*="title" i]');
          const row = [...controls].find(el => !header.contains(el) && el.offsetWidth &&
            el.getBoundingClientRect().top >= barBottom &&
            /^(игры|мои игры|добавить игру|games|my games|add game)$/i.test(el.textContent.trim()));
          const reserved = Math.max(parseFloat(getComputedStyle(content).paddingTop) || 0,
            content.getBoundingClientRect().top - barBottom);
          const clearance = row ? row.getBoundingClientRect().top - barBottom : reserved;
          const overlap = Math.min(gap, header.getBoundingClientRect().height);
          if (clearance >= overlap + 12 || (!row && reserved >= overlap)) {
            host.style.marginBottom = -overlap + 'px';
          }
        }
      }
    }
  }
  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    lastResizeAt = Date.now();
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      mountWidgetInHeaderGap(true);
    });
  });

  // --- Shadow DOM: Sub-bar with Date Switcher + Settings Popover ---
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
    :host {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "YS Text", Arial, sans-serif;
      font-size: 13px;
      line-height: 1.3;
      z-index: 10;
      pointer-events: none;
    }
    .pinned {
      position: fixed;
      left: 0;
      right: 0;
      container-type: inline-size;
      pointer-events: auto;
    }
    * { box-sizing: border-box; }
    .bar {
      --accent: #0675cf;
      --tint: #e3f1ff;
      --hover: #f1f3f5;
      --date-hover: #cae6ff;
      --date-down: #acd7ff;
      --date-ink: #005fae;
      width: 100%;
      max-width: 100%;
      min-height: 50px;
      padding: 9px clamp(8px, 3cqi - 6px, 24px);
      background: #fff;
      color: #16181b;
      border-bottom: 1px solid rgba(24, 32, 48, .09);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      position: relative;
    }
    .bar.dark {
      --accent: #84c5ff;
      --tint: #183754;
      --hover: #33353a;
      --date-hover: #245078;
      --date-down: #30658f;
      --date-ink: #e3f3ff;
      background: #1c1c1f;
      color: #f4f4f5;
      border-color: rgba(255, 255, 255, .09);
    }
    .metrics, .day-block, .date-nav {
      display: flex;
      align-items: center;
    }
    .date-nav {
      gap: 1px;
      flex-wrap: nowrap;
      background: var(--tint);
      color: var(--accent);
      border-radius: 7px;
      overflow: hidden;
    }
    .date-nav button { border-radius: 0; }
    .date-nav .nav-btn { width: 23px; }
    .skeleton {
      display:inline-block; vertical-align:middle; width:88px; height:13px;
      border-radius:5px; background:linear-gradient(105deg,#8996a52b 30%,#8996a50d 47%,#8996a52b 64%);
      background-size:250% 100%; animation: shimmer 1.1s linear infinite;
    }
    .day-block .skeleton,.average .skeleton { width:75px; }
    .day-block .date-skeleton {
      width:48px; height:12px;
      background:linear-gradient(105deg,rgba(6,117,207,.22) 30%,rgba(6,117,207,.08) 47%,rgba(6,117,207,.22) 64%);
      background-size:250% 100%;
    }
    .bar.dark .day-block .date-skeleton {
      background:linear-gradient(105deg,rgba(132,197,255,.26) 30%,rgba(132,197,255,.10) 47%,rgba(132,197,255,.26) 64%);
      background-size:250% 100%;
    }
    @keyframes shimmer { from { background-position:100% 0 } to { background-position:-70% 0 } }
    @media (prefers-reduced-motion: reduce) { .skeleton { animation:none; } }
    button { font: inherit; color: inherit; cursor: pointer; }
    .nav-btn, .date-trigger, .gear-btn, .day {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 30px;
      height: 30px;
      padding: 0;
      background: transparent;
      border: 0;
      border-radius: 7px;
      transition: background .15s, color .15s;
    }
    .gear-btn { color: #78818e; }
    .gear-btn:hover, .gear-btn[aria-expanded=true] { background: transparent; color: #3f4652; }
    .bar.dark .gear-btn:hover, .bar.dark .gear-btn[aria-expanded=true] { color: #d4d4d8; }
    .date-nav button:focus-visible, .calendar button:focus-visible { outline-offset: -2px; }
    .calendar button:enabled:hover { background: var(--tint); color: var(--accent); }
    .date-nav button:enabled:hover, .date-nav .date-trigger[aria-expanded=true] {
      background: var(--date-hover);
      color: var(--date-ink);
    }
    .date-nav button:enabled:active, .calendar button:enabled:active {
      transition-duration: 45ms;
      background: var(--date-down);
      color: var(--date-ink);
    }
    @media (prefers-reduced-motion: reduce) {
      .date-nav button, .calendar button { transition: none; }
    }
    .date-trigger:disabled { opacity: 1; }
    button:disabled { opacity: .26; cursor: default; }
    button:focus-visible { outline: 2px solid var(--accent); }
    .date-trigger {
      width: auto;
      padding: 0 6px;
      gap: 5px;
      font-weight: 500;
      font-size: 14px;
      background: var(--tint);
      color: var(--accent);
      white-space: nowrap;
    }
    .calendar .day[aria-pressed=true] {
      box-shadow: inset 0 0 0 1px var(--accent);
      color: var(--accent);
      background: var(--tint);
      font-weight: 700;
    }
    .calendar .day[aria-pressed=true]:hover { background: var(--date-hover); }
    .calendar .day[aria-pressed=true]:active { background: var(--date-down); }
    .popover.calendar { top: calc(100% - 3px); width: min(284px, 92cqi); left: min(24px, 4cqi); }
    .month { display:flex; justify-content:space-between; align-items:center; font-size:14px; }
    .days { display:grid; grid-template-columns:repeat(7, 1fr); justify-items:center; row-gap:3px; }
    .days span { color: #89919d; font-size:12px; padding:4px 0; }
    .day { width:100%; height:32px; }
    .metric {
      display: inline-flex;
      align-items: baseline;
      gap: 6px;
      white-space: nowrap;
    }
    .m-label {
      font-size: 12px;
      color: #6b7280;
    }
    .bar.dark .m-label {
      color: #a1a1aa;
    }
    .m-val {
      font-size: 14px;
      font-weight: 700;
      color: #111827;
      font-variant-numeric: tabular-nums;
    }
    .bar.dark .m-val {
      color: #ffffff;
    }
    .metrics { flex:1; min-width:0; flex-wrap:nowrap; gap:var(--gap,10px); }
    .metrics > [hidden] { display:none; }
    .day-block, .metric { flex:none; white-space:nowrap; flex-wrap:nowrap; }
    .metrics > .metric { border-left:1px solid #8884; padding-left:var(--gap,10px); }
    .metrics.stacked .metric { flex-direction:column; align-items:flex-start; gap:3px; }
    .metrics.tight .day-block { flex-direction:column; gap:3px; }
    .metrics.measuring { overflow:hidden; }
    .metrics.measuring > * { padding-left:0; border:0; }
    .date-nav, .settings-wrap { flex:none; }
    .day-block { gap: var(--gap, 10px); }
    .metrics.small { flex-wrap:wrap; row-gap:5px; }
    .metrics.small .metric { padding:0; border:0; }
    .gear-btn svg {
      display: block;
      overflow: visible;
    }
    .gear-btn .gear-rotor {
      transform-box: view-box;
      transform-origin: 10px 10px;
    }
    .gear-btn[aria-expanded=true] .gear-rotor { transform: rotate(120deg); }
    .gear-btn.anim-open .gear-rotor { animation: yg-gear-open 0.3s cubic-bezier(0.22, 1, 0.36, 1) forwards; }
    .gear-btn.anim-close .gear-rotor { animation: yg-gear-close 0.3s cubic-bezier(0.22, 1, 0.36, 1) forwards; }
    @keyframes yg-gear-open { from { transform: rotate(0deg); } to { transform: rotate(120deg); } }
    @keyframes yg-gear-close { from { transform: rotate(120deg); } to { transform: rotate(0deg); } }
    @media(prefers-reduced-motion:reduce) { .gear-btn.anim-open .gear-rotor, .gear-btn.anim-close .gear-rotor { animation:none; } }
    #settings-popover { max-height:70vh; overflow-y:auto; }
    @container (max-width:480px) {
      .bar { padding:8px; gap:5px; }
      .m-val { font-size:13px; }
    }
    .msg {
      font-size: 12.5px;
      color: #6b7280;
    }
    .bar.dark .msg {
      color: #a1a1aa;
    }
    .settings-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
    }
    .popover {
      position: absolute;
      top: 34px;
      right: 0;
      width: min(248px, 100cqi - 24px);
      background: #ffffff;
      color: #18181b;
      border: 1px solid #e5e7eb;
      border-radius: 10px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.14);
      padding: 10px 12px;
      z-index: 999;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .bar.dark .popover {
      background: #232327;
      color: #f4f4f5;
      border-color: #3f3f46;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
    }
    .pop-title {
      font-size: 12px;
      font-weight: 700;
      color: #6b7280;
      padding-bottom: 4px;
      border-bottom: 1px solid #e5e7eb;
    }
    .bar.dark .pop-title {
      color: #a1a1aa;
      border-bottom-color: #3f3f46;
    }
    .opt {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 12.5px;
      cursor: pointer;
      user-select: none;
    }
    .opt input[type="checkbox"] {
      width: 15px;
      height: 15px;
      accent-color: #ffcc00;
      cursor: pointer;
    }
  `;

  const root = document.createElement('div');
  style.textContent += ygChartStyles;
  shadow.appendChild(style);
  root.className = 'pinned';
  // Keep exactly one bar height in the document, including on narrow screens.
  const spacer = document.createElement('div');
  spacer.style.cssText = 'height:50px; width:100%; max-width:100%; overflow:hidden;';
  shadow.append(spacer, root);
  new ResizeObserver(([entry]) => {
    spacer.style.height = entry.contentRect.height + 'px';
    updateMenu();
  }).observe(root);

  const layoutObserver = new ResizeObserver(entries => {
    for (const {target} of entries) if (target.isConnected) { target.fitRows(); chartUI?.position(); }
  });

  function layoutMetrics(metrics) {
    const items = [...metrics.children];
    let lastWidth = -1;
    metrics.fitRows = () => {
      const width = metrics.clientWidth;
      if (!width || width === lastWidth) return;
      lastWidth = width;
      metrics.classList.remove('stacked', 'tight', 'small');
      metrics.classList.add('measuring');
      for (const item of items) item.hidden = false;
      const measure = () => items.map(item => Math.ceil(item.getBoundingClientRect().width));
      let widths = measure();
      let count = items.length;
      const total = () => widths.slice(0,count).reduce((n,w) => n+w, 0);
      const minGap = 7;
      const fits = () => total() + (count-1)*(2*minGap+1) <= width;
      // Keep one horizontal strip. First stack labels and amounts within each metric.
      if (!fits()) {
        metrics.classList.add('stacked');
        widths = measure();
      }
      if (!fits()) {
        metrics.classList.add('tight');
        widths[0] = Math.ceil(items[0].getBoundingClientRect().width);
      }
      const keep = items[1]?.dataset.period === 'thismonth' ? 2 : 1;
      while (count > keep && !fits()) items[--count].hidden = true;
      metrics.classList.remove('measuring');
      metrics.classList.toggle('small', !fits());
      const gap = (width-total()) / Math.max(1,count-1) / 2 - 0.5;
      metrics.style.setProperty('--gap', Math.max(minGap,Math.min(18,gap))+'px');
    };
    metrics.fitRows();
    layoutObserver.observe(metrics);
  }

  let chartUI;
  let calendarMonth = null;
  let prevSettingsOpen = false;
  function arrow(id, title, next, disabled = false) {
    return `<button type="button" class="nav-btn" id="${id}" aria-label="${title}" title="${title}" ${disabled ? 'disabled' : ''}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="${next ? 'M6 4l4 4-4 4' : 'M10 4L6 8l4 4'}"/>
      </svg></button>`;
  }

  function calendarHtml(selected, max) {
    const first = new Date(calendarMonth + '-01T12:00:00');
    const count = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    const month = first.toLocaleString('ru', { month: 'long' });
    const offset = (first.getDay() + 6) % 7;
    let days = '';
    for (let i = 1; i <= count; i++) {
      const date = calendarMonth + '-' + String(i).padStart(2, '0');
      days += `<button class="day" data-date="${date}" aria-label="${date}" aria-pressed="${date === selected}"
        ${date > max ? 'disabled' : ''} ${i === 1 ? 'style="grid-column:' + (offset + 1) + '"' : ''}>${i}</button>`;
    }
    return `<div class="popover calendar" role="dialog" aria-label="Выбор даты">
      <div class="month">${arrow('prev-month','Предыдущий месяц',false)}
      <strong>${escHtml(month[0].toUpperCase() + month.slice(1))} ${first.getFullYear()}</strong>
      ${arrow('next-month','Следующий месяц',true,calendarMonth >= max.slice(0,7))}</div>
      <div class="days">${'Пн Вт Ср Чт Пт Сб Вс'.split(' ').map(d => '<span>'+d+'</span>').join('')}${days}</div>
    </div>`;
  }

  function render() {
    chartUI?.destroy();
    layoutObserver.disconnect();
    const s = state.settings;
    const darkCls = state.isDark ? 'dark' : '';

    let leftHtml = '';
    const pending = state.loading && !state.data.thismonth;
    const skeleton = '<span class="skeleton" role="status" aria-label="Загрузка"></span>';
    if (state.error && !state.data.thismonth) {
      leftHtml = `<span class="msg">${escHtml(state.error)}</span>`;
    } else {
      const datePending = pending || !state.latestAvailableDate;
      const maxDate = state.latestAvailableDate || getPeriods().yesterdayStr;
      const selDate = state.selectedDate || maxDate;
      const dayItem = state.data.byDate ? state.data.byDate[selDate] : null;
      const canGoNext = !datePending && selDate < maxDate;
      const dayValText = pending || state.pendingDays.has(selDate)
        ? skeleton : dayItem ? escHtml(fmtMoney(dayItem.earn, state.currency)) : '—';
      const dateLabelHtml = datePending
        ? '<span class="skeleton date-skeleton" aria-hidden="true"></span>'
        : escHtml(`${fmtShortRuDate(selDate)}${selDate.slice(0,4) === maxDate.slice(0,4) ? '' : ' ' + selDate.slice(0,4)}`);

      const parts = [];
      parts.push(`
        <div class="day-block">
          <div class="date-nav">
            ${arrow('btn-prev-day','Предыдущий день',false,datePending)}
            <button type="button" class="date-trigger" ${datePending ? 'disabled' : ''} title="${datePending ? 'Загрузка' : 'Выбрать дату'}" aria-haspopup="dialog" aria-expanded="${!!calendarMonth}">
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true">
                <rect x="2.5" y="4" width="15" height="13.5" rx="3"/><path d="M6.5 2v4m7-4v4M3 8.5h14"/>
              </svg>
              ${dateLabelHtml}
            </button>
            ${arrow('btn-next-day','Следующий день',true,!canGoNext)}
          </div>
          ${calendarMonth && !datePending ? calendarHtml(selDate,maxDate) : ''}
          <span class="m-val" title="${escHtml(fmtTooltip(dayItem, state.currency))}">${dayValText}</span>
        </div>
      `);

      if (s.showThisMonth) {
        parts.push(`
          <div class="metric" data-period="thismonth">
            <button class="m-label chart-toggle" type="button" aria-expanded="false">Этот месяц${ygChevron}</button>
            <span class="m-val" title="${escHtml(fmtTooltip(state.data.thismonth, state.currency))}">${pending ? skeleton : state.data.thismonth ? escHtml(fmtMoney(state.data.thismonth.earn, state.currency)) : '—'}</span>
          </div>
        `);
      }

      if (s.showLastMonth) {
        parts.push(`
          <div class="metric" data-period="lastmonth">
            <button class="m-label chart-toggle" type="button" aria-expanded="false">Прошлый месяц${ygChevron}</button>
            <span class="m-val" title="${escHtml(fmtTooltip(state.data.lastmonth, state.currency))}">${pending ? skeleton : state.data.lastmonth ? escHtml(fmtMoney(state.data.lastmonth.earn, state.currency)) : '—'}</span>
          </div>
        `);
      }

      const estimates = state.data.estimates;
      const period = estimates ? `С начала месяца по ${fmtFullRuDate(estimates.through)} включительно` : 'Недостаточно данных за этот месяц';
      const indicators = [
        [s.showAverage, 'Среднее в день', 'average', period],
        [s.showForecast, 'Прогноз', 'forecast', estimates
          ? `Средний доход за день × ${estimates.days}. Оценка может измениться` : period]
      ];
      for (const [enabled, label, key, hint] of indicators) {
        if (!enabled) continue;
        const prefix = key === 'forecast' ? '≈ ' : '';
        const value = pending ? skeleton : estimates ? escHtml(prefix + fmtMoney(estimates[key], state.currency)) : '—';
        parts.push(`<div class="metric ${key}" title="${escHtml(hint)}">
          <span class="m-label">${escHtml(label)}</span>
          <span class="m-val">${value}</span>
        </div>`);
      }

      leftHtml = `<div class="metrics">${parts.join('')}</div>`;
    }

    const popoverHtml = state.settingsOpen
      ? `
        <div class="popover" id="settings-popover">
          <div class="pop-title">Настройки</div>
          <label class="opt">
            <span>Сортировка по новизне</span>
            <input type="checkbox" id="opt-reverse" ${s.reverseOrder ? 'checked' : ''} />
          </label>
          <label class="opt">
            <span>Показывать «Этот месяц»</span>
            <input type="checkbox" id="opt-thismonth" ${s.showThisMonth ? 'checked' : ''} />
          </label>
          <label class="opt">
            <span>Показывать «Прошлый месяц»</span>
            <input type="checkbox" id="opt-lastmonth" ${s.showLastMonth ? 'checked' : ''} />
          </label>
          <label class="opt">
            <span>Показывать «Среднее в день»</span>
            <input type="checkbox" id="opt-average" ${s.showAverage ? 'checked' : ''} />
          </label>
          <label class="opt">
            <span>Показывать «Прогноз»</span>
            <input type="checkbox" id="opt-forecast" ${s.showForecast ? 'checked' : ''} />
          </label>
        </div>
      `
      : '';

    const focused = shadow.activeElement;
    const restoreFocus = focused?.closest('.date-nav') && focused.matches(':focus-visible');
    const gearAnimCls = state.settingsOpen !== prevSettingsOpen
      ? (state.settingsOpen ? 'anim-open' : 'anim-close')
      : '';
    prevSettingsOpen = state.settingsOpen;
    root.innerHTML = `
      <div class="bar ${darkCls}">
        ${leftHtml}
        <div class="settings-wrap">
          <button type="button" class="gear-btn ${gearAnimCls}" id="btn-settings" title="Настройки" aria-label="Настройки" aria-expanded="${state.settingsOpen}">
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" shape-rendering="geometricPrecision" aria-hidden="true">
              <g class="gear-rotor">
                <path d="M8.424 2.669 Q8.630 1.814 9.510 1.814 L10.490 1.814 Q11.370 1.814 11.576 2.669 L11.688 3.136 Q11.894 3.992 12.657 4.432 L13.494 4.915 Q14.256 5.355 15.100 5.106 L15.561 4.970 Q16.404 4.721 16.844 5.483 L17.334 6.331 Q17.774 7.093 17.137 7.700 L16.789 8.030 Q16.151 8.636 16.151 9.516 L16.151 10.484 Q16.151 11.364 16.789 11.970 L17.137 12.300 Q17.774 12.907 17.334 13.669 L16.844 14.517 Q16.404 15.279 15.561 15.030 L15.100 14.894 Q14.256 14.645 13.494 15.085 L12.657 15.568 Q11.894 16.008 11.688 16.864 L11.576 17.331 Q11.370 18.186 10.490 18.186 L9.510 18.186 Q8.630 18.186 8.424 17.331 L8.312 16.864 Q8.106 16.008 7.343 15.568 L6.506 15.085 Q5.744 14.645 4.900 14.894 L4.439 15.030 Q3.596 15.279 3.156 14.517 L2.666 13.669 Q2.226 12.907 2.863 12.300 L3.211 11.970 Q3.849 11.364 3.849 10.484 L3.849 9.516 Q3.849 8.636 3.211 8.030 L2.863 7.700 Q2.226 7.093 2.666 6.331 L3.156 5.483 Q3.596 4.721 4.439 4.970 L4.900 5.106 Q5.744 5.355 6.506 4.915 L7.343 4.432 Q8.106 3.992 8.312 3.136 Z"/>
              </g>
              <circle cx="10" cy="10" r="2.75"/>
            </svg>
          </button>
          ${popoverHtml}
        </div>
      </div>
    `;

    const metrics = root.querySelector('.metrics');
    if (metrics) layoutMetrics(metrics);
    chartUI = ygCharts(root.querySelector('.bar'), {
      client, ctx: scope, data: state.data, settings: s, fmt: v => fmtMoney(v,state.currency),
      ready: () => !state.loading && !calendarMonth
    });
    if (restoreFocus && !calendarMonth) {
      const target = focused.id && shadow.getElementById(focused.id);
      (target && !target.disabled ? target : shadow.querySelector('.date-trigger'))?.focus({preventScroll:true});
    }
    shadow.getElementById('btn-prev-day')?.addEventListener('click', () => {
      const cur = state.selectedDate || state.latestAvailableDate || getPeriods().yesterdayStr;
      calendarMonth = null;
      selectDate(shiftIsoDate(cur, -1));
    });
    shadow.getElementById('btn-next-day')?.addEventListener('click', () => {
      const cur = state.selectedDate || state.latestAvailableDate || getPeriods().yesterdayStr;
      calendarMonth = null;
      selectDate(shiftIsoDate(cur, 1));
    });
    shadow.querySelector('.date-trigger')?.addEventListener('click', () => {
      state.settingsOpen = false;
      calendarMonth = calendarMonth ? null : (state.selectedDate || state.latestAvailableDate || getPeriods().yesterdayStr).slice(0,7);
      render();
      shadow.querySelector(calendarMonth ? '.day[aria-pressed=true]' : '.date-trigger')?.focus({preventScroll:true});
    });
    shadow.querySelector('.calendar')?.addEventListener('click', e => {
      const button = e.target.closest('button');
      if (!button || button.disabled) return;
      if (button.dataset.date) {
        calendarMonth = null;
        selectDate(button.dataset.date);
        shadow.querySelector('.date-trigger')?.focus({preventScroll:true});
        return;
      }
      const date = new Date(calendarMonth + '-01T00:00:00Z');
      date.setUTCMonth(date.getUTCMonth() + (button.id === 'prev-month' ? -1 : 1));
      calendarMonth = date.toISOString().slice(0,7);
      render();
      const arrowButton = shadow.getElementById(button.id);
      (arrowButton?.disabled ? shadow.querySelector('.day:enabled') : arrowButton)?.focus({preventScroll:true});
    });
    shadow.getElementById('btn-settings')?.addEventListener('click', (e) => {
      e.stopPropagation();
      calendarMonth = null;
      state.settingsOpen = !state.settingsOpen;
      render();
    });

    if (state.settingsOpen) {
      shadow.getElementById('settings-popover')?.addEventListener('click', (e) => e.stopPropagation());
      shadow.getElementById('opt-reverse')?.addEventListener('change', (e) => saveSettings({ reverseOrder: e.target.checked }));
      shadow.getElementById('opt-thismonth')?.addEventListener('change', (e) => saveSettings({ showThisMonth: e.target.checked }));
      shadow.getElementById('opt-lastmonth')?.addEventListener('change', (e) => saveSettings({ showLastMonth: e.target.checked }));
      shadow.getElementById('opt-average')?.addEventListener('change', e => saveSettings({ showAverage: e.target.checked }));
      shadow.getElementById('opt-forecast')?.addEventListener('change', e => saveSettings({ showForecast: e.target.checked }));
    }
  }

  function findGameFilterTabs() {
    const candidates = document.querySelectorAll('label, button, a, [role="tab"], [role="radio"]');
    const byKey = new Map();
    for (const el of candidates) {
      if (el.closest(`#${HOST_ID}`) || el.closest('tbody')) continue;
      const key = matchTabKeyByText(el.textContent);
      if (!key) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      // Deduplicate nested matches (prefer <label> or <button> / [role="tab"] over inner elements)
      const prev = byKey.get(key);
      if (!prev || el.contains(prev.el)) {
        const radio = el.matches('input[type="radio"]') ? el : el.querySelector('input[type="radio"]');
        byKey.set(key, { el, clickTarget: radio || el, key });
      }
    }
    return Array.from(byKey.values());
  }

  function detectActivePageNumber() {
    const paginators = document.querySelectorAll('[class*="pagination" i], nav[aria-label*="страниц" i], nav[aria-label*="page" i]');
    for (const nav of paginators) {
      if (nav.closest(`#${HOST_ID}`)) continue;
      const active = nav.querySelector('[aria-current="page"], [aria-pressed="true"], [class*="current" i], [class*="active" i], [class*="selected" i]');
      if (active) {
        const m = String(active.textContent || '').trim().match(/^(\d+)$/);
        if (m) return Number(m[1]);
      }
    }
    const qp = new URLSearchParams(window.location.search);
    const p = qp.get('page') || qp.get('pageNumber');
    if (p && /^\d+$/.test(p)) return Number(p);
    return 1;
  }

  let pendingRestore = null;
  let restoreTabClicked = false;
  let restorePageClicked = false;

  function loadPendingRestore() {
    try {
      const raw = sessionStorage.getItem(KEY_RESTORE_VIEW);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.ts || Date.now() - parsed.ts > 15000 || parsed.path !== location.pathname) {
        sessionStorage.removeItem(KEY_RESTORE_VIEW);
        return null;
      }
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function clearPendingRestore() {
    pendingRestore = null;
    restoreTabClicked = false;
    restorePageClicked = false;
    try { sessionStorage.removeItem(KEY_RESTORE_VIEW); } catch (_) {}
  }

  function tryRestoreGamesView() {
    if (!pendingRestore) return;
    if (Date.now() - pendingRestore.ts > 10000) {
      clearPendingRestore();
      return;
    }

    const targetTab = pendingRestore.tab;
    const targetPage = Number(pendingRestore.page) || 1;
    let tabReady = !targetTab || targetTab === 'finance';

    if (!tabReady) {
      const tabs = findGameFilterTabs();
      if (!tabs.length) return;
      const currentTab = detectActiveTab();
      if (currentTab === targetTab) {
        tabReady = true;
      } else if (!restoreTabClicked) {
        const match = tabs.find((t) => t.key === targetTab);
        if (match) {
          restoreTabClicked = true;
          match.clickTarget.click();
          setTimeout(() => {
            if (pendingRestore && detectActiveTab() !== targetTab && match.el !== match.clickTarget) {
              match.el.click();
            }
          }, 180);
        }
        return;
      } else {
        return;
      }
    }

    if (tabReady && targetPage > 1 && !restorePageClicked) {
      const paginators = document.querySelectorAll('[class*="pagination" i], nav[aria-label*="страниц" i], nav[aria-label*="page" i]');
      for (const nav of paginators) {
        if (nav.closest(`#${HOST_ID}`)) continue;
        const btn = [...nav.querySelectorAll('button, a, [role="button"]')].find(
          (b) => String(b.textContent || '').trim() === String(targetPage) && b.offsetWidth > 0
        );
        if (btn) {
          restorePageClicked = true;
          btn.click();
          clearPendingRestore();
          return;
        }
      }
      return;
    }

    if (tabReady && targetPage <= 1) {
      clearPendingRestore();
    }
  }

  async function saveSettings(partial) {
    const reverseToggled = 'reverseOrder' in partial && partial.reverseOrder !== state.settings.reverseOrder;
    state.settings = { ...state.settings, ...partial };
    syncReverseFlag();
    await storageSet({ [KEY_SETTINGS]: state.settings });
    render();
    if (reverseToggled) {
      const onGamesList = !selectedGame() && !isOnFinanceSection() && !isOnExcludedSection();
      const nativeApi = document.documentElement?.dataset?.ygReverseActive === '1';
      if (onGamesList || (nativeApi && !selectedGame())) {
        try {
          sessionStorage.setItem(KEY_RESTORE_VIEW, JSON.stringify({
            tab: detectActiveTab(),
            page: detectActivePageNumber(),
            path: location.pathname,
            ts: Date.now()
          }));
        } catch (_) {}
        window.location.reload();
        return;
      }
    }
    applyGameListEnhancements();
  }

  function syncReverseFlag() {
    const val = state.settings.reverseOrder ? '1' : '0';
    document.documentElement.dataset.ygReverse = val;
    try { localStorage.setItem('ygReverseOrderV1', val); } catch (_) {}
  }

  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !(calendarMonth || state.settingsOpen)) return;
    const trigger = calendarMonth ? '.date-trigger' : '.gear-btn';
    calendarMonth = null;
    state.settingsOpen = false;
    render();
    shadow.querySelector(trigger)?.focus({preventScroll:true});
  });
  let clickTimer = null;
  document.addEventListener('click', (e) => {
    if (!e.composedPath().includes(host)) chartUI?.close();
    if ((calendarMonth || state.settingsOpen) && (!e.target || !e.target.closest || !e.target.closest(`#${HOST_ID}`))) {
      calendarMonth = null;
      state.settingsOpen = false;
      render();
    }
    if (e.target && e.target.closest && e.target.closest(`#${HOST_ID}`)) return;
    if (clickTimer) clearTimeout(clickTimer);
    clickTimer = setTimeout(() => {
      syncConsoleTheme(false);
      mountWidgetInHeaderGap();
      switchReport();
      applyGameListEnhancements();
    }, 220);
  });

  document.addEventListener('input', (e) => {
    if (e.target && e.target.tagName === 'INPUT') {
      setTimeout(() => applyGameListEnhancements(), 180);
    }
  });

  ext.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let shouldReapplyList = false;
    let shouldRerender = false;

    if (changes[KEY_PINS_BY_SCOPE] && changes[KEY_PINS_BY_SCOPE].newValue) {
      state.pinsByScope = changes[KEY_PINS_BY_SCOPE].newValue;
      applyPinsForCurrentScope();
      shouldReapplyList = true;
      shouldRerender = true;
    }
    if (changes[KEY_SETTINGS] && changes[KEY_SETTINGS].newValue) {
      state.settings = { ...state.settings, ...changes[KEY_SETTINGS].newValue };
      syncReverseFlag();
      shouldRerender = true;
      shouldReapplyList = true;
    }
    if (changes[KEY_CACHE] && changes[KEY_CACHE].newValue) {
      const c = changes[KEY_CACHE].newValue;
      if (!state.loading && !scope?.game && (c.relation || null) === scope?.relation && (c.organization || null) === (scope?.organization || null) && (!c.accountKey || c.accountKey === scope?.accountKey) && c.data && c.latestAvailableDate) {
        useReport(c);
        shouldRerender = true;
      }
    }

    if (shouldRerender) render();
    if (shouldReapplyList) applyGameListEnhancements(true);
  });

  async function syncFromStorage() {
    const saved = await storageGet([KEY_PINS_BY_SCOPE, KEY_SETTINGS]);
    if (saved[KEY_PINS_BY_SCOPE]) {
      state.pinsByScope = saved[KEY_PINS_BY_SCOPE];
      applyPinsForCurrentScope();
    }
    if (saved[KEY_SETTINGS]) state.settings = { ...state.settings, ...saved[KEY_SETTINGS] };
    syncReverseFlag();
    syncConsoleTheme(true);
    applyGameListEnhancements();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncFromStorage();
  });
  window.addEventListener('focus', () => syncFromStorage());

  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      setTimeout(() => syncConsoleTheme(false), 120);
    });
  } catch (_) {}

  async function init() {
    mountWidgetInHeaderGap(true);
    state.isDark = detectConsoleDarkTheme();
    if (document.documentElement.classList.contains('yg-console-dark') !== state.isDark) {
      document.documentElement.classList.toggle('yg-console-dark', state.isDark);
    }
    storageSet({ [KEY_CONSOLE_DARK]: state.isDark });

    render();
    const saved = await storageGet([KEY_SETTINGS, KEY_CACHE, KEY_PINS_BY_SCOPE]);
    if (saved[KEY_SETTINGS]) state.settings = { ...state.settings, ...saved[KEY_SETTINGS] };
    syncReverseFlag();
    if (saved[KEY_PINS_BY_SCOPE]) state.pinsByScope = saved[KEY_PINS_BY_SCOPE];
    const refreshScope = () => switchReport();
    window.addEventListener('hashchange', refreshScope);
    window.addEventListener('popstate', refreshScope);
    window.navigation?.addEventListener('currententrychange', refreshScope);
    switchReport();
    const cache = saved[KEY_CACHE];
    const hasIdentity = Boolean(scope.orgParam || scope.relation || scope.headerParts?.avatar);
    if (!scope.game && hasIdentity && cache?.data && (cache.relation || null) === scope.relation && (cache.organization || null) === (scope.organization || null) && cache.accountKey && cache.accountKey === scope.accountKey && state.loading) {
      useReport(cache);
      render();
    }
    ext.runtime?.onMessage?.addListener((msg, sender, respond) => {
      if (msg?.type !== 'yg-active-report') return;
      respond({
        origin: location.origin,
        relation: scope.relation,
        organization: scope.organization || null,
        accountKey: scope.accountKey,
        game: scope.game,
        currency: state.currency,
        latestAvailableDate: state.latestAvailableDate,
        data: state.data,
        loading: state.loading,
        loadedAt: scope.loadedAt || 0,
        mode: scope.mode || null,
        api: scope.api || null
      });
    });
    pendingRestore = loadPendingRestore();
    applyGameListEnhancements();
    tryRestoreGamesView();

    setTimeout(() => {
      syncConsoleTheme(false);
      mountWidgetInHeaderGap(true);
      tryRestoreGamesView();
      applyGameListEnhancements();
    }, 350);
    setTimeout(() => {
      syncConsoleTheme(false);
      mountWidgetInHeaderGap(true);
      tryRestoreGamesView();
      applyGameListEnhancements();
    }, 900);
    setTimeout(() => {
      syncConsoleTheme(false);
      mountWidgetInHeaderGap(true);
      tryRestoreGamesView();
      applyGameListEnhancements();
    }, 2200);

    const themeObserver = new MutationObserver(() => {
      setTimeout(() => syncConsoleTheme(false), 60);
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme']
    });
    if (document.body) {
      themeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme']
      });
    }

    let enhanceTimer = null;
    const observer = new MutationObserver(() => {
      if (isMutatingList) return;
      if (!host.isConnected) mountWidgetInHeaderGap();
      if (enhanceTimer) clearTimeout(enhanceTimer);
      enhanceTimer = setTimeout(() => {
        syncConsoleTheme(false);
        mountWidgetInHeaderGap();
        switchReport();
        tryRestoreGamesView();
        applyGameListEnhancements();
      }, 160);
    });
    if (document.body) observer.observe(document.body, { childList: true, subtree: true });
  }

  init();
})();

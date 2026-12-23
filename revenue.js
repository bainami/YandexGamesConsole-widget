function ygRevenueClient(origin) {
  function getMoscowDate(offsetDays = 0) {
    return new Date(Date.now() + 3 * 3600000 + offsetDays * 86400000);
  }

  function fmtDate(d) {
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function shiftIsoDate(isoDate, deltaDays) {
    const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return isoDate;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  }

  const RU_MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

  function fmtShortRuDate(isoDate) {
    if (!isoDate) return '—';
    const m = String(isoDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return isoDate;
    const day = Number(m[3]);
    const mon = RU_MONTHS_SHORT[Number(m[2]) - 1] || m[2];
    return `${day} ${mon}`;
  }

  function normalizePointDate(rawX) {
    if (rawX === null || rawX === undefined) return '';
    if (typeof rawX === 'number' || /^\d{10,13}$/.test(String(rawX))) {
      const n = Number(rawX);
      const ms = n < 1e11 ? n * 1000 : n;
      const d = new Date(ms + 3 * 3600000);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    }
    const s = String(rawX).trim();
    const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const ru = s.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
    if (ru) return `${ru[3]}-${ru[2]}-${ru[1]}`;
    return s.slice(0, 10);
  }

  function getPeriods() {
    const today = getMoscowDate(0);
    const thirtyDaysAgo = getMoscowDate(-30);
    const ty = today.getUTCFullYear();
    const tm = today.getUTCMonth();
    const monthStart = new Date(Date.UTC(ty, tm, 1));
    const prevMonthEnd = new Date(Date.UTC(ty, tm, 0));
    const prevMonthStart = new Date(Date.UTC(prevMonthEnd.getUTCFullYear(), prevMonthEnd.getUTCMonth(), 1));

    const thisMonthYm = `${ty}-${String(tm + 1).padStart(2, '0')}`;
    const lastMonthYm = `${prevMonthStart.getUTCFullYear()}-${String(prevMonthStart.getUTCMonth() + 1).padStart(2, '0')}`;

    return {
      thismonth: [fmtDate(monthStart), fmtDate(today)],
      lastmonth: [fmtDate(prevMonthStart), fmtDate(prevMonthEnd)],
      thisMonthYm,
      lastMonthYm,
      todayStr: fmtDate(today),
      yesterdayStr: fmtDate(getMoscowDate(-1)),
      thirtyDaysAgoStr: fmtDate(thirtyDaysAgo)
    };
  }

  function rowGameId(row) {
    return String(row.gameId ?? row.game_id ?? row.appId ?? row.app_id ??
      row.applicationId ?? row.application_id ?? row.game?.id ?? row.application?.id ??
      row.app?.id ?? (typeof row.game !== 'object' ? row.game : null) ??
      (typeof row.app !== 'object' ? row.app : null) ?? row.id ?? '');
  }

  // --- API 1: Classic Console ---
  async function fetchClassicRange(startDate, endDate, ctx) {
    const params = new URLSearchParams();
    params.append('lang', 'ru');
    params.append('slug', 'total_earn');
    params.append('date_range', startDate);
    params.append('date_range', endDate);
    const rel = ctx.relation;
    if (rel) params.append('relation_context', rel);

    const url = `${origin}/console/api/metrics-engine/total/data?${params.toString()}`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(15000),
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: { accept: '*/*', 'cache-control': 'no-cache' }
    });
    if (!res.ok) throw new Error(`CLASSIC_HTTP_${res.status}`);

    const json = await res.json();
    if (!Array.isArray(json.items)) throw new Error('NO_REPORT');
    let items = json.items;
    if (ctx.game) {
      if (items.some(row => !rowGameId(row))) throw new Error('NO_GAME_BREAKDOWN');
      items = items.filter(row => rowGameId(row) === ctx.game);
      if (items.length) ctx.matched = true;
    }
    let earn = 0;
    let adv = 0;
    let inapp = 0;

    for (const item of items) {
      earn += Number(item.earn) || 0;
      adv += Number(item.adv) || 0;
      inapp += Number(item.inapp) || 0;
    }
    return { earn, adv, inapp, currency: json.currency || 'RUB' };
  }

  async function tryClassicApi(periods, ctx) {
    const byDate = {};
    // Probe classic endpoint with 1 request first, then load widget summary in one batch.
    async function readDay(offset) {
      const ds = shiftIsoDate(periods.todayStr, -offset);
      const { earn, adv, inapp } = await fetchClassicRange(ds, ds, ctx);
      byDate[ds] = { date: ds, earn, adv, inapp };
    }
    await readDay(1);
    const rawRange = ([start, end]) => periods.yesterdayStr < start
      ? Promise.resolve({ earn: 0, adv: 0, inapp: 0 })
      : fetchClassicRange(start, periods.yesterdayStr < end ? periods.yesterdayStr : end, ctx);
    let [, thismonth, lastmonth] = await Promise.all([
      Promise.all([2, 3, 4, 5, 6, 7].map(readDay)),
      rawRange(periods.thismonth),
      rawRange(periods.lastmonth)
    ]);
    const through = reportEnd(byDate, periods.yesterdayStr);
    if (through < periods.yesterdayStr) {
      const hasTrailingValue = (start, end) => Object.entries(byDate).some(([d, r]) =>
        d > through && d <= periods.yesterdayStr && d >= start && d <= end && (r.earn || r.adv || r.inapp)
      );
      const exactRange = ([start, end], cur) => through < start
        ? Promise.resolve({ earn: 0, adv: 0, inapp: 0 })
        : hasTrailingValue(start, end)
          ? fetchClassicRange(start, through < end ? through : end, ctx)
          : Promise.resolve(cur);
      [thismonth, lastmonth] = await Promise.all([
        exactRange(periods.thismonth, thismonth),
        exactRange(periods.lastmonth, lastmonth)
      ]);
    }
    if (ctx.game && !ctx.matched) throw new Error('NO_GAME_ROWS');
    ctx.mode = 'classic';
    return filteredReport(byDate, thismonth, lastmonth, through, periods);
  }

  // --- API 2: New Console ---
  async function newConsoleGet(resource, queryObj, sessionEpoch) {
    const params = new URLSearchParams({ lang: 'ru', ...queryObj });
    const headers = { accept: 'application/json' };
    if (sessionEpoch) headers['X-Console-Session'] = String(sessionEpoch);

    const url = `${origin}/console/api/${resource}?${params.toString()}`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(15000),
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers
    });
    if (!res.ok) throw new Error(`NEW_HTTP_${res.status}`);
    return res.json();
  }

  async function fetchNewConsoleMonth(orgId, contextKey, epoch, ym, game) {
    let page = 1;
    let earn = 0;
    let adv = 0;
    let inapp = 0;
    let currency = 'RUB';
    const gameIds = [];
    const earnedGameIds = [];

    while (page <= 10) {
      const json = await newConsoleGet(
        'finance/income',
        { organization: orgId, context: contextKey, period: ym, page: String(page), pageSize: '50' },
        epoch
      );
      const inc = json && json.income;
      if (!inc) break;
      if (inc.currency) currency = inc.currency;
      const rows = Array.isArray(inc.rows) ? inc.rows : [];
      for (const r of rows) {
        if (game && rowGameId(r) !== game) continue;
        const rEarn = Number(r.estimatedIncome) || 0;
        const rAdv = Number(r.advertising) || 0;
        const rIap = Number(r.iap) || 0;
        earn += rEarn;
        adv += rAdv;
        inapp += rIap;
        const gid = rowGameId(r);
        if (gid) {
          gameIds.push(gid);
          if (rEarn > 0 || rAdv > 0 || rIap > 0) earnedGameIds.push(gid);
        }
      }
      const totalItems = Number(inc.pagination && inc.pagination.totalItems) || rows.length;
      if (page * 50 >= totalItems || rows.length === 0) break;
      page++;
    }
    return { earn, adv, inapp, currency, gameIds, earnedGameIds };
  }

  function addChartPointsToByDate(chart, byDate) {
    if (!chart) return;
    const series = Array.isArray(chart.series) ? chart.series : [];
    const metricSeries = series.filter((s) => s && s.role !== 'leader');
    const categories = Array.isArray(chart.categories)
      ? chart.categories
      : Array.isArray(chart.dates)
        ? chart.dates
        : null;

    const hasBreakdown = metricSeries.some((s) =>
      /реклам|adv|покупк|инап|in-app|iap/i.test(String(s.label || s.name || s.id || ''))
    );

    for (const s of metricSeries) {
      const lbl = String(s.label || s.name || s.id || '');
      const isAdv = /реклам|adv/i.test(lbl);
      const isIap = /покупк|инап|in-app|iap/i.test(lbl);
      if (hasBreakdown && !isAdv && !isIap) continue;

      const pts = Array.isArray(s.points)
        ? s.points
        : Array.isArray(s.data)
          ? s.data
          : Array.isArray(s.values)
            ? s.values
            : [];

      pts.forEach((pt, idx) => {
        let rawX = null;
        let rawY = 0;
        if (typeof pt === 'number' && categories && categories[idx] !== undefined) {
          rawX = categories[idx];
          rawY = pt;
        } else if (Array.isArray(pt)) {
          rawX = pt[0];
          rawY = pt[1];
        } else if (pt && typeof pt === 'object') {
          rawX = pt.x !== undefined ? pt.x : pt.date !== undefined ? pt.date : pt.timestamp;
          rawY = pt.y !== undefined ? pt.y : pt.value !== undefined ? pt.value : 0;
        }
        const datePart = normalizePointDate(rawX);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return;
        const val = Number(rawY) || 0;
        if (!byDate[datePart]) byDate[datePart] = { date: datePart, earn: 0, adv: 0, inapp: 0 };
        byDate[datePart].earn += val;
        if (isAdv) byDate[datePart].adv += val;
        if (isIap) byDate[datePart].inapp += val;
      });
    }
  }

  async function fetchNewConsoleDailyRange(orgId, contextKey, epoch, dateFrom, dateTo, knownGameIds, concurrency=6) {
    let gameIds = Array.from(new Set(knownGameIds || []));

    if (gameIds.length === 0) {
      try {
        const gamesJson = await newConsoleGet(
          'games',
          { organization: orgId, context: contextKey, pageNumber: '0', pageSize: '50', filter: 'published' },
          epoch
        );
        const rows = Array.isArray(gamesJson && gamesJson.rows) ? gamesJson.rows : [];
        gameIds = rows.map((g) => String(g.id)).filter(Boolean);
      } catch (_) {}
    }

    const byDate = {};
    let failed = !gameIds.length;
    const list = gameIds.slice(0, 40);

    for (let i = 0; i < list.length; i += concurrency) {
      const batch = list.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (gid) => {
          try {
            const chartJson = await newConsoleGet(
              'game-metrics/charts',
              {
                organization: orgId,
                context: contextKey,
                game: gid,
                tab: 'adv',
                dateFrom,
                dateTo,
                chartIds: 'purchase_amount'
              },
              epoch
            );
            const charts = Array.isArray(chartJson && chartJson.charts) ? chartJson.charts : [];
            if (charts[0]) addChartPointsToByDate(charts[0], byDate);
            else failed=true;
          } catch (_) {failed=true}
        })
      );
    }

    return { byDate, gameIds, failed };
  }

  let classicUnsupported = false;

  function findPerfContextForOrg(targetOrg) {
    if (!targetOrg || typeof performance === 'undefined' || !performance.getEntriesByType) return null;
    try {
      const entries = performance.getEntriesByType('resource');
      for (let i = entries.length - 1; i >= 0; i--) {
        const name = String(entries[i]?.name || '');
        if (!name.includes('/console/api/')) continue;
        const u = new URL(name, origin);
        if (u.searchParams.get('organization') === String(targetOrg)) {
          const c = u.searchParams.get('context');
          if (c) return c;
        }
      }
    } catch (_) {}
    return null;
  }

  async function tryNewConsoleApi(periods, ctx) {
    const session = await newConsoleGet('session', {}, null);
    if (!session || session.state !== 'authenticated' || !session.epoch) {
      throw new Error('NEW_NOT_AUTH');
    }
    const epoch = session.epoch;
    const reqOrg = ctx.organization ? String(ctx.organization) : null;
    let boot = null;
    let usedReqOrg = false;
    if (reqOrg) {
      try {
        boot = await newConsoleGet('bootstrap', { organization: reqOrg }, epoch);
        if (boot) usedReqOrg = true;
      } catch (_) {}
    }
    if (!boot) {
      boot = await newConsoleGet('bootstrap', {}, epoch);
    }
    const bootOrgId = boot && boot.catalogScope && boot.catalogScope.organization && boot.catalogScope.organization.id;
    const orgId = (usedReqOrg && reqOrg) || (bootOrgId != null ? String(bootOrgId) : reqOrg);
    let contextKey = boot && boot.contextKey;
    if (reqOrg && String(bootOrgId || '') !== reqOrg) {
      const perfCtx = findPerfContextForOrg(reqOrg);
      if (perfCtx) contextKey = perfCtx;
    }
    if (!orgId || !contextKey) throw new Error('NEW_NO_ORG');

    const [thismonth, lastmonth] = await Promise.all([
      fetchNewConsoleMonth(orgId, contextKey, epoch, periods.thisMonthYm, ctx.game),
      fetchNewConsoleMonth(orgId, contextKey, epoch, periods.lastMonthYm, ctx.game)
    ]);

    const allGameIds = ctx.game ? [ctx.game] : Array.from(new Set([...(thismonth.gameIds || []), ...(lastmonth.gameIds || [])]));
    const activeGameIds = ctx.game ? [ctx.game] : Array.from(new Set([...(thismonth.earnedGameIds || []), ...(lastmonth.earnedGameIds || [])]));
    const targetGameIds = activeGameIds.length ? activeGameIds : allGameIds;
    const recentFrom = shiftIsoDate(periods.todayStr, -10);
    const { byDate, gameIds } = await fetchNewConsoleDailyRange(
      orgId,
      contextKey,
      epoch,
      recentFrom,
      periods.todayStr,
      targetGameIds
    );

    if (ctx.game && (!Object.keys(byDate).length && thismonth.earn > 0)) throw new Error('NO_DAILY_BREAKDOWN');
    if (ctx.game && !thismonth.gameIds.length && !lastmonth.gameIds.length) {
      throw new Error('NO_GAME_ROWS');
    }
    ctx.api = { orgId, contextKey, epoch, gameIds, allGameIds: allGameIds.length ? allGameIds : gameIds };
    ctx.mode = 'new';

    const through = reportEnd(byDate, periods.yesterdayStr);
    // This endpoint supplies whole months only. Remove the excluded dates once.
    for (const [date, row] of Object.entries(byDate)) {
      if (date <= through || date > periods.todayStr) continue;
      const month = date.startsWith(periods.thisMonthYm) ? thismonth : lastmonth;
      for (const field of ['earn', 'adv', 'inapp']) {
        month[field] = Math.max(0, month[field] - row[field]);
      }
    }
    return filteredReport(byDate, thismonth, lastmonth, through, periods);
  }

  // Only trim the trailing days. Older dips remain part of the history.
  function reportEnd(byDate, yesterday) {
    let date = yesterday;
    for (let age = 0; age < 3; age++) {
      const samples = [];
      for (let i = 1; i <= 7; i++) {
        const value = byDate[shiftIsoDate(date, -i)]?.earn;
        if (value > 0) samples.push(value);
      }
      if (samples.length < 3) break;
      samples.sort((a, b) => a - b);
      const mid = Math.floor(samples.length / 2);
      const median = samples.length % 2 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2;
      if ((byDate[date]?.earn ?? 0) >= median * 0.10) break;
      date = shiftIsoDate(date, -1);
    }
    return date;
  }

  function filteredReport(byDate, thismonth, lastmonth, through, periods) {
    for (const date of Object.keys(byDate)) {
      if (date > through) delete byDate[date];
    }
    const latest = Object.keys(byDate).sort().reverse().find(date => byDate[date].earn > 0);
    const latestDate = latest || through;
    if (!byDate[latestDate]) {
      const mObj = latestDate.startsWith(periods.thisMonthYm)
        ? thismonth
        : latestDate.startsWith(periods.lastMonthYm)
          ? lastmonth
          : null;
      if (mObj && mObj.earn === 0) {
        byDate[latestDate] = { date: latestDate, earn: 0, adv: 0, inapp: 0 };
      }
    }
    const estimates = monthEstimates(thismonth.earn, through, periods.thisMonthYm);
    return {
      currency: thismonth.currency || lastmonth.currency || 'RUB',
      latestAvailableDate: latestDate,
      data: { byDate, thismonth, lastmonth, estimates, through, month: periods.thisMonthYm }
    };
  }

  function monthEstimates(total, through, currentMonth) {
    if (!through.startsWith(currentMonth) || !Number.isFinite(total)) return null;
    const [year, month, elapsed] = through.split('-').map(Number);
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const average = total / elapsed;
    return { average, forecast: average * days, days, through };
  }

  async function readReport(ctx) {
    const periods = getPeriods();
    if (classicUnsupported) return tryNewConsoleApi(periods, ctx);
    try { return await tryClassicApi(periods, ctx); }
    catch (err) {
      if (String(err?.message || '').includes('CLASSIC_HTTP_404')) classicUnsupported = true;
      return tryNewConsoleApi(periods, ctx);
    }
  }
  return { origin, getPeriods, fmtShortRuDate, shiftIsoDate, fetchClassicRange, fetchNewConsoleDailyRange, readReport };
}

const ext = typeof browser !== 'undefined' ? browser : chrome;
const RU_MONTHS_FULL = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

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

function fmtFullRuDate(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return isoDate || '';
  return `${Number(m[3])} ${RU_MONTHS_FULL[Number(m[2]) - 1] || m[2]}`;
}

async function activeReport() {
  try {
    const [tab] = await ext.tabs.query({active: true, currentWindow: true});
    if (!tab || tab.id == null) return null;
    return await ext.tabs.sendMessage(tab.id, {type: 'yg-active-report'});
  } catch (_) {
    return null;
  }
}

const style=document.createElement('style');
style.textContent=ygChartStyles;
document.head.append(style);
const statusEl=document.getElementById('status');
for(const btn of document.querySelectorAll('.chart-toggle')) btn.insertAdjacentHTML('beforeend',ygChevron);

const DEFAULT_SETTINGS = {
  showThisMonth: true,
  showLastMonth: false,
  showAverage: false,
  showForecast: false
};

function applyRowVisibility(settings) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const tmRow = document.querySelector('[data-period="thismonth"]');
  const lmRow = document.querySelector('[data-period="lastmonth"]');
  if (tmRow) tmRow.style.display = s.showThisMonth ? 'flex' : 'none';
  if (lmRow) lmRow.style.display = s.showLastMonth ? 'flex' : 'none';
  const avgRow = document.getElementById('row-average');
  const fcRow = document.getElementById('row-forecast');
  if (avgRow) avgRow.style.display = s.showAverage ? 'flex' : 'none';
  if (fcRow) fcRow.style.display = s.showForecast ? 'flex' : 'none';
}

function paint(report,settings) {
  document.body.classList.remove('pending');
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  applyRowVisibility(s);
  const data=report.data;
  const date=report.latestAvailableDate;
  const latest=data.byDate?.[date];
  const money=v=>fmtMoney(v,report.currency);
  document.getElementById('row-latest').style.display=latest?'flex':'none';
  if(latest){
    document.getElementById('lbl-latest').textContent=fmtFullRuDate(date);
    document.getElementById('v-latest').textContent=money(latest.earn);
  }
  for (const id of ['thismonth','lastmonth']) {
    document.getElementById('v-'+id).textContent=data[id]?money(data[id].earn):'—';
  }
  for (const [key, enabled] of [['average',s.showAverage],['forecast',s.showForecast]]) {
    document.getElementById('row-'+key).style.display=enabled?'flex':'none';
    document.getElementById('v-'+key).textContent=data.estimates?
      (key==='forecast'?'≈ ':'')+money(data.estimates[key]):'—';
  }
}

const normOrigin = (o) =>
  ['https://games.yandex.com', 'https://yandex.com'].includes(o)
    ? 'https://games.yandex.com'
    : 'https://games.yandex.ru';

ext.storage.local.get(['ygWidgetSettingsV14','ygRevenueCacheV146','ygConsoleDarkTheme','ygLastConsole'],async res=>{
  const settings={ ...DEFAULT_SETTINGS, ...(res.ygWidgetSettingsV14||{}) };
  applyRowVisibility(settings);
  document.body.classList.toggle('dark', Boolean(res.ygConsoleDarkTheme) || matchMedia('(prefers-color-scheme: dark)').matches);
  const active=await activeReport();
  const last=active || res.ygLastConsole || res.ygRevenueCacheV146 || {};
  const origin=normOrigin(last.origin);
  document.querySelector('.btn').href=origin+'/console';
  const accountKey=active?.accountKey ?? last.accountKey ?? null;
  const ctx={
    game:active?.game || null,
    relation:last.relation || null,
    organization:active?.organization ?? last.organization ?? null,
    accountKey
  };
  const client=ygRevenueClient(origin);
  let chartUI=null;
  const enableCharts=(reportData,currency)=>{
    chartUI?.destroy();
    for(const btn of document.querySelectorAll('.chart-toggle')) btn.disabled=false;
    chartUI=ygCharts(document.querySelector('.grid'),{client,ctx,data:reportData,settings,
      fmt:v=>fmtMoney(v,currency),ready:()=>true,inline:true});
  };

  if(active && !active.loading && active.data?.thismonth && active.mode && Date.now()-(active.loadedAt||0)<90000){
    ctx.mode=active.mode;
    ctx.api=active.api || null;
    paint(active,settings);
    enableCharts(active.data,active.currency);
    return;
  }

  const cache=active?.data?.thismonth ? active : res.ygRevenueCacheV146;
  const cached=Boolean(cache?.data?.thismonth && (cache.relation||null)===ctx.relation &&
    (cache.organization||null)===ctx.organization &&
    (!accountKey || !cache.accountKey || cache.accountKey===accountKey) &&
    (!cache.origin || normOrigin(cache.origin)===origin));
  if(cached) paint(cache,settings);

  try {
    const report=await client.readReport(ctx);
    paint(report,settings);
    enableCharts(report.data,report.currency);
    if(!ctx.game) await ext.storage.local.set({ygRevenueCacheV146:{...report,origin:last.origin||origin,relation:ctx.relation,organization:ctx.organization,accountKey}});
  } catch {
    document.body.classList.remove('pending');
    statusEl.hidden=false;
    statusEl.textContent=cached?'Не удалось обновить. Показаны сохранённые данные.':
      'Не удалось получить доход. Проверьте вход в консоль Яндекса.';
  }
});

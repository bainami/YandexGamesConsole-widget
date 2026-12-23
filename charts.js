const ygChevron = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.6"/></svg>';
const ygChartStyles = `
.bar .metric[data-period]{align-items:center}
.chart-toggle{background:none;border:0;padding:4px 2px;margin:-4px -2px;display:inline-flex;align-items:center;gap:5px;cursor:pointer;font-family:inherit;white-space:nowrap}
.chart-toggle svg{flex:none;transition:transform .16s}
.chart-toggle[aria-expanded=true] svg{transform:rotate(180deg)}
.chart-toggle:enabled:hover,.chart-toggle[aria-expanded=true]{color:#0675cf!important}
.dark .chart-toggle:enabled:hover,.dark .chart-toggle[aria-expanded=true]{color:#64b5ff!important}
.yg-chart{--chart-accent:#0787ed;--muted:#6a7889;--rule:#e7edf4;background:white;color:#121923;padding:16px;border:1px solid #e3e8ef;border-radius:14px;font-size:13px;line-height:1.4;box-shadow:0 8px 30px #1b38551a,0 2px 6px #1b385509;position:absolute;z-index:12;width:min(356px,96vw);max-height:65vh;overflow:auto}
.dark .yg-chart{background:#242529;color:#fafafa;--chart-accent:#64b5ff;--muted:#b1baca;--rule:#41444a;border-color:#424349}
.grid .yg-chart{position:relative;width:100%;padding:12px;box-shadow:none}
.yg-chart .caption,.yg-chart .reading,.yg-chart .axis{display:flex;align-items:center;justify-content:space-between;gap:4px}
.yg-chart .caption{font-weight:600;font-size:15px;min-height:24px}
.yg-chart .reading{margin:2px 0 3px;color:var(--muted)}
.yg-chart .reading b{position:absolute;right:16px;top:16px;font-size:17px;letter-spacing:-.3px;color:var(--chart-accent);font-variant-numeric:tabular-nums}
.grid .yg-chart .reading b{right:12px;top:12px;font-size:16px}
.yg-chart.compact .reading b{position:static;font-size:15px}
.yg-chart .axis,.yg-chart small{color:var(--muted);font-size:11px;font-weight:400}
.yg-chart .plot{display:block;width:100%;height:110px;cursor:default;touch-action:pan-y;color:var(--chart-accent)}
.yg-chart .plot:focus-visible,.chart-toggle:focus-visible{outline:2px solid var(--chart-accent, #0787ed);outline-offset:2px;border-radius:4px}
.yg-chart .waiting{background:linear-gradient(115deg,#8b9dae19,#8b9dae33,#8b9dae19);height:110px;margin-top:14px;border-radius:8px;display:grid;place-content:center;color:var(--muted)}
.yg-chart .axis{margin:3px 4px 0}
.yg-chart .note{display:block;margin-top:8px}
@media(prefers-reduced-motion:reduce){.chart-toggle svg{transition:none}}
`;

// One shared job per calendar month. Rendering or closing the chart doesn't restart it.
const ygMonthJobs = new Map();
let ygPrunedDay = '';
function ygPruneOldCharts(storage, today) {
  if (ygPrunedDay === today) return;
  ygPrunedDay = today;
  try {
    storage.get(null, (all) => {
      if (!all) return;
      const stale = Object.keys(all).filter((k) => k.startsWith('ygDailyChart:') && all[k]?.day !== today);
      if (stale.length) storage.remove(stale);
    });
  } catch (_) {}
}
function ygMonthRange(client,data,current) {
  const month=data.month || client.getPeriods().thisMonthYm;
  const previousEnd=client.shiftIsoDate(month+'-01',-1);
  const first=current?month+'-01':previousEnd.slice(0,7)+'-01';
  const through=data.through || data.estimates?.through || client.getPeriods().yesterdayStr;
  const end=current?through:[through,previousEnd].sort()[0];
  const dates=[];
  for(let d=first;d<=end && dates.length<31;d=client.shiftIsoDate(d,1))dates.push(d);
  return {first,end,dates};
}

async function ygPrepareMonth(client,ctx,data,current) {
  if(!ctx?.mode)return;
  const {first,end,dates}=ygMonthRange(client,data,current);
  if(!dates.length || dates.every(d=>data.byDate[d]))return;
  const storage=(typeof browser!=='undefined'?browser:chrome).storage.local;
  const today=client.getPeriods().todayStr;
  ygPruneOldCharts(storage,today);
  const key='ygDailyChart:'+JSON.stringify([client.origin,ctx.mode,ctx.relation||null,
    ctx.api?.orgId||null,ctx.accountKey||null,ctx.game||null,current]);
  const id=JSON.stringify([key,today,first,end]);
  async function load(){
    let saved;
    try {
      saved=await new Promise(resolve=>storage.get([key],r=>resolve(r?.[key])));
    } catch {}
    const rows=saved?.day===today && saved.first===first ? saved.rows : {};
    if(saved?.day===today && saved.first===first && saved.complete && saved.end===end)return rows;
    const missing=dates.filter(d=>!data.byDate[d]&&!rows[d]);
    let complete=true;
    if(missing.length && ctx.mode==='new' && ctx.api){
      const a=ctx.api;
      const result=await client.fetchNewConsoleDailyRange(a.orgId,a.contextKey,a.epoch,missing[0],missing.at(-1),a.gameIds,2);
      complete=!result.failed;
      if(complete)for(const d of missing)rows[d]=result.byDate[d]||{date:d,earn:0,adv:0,inapp:0};
    }else if(ctx.mode==='classic'){
      async function worker(){
        while(complete && missing.length){
          const d=missing.shift();
          try {
            const row=await client.fetchClassicRange(d,d,ctx);
            rows[d]={...row,date:d};
          }catch{complete=false}
        }
      }
      await Promise.all([worker(),worker()]);
    }
    for(const d of dates)if(data.byDate[d])rows[d]=data.byDate[d];
    try {
      await new Promise(resolve=>storage.set({[key]:{day:today,first,end,rows,complete}},resolve));
    }catch{}
    if(!complete)throw Object.assign(new Error('Partial chart'),{rows});
    return rows;
  }
  if(!ygMonthJobs.has(id)){
    const job=navigator.locks ? navigator.locks.request(key,load) : load();
    ygMonthJobs.set(id,job);
    job.catch(()=>ygMonthJobs.delete(id));
  }
  let rows;
  try{rows=await ygMonthJobs.get(id)}catch(error){rows=error.rows || {}}
  for(const d of dates)if(!data.byDate[d] && rows[d])data.byDate[d]=rows[d];
}

function ygCharts(container,{client,ctx,data,settings,fmt,ready,inline=false}) {
  const events = new AbortController();
  const on = (el,event,fn) => el.addEventListener(event,fn,{signal:events.signal});
  let card, owner, openTimer, closeTimer;
  if(ctx?.mode && ready()){
    let idleId;
    const warm=async()=>{
      for(const current of [true,false]){
        if(events.signal.aborted)return;
        const enabled=current ? settings?.showThisMonth!==false : Boolean(settings?.showLastMonth);
        if(!enabled)continue;
        const period=current?'thismonth':'lastmonth';
        const el=container.querySelector('[data-period="'+period+'"]');
        if(el && !el.hidden && el.style.display!=='none')await ygPrepareMonth(client,ctx,data,current);
      }
    };
    const timer=setTimeout(()=>{
      if(events.signal.aborted)return;
      if(window.requestIdleCallback)idleId=window.requestIdleCallback(warm,{timeout:1000});
      else warm();
    },120);
    events.signal.addEventListener('abort',()=>{
      clearTimeout(timer);
      if(idleId && window.cancelIdleCallback)window.cancelIdleCallback(idleId);
    },{once:true});
  }
  const cancel = () => {clearTimeout(openTimer);clearTimeout(closeTimer)};
  function close() {
    cancel();
    owner?.querySelector('button').setAttribute('aria-expanded','false');
    card?.remove();
    card=owner=null;
  }
  function leave() {
    cancel();
    closeTimer=setTimeout(close,220);
  }
  function position() {
    if (!card || inline) return;
    if (owner.hidden) return close();
    const box=container.getBoundingClientRect(), r=owner.getBoundingClientRect();
    card.style.left=Math.max(6,Math.min(r.left-box.left,box.width-card.offsetWidth-6))+'px';
    card.style.top=(r.bottom-box.top+10)+'px';
    card.style.maxHeight=Math.max(100,innerHeight-r.bottom-20)+'px';
  }
  async function show(el) {
    cancel();
    if (!ready() || el===owner) return;
    close();
    owner=el;
    const current=el.dataset.period==='thismonth';
    const {first,end,dates}=ygMonthRange(client,data,current);
    const title=new Date(first+'T12:00:00').toLocaleDateString('ru-RU',{month:'long',year:'numeric'}).replace(/ г\.$/,'');
    const box=card=document.createElement('div');
    box.className='yg-chart';
    box.setAttribute('role','region');
    box.setAttribute('aria-label','График за '+title);
    box.innerHTML='<div class="caption"><span></span></div><div class="waiting" role="status">Загружаем график…</div>';
    box.querySelector('.caption span').textContent=title[0].toUpperCase()+title.slice(1);
    el.querySelector('button').setAttribute('aria-expanded','true');
    if (inline) el.after(box); else container.append(box);
    position();
    box.onmouseenter=cancel;
    box.onmouseleave=leave;
    const waiting=box.querySelector('.waiting');
    if(end<first) {
      waiting.textContent='Нет завершённых дней';
      return;
    }
    await ygPrepareMonth(client,ctx,data,current);
    if(card!==box || !box.isConnected)return;
    const values=dates.map(d=>data.byDate[d]?.earn);
    const valid=values.filter(Number.isFinite);
    if(!valid.length){waiting.textContent='Данные за месяц пока недоступны';return}
    waiting.remove();
    const min=Math.min(0,...valid),max=Math.max(1,...valid);
    const x=i=>dates.length===1?160:6+i*308/(dates.length-1);
    const y=v=>100-(v-min)*90/(max-min);
    let paths='';
    for(let i=0;i<values.length;i++){
      if(!Number.isFinite(values[i]))continue;
      const start=i;
      let line='M'+x(i)+' '+y(values[i]);
      while(Number.isFinite(values[i+1])){i++;line+=' L'+x(i)+' '+y(values[i])}
      paths+=start===i?'<circle cx="'+x(i)+'" cy="'+y(values[i])+'" r="3" fill="currentColor"/>':
        `<path d="${line} V100 H${x(start)} Z" fill="url(#yg-fill)"/><path d="${line}" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`;
    }
    box.insertAdjacentHTML('beforeend',`<div class="reading"><span></span><b></b></div>
      <svg class="plot" viewBox="0 0 320 110" preserveAspectRatio="none" tabindex="0" role="slider" aria-label="День месяца" aria-valuemin="1" aria-valuemax="${dates.length}">
      <defs><linearGradient id="yg-fill" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".23"/><stop offset="1" stop-color="currentColor" stop-opacity=".015"/></linearGradient></defs>
      <path d="M6 10H314 M6 40H314 M6 70H314 M6 100H314" stroke="var(--rule)" stroke-dasharray="3 3"/>
      ${paths}<line class="guide" y1="7" y2="101" stroke="currentColor" stroke-opacity=".45" stroke-dasharray="3 3"/>
      <circle class="dot" r="4.6" fill="currentColor" stroke="white" stroke-width="2"/></svg>
      <div class="axis"></div>`);
    const axis=box.querySelector('.axis');
    const count=Math.min(5,dates.length);
    for(let i=0;i<count;i++){
      const tick=document.createElement('span');
      tick.textContent=1+Math.round(i*(dates.length-1)/Math.max(1,count-1));
      axis.append(tick);
    }
    if(valid.length<dates.length) box.insertAdjacentHTML('beforeend','<small class="note">За часть дней нет данных</small>');
    const plot=box.querySelector('.plot'),dot=plot.querySelector('.dot'),guide=plot.querySelector('.guide');
    let index;
    function select(i){
      index=Math.max(0,Math.min(dates.length-1,i));
      const date=client.fmtShortRuDate(dates[index]),v=values[index],value=Number.isFinite(v)?fmt(v):'Нет данных';
      box.querySelector('.reading span').textContent=date;
      box.querySelector('.reading b').textContent=value;
      plot.setAttribute('aria-valuenow',index+1);
      plot.setAttribute('aria-valuetext',date+' · '+value);
      guide.setAttribute('x1',x(index));guide.setAttribute('x2',x(index));
      dot.style.display=Number.isFinite(v)?'':'none';
      dot.setAttribute('cx',x(index));dot.setAttribute('cy',y(v??0));
    }
    plot.onpointermove=plot.onpointerdown=e=>{
      const r=plot.getBoundingClientRect();
      select(Math.round(((e.clientX-r.left)*320/r.width-6)*(dates.length-1)/308));
    };
    plot.onkeydown=e=>{
      if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){
        e.preventDefault();
        select(e.key==='Home'?0:e.key==='End'?dates.length-1:index+(e.key==='ArrowLeft'?-1:1));
      }
    };
    select(values.findLastIndex(Number.isFinite));
    const amount=box.querySelector('.reading b');
    const heading=box.querySelector('.caption span');
    box.classList.toggle('compact', heading.offsetWidth+amount.offsetWidth+48>box.clientWidth);
  }
  for(const el of container.querySelectorAll('[data-period]')){
    const button=el.querySelector('button');
    on(button,'mouseenter',()=>{cancel();openTimer=setTimeout(()=>show(el),90)});
    on(button,'mouseleave',leave);
    on(button,'click',()=>{
      cancel();
      if(owner===el){close();return}
      show(el);
    });
  }
  on(document,'pointerdown',e=>{if(!e.composedPath().includes(card)&&!e.composedPath().some(n=>n.dataset?.period))close()});
  on(document,'keydown',e=>{if(e.key==='Escape' && card){owner.querySelector('button').focus({preventScroll:true});close()}});
  on(window,'resize',position);
  return { close, position, destroy(){close();events.abort()} };
}

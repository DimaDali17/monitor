import { VM, CM, GB, DV, FP, FG, FA } from "../state.js";
import { esc, iso, q, wbPrice } from "../utils.js";
import { artGroup } from "../api/sheets.js";
import { expectedProfitByArticle, profitabilityOrders } from "./profitability.js";

/* Структура спроса = навигатор по заказам за период (вчера/день/неделя/месяц).
   Уровень выбирается переключателем Предмет/Группа/Артикул (GB); фильтры FP/FG/FA — область (scope).
   Ключи группировки согласованы с applyFilters:
   предмет = o.subject (WB) / первое слово name (Ozon), группа = artGroup.kratko,
   артикул = supplierArticle (WB) / offer_id (Ozon). */
export function structureHTML(n) {
  const vm = VM[n];
  if (!vm) return "";
  const mode = CM[n] || "day";
  const valueMode = DV[n] || "qty";
  const type = vm.isOz ? "oz" : "wb";
  const modeName = mode === "day" ? "сегодня" : mode === "yesterday" ? "вчера" : mode === "week" ? "неделя" : mode === "twoMonths" ? "2 месяца" : "месяц";

  /* Заказы за диапазон — тот же принцип, что и в графике */
  let orders;
  if (type === "wb") orders = profitabilityOrders(vm,n);
  else if (mode === "week") orders = vm.orders7 || [];
  else if (mode === "month" || mode === "twoMonths") {
    const span = mode === "twoMonths" ? 60 : 30;
    const w = iso(Date.now() - (span - 1) * 864e5);
    const dOf = (o) => ((type === "wb" ? o.date : o.in_process_at || o.created_at) || "").slice(0, 10);
    orders = (vm.allOrders || []).filter((o) => dOf(o) >= w);
  } else if (mode === "yesterday") orders = vm.yestO || [];
  else orders = vm.todayO || [];

  /* Для режима «Цена» берём ровно те даты, которые попадают на график. */
  if (valueMode === "price" && mode !== "day" && mode !== "yesterday") {
    const span = mode === "twoMonths" ? 60 : mode === "week" ? 7 : mode === "month" ? 30 : 30;
    const start = iso(Date.now() - (span - 1) * 864e5);
    const dateOf = o => ((type === "wb" ? o.date : o.in_process_at || o.created_at) || "").slice(0, 10);
    orders = (vm.allOrders || []).filter(o => dateOf(o) >= start);
  }

  const baseOz = (oid) => { const s = oid || ""; const i = s.lastIndexOf("_"); return i > 0 ? s.slice(0, i) : s; };

  /* Уровень среза выбирается переключателем Предмет/Группа/Артикул (GB), а не выводится
     из фильтров. Фильтры FP/FG/FA — это ОБЛАСТЬ (scope): клик по строке добавляет фильтр
     и опускает уровень на шаг (drill), а весь дашборд следует за фильтрами. */
  const lvl = GB[n] || "sub";
  const lvlName = lvl === "sub" ? "предметам" : lvl === "grp" ? "группам" : "артикулам";
  /* Ozon-артикул фильтром не изолируем (FA ждёт полный offer_id) — на этом уровне только показываем */
  const canDrill = !(lvl === "art" && type === "oz");

  /* Ключ группировки на текущем уровне (совместим с applyFilters) */
  const keyOf = (art, subj, pname) =>
    lvl === "sub" ? (type === "wb" ? (subj || "—") : ((pname || "").split(" ")[0] || "—"))
      : lvl === "grp" ? ((artGroup(art) && artGroup(art).kratko) || "— без группы —")
        : (art || "—");

  const groups = {};
  const profitByArticle=valueMode==="profit"&&type==="wb"?expectedProfitByArticle(n,orders):null;
  const bump = (k, qty, revenue, order, unitPrice) => {
    const item=groups[k]||(groups[k]={qty:0,revenue:0,orders:[],priceSum:0,priceQty:0});
    item.qty+=qty;item.revenue+=revenue;if(order)item.orders.push(order);
    if(unitPrice>0&&qty>0){item.priceSum+=unitPrice*qty;item.priceQty+=qty;}
  };
  for (const o of orders) {
    if (type === "wb") {
      const qty=o.quantity||1;
      const price=wbPrice(o);
      bump(keyOf(o.supplierArticle||"",o.subject||o.category,null),qty,price*qty,o,price);
    } else for (const p of o.products || []) {
      const qty=p.quantity||1;
      const price=Number(p.price||p.offer_price)||0;
      bump(keyOf(baseOz(p.offer_id),null,p.name),qty,price*qty,null,price);
    }
  }

  const priceRubles=shownPrice=>shownPrice.priceQty?shownPrice.priceSum/shownPrice.priceQty:0;
  const rows=Object.entries(groups).map(([name,item])=>{
    const value=valueMode==="profit"?item.orders.reduce((sum,o)=>sum+(profitByArticle.get(o.supplierArticle)?.perUnit||0)*(o.quantity||1),0):valueMode==="rev"?item.revenue:valueMode==="price"?priceRubles(item):item.qty;
    return [name,{...item,value}];
  }).sort((a,b)=>b[1].value-a[1].value);
  const shown = rows;                                  /* показываем всё — без «Прочее» */
  const max = shown.length ? Math.max(1,...shown.map(([,x])=>Math.abs(x.value))) : 1;
  const totalQty=shown.reduce((s,[,x])=>s+x.qty,0);
  const totalPriceQty=shown.reduce((s,[,x])=>s+x.priceQty,0);
  const totalPriceSum=shown.reduce((s,[,x])=>s+x.priceSum,0);
  const totalValue=valueMode==="qty"?totalQty:valueMode==="price"?(totalPriceQty?totalPriceSum/totalPriceQty:0):shown.reduce((s,[,x])=>s+x.value,0);
  const shareBase=valueMode==="profit"?shown.reduce((s,[,x])=>s+Math.abs(x.value),0):totalValue;
  const valueText=v=>valueMode==="qty"?Math.round(v).toLocaleString("ru-RU"):Math.round(v).toLocaleString("ru-RU")+(valueMode==="price"?" ₽/шт":" ₽");

  /* Ряд: имя | дорожка с полосой | число | % — клик добавляет общий фильтр */
  const row = (name, item) => {
    const v=item.value;
    const w = Math.max(2, Math.round((Math.abs(v) / max) * 100));
    const pct = shareBase ? Math.round(((valueMode==="profit"?Math.abs(v):v) / shareBase) * 100) : 0;
    const clickable = canDrill && name !== "— без группы —";
    const act = clickable ? `onclick="App.structDrill(${n},'${q(name)}')"` : "";
    const color=valueMode==="profit"?(v<0?"var(--red)":"var(--green)"):"#8A8275";
    return `<div ${act} title="${esc(name)}${clickable ? " — раскрыть" : ""}" style="display:grid;grid-template-columns:40% 1fr minmax(52px,auto) 30px;align-items:center;gap:10px;min-height:21px;font-size:11px;${clickable ? "cursor:pointer" : ""}">
      <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--ink2)">${esc(name)}</div>
      <div style="background:var(--bg3);border-radius:4px;height:12px">
        <div style="width:${w}%;height:100%;background:${color};border-radius:4px"></div>
      </div>
      <div style="text-align:right;font-weight:600;color:${valueMode==="profit"?color:"var(--ink)"};font-variant-numeric:tabular-nums">${valueText(v)}</div>
      <div style="text-align:right;color:var(--ink3);font-size:10px;font-variant-numeric:tabular-nums">${valueMode==="price"?"":pct+"%"}</div>
    </div>`;
  };

  const bars = shown.map(([name, item]) => row(name, item)).join("");

  /* Переключатель периода — над структурой, т.к. он влияет на неё (и на график) */
  const onp = (k) => (mode === k ? "on" : "");
  const periodTog = `<span class="ctog">
      <button class="${onp("day")}" onclick="App.setChartMode(${n},'day')">День</button>
      <button class="${onp("yesterday")}" onclick="App.setChartMode(${n},'yesterday')">Вчера</button>
      <button class="${onp("week")}" onclick="App.setChartMode(${n},'week')">Неделя</button>
      <button class="${onp("month")}" onclick="App.setChartMode(${n},'month')">Месяц</button>
      <button class="${onp("twoMonths")}" onclick="App.setChartMode(${n},'twoMonths')">2 мес.</button>
    </span>`;

  const valueButton=(value,label)=>`<button class="${valueMode===value?"on":""}" onclick="App.setDemandValue(${n},'${value}')">${label}</button>`;
  const valueTog=`<span class="ctog">${valueButton("qty","Шт.")}${valueButton("rev","Выручка ₽")}${type==="wb"?`<button class="${valueMode==="profit"?"on":""}" title="Ожидаемая прибыль по расчётной модели FBW" onclick="App.setDemandValue(${n},'profit')">Ожид. прибыль ₽</button>`:""}<button class="${valueMode==="price"?"on":""}" title="Средневзвешенная цена на сайте за выбранный период, взвешенная по количеству заказанных штук" onclick="App.setDemandValue(${n},'price')">Цена</button></span>`;

  /* Срез Предмет/Группа/Артикул — прямой выбор уровня (влияет и на график) */
  const onl = (k) => (lvl === k ? "on" : "");
  const levelTog = `<span class="ctog">
      <button class="${onl("sub")}" onclick="App.setGroupBy(${n},'sub')">Предмет</button>
      <button class="${onl("grp")}" onclick="App.setGroupBy(${n},'grp')">Группа</button>
      <button class="${onl("art")}" onclick="App.setGroupBy(${n},'art')">Артикул</button>
    </span>`;

  /* Крошки навигации по общим фильтрам (клик — подняться на уровень) */
  const anyFilter = FP[n].length || FG[n].length || FA[n].length;
  const crumbLink = (label, upto) => `<span onclick="App.structUp(${n},'${upto}')" style="cursor:pointer;color:var(--blue)">${esc(label)}</span>`;
  const parts = [anyFilter ? crumbLink("Все", "root") : `<span style="font-weight:600">Все</span>`];
  if (FP[n].length) parts.push(FG[n].length || FA[n].length ? crumbLink(FP[n].join(", "), "sub") : `<span style="font-weight:600">${esc(FP[n].join(", "))}</span>`);
  if (FG[n].length) parts.push(FA[n].length ? crumbLink(FG[n].join(", "), "grp") : `<span style="font-weight:600">${esc(FG[n].join(", "))}</span>`);
  if (FA[n].length) parts.push(`<span style="font-weight:600">${esc(FA[n].join(", "))}</span>`);
  const crumbs = parts.join(' <span style="color:var(--ink3)">▸</span> ');

  return `<div class="filter-bar" style="margin-bottom:0">
    <div class="sh" style="margin-bottom:6px;flex-wrap:wrap;gap:6px">
      <span class="st">Структура спроса
        <span style="color:var(--ink3);font-weight:400;font-size:11px">· по ${lvlName} · ${valueMode==="qty"?`${totalQty} шт`:valueMode==="price"?`${totalQty} шт · ср. цена ${valueText(totalValue)}`:valueText(totalValue)}</span></span>
      ${periodTog}
    </div>
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">
      ${levelTog}${valueTog}
      <span style="font-size:10px;min-width:0">${crumbs}${canDrill && shown.length ? `<span style="color:var(--ink3);margin-left:6px">клик — глубже</span>` : ""}</span>
    </div>
    <div style="padding-right:2px">
      ${bars || '<div class="em">Нет заказов за период</div>'}
    </div>
  </div>`;
}



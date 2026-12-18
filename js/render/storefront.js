import {esc} from '../utils.js';
const source='https://raw.githubusercontent.com/DimaDali17/monitor/store-prices/prices.json';
let pending, until=0, only=false;
function historyData(){
  if(Date.now()>until){
    until=Date.now()+300000;
    pending=fetch(source+"?v="+Math.floor(Date.now()/60000),{cache:'no-store',signal:AbortSignal.timeout(15000)})
      .then(r=>r.ok?r.json():r.status===404?{}:null).catch(()=>null);
  }
  return pending;
}
export function storefrontHTML(){
  return '<section id="ef-store" style="margin:14px 0;background:white;border:1px solid #ded8ce;border-radius:14px;padding:14px"><div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap"><a href="https://www.wildberries.ru/brands/easyform" target="_blank" rel="noopener" style="letter-spacing:1px;font-size:12px">МОНИТОРИНГ ЦЕН · WB КОШЕЛЁК ↗</a><a class="btn" href="easyformprices://check">Проверить цены</a><small>Время сбора загружается…</small><label style="margin-left:auto;cursor:pointer"><input type="checkbox"> Только изменения &gt;2%</label></div><div style="max-height:340px;overflow:auto;margin-top:8px">Загружаю цены…</div></section>';
}
export async function showStore(el,data){
  if(!el)return;
  const button=el.querySelector('a[href^="easyformprices:"]');
  button.onclick=()=>{
    el.querySelector('small').textContent='Запуск на этом компьютере · ожидаю свежие цены…';
    let count=0;
    const timer=setInterval(()=>{
      if(!el.isConnected || ++count>=10) clearInterval(timer);
      if(el.isConnected){until=0;showStore(el,data);}
    },60000);
  };
  const h=await historyData();
  if(!el.isConnected)return;
  const box=el.lastElementChild, toggle=el.querySelector('input');
  const now=Date.now();
  const dates=[0,1,2].map(n=>new Date(now+10800000-n*86400000).toISOString().slice(0,10));
  const snaps=dates.map(k=>h?.[k]);
  const last=snaps.find(Boolean);
  toggle.disabled=false;
  if(!last){const old=Object.values(h||{}).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))[0];
    el.querySelector('small').textContent=old?'Последний сбор '+new Date(old.at).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})+' МСК':'Время успешного сбора пока неизвестно';
    box.textContent=h?'Нет подтверждённых цен за последние три дня. ':'Не удалось загрузить историю цен. ';
    toggle.disabled=true;return;}
  const names={};
  for(const list of [data.stocks,data.allOrders])for(const x of list||[]){
    if(x.supplierArticle)names[x.nmId||x.nmID]=x.supplierArticle;
  }
  const ids=new Set(snaps.flatMap(s=>Object.keys(s?.rows||{})));
  const rows=[...ids].filter(id=>/^\d+$/.test(id)).map(id=>{
    const values=snaps.map(s=>s?.rows[id]||null);
    const [a,b]=values;
    const diff=a&&b?(a-b)*100/b:null;
    return {id,values,diff,flag:Math.abs(diff)>2};
  }).sort((a,b)=>Math.abs(b.diff)-Math.abs(a.diff));
  el.querySelector('small').textContent='Последний сбор '+new Date(last.at).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})+' МСК · '+rows.filter(r=>r.flag).length+' изм. >2% · сопоставлено '+rows.filter(r=>r.diff!=null).length+' из '+rows.length;
  toggle.checked=only;
  function paint(){
    const body=rows.filter(r=>!only||r.flag).map(({id,values,diff,flag})=>{
      const delta=diff==null?'—':(diff>0?'+':'')+diff.toLocaleString('ru',{maximumFractionDigits:2})+'%';
      return '<tr><td style="text-align:left"><a target="_blank" rel="noopener" href="https://www.wildberries.ru/catalog/'+id+'/detail.aspx">'+esc(names[id]||id)+'</a></td>'+
        values.map(v=>'<td>'+(v?v.toLocaleString('ru')+' ₽':'—')+'</td>').join('')+
        '<td><span style="display:inline-block;padding:2px 6px;border-radius:5px;'+(flag?'background:#171411;color:white':'color:#867e72')+'">'+delta+'</span></td></tr>';
    }).join('');
    box.innerHTML='<style>#ef-store td,#ef-store th{text-align:right;padding:5px 10px;white-space:nowrap;border-bottom:1px solid #ebe6df}#ef-store th{position:sticky;top:0;background:#f8f5ef}</style><table style="width:100%;font-variant-numeric:tabular-nums"><thead><tr><th style="text-align:left">Артикул</th><th>Сегодня</th><th>Вчера</th><th>Позавчера</th><th>Δ за день</th></tr></thead><tbody>'+body+'</tbody></table>'+(body?'':rows.some(r=>r.diff!=null)?'Нет изменений более 2%.':'Пока нет данных за два дня для сравнения.');
  }
  toggle.onchange=()=>{only=toggle.checked;paint();};
  paint();
}

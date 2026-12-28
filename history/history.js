import { WORKER, CSV_FACT_1, CSV_FACT_2, CSV_NOMEN, CSV_NOMEN_2 } from '../js/config.js'
import { loadPass,authHeader,login,logout,expired } from '../js/api/auth.js'
const el = id => document.getElementById(id)
const fmt = (n, digits=0) => n.toLocaleString('ru-RU',{minimumFractionDigits:digits, maximumFractionDigits:digits})
const iso = date => date.toISOString().slice(0,10)
const LAT_MAP = { "а": "a", "в": "b", "е": "e", "ё": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y", "х": "x" };
let data=[], ip=0, sort=3, direction=-1

function parse(csv, cabinet){
  const [header,...lines]=csv.trim().split(/\r?\n/)
  if(!header.includes('Сумма заказов минус комиссия WB') || !lines.length) throw Error('Формат отчёта')
  return lines.filter(Boolean).map(line=>{
    const fields=line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(s=>s.replace(/^"|"$/g,'').trim())
    const [day,month,year]=fields[2].split('.').map(Number)
    const date=iso(new Date(Date.UTC(year,month-1,day)))
    const buys=Number(fields[4].replace(/\s/g,''))
    const qty=Number(fields[6].replace(/\s/g,''))
    const cents=Math.round(Number(fields[7].replace(/\s/g,'').replace(',','.'))*100)
    if(fields.length!==8 || !Number.isFinite(qty+cents+buys)) throw Error('Данные отчёта')
    return {date,sku:fields[3]||'Без артикула',ip:cabinet,qty,cents,buys}
  })
}

async function load(){
  el('refresh').disabled=true
  const locked=el('dashboard').hidden
  const message=locked?el('gmsg'):el('status')
  message.textContent='Проверка входа…'
  try{
    const session=await fetch(WORKER+'/history/status',{
      headers:authHeader(),cache:'no-store',signal:AbortSignal.timeout(15000)
    })
    if(session.status===401){expired();return}
    if(!session.ok)throw Error('Сессия недоступна')
    const status=await session.json()
    if(!Array.isArray(status.runs)||!Array.isArray(status.data))throw Error('Формат ответа')
    el('gate').hidden=true
    el('dashboard').hidden=false
    el('status').textContent='Загрузка Google Sheets…'
    const sources=[CSV_FACT_1,CSV_FACT_2,CSV_NOMEN,CSV_NOMEN_2]
    const reports=await Promise.all(sources.map(async (source,index)=>{
      const response=await fetch(source,{...(index<2 ? {headers:authHeader(),redirect:'error'} : {}),cache:'no-store',signal:AbortSignal.timeout(60000)})
      if(!response.ok)throw Error(index<2?'Cloudflare':'Google Sheets')
      const csv=await response.text()
      return index<2?parse(csv,index+1):catalog(csv)
    }))
    data=reports.slice(0,2).flat()
    classify(reports.slice(2))
    el('status').textContent='Cloudflare · '+new Date().toLocaleTimeString('ru-RU')
    init()
  }catch{
    if(el('dashboard').hidden){
      el('gmsg').textContent='Не удалось проверить вход. Повторите попытку.'
      return
    }
    el('status').textContent=data.length?'Обновление недоступно · показаны предыдущие данные':'Ошибка загрузки отчётов или номенклатуры. Повторите обновление.'
  }finally{el('refresh').disabled=false}
}

function range(days){
  const dates=data.filter(r=>!ip||r.ip===ip).map(r=>r.date).sort()
  el('end').value=dates.at(-1)
  el('start').value=days?iso(new Date(Date.parse(el('end').value)-(days-1)*86400000)):dates[0]
}
const normalize = value => value.trim().toLowerCase().replace(/[авеёкмнорстух]/g,c=>LAT_MAP[c])
function catalog(text){
  const split=line=>line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(s=>s.replace(/^"|"$/g,'').trim())
  const [header,...lines]=text.trim().split(/\r?\n/)
  const columns=split(header).map(s=>s.toLowerCase())
  const indices=[['артикул поставщика','артикул продавца','артикул'],['предмет'],['кратко','группа'],['цвет']].map(names=>columns.findIndex(c=>names.includes(c)))
  if(indices.slice(0,3).includes(-1))throw Error('Номенклатура')
  return lines.map(line=>{
    const cells=split(line)
    return indices.map(i=>cells[i]||'')
  })
}
const paints={
  'Чёрный':'#151515','Молочный':'#fff6df','Синий':'#225bc3','Тёмно-синий':'#182e5b',
  'Бежевый':'#dbb98e','Серый':'#999999','Тёмно-серый':'#505050','Светло-чёрный':'#474747',
  'Голубой':'#78bdee','Коричневый':'#714432','Светло-коричневый':'#bc916e','Песочный':'#dbc18c',
  'Розовый':'#ef93ad','Зелёный':'#358e52','Красный':'#cf3535','Фиолетовый':'#8049ac',
  'Бордовый':'#81273c','Рыжий':'#c36628','Не определён':'#aaa396'
}
const aliases={black:'Чёрный',white:'Молочный',beige:'Бежевый',bej:'Бежевый',grey:'Серый',gray:'Серый',blue:'Синий',pink:'Розовый',brown:'Коричневый',purp:'Фиолетовый',red:'Красный',green:'Зелёный',milk:'Молочный',navy:'Тёмно-синий'}
const colorTokens=/darkblue|darkgrey|black|white|beige|bej|grey|gray|blue|pink|brown|purp|red|green|milk|navy/
function color(sku,raw){
  const token=sku.toLowerCase().match(colorTokens)?.[0]
  if(token==='darkblue')return 'Тёмно-синий'
  if(token==='darkgrey')return 'Тёмно-серый'
  if(token)return aliases[token]
  const key=(raw||'').toLowerCase().replace(/ё/g,'е').replace(/[\s-]/g,'')
  if(key.startsWith('бел'))return 'Молочный'
  if(key.startsWith('черн'))return 'Чёрный'
  return Object.keys(paints).find(k=>k.toLowerCase().replace(/ё/g,'е').replace('-','')===key)||'Не определён'
}
function classify(catalogs){
  const products=new Map()
  for(const [sku,subject,group,tint] of catalogs.flat()){
    if(!sku)continue
    const key=normalize(sku)
    const old=products.get(key)
    products.set(key,{subject:old?.subject||subject,group:old?.group||group,tint:old?.tint||tint})
  }
  for(const row of data){
    const info=products.get(normalize(row.sku))
    row.subject=info?.subject||'Без предмета'
    row.group=info?.group||'Без группы'
    row.color=color(row.sku,info?.tint||'')
    row.cabinet='ИП '+row.ip
  }
}
const fields=['subject','group','sku','color','cabinet']
const labels=['Предмет','Группа','Артикул','Цвет','ИП']
const filters=fields.map(()=>new Set())
let level=0
function fits(row,except=-1){
  return (!ip||row.ip===ip)&&filters.every((set,i)=>i===except||!set.size||set.has(row[fields[i]]))
}
function resetFrom(index){
  filters.slice(index).forEach(set=>set.clear())
  level=Math.min(index,2)
  options()
}
function choose(i,name){
  filters[i].add(name)
  level=Math.min(i+1,2)
  options()
}
function button(name,action,style='b'){
  const node=document.createElement('button')
  node.textContent=name
  node.className=style
  node.onclick=action
  return node
}
function options(){
  el('filters').replaceChildren()
  for(let i=0;i<3;i++){
    const row=document.createElement('div')
    row.className='filter-row'
    const title=document.createElement('label')
    title.className='filter-label'
    title.textContent=['📁 Предмет','🏷️ Группа','🔖 Артикул'][i]
    const box=document.createElement('div')
    box.className='fb'
    const input=document.createElement('input')
    input.id='filter'+i
    title.htmlFor=input.id
    input.autocomplete='off'
    input.placeholder=filters[i].size?'+ ещё '+labels[i].toLowerCase()+'…':['все предметы…','все группы…','все артикулы…'][i]
    for(const name of filters[i]){
      const chip=button(name+' ×',()=>{filters[i].delete(name);options()},'chip')
      chip.style.background=['var(--blue)','#8064A2','var(--ink)'][i]
      box.append(chip)
    }
    const menu=document.createElement('div')
    menu.className='ddrop'
    const values=[...new Set(data.filter(r=>fits(r,i)).map(r=>r[fields[i]]))].sort((a,b)=>a.localeCompare(b,'ru'))
    input.onfocus=input.oninput=()=>{
      menu.replaceChildren()
      for(const name of values){
        if(filters[i].has(name)||!name.toLowerCase().includes(input.value.toLowerCase().trim()))continue
        const entry=document.createElement('div')
        entry.textContent=name
        entry.onmousedown=e=>e.preventDefault()
        entry.onclick=()=>choose(i,name)
        menu.append(entry)
      }
      menu.classList.add('show')
    }
    input.onblur=()=>menu.classList.remove('show')
    input.onkeydown=e=>{
      if(e.key==='Enter')menu.firstChild?.click()
      if(e.key==='Escape')input.blur()
    }
    box.append(input,menu)
    row.append(title,box)
    el('filters').append(row)
  }
  if(filters.some(f=>f.size))el('filters').append(button('✕ Очистить фильтры',()=>resetFrom(0)))
  render()
}
function add(map,key,row){
  if(!map.has(key))map.set(key,{qty:0,cents:0,buys:0})
  const item=map.get(key)
  item.buys+=row.buys
  item.qty+=row.qty
  item.cents+=row.cents
}
function structure(ranked,total,paint){
  for(const id of ['cuts','levels']){
    el(id).replaceChildren()
    labels.slice(0,id==='cuts'?5:3).forEach((label,i)=>{
      el(id).append(button(label,()=>{level=i;render()},level===i?'on':''))
    })
  }
  el('total').textContent='· '+fmt(total)+' шт.'
  el('crumbs').replaceChildren(button('Все',()=>resetFrom(0)))
  filters.forEach((set,i)=>{
    if(set.size)el('crumbs').append('›',button([...set].join(', '),()=>resetFrom(i+1)))
  })
  el('ranking').replaceChildren()
  if(!total)el('ranking').textContent='Нет заказов за период'
  for(const [name,item] of ranked){
    const row=button('',()=>choose(level,name),'')
    const label=document.createElement('span')
    label.textContent=row.title=name
    const track=document.createElement('div')
    const bar=document.createElement('i')
    bar.style.width=Math.max(1,100*item.qty/ranked[0][1].qty)+'%'
    bar.style.background=paint.get(name)
    track.append(bar)
    const qty=document.createElement('b')
    qty.textContent=fmt(item.qty)
    const share=document.createElement('small')
    share.textContent=fmt(100*item.qty/total,1)+'%'
    row.append(label,track,qty,share)
    el('ranking').append(row)
  }
}
function plot(series,step,start,end,ranked,paint){
  const keys=el('keys')
  const host=el('timeline')
  host.closest('.trend').style.removeProperty('--chart-width')
  keys.replaceChildren()
  host.replaceChildren()
  if(!ranked.length){
    host.textContent=series.size?'Выкупы есть, заказов за период нет. Процент не рассчитывается.':'Нет заказов за период'
    return
  }
  const top=ranked.slice(0,level===2||level===3?15:5).map(([name])=>name)
  const names=top.slice()
  if(ranked.length>top.length)names.push('Прочее')
  const showPrice=el('showPrice').checked
  const showRate=el('showRate').checked
  const rateColor='#087981'
  const priceColor='#a04681'
  paint.set('Прочее','#bbb6ad')
  const legend=new Map(names.map(name=>[name,paint.get(name)]))
  if(showPrice)legend.set('Средняя цена, ₽',priceColor)
  if(showRate)legend.set('Выкупаемость, %',rateColor)
  for(const [name,shade] of legend){
    const label=document.createElement('span')
    const swatch=document.createElement('i')
    swatch.style.background=shade
    label.append(swatch,name)
    keys.append(label)
  }
  const points=[]
  for(let d=new Date(start);d<=new Date(end);){
    const key=iso(d).slice(0,step)
    const item=series.get(key)
    const parts=names.map(name=>item?.parts.get(name)?.qty||0)
    if(names.length>top.length)parts[top.length]=(item?.qty||0)-parts.slice(0,top.length).reduce((a,b)=>a+b,0)
    points.push({key,parts,buys:item?.buys||0,rate:item?.qty?100*item.buys/item.qty:null,qty:item?.qty||0,price:item?.qty?item.cents/100/item.qty:null})
    if(step===10)d.setUTCDate(d.getUTCDate()+1)
    else if(step===7)d.setUTCMonth(d.getUTCMonth()+1,1)
    else d.setUTCFullYear(d.getUTCFullYear()+1,0,1)
  }
  const maxQty=Math.ceil(Math.max(1,...points.map(p=>p.qty))/4)*4
  const maxPrice=Math.max(1,...points.map(p=>p.price||0))
  const maxRate=Math.ceil(Math.max(100,...points.map(p=>p.rate||0))/20)*20
  const right=showPrice&&showRate?106:showRate||showPrice?58:14
  const margin=56+right
  host.closest('.trend').style.setProperty('--chart-width',Math.max(820,points.length*112+150)+'px')
  const height=Math.round(Math.min(380,Math.max(285,host.clientWidth*.235)))
  const baseline=height-46
  const plotHeight=baseline-38
  const width=Math.max(Math.min(host.clientWidth,Math.max(640,points.length*112+112)),points.length*65+margin)
  const dx=(width-margin)/points.length
  const canvas=document.createElement('canvas')
  const ratio=window.devicePixelRatio||1
  canvas.width=width*ratio
  canvas.height=height*ratio
  canvas.style.width=width+'px'
  canvas.style.height=height+'px'
  const ctx=canvas.getContext('2d')
  ctx.scale(ratio,ratio)
  ctx.font='11px Arial'
  ctx.textAlign='center'
  for(let i=0;i<=4;i++){
    const y=baseline-i*plotHeight/4
    ctx.fillStyle='#eeeae4'
    ctx.fillRect(56,y,width-margin,1)
    ctx.fillStyle='#655e55'
    ctx.fillText(fmt(maxQty*i/4),28,y+3)
    if(showPrice){
      ctx.fillStyle=priceColor
      ctx.fillText(fmt(maxPrice*i/4)+' ₽',width-right+28,y+3)
    }
    if(showRate){
      ctx.fillStyle=rateColor
      ctx.fillText(fmt(maxRate*i/4)+'%',width-26,y+3)
    }
  }
  const x=i=>56+(i+.5)*dx
  const barWidth=Math.min(72,dx*.68)
  points.forEach((p,i)=>{
    let y=baseline
    p.parts.forEach((q,j)=>{
      if(!q)return
      const h=plotHeight*q/maxQty
      y-=h
      ctx.fillStyle=paint.get(names[j])
      ctx.fillRect(x(i)-barWidth/2,y,barWidth,h)
      ctx.strokeStyle='#0002'
      ctx.strokeRect(x(i)-barWidth/2,y,barWidth,h)
    })
    ctx.fillStyle='#403a32'
    ctx.fillText(p.key.split('-').reverse().join('.'),x(i),baseline+21)
    ctx.fillText(fmt(p.qty),x(i),baseline+39)
  })
  function drawLine(field,limit,ink,suffix){
    const y=p=>baseline-plotHeight*p[field]/limit
    ctx.strokeStyle=ink
    ctx.lineWidth=2
    ctx.beginPath()
    points.forEach((p,i)=>{
      if(p[field]==null)return
      if(points[i-1]?.[field]==null)ctx.moveTo(x(i),y(p))
      else ctx.lineTo(x(i),y(p))
    })
    ctx.stroke()
    points.forEach((p,i)=>{
      if(p[field]==null)return
      ctx.fillStyle=ink
      ctx.beginPath()
      ctx.arc(x(i),y(p),3,0,Math.PI*2)
      ctx.fill()
      const text=fmt(p[field],field==='rate'?1:0)+suffix
      const labelWidth=ctx.measureText(text).width+8
      const close=showPrice&&Math.abs(y(p)-(baseline-plotHeight*p.price/maxPrice))<28
      const labelY=field==='rate'&&close?y(p)+16:y(p)-10
      ctx.fillStyle='#fffdf6ed'
      ctx.fillRect(x(i)-labelWidth/2,labelY-11,labelWidth,15)
      ctx.fillStyle=ink
      ctx.fillText(text,x(i),labelY)
    })
  }
  if(showPrice)drawLine('price',maxPrice,priceColor,' ₽')
  if(showRate)drawLine('rate',maxRate,rateColor,'%')
  canvas.onmousemove=e=>{
    const p=points[Math.floor((e.offsetX-56)/dx)]
    if(!p){canvas.title='';return}
    const details=[p.key,'Заказано · '+fmt(p.qty)+' шт.']
    if(showPrice)details.push('Цена · '+(p.price==null?'—':fmt(p.price,2)+' ₽'))
    if(showRate)details.push('Выкупили · '+fmt(p.buys)+' шт.', 'Выкупаемость · '+(p.rate==null?'—':fmt(p.rate,2)+'%'))
    canvas.title=details.concat(names.map((n,j)=>n+' · '+p.parts[j])).join('\n')
  }
  canvas.onclick=e=>{
    const point=points[Math.floor((e.offsetX-56)/dx)]
    if(!point)return
    const first=point.key+({4:'-01-01',7:'-01',10:''})[step]
    const last=new Date(first)
    if(step===4)last.setUTCMonth(11,31)
    if(step===7)last.setUTCMonth(last.getUTCMonth()+1,0)
    el('start').value=first<start?start:first
    el('end').value=iso(last)>end?end:iso(last)
    render()
  }
  host.append(canvas)
  host.scrollLeft=0
}
function render(){
  const start=el('start').value,end=el('end').value
  const hues=new Map()
  const span=(Date.parse(end)-Date.parse(start))/86400000
  const step=[span<32?10:span<730?7:4,10,7,4][el('period').selectedIndex]
  const series=new Map(),groups=new Map(),items=new Map()
  let qty=0,cents=0,buys=0
  for(const r of data){
    if(!start||!end||r.date<start||r.date>end||!fits(r))continue
    buys+=r.buys
    qty+=r.qty
    cents+=r.cents
    if(!r.qty&&!r.cents&&!r.buys)continue
    const key=r[fields[level]]
    const date=r.date.slice(0,step)
    add(series,date,r)
    const bucket=series.get(date)
    if(!bucket.parts)bucket.parts=new Map()
    add(bucket.parts,key,r)
    add(items,r.ip+'|'+r.sku,r)
    items.get(r.ip+'|'+r.sku).color=r.color
    add(groups,key,r)
    if(!hues.has(key))hues.set(key,new Set())
    hues.get(key).add(r.color)
  }
  el('qty').textContent=fmt(qty)
  el('bought').textContent='Выкупили · '+fmt(buys)+' шт. · '+(qty?fmt(100*buys/qty,2)+'%':'—')
  el('amount').textContent=fmt(cents/100,2)
  el('price').textContent=qty?fmt(cents/100/qty,2):'—'
  if(span<0)el('bought').textContent='Проверьте даты'
  const ranked=[...groups].filter(([,r])=>r.qty>0).sort((a,b)=>b[1].qty-a[1].qty)
  const palette=['#628976','#8064a2','#bc8155','#4877ab','#b95f64','#938a7c']
  const paint=new Map(ranked.map(([name],i)=>{
    const set=hues.get(name)
    const shade=set.size===1?paints[set.values().next().value]:null
    return [name,shade||palette[i%palette.length]]
  }))
  structure(ranked,qty,paint)
  plot(series,step,start,end,ranked,paint)
  const lines=[...items].map(([key,item])=>{
    const sku=key.slice(2)
    return [sku,'ИП '+key[0],item.color,item.qty,qty?100*item.qty/qty:0,item.buys,item.qty?100*item.buys/item.qty:null,item.cents/100,item.qty?item.cents/100/item.qty:null]
  })
  lines.sort((a,b)=>direction*(typeof a[sort]==='string'?a[sort].localeCompare(b[sort]):a[sort]-b[sort]))
  el('rows').replaceChildren()
  for(const values of lines){
    const tr=el('rows').insertRow()
    values.forEach((v,i)=>{
      const cell=tr.insertCell()
      if(i===2){
        const dot=document.createElement('i')
        dot.style.background=paints[v]
        cell.append(dot,' ',v)
      }else cell.textContent=i<3?v:v==null?'—':fmt(v,[0,0,0,0,2,0,2,2,2][i])+(i===4||i===6?'%':'')
    })
  }
}
function init(){
  if(!el('start').value||!el('end').value)range()
  el('result').hidden=false
  options()
}
Array.from(el('ips').children).forEach((button,index)=>button.onclick=()=>{
  el('ips').children[ip].classList.remove('on')
  ip=index
  button.classList.add('on')
  resetFrom(0)
})
document.querySelectorAll('th').forEach((th,i)=>th.onclick=()=>{
  direction=i===sort?-direction:i<3?1:-1
  sort=i
  render()
})
for(const id of ['start','end','period' ])el(id).onchange=render
for(const [id,days] of Object.entries({all:0,month:30,year:365}))el(id).onclick=()=>{
  if(data.length){range(days);render()}
}
el('reset').onclick=()=>{
  el('period').selectedIndex=0
  el('ips').children[0].click()
  el('all').click()
}
el('showPrice').onchange=render
el('showRate').onchange=render
el('refresh').onclick=load
el('exit').onclick=logout
el('signin').onsubmit=async event=>{
  event.preventDefault()
  el('gobtn').disabled=true
  el('gmsg').textContent=''
  try{
    const password=el('pw').value
    el('pw').value=''
    await login(password)
    await load()
  }catch{
    el('gmsg').textContent='Вход не выполнен. Проверьте пароль и соединение.'
  }finally{
    el('pw').value=''
    el('gobtn').disabled=false
  }
}
let previousWidth=0
new ResizeObserver(([entry])=>{
  const width=entry.contentRect.width
  if(width && width!==previousWidth && data.length){
    previousWidth=width
    render()
  }
}).observe(el('dashboard').querySelector('main'))
if(loadPass())load()

import { chromium } from 'playwright';
import fs from 'node:fs';
const browser=await chromium.launch({channel:'chrome'});
try {
  const page=await browser.newPage({locale:'ru-RU',timezoneId:'Europe/Moscow',viewport:{width:1500,height:1000}});
  const r=await page.goto('https://www.wildberries.ru/brands/easyform',{waitUntil:'domcontentloaded',timeout:60000});
  console.log('WB',r.status(),await page.title());
  const cards=page.locator('article.product-card,article[data-nm-id]');
  await cards.first().waitFor({timeout:120000}).catch(()=>{});
  console.log('Page',await page.title(),await cards.count(),(await page.locator('body').innerText()).split('\n')[0]);
  if(!await cards.count()) throw Error('WB не показал каталог после ожидания');
  const rows={},seen=new Set();
  let idle=0,unknown=0;
  for(let k=0;k<120 && idle<6;k++){
    await page.waitForTimeout(1400);
    const before=seen.size;
    const batch=await cards.evaluateAll(items=>items.map(el=>({
      id:el.dataset.nmId||el.querySelector('a[href*="/catalog/"]')?.href.match(/catalog\/(\d+)/)?.[1],
      price:el.querySelector('ins.price__lower-price, .price__lower-price, ins')?.innerText,
      text:el.innerText
    })));
    if(!k) console.log('Sample',batch[0]);
    for(const {id,price,text} of batch){
      if(!/^\d+$/.test(id||'')) continue;
      seen.add(id);
      const reviews=text.match(/([\d \u00a0\u202f]+)\s*(?:оцен|отзыв)/i);
      if(!reviews || Number(reviews[1].replace(/\D/g,''))<5) continue;
      const rub=Number(price?.match(/([\d \u00a0\u202f]+)\s*₽/)?.[1]?.replace(/\D/g,''));
      if(!rub || !/с\s+WB\s*Кошельком/i.test(text)){unknown++;continue;}
      rows[id]=rub;
    }
    idle=before===seen.size?idle+1:0;
    const next=page.locator('a.pagination-next,.pagination__next').first();
    if(idle>=3 && await next.isVisible() && await next.getAttribute('href')){
      await next.click({timeout:7000});
    }else await page.mouse.wheel(0,2300);
  }
  console.log({seen:seen.size,prices:Object.keys(rows).length,unknown});
  if(!Object.keys(rows).length || idle<6) throw Error('Нет подтверждённых цен с WB Кошельком или каталог не пройден');
  const at=new Date().toISOString();
  const day=new Date(Date.parse(at)+10800000).toISOString().slice(0,10);
  fs.writeFileSync(process.env.RUNNER_TEMP+'/snapshot.json',JSON.stringify({day,at,rows}));
} finally { await browser.close(); }

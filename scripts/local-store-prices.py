from datetime import datetime, timezone, timedelta
from pathlib import Path
import json
import logging
import os
import subprocess
import tempfile
from playwright.sync_api import sync_playwright

root = Path(os.environ["LOCALAPPDATA"]) / "EasyFormPrices"
root.mkdir(exist_ok=True)
logging.basicConfig(filename=root / "collector.log", level=logging.INFO, format="%(asctime)s %(message)s")
msk = timezone(timedelta(hours=3))
repo = "https://github.com/DimaDali17/monitor.git"

def collect():
    with sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(str(root / "profile"), channel="chrome",
            headless=False, locale="ru-RU", timezone_id="Europe/Moscow", args=["--start-minimized"])
        try:
            page = ctx.pages[0]
            page.goto("https://www.wildberries.ru/brands/easyform", wait_until="domcontentloaded")
            cards = page.locator("article.product-card, article[data-nm-id]")
            cards.first.wait_for(timeout=90000)
            rows, seen = {}, set()
            idle = 0
            for _ in range(160):
                before = len(seen)
                batch = cards.evaluate_all(r"""els=>els.map(e=>{
                  const text=e.innerText, id=e.dataset.nmId||e.querySelector('a[href*="/catalog/"]')?.href.match(/catalog\/(\d+)/)?.[1];
                  const rub=e.querySelector('.price__lower-price,ins')?.innerText.match(/([\d \u00a0\u202f]+)\s*₽/)?.[1];
                  const count=text.match(/([\d \u00a0\u202f]+)\s*(?:оцен|отзыв)/i)?.[1];
                  return [id,Number(rub?.replace(/\D/g,'')),Number(count?.replace(/\D/g,'')),/с\s+WB\s*Кошельком/i.test(text)]
                })""")
                for nm, price, count, wallet in batch:
                    if nm and str(nm).isdigit():
                        seen.add(str(nm))
                        if wallet and count and count >= 5 and price and price > 0:
                            rows[str(nm)] = price
                idle = idle + 1 if before == len(seen) else 0
                page.mouse.wheel(0, 1300)
                page.wait_for_timeout(1200)
                if idle >= 6:
                    nxt = page.locator('a.pagination-next[href],a.pagination__next[href]').first
                    if nxt.is_visible():
                        nxt.click(timeout=8000)
                        idle = 0
                    else:
                        break
            else:
                raise RuntimeError("Каталог не пройден полностью")
            if not rows:
                raise RuntimeError("Нет подтвержденных цен с WB Кошельком")
            return rows
        finally:
            ctx.close()

def publish(snapshot):
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        def git(*args):
            return subprocess.run(["git", *args], cwd=tmp, check=True, capture_output=True,
                                  creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                                  env={**os.environ,"GIT_TERMINAL_PROMPT":"0","GCM_INTERACTIVE":"never"},timeout=120).stdout
        git("init","-b","store-prices")
        git("remote","add","origin",repo)
        if git("ls-remote","--heads","origin","store-prices").strip():
            git("fetch","--depth=1","origin","store-prices")
            git("reset","--hard","FETCH_HEAD")
        p = Path(tmp) / "prices.json"
        h = json.loads(p.read_bytes()) if p.exists() else {}
        h[snapshot["day"]] = snapshot
        p.write_text(json.dumps({k:h[k] for k in sorted(h)[-31:]},ensure_ascii=False),encoding="utf-8")
        git("add","prices.json")
        git("-c","user.name=EasyForm Prices","-c","user.email=prices@localhost","commit","-m","Storefront prices "+snapshot["day"])
        git("push","origin","HEAD:refs/heads/store-prices")

if __name__ == "__main__":
    try:
        logging.info("Started")
        rows = collect()
        now = datetime.now(msk)
        snapshot = dict(day=now.date().isoformat(), at=now.isoformat(), rows=rows)
        (root / "last.json").write_text(json.dumps(snapshot),encoding="utf-8")
        publish(snapshot)
        logging.info("Published %s prices",len(rows))
    except Exception:
        logging.exception("Collection failed")
        raise

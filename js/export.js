/* ══════════════════════════════════════════════════════════
   Выгрузка таблицы в .xlsx.

   Читаем не исходные данные, а саму таблицу на экране — что
   человек видит, то и уедет в файл: с фильтрами, сортировкой,
   раскрытыми размерами. Это развязывает экспорт с рендер-
   модулями: их правки выгрузку не ломают.

   SheetJS подтягивается с CDN один раз при первом клике —
   в репозиторий класть ничего не нужно.
   ══════════════════════════════════════════════════════════ */

const CDN = "https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs";
let XLSX = null;

async function lib() {
  if (!XLSX) XLSX = await import(CDN);
  return XLSX;
}

/* Достаём строки из <table>. Служебная строка с кнопкой «Все N»
   в файл не идёт; треугольники ▶/▼ и стрелки сортировки срезаем. */
function cellVal(c) {
  const clean = c.cloneNode(true);
  clean.querySelectorAll(".buyrate,.def-export-meta").forEach((el) => el.remove());
  let t = (clean.innerText || "").replace(/\s+/g, " ").trim();
  t = t.replace(/^[▶▼]\s*/, "").replace(/\s*[↕↑↓]$/, "");
  const num = t.replace(/\u00a0/g, "").replace(/\s/g, "");
  if (/^-?\d+$/.test(num)) return Number(num);
  return t;
}

/* В Excel выносим справочные бейджи из артикула и сырья в отдельные колонки. */
function deficitExportTable(table) {
  const copy = table.cloneNode(true);
  const [top, bottom] = copy.querySelectorAll("thead tr");
  if (!top || !bottom) return copy;

  const artHead = top.querySelector('th[rowspan="2"]');
  if (!artHead) return copy;
  const buyHead = document.createElement("th");
  buyHead.rowSpan = 2;
  buyHead.textContent = "Выкуп %";
  artHead.after(buyHead);

  const rawGroup = top.querySelector(".thg-raw");
  const rawHead = bottom.querySelector(".th-raw");
  if (rawGroup && rawHead) {
    rawGroup.colSpan = 2;
    const metaHead = document.createElement("th");
    metaHead.textContent = "Метка";
    rawHead.after(metaHead);
  }

  copy.querySelectorAll("tbody tr.ar-row, tbody tr.sz-row").forEach((row) => {
    const cells = [...row.cells];
    if (!cells.length) return;
    const isArticle = row.classList.contains("ar-row");
    const buyRate = isArticle ? cells[0].querySelector(".buyrate")?.innerText.trim() || "" : "";
    const buyCell = document.createElement("td");
    buyCell.textContent = buyRate;
    buyCell.style.textAlign = "center";
    cells[0].after(buyCell);

    const rawCell = cells[4];
    if (!rawCell) return;
    const rawMeta = rawCell.querySelector(".def-export-meta")?.dataset.export || "";
    const metaCell = document.createElement("td");
    metaCell.textContent = rawMeta;
    rawCell.after(metaCell);
  });
  return copy;
}

/* Раскладываем таблицу в сетку с учётом colspan/rowspan — иначе двухъярусная
   шапка (rowspan у «Артикул», colspan у групп) съезжает относительно тела. */
function readTable(table) {
  const grid = [];
  let r = 0;
  for (const tr of table.querySelectorAll("tr")) {
    if (tr.querySelector("button")) continue;
    grid[r] = grid[r] || [];
    let c = 0;
    for (const cell of tr.querySelectorAll("th,td")) {
      while (grid[r][c] !== undefined) c++;
      const cs = parseInt(cell.getAttribute("colspan") || "1", 10) || 1;
      const rs = parseInt(cell.getAttribute("rowspan") || "1", 10) || 1;
      const v = cellVal(cell);
      for (let i = 0; i < cs; i++) {
        for (let j = 0; j < rs; j++) {
          grid[r + j] = grid[r + j] || [];
          grid[r + j][c + i] = (i === 0 && j === 0) ? v : "";
        }
      }
      c += cs;
    }
    r++;
  }
  return grid
    .map((row) => Array.from(row, (v) => (v === undefined ? "" : v)))
    .filter((row) => row.some((c) => c !== "" && c != null));
}

/* Находит ближайшую к кнопке таблицу и выгружает её */
export async function exportBlock(btn, sheetName, fileBase, tableOverride = null) {
  const sec = btn.closest(".sec");
  const table = tableOverride || (sec ? (fileBase === "ostatki" ? sec.querySelector(".sw table") : sec.querySelector("table")) : null);
  if (!table) { alert("Таблица не найдена"); return; }

  const label = btn.innerHTML;
  btn.innerHTML = "…";
  btn.disabled = true;

  try {
    const x = await lib();
    const exportTable = fileBase === "deficit" ? deficitExportTable(table) : table;
    const rows = readTable(exportTable);
    if (!rows.length) { alert("В таблице нет строк"); return; }

    const ws = x.utils.aoa_to_sheet(rows);

    const widths = [];
    rows.forEach((r) => r.forEach((c, i) => {
      const len = String(c == null ? "" : c).length;
      if (!widths[i] || widths[i] < len) widths[i] = len;
    }));
    ws["!cols"] = widths.map((w) => ({ wch: Math.min(Math.max(w + 1, 6), 40) }));

    const wb = x.utils.book_new();
    x.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));

    const stamp = new Date().toISOString().slice(0, 10);
    x.writeFile(wb, `${fileBase}_${stamp}.xlsx`);
  } catch (e) {
    console.error(e);
    alert("Не удалось выгрузить: " + e.message);
  } finally {
    btn.innerHTML = label;
    btn.disabled = false;
  }
}

/* Готовая кнопка для шапки блока (.sh) */
export function xlsxBtn(sheetName, fileBase) {
  return `<button class="b" style="padding:3px 9px;font-size:10px"
    onclick="App.exportXlsx(this,'${sheetName}','${fileBase}')"
    data-tip="Скачать таблицу в Excel — как на экране, с учётом фильтров">⤓ Excel</button>`;
}

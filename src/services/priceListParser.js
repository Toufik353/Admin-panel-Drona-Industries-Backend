import ExcelJS from 'exceljs';

/** Flattens any ExcelJS cell value (rich text, formula result, date, number) to a string or number. */
function cellValue(cell) {
  let v = cell?.value;
  if (v == null) return null;
  if (typeof v === 'object') {
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (Array.isArray(v.richText)) v = v.richText.map((r) => r.text).join('');
    else if ('result' in v) v = v.result;
    else if ('text' in v) v = v.text;
    else return null;
  }
  if (typeof v === 'number') return Math.round(v * 100) / 100;
  if (typeof v === 'string') {
    const s = v.replace(/\s+/g, ' ').trim();
    return s === '' ? null : s;
  }
  return null;
}

const SECTION_RE = /^(\d{2})\.\s+(.+)$/; // "01. REAL® Synthetic Enamel ..."
const HEADER_RE = /^s\.?\s*no\.?$/i; // the "S.No" row that names the pack sizes
const isBlankPrice = (v) => v == null || v === '-' || v === '–';

function parseEffectiveDate(text) {
  const m = /W\.?\s*E\.?\s*F\.?\s*:?\s*(\d{1,2})[./-](\d{1,2})[./-](\d{4})/i.exec(text);
  if (!m) return null;
  const [, d, mo, y] = m;
  const iso = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/**
 * Parses one worksheet laid out like the company's dealer price list:
 * a header block (company, list number, "W.E.F." date, terms), then numbered
 * sections, each with an "S.No" header row naming pack sizes followed by price rows.
 */
function parseSheet(ws) {
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const cells = [];
    for (let c = 1; c <= Math.min(row.cellCount, 16); c++) cells.push(cellValue(row.getCell(c)));
    if (cells.some((v) => v != null)) rows.push(cells);
  });

  const out = { sheet: ws.name, company: null, title: null, listNumber: null, effectiveFrom: null, terms: [], sections: [] };
  let section = null;
  let packs = null; // pack-size labels for the price columns of the current table
  let inTerms = false;

  for (const cells of rows) {
    const a = cells[0] == null ? null : String(cells[0]);
    const b = cells[1] == null ? null : String(cells[1]);
    const line = cells.filter((v) => v != null).map(String).join(' ');

    const sectionMatch = a && SECTION_RE.exec(a);
    if (sectionMatch) {
      section = { title: sectionMatch[2].trim(), description: '', packSizes: [], items: [] };
      out.sections.push(section);
      packs = null;
      inTerms = false;
      continue;
    }

    if (!section) {
      // Header block above the first section.
      const listMatch = /LIST\s*(?:NUMBER|NO\.?)\s*:?\s*(.+)$/i.exec(line);
      const date = parseEffectiveDate(line);
      if (/TERMS\s*(&|AND)\s*CONDITIONS/i.test(line)) inTerms = true;
      else if (listMatch) out.listNumber = listMatch[1].trim();
      else if (date) out.effectiveFrom = date;
      else if (inTerms) out.terms.push(line.replace(/^\d+\.\s*/, ''));
      else if (!out.company) out.company = line;
      else if (!out.title) out.title = line;
      continue;
    }

    if (a && HEADER_RE.test(a)) {
      packs = cells.slice(2).map((v) => (v == null ? null : String(v)));
      for (const label of packs) if (label && !section.packSizes.includes(label)) section.packSizes.push(label);
      continue;
    }

    if (!packs) {
      // Lines between the section title and its table describe the range.
      section.description = `${section.description} ${line}`.trim();
      continue;
    }

    const prices = {};
    packs.forEach((label, i) => {
      const v = cells[i + 2];
      if (label && !isBlankPrice(v)) prices[label] = v;
    });
    if (!b && !a) continue;
    if (!a && Object.keys(prices).length === 0) {
      section.items.push({ kind: 'heading', code: null, name: b, prices: {} });
    } else if (b) {
      section.items.push({ kind: 'item', code: a, name: b, prices });
    }
  }

  out.itemCount = out.sections.reduce((n, s) => n + s.items.filter((i) => i.kind === 'item').length, 0);
  return out;
}

/**
 * @param {Buffer} buffer contents of an .xlsx file
 * @returns {Promise<Array<ReturnType<typeof parseSheet>>>} one entry per worksheet that contains a price list
 */
export async function parsePriceWorkbook(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  return workbook.worksheets.map(parseSheet).filter((s) => s.sections.length > 0 && s.itemCount > 0);
}

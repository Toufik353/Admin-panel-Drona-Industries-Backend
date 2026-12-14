import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db.js';
import { audit } from '../lib/audit.js';
import { badRequest, notFound, parse } from '../lib/errors.js';
import { spreadsheetUpload } from '../lib/uploads.js';
import { parsePriceWorkbook } from '../services/priceListParser.js';
import { CURRENT_PRICE_LIST_SQL, loadPriceList, serializePriceListSummary } from '../services/priceLists.js';

const router = Router();
const UUID_RE = /^[0-9a-f-]{36}$/i;

const SUMMARY_SQL = `
  SELECT p.*, c.name AS created_by_name, pb.name AS published_by_name,
         (SELECT count(*)::int FROM price_sections s WHERE s.price_list_id = p.id) AS section_count,
         (SELECT count(*)::int FROM price_items i JOIN price_sections s ON s.id = i.section_id
           WHERE s.price_list_id = p.id AND i.kind = 'item') AS item_count
    FROM price_lists p
    LEFT JOIN admin_users c ON c.id = p.created_by
    LEFT JOIN admin_users pb ON pb.id = p.published_by`;

router.get('/', async (req, res) => {
  const [lists, current] = await Promise.all([
    query(`${SUMMARY_SQL} ORDER BY p.effective_from DESC, p.created_at DESC`),
    query(CURRENT_PRICE_LIST_SQL),
  ]);
  res.json({ items: lists.rows.map(serializePriceListSummary), currentId: current.rows[0]?.id ?? null });
});

async function parseUpload(req) {
  if (!req.file) throw badRequest('Choose an .xlsx file to upload.');
  let sheets;
  try {
    sheets = await parsePriceWorkbook(req.file.buffer);
  } catch {
    throw badRequest('This file could not be read as an Excel workbook.');
  }
  if (!sheets.length) {
    throw badRequest('No price list was found. Each sheet needs numbered sections with an "S.No" header row.');
  }
  return sheets;
}

/** Step 1: read the workbook and show what each sheet contains. Nothing is saved. */
router.post('/preview', spreadsheetUpload.single('file'), async (req, res) => {
  const sheets = await parseUpload(req);
  res.json({
    filename: req.file.originalname,
    sheets: sheets.map((s) => ({
      sheet: s.sheet,
      company: s.company,
      title: s.title,
      listNumber: s.listNumber,
      effectiveFrom: s.effectiveFrom,
      termCount: s.terms.length,
      sectionCount: s.sections.length,
      itemCount: s.itemCount,
      sections: s.sections.map((sec) => ({ title: sec.title, itemCount: sec.items.filter((i) => i.kind === 'item').length })),
    })),
  });
});

/** Step 2: save one sheet as a draft price list. */
router.post('/import', spreadsheetUpload.single('file'), async (req, res) => {
  const sheets = await parseUpload(req);
  const body = parse(
    z.object({
      sheet: z.string().min(1, 'Choose a sheet.'),
      listNumber: z.string().trim().min(1, 'Enter the list number.').max(40),
      effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter the effective date.'),
    }),
    req.body,
  );
  const sheet = sheets.find((s) => s.sheet === body.sheet);
  if (!sheet) throw badRequest('That sheet was not found in the workbook.', { sheet: 'Choose a sheet from the file.' });

  const id = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `INSERT INTO price_lists (list_number, title, company, effective_from, terms, source_filename, source_sheet, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [body.listNumber, sheet.title, sheet.company, body.effectiveFrom, JSON.stringify(sheet.terms),
        req.file.originalname.slice(0, 200), sheet.sheet, req.admin.id],
    );
    const listId = rows[0].id;
    for (const [si, section] of sheet.sections.entries()) {
      const inserted = await db.query(
        `INSERT INTO price_sections (price_list_id, position, title, description, pack_sizes)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [listId, si, section.title, section.description || null, JSON.stringify(section.packSizes)],
      );
      if (!section.items.length) continue;
      // One multi-row insert per section.
      const values = [];
      const params = [];
      section.items.forEach((item, ii) => {
        const base = params.length;
        params.push(inserted.rows[0].id, ii, item.kind, item.code, item.name, JSON.stringify(item.prices));
        values.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6})`);
      });
      await db.query(`INSERT INTO price_items (section_id, position, kind, code, name, prices) VALUES ${values.join(',')}`, params);
    }
    await audit(db, {
      req,
      action: 'price_list.imported',
      summary: `Imported price list ${body.listNumber} (effective ${body.effectiveFrom}) as a draft`,
      changes: { Source: `${req.file.originalname} / ${sheet.sheet}`, Sections: sheet.sections.length, Items: sheet.itemCount },
    });
    return listId;
  });
  res.status(201).json({ id });
});

router.param('id', (req, res, next, id) => (UUID_RE.test(id) ? next() : next(notFound('Price list not found.'))));

router.get('/:id', async (req, res) => {
  const list = await loadPriceList(req.params.id);
  if (!list) throw notFound('Price list not found.');
  res.json({ priceList: list });
});

async function setStatus(req, res, status) {
  const { rows } = await query('SELECT * FROM price_lists WHERE id = $1', [req.params.id]);
  const list = rows[0];
  if (!list) throw notFound('Price list not found.');
  if (list.status === status) throw badRequest(`This price list is already ${status === 'published' ? 'published' : 'a draft'}.`);
  await withTransaction(async (db) => {
    await db.query(
      `UPDATE price_lists SET status = $1,
              published_at = CASE WHEN $1 = 'published' THEN now() ELSE NULL END,
              published_by = CASE WHEN $1 = 'published' THEN $2::uuid ELSE NULL END
        WHERE id = $3`,
      [status, req.admin.id, list.id],
    );
    await audit(db, {
      req,
      action: status === 'published' ? 'price_list.published' : 'price_list.unpublished',
      summary: `${status === 'published' ? 'Published' : 'Unpublished'} price list ${list.list_number} (effective ${list.effective_from})`,
    });
  });
  res.json({ ok: true });
}

router.post('/:id/publish', (req, res) => setStatus(req, res, 'published'));
router.post('/:id/unpublish', (req, res) => setStatus(req, res, 'draft'));

router.delete('/:id', async (req, res) => {
  const { rows } = await query('SELECT * FROM price_lists WHERE id = $1', [req.params.id]);
  const list = rows[0];
  if (!list) throw notFound('Price list not found.');
  if (list.status === 'published') throw badRequest('Unpublish this price list before deleting it.');
  await withTransaction(async (db) => {
    await db.query('DELETE FROM price_lists WHERE id = $1', [list.id]);
    await audit(db, {
      req,
      action: 'price_list.deleted',
      summary: `Deleted draft price list ${list.list_number} (effective ${list.effective_from})`,
    });
  });
  res.status(204).end();
});

export default router;

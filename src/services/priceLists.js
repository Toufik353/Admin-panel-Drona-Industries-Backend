import { query } from '../db.js';

/** The list dealers see: the published list with the latest effective date that has already started. */
export const CURRENT_PRICE_LIST_SQL = `
  SELECT id FROM price_lists
   WHERE status = 'published' AND effective_from <= current_date
   ORDER BY effective_from DESC, published_at DESC LIMIT 1`;

export const serializePriceListSummary = (p) => ({
  id: p.id,
  listNumber: p.list_number,
  title: p.title,
  company: p.company,
  effectiveFrom: p.effective_from,
  status: p.status,
  sourceFilename: p.source_filename,
  sourceSheet: p.source_sheet,
  sectionCount: p.section_count,
  itemCount: p.item_count,
  createdByName: p.created_by_name ?? null,
  createdAt: p.created_at,
  publishedAt: p.published_at,
  publishedByName: p.published_by_name ?? null,
});

/** Full price list with sections and items, or null. */
export async function loadPriceList(id) {
  const { rows } = await query(
    `SELECT p.*, c.name AS created_by_name, pb.name AS published_by_name
       FROM price_lists p
       LEFT JOIN admin_users c ON c.id = p.created_by
       LEFT JOIN admin_users pb ON pb.id = p.published_by
      WHERE p.id = $1`,
    [id],
  );
  if (!rows[0]) return null;
  const [sections, items] = await Promise.all([
    query('SELECT * FROM price_sections WHERE price_list_id = $1 ORDER BY position', [id]),
    query(
      `SELECT i.* FROM price_items i JOIN price_sections s ON s.id = i.section_id
        WHERE s.price_list_id = $1 ORDER BY s.position, i.position`,
      [id],
    ),
  ]);
  const bySection = new Map(sections.rows.map((s) => [s.id, []]));
  for (const i of items.rows) {
    bySection.get(i.section_id).push({ id: i.id, kind: i.kind, code: i.code, name: i.name, prices: i.prices });
  }
  const itemCount = items.rows.filter((i) => i.kind === 'item').length;
  return {
    ...serializePriceListSummary({ ...rows[0], section_count: sections.rows.length, item_count: itemCount }),
    terms: rows[0].terms,
    sections: sections.rows.map((s) => ({
      id: s.id,
      title: s.title,
      description: s.description,
      packSizes: s.pack_sizes,
      items: bySection.get(s.id),
    })),
  };
}

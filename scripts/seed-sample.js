// Loads SAMPLE records into an empty development database so every screen has something to show.
// The dealers are fictional (all @example.test). The price list, if a workbook path is given, is real.
// Everything goes through the public API, exactly as the portal and dealer app would do it; the only
// direct SQL is back-dating timestamps so the trend charts cover several months.
//
//   node scripts/seed-sample.js ["/path/to/PRICE LIST.xlsx"]
//
// The API must be running. Dealers are added only to an empty database, and orders only where none exist.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.js';
import { pool, query } from '../src/db.js';
import { accessTokenFor } from '../src/services/sessions.js';

// On a hosted (production) instance this only runs when explicitly switched on, see src/index.js.
const hosted = config.isProd;
if (hosted && process.env.SEED_SAMPLE_ON_START !== '1') throw new Error('Sample data is not loaded in production unless SEED_SAMPLE_ON_START=1.');

const base = `http://localhost:${config.port}/api`;
const loginFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.sample-login');
const workbook = process.argv[2];
const newPassword = () => `${crypto.randomBytes(12).toString('base64url')}a1`;

async function call(method, route, { token, body, form } = {}) {
  const res = await fetch(base + route, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: form ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

// Dealers are only added to an empty database; orders and benefits only where there are none yet.
const { rows: existing } = await query(
  'SELECT (SELECT count(*)::int FROM dealers) AS dealers, (SELECT count(*)::int FROM orders) AS orders',
);
const haveDealers = existing[0].dealers > 0;
if (haveDealers && existing[0].orders > 0) {
  console.log('[seed] dealers and orders already exist; nothing to load.');
  await pool.end();
  process.exit(0);
}

// --- owner -----------------------------------------------------------------------------------
const { needsSetup } = await call('GET', '/admin/auth/setup-status');
let token;
if (needsSetup && !hosted) {
  // Empty development database: create a sample owner so there is an account to sign in with.
  const login = { email: 'owner@example.test', password: newPassword() };
  await call('POST', '/admin/auth/setup', { body: { name: 'Sample Owner', ...login } });
  fs.writeFileSync(loginFile, `${JSON.stringify(login, null, 2)}\n`, { mode: 0o600 });
  ({ accessToken: token } = await call('POST', '/admin/auth/login', { body: login }));
  await call('POST', '/admin/users', { token, body: { name: 'Sample Admin', email: 'admin@example.test', role: 'admin' } });
} else {
  // Real accounts exist: act as a separate "Sample Admin" so the records are not attributed to a real
  // person. It has no password, so nobody can sign in as it.
  const { rows } = await query(
    `INSERT INTO admin_users (name, email, role) VALUES ('Sample Admin', 'admin@example.test', 'admin')
     ON CONFLICT (email) DO UPDATE SET updated_at = now() RETURNING *`,
  );
  token = accessTokenFor('admin', rows[0]);
}

// --- dealers ---------------------------------------------------------------------------------
// [business, person, type, city, state, PIN, days ago, outcome]
const DEALERS = [
  ['Shree Balaji Paints', 'Ramesh Gupta', 'Proprietorship', 'Delhi', 'Delhi', '110006', 330, 'active'],
  ['Rajputana Colour House', 'Vikram Singh Rathore', 'Partnership', 'Jaipur', 'Rajasthan', '302001', 301, 'active'],
  ['Awadh Hardware & Paints', 'Imran Siddiqui', 'Private Limited', 'Lucknow', 'Uttar Pradesh', '226001', 270, 'active'],
  ['Sardar Paint Store', 'Harpreet Singh', 'Proprietorship', 'Ludhiana', 'Punjab', '141001', 244, 'active'],
  ['Capital Auto Finishes', 'Anil Khanna', 'Limited Liability Partnership', 'Delhi', 'Delhi', '110035', 236, 'active'],
  ['Millennium Coatings', 'Sunita Yadav', 'Private Limited', 'Gurugram', 'Haryana', '122001', 205, 'suspended'],
  ['Ganga Paint Mart', 'Mohit Agarwal', 'Proprietorship', 'Kanpur', 'Uttar Pradesh', '208001', 171, 'active'],
  ['Malwa Colours', 'Pooja Jain', 'Partnership', 'Indore', 'Madhya Pradesh', '452001', 160, 'active'],
  ['Pink City Enamels', 'Deepak Sharma', 'Proprietorship', 'Jaipur', 'Rajasthan', '302012', 133, 'inactive'],
  ['Magadh Paints & Hardware', 'Rakesh Kumar', 'Proprietorship', 'Patna', 'Bihar', '800001', 98, 'active'],
  ['Yamuna Trading Co.', 'Neha Bansal', 'Partnership', 'Delhi', 'Delhi', '110092', 66, 'active'],
  ['Taj Paint Centre', 'Arif Khan', 'Proprietorship', 'Agra', 'Uttar Pradesh', '282001', 41, 'temporary'],
  ['Doon Valley Paints', 'Kavita Rawat', 'Proprietorship', 'Dehradun', 'Uttarakhand', '248001', 19, 'active'],
  ['Kranti Paint House', 'Sanjay Tyagi', 'Partnership', 'Meerut', 'Uttar Pradesh', '250001', 9, 'active'],
  ['Mehta Paints & Hardware', 'Suresh Mehta', 'Partnership', 'Ahmedabad', 'Gujarat', '380001', 4, 'pending'],
  ['Konkan Colour Depot', 'Prakash Naik', 'Proprietorship', 'Panaji', 'Goa', '403001', 1, 'pending'],
];

// Smallest file that passes the upload signature check.
const samplePdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

let n = 0;
for (const [businessName, fullName, businessType, city, state, pinCode, daysAgo, outcome] of haveDealers ? [] : DEALERS) {
  const email = `${businessName.toLowerCase().replace(/[^a-z]+/g, '.').replace(/\.$/, '')}@example.test`;
  const { dealer, credentials } = await call('POST', '/admin/dealers', {
    token,
    body: {
      fullName, contactPerson: fullName, mobile: `98${String(11000000 + n * 7919).padStart(8, '0')}`, email,
      businessName, businessType, address: `${12 + n}, Main Bazaar Road`, city, state, pinCode, country: 'India',
      credentialMode: outcome === 'temporary' ? 'temporary_password' : 'invite',
      ...(n % 3 === 0 ? { notes: 'Stocks the synthetic enamel and tinter ranges.' } : {}),
      ...(n % 4 === 1 ? { adminRemarks: 'Sample record.' } : {}),
    },
  });

  let logins = 0;
  if (outcome !== 'pending' && outcome !== 'temporary') {
    const password = newPassword();
    await call('POST', '/account/token/complete', { body: { token: credentials.link.split('#token=')[1], password } });
    logins = (n % 3) + 1;
    for (let i = 0; i < logins; i++) await call('POST', '/dealer/auth/login', { body: { identifier: email, password } });
  }
  // Skipped when hosted: uploads there do not survive a redeploy.
  if (n % 5 === 0 && !hosted) {
    const form = new FormData();
    form.append('file', new Blob([samplePdf], { type: 'application/pdf' }), 'gst-certificate-sample.pdf');
    form.append('label', 'GST certificate (sample file)');
    await call('POST', `/admin/dealers/${dealer.id}/documents`, { token, form });
  }
  if (outcome === 'suspended') {
    await call('POST', `/admin/dealers/${dealer.id}/status`, { token, body: { status: 'suspended', reason: 'Sample: account under review' } });
  }
  if (outcome === 'inactive') {
    await call('POST', `/admin/dealers/${dealer.id}/status`, { token, body: { status: 'inactive', reason: 'Sample: shop closed for renovation' } });
  }

  // Back-date so registrations spread over the year and sign-ins over the last two weeks.
  await query(
    `UPDATE dealers SET created_at = now() - make_interval(days => $2),
            activated_at = CASE WHEN activated_at IS NULL THEN NULL
                                ELSE least(now(), now() - make_interval(days => $2) + make_interval(hours => $3)) END
      WHERE id = $1`,
    [dealer.id, daysAgo, 5 + ((n * 7) % 40)],
  );
  await query(
    `UPDATE audit_logs l SET created_at = least(now(), now() - make_interval(days => $2) + make_interval(hours => s.rn::int * 6))
       FROM (SELECT id, row_number() OVER (ORDER BY id) AS rn FROM audit_logs WHERE dealer_id = $1 AND action <> 'dealer.login') s
      WHERE l.id = s.id`,
    [dealer.id, daysAgo],
  );
  if (logins) {
    await query(
      `UPDATE audit_logs l SET created_at = now() - make_interval(days => least($2, (s.rn::int * 3 + $3) % 14), hours => s.rn::int)
         FROM (SELECT id, row_number() OVER (ORDER BY id) AS rn FROM audit_logs WHERE dealer_id = $1 AND action = 'dealer.login') s
        WHERE l.id = s.id`,
      [dealer.id, Math.max(daysAgo - 1, 0), n],
    );
    await query(
      `UPDATE dealers SET last_login_at = (SELECT max(created_at) FROM audit_logs WHERE dealer_id = $1 AND action = 'dealer.login') WHERE id = $1`,
      [dealer.id],
    );
  }
  n += 1;
}

// --- price lists (real workbook) -------------------------------------------------------------
let lists = 0;
if (workbook) {
  const file = fs.readFileSync(workbook);
  const form = () => {
    const f = new FormData();
    f.append('file', new Blob([file]), path.basename(workbook));
    return f;
  };
  const { sheets } = await call('POST', '/admin/price-lists/preview', { token, form: form() });
  const { rows: have } = await query(`SELECT list_number || '|' || effective_from AS key FROM price_lists`);
  const seen = new Set(have.map((r) => r.key));
  for (const sheet of sheets) {
    const key = `${sheet.listNumber}|${sheet.effectiveFrom}`;
    if (!sheet.listNumber || !sheet.effectiveFrom || seen.has(key)) continue;
    seen.add(key);
    const f = form();
    f.append('sheet', sheet.sheet);
    f.append('listNumber', sheet.listNumber);
    f.append('effectiveFrom', sheet.effectiveFrom);
    const { id } = await call('POST', '/admin/price-lists/import', { token, form: f });
    if (lists === 0) await call('POST', `/admin/price-lists/${id}/publish`, { token });
    lists += 1;
  }
}

// --- sample price list -----------------------------------------------------------------------
// Without a workbook and with nothing published, add a clearly labelled SAMPLE list so that orders
// can be shown. Product names and prices here are made up; import the real workbook to replace it.
const SAMPLE_LIST = [
  ['N.C. Automotive Finish', 'Nitrocellulose top coats', ['20 Lt.', '4 Lt.', '1 Lt.'], [
    ['A', 'Black / White', [6400, 1340, 352]], ['B', 'Standard Shades', [6950, 1450, 380]],
    ['C', 'Metallic Silver', [7600, 1590, 415]], ['D', 'Clear Lacquer', [6100, 1280, 336]],
  ]],
  ['P.U. Wood Finish', 'Two-pack polyurethane, interior and exterior', ['20 Lt.', '4 Lt.', '1 Lt.'], [
    ['A', 'Clear Gloss', [9800, 2040, 528]], ['B', 'Clear Matt', [10150, 2110, 546]],
    ['C', 'Sanding Sealer', [7900, 1650, 428]], ['D', 'White Primer', [8400, 1750, 455]],
  ]],
  ['Melamine Finish', 'Acid-catalysed wood coatings', ['20 Lt.', '4 Lt.', '1 Lt.'], [
    ['A', 'Gloss', [5600, 1170, 305]], ['B', 'Matt', [5850, 1220, 318]], ['C', 'Sealer', [4900, 1030, 268]],
  ]],
  ['Synthetic Enamel', 'General purpose enamel', ['20 Lt.', '4 Lt.', '1 Lt.'], [
    ['A', 'White', [4700, 985, 258]], ['B', 'Black', [4300, 905, 236]],
    ['C', 'Signal Red', [5150, 1075, 281]], ['D', 'Golden Yellow', [5050, 1055, 276]],
  ]],
  ['Primers & Surfacers', 'Undercoats for metal and wood', ['20 Lt.', '4 Lt.', '1 Lt.'], [
    ['A', 'Red Oxide Primer', [2950, 625, 165]], ['B', 'Grey Surfacer', [3400, 715, 188]], ['C', 'Wood Primer', [3150, 660, 174]],
  ]],
  ['Thinners', 'Solvents and reducers', ['200 Lt.', '20 Lt.', '5 Lt.'], [
    ['A', 'N.C. Thinner', [21500, 2250, 590]], ['B', 'P.U. Thinner', [26800, 2790, 725]], ['C', 'General Purpose Thinner', [17900, 1880, 495]],
  ]],
  ['Putty & Fillers', 'Surface preparation', ['20 Kg', '5 Kg', '1 Kg'], [
    ['A', 'N.C. Putty Grey', [2600, 680, 145]], ['B', 'Polyester Putty', [5200, 1340, 282]],
  ]],
  ['Stains', 'Wood stains, spirit based', ['5 Lt.', '1 Lt.', '500 ml'], [
    ['A', 'Walnut', [2350, 495, 258]], ['B', 'Teak', [2350, 495, 258]], ['C', 'Rosewood', [2450, 515, 268]],
  ]],
];
const { rows: anyPublished } = await query(`SELECT 1 FROM price_lists WHERE status = 'published' AND effective_from <= current_date`);
if (!workbook && !anyPublished.length) {
  const { rows: admins } = await query(`SELECT id FROM admin_users WHERE email = 'admin@example.test'`);
  const by = admins[0]?.id ?? null;
  const { rows: list } = await query(
    `INSERT INTO price_lists (list_number, title, company, effective_from, status, terms, created_by, published_at, published_by, created_at)
     VALUES ('SAMPLE-01', 'Sample dealer price list (example prices)', 'Sample data', current_date - 60, 'published', $1, $2,
             now() - interval '60 days', $2, now() - interval '61 days') RETURNING id`,
    [JSON.stringify(['Sample list for demonstration. Prices are examples, not real.', 'Prices exclude GST.']), by],
  );
  for (const [si, [title, description, packs, items]] of SAMPLE_LIST.entries()) {
    const { rows: sec } = await query(
      `INSERT INTO price_sections (price_list_id, position, title, description, pack_sizes) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [list[0].id, si, title, description, JSON.stringify(packs)],
    );
    for (const [ii, [code, name, prices]] of items.entries()) {
      await query(`INSERT INTO price_items (section_id, position, kind, code, name, prices) VALUES ($1, $2, 'item', $3, $4, $5)`, [
        sec[0].id, ii, code, name, JSON.stringify(Object.fromEntries(packs.map((pk, i) => [pk, prices[i]]))),
      ]);
    }
  }
  lists += 1;
}

// --- orders, credit, benefits ---------------------------------------------------------------
// Needs a published price list. Dealers act through the same API the mobile app uses.
const BENEFITS = [
  ['bronze', 'gift', 'Tea set', 'Bone china · 6 cups & saucers', 'टी सेट', 'बोन चाइना · 6 कप-प्लेट'],
  ['bronze', 'voucher', '₹1,000 gift voucher', 'Shopping voucher, once a year', '₹1,000 गिफ़्ट वाउचर', 'शॉपिंग वाउचर, साल में एक बार'],
  ['gold', 'gift', 'Dinner set', '32 pieces, for 6 people', 'डिनर सेट', '32 पीस, 6 लोगों के लिए'],
  ['gold', 'trip', 'Goa trip for 2', '3 nights · hotel & flights', 'गोवा यात्रा, 2 लोग', '3 रात · होटल और फ़्लाइट'],
  ['gold', 'voucher', '₹5,000 gift voucher', 'Shopping voucher, once a year', '₹5,000 गिफ़्ट वाउचर', 'शॉपिंग वाउचर, साल में एक बार'],
  ['platinum', 'trip', 'Dubai trip for 2', '4 nights · overseas', 'दुबई यात्रा, 2 लोग', '4 रात · विदेश'],
  ['platinum', 'trip', 'Kashmir trip for 2', '5 nights · hotel & flights', 'कश्मीर यात्रा, 2 लोग', '5 रात · होटल और फ़्लाइट'],
  ['platinum', 'voucher', '₹15,000 gift voucher', 'Shopping voucher, once a year', '₹15,000 गिफ़्ट वाउचर', 'शॉपिंग वाउचर, साल में एक बार'],
];
let orderCount = 0;
const { rows: buyers } = await query(
  `SELECT * FROM dealers WHERE status = 'active' AND password_hash IS NOT NULL AND NOT must_change_password ORDER BY created_at`,
);
const { rows: published } = await query(`SELECT 1 FROM price_lists WHERE status = 'published' AND effective_from <= current_date`);
if (!published.length || !buyers.length) {
  console.log('[seed] no published price list (or no active dealers) yet, so no sample orders were added.');
} else {
  const { rows: haveBenefits } = await query('SELECT 1 FROM benefits LIMIT 1');
  if (!haveBenefits.length) {
    for (const [levelKey, kind, title, description, titleHi, descriptionHi] of BENEFITS) {
      await call('POST', '/admin/rewards/benefits', { token, body: { levelKey, kind, title, description, titleHi, descriptionHi } });
    }
  }
  const dealerToken = (d) => accessTokenFor('dealer', d);
  const { priceList } = await call('GET', '/dealer/price-list', { token: dealerToken(buyers[0]) });
  // Every product with its largest priced pack, so order values look realistic.
  const products = priceList.sections.flatMap((sec) =>
    sec.items.filter((i) => i.kind === 'item').map((i) => ({ id: i.id, packs: sec.packSizes.filter((p) => i.prices[p] !== undefined) })),
  ).filter((p) => p.packs.length);
  const METHODS = ['credit', 'upi', 'bank', 'cod', 'credit'];
  // How far each order has got: [status steps to apply, paid?]
  const STAGES = [
    [['confirmed', 'dispatched', 'delivered'], true],
    [['confirmed', 'dispatched', 'delivered'], true],
    [['confirmed', 'dispatched'], false],
    [['confirmed'], false],
    [[], false],
  ];
  let k = 0;
  for (const [b, dealer] of buyers.entries()) {
    const tok = dealerToken(dealer);
    // The first dealer buys the most, the next few a fair amount, the rest a little.
    const scale = b === 0 ? 14 : b < 4 ? 5 : 1;
    await call('PUT', `/admin/orders/credit-limit/${dealer.id}`, { token, body: { creditLimit: b === 0 ? 500000 : b < 4 ? 300000 : 100000 } });
    const howMany = b === 0 ? 5 : 1 + (b % 4);
    for (let i = 0; i < howMany; i++) {
      const items = [];
      for (let j = 0; j < 2 + ((b + i) % 3); j++) {
        const p = products[(b * 37 + i * 11 + j * 7) % products.length];
        items.push({ itemId: p.id, packSize: p.packs[j % Math.min(2, p.packs.length)], quantity: (1 + ((b + i + j) % 4)) * scale });
      }
      let method = METHODS[(b + i) % METHODS.length];
      let placed;
      try {
        placed = await call('POST', '/dealer/orders', { token: tok, body: { items, paymentMethod: method } });
      } catch (err) {
        if (!String(err.message).includes('insufficient_credit')) throw err;
        method = 'bank';
        placed = await call('POST', '/dealer/orders', { token: tok, body: { items, paymentMethod: method } });
      }
      const id = placed.order.id;
      // The newest order of each dealer is the least far along.
      const age = howMany - 1 - i;
      const [steps, paid] = STAGES[Math.max(0, STAGES.length - 1 - age * 2 - (k % 2))];
      const cancel = k === 7;
      if (cancel) {
        await call('POST', `/admin/orders/${id}/status`, { token, body: { status: 'cancelled', note: 'Sample: dealer asked to cancel' } });
      } else {
        for (const status of steps) {
          await call('POST', `/admin/orders/${id}/status`, {
            token, body: { status, ...(status === 'dispatched' ? { note: `LR ${4400 + k}, sample transporter` } : {}) },
          });
        }
        if (paid || method === 'upi') await call('POST', `/admin/orders/${id}/payment`, { token, body: { status: 'paid', note: 'Sample entry' } });
      }
      // Spread the orders over the last two months.
      const daysAgo = Math.min(58, age * 13 + (b % 3) + steps.length * 2);
      await query(
        `UPDATE orders SET placed_at = placed_at - make_interval(days => $2),
                confirmed_at = confirmed_at - make_interval(days => greatest($2 - 1, 0)),
                dispatched_at = dispatched_at - make_interval(days => greatest($2 - 2, 0)),
                delivered_at = delivered_at - make_interval(days => greatest($2 - 5, 0)),
                payment_due_on = payment_due_on - $2::int
          WHERE id = $1`,
        [id, daysAgo],
      );
      await query(
        `UPDATE audit_logs SET created_at = created_at - make_interval(days => $2)
          WHERE action LIKE 'order.%' AND summary LIKE '%' || $1 || '%'`,
        [placed.order.orderNo, Math.max(daysAgo - 1, 0)],
      );
      orderCount += 1;
      k += 1;
    }
    // Some dealers ask for a benefit their level has unlocked.
    if (b % 2 === 0) {
      const { benefits } = await call('GET', '/dealer/rewards', { token: tok });
      const open = benefits.filter((x) => x.unlocked && !x.request);
      const pick = open[open.length - 1];
      if (pick) {
        const { request } = await call('POST', `/dealer/benefits/${pick.id}/request`, { token: tok });
        if (b % 4 === 0 && b > 0) await call('POST', `/admin/rewards/requests/${request.id}/status`, { token, body: { status: 'approved' } });
      }
    }
  }
}

console.log(`Loaded ${n} sample dealers, ${orderCount} orders and ${lists} price list(s).${needsSetup && !hosted ? ` Owner sign-in details: ${loginFile}` : ''}`);
await pool.end();

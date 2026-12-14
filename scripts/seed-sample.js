// Loads SAMPLE records into an empty development database so every screen has something to show.
// The dealers are fictional (all @example.test). The price list, if a workbook path is given, is real.
// Everything goes through the public API, exactly as the portal and dealer app would do it; the only
// direct SQL is back-dating timestamps so the trend charts cover several months.
//
//   node scripts/seed-sample.js ["/path/to/PRICE LIST.xlsx"]
//
// The API must be running. Refuses to run in production or on a database that already has dealers.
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

const { rows: existing } = await query('SELECT count(*)::int AS n FROM dealers');
if (existing[0].n > 0) {
  console.log('[seed] dealers already exist; sample data is only loaded into an empty database.');
  await pool.end();
  process.exit(hosted ? 0 : 1);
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
for (const [businessName, fullName, businessType, city, state, pinCode, daysAgo, outcome] of DEALERS) {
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

// Lets the operator import a price list workbook from their own machine right after a hosted load,
// without the workbook having to live in the repository. The token expires within minutes.
if (hosted && process.env.SEED_PRINT_TOKEN === '1') console.log(`[seed] short-lived import token: ${token}`);
console.log(`Loaded ${n} sample dealers and ${lists} price list(s).${needsSetup && !hosted ? ` Owner sign-in details: ${loginFile}` : ''}`);
await pool.end();

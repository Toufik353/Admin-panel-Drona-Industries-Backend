// End-to-end API tests. They run against TEST_DATABASE_URL, which is wiped first.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import ExcelJS from 'exceljs';

dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env'), quiet: true });
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl || !/_test(\?|$)/.test(testUrl)) {
  throw new Error('Set TEST_DATABASE_URL to a database whose name ends in _test.');
}
process.env.DATABASE_URL = testUrl;
process.env.NODE_ENV = 'test';

const { pool } = await import('../src/db.js');
const { migrate } = await import('../src/migrate.js');
const { createApp } = await import('../src/app.js');

// Credentials are generated per run; nothing is hardcoded.
const pw = () => `${crypto.randomBytes(9).toString('base64url')}a1`;
const owner = { name: 'Test Owner', email: 'owner@example.test', password: pw() };

let server;
let base;
let ownerToken;
let ownerCookie;

async function api(method, url, { token, body, cookie, form } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (cookie) headers.cookie = cookie;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(base + url, { method, headers, body: form ?? (body ? JSON.stringify(body) : undefined) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  const setCookie = res.headers.getSetCookie?.()[0]?.split(';')[0];
  return { status: res.status, body: json, cookie: setCookie };
}

const dealerInput = (n, extra = {}) => ({
  fullName: `Dealer Person ${n}`,
  contactPerson: `Contact ${n}`,
  mobile: `98${String(10000000 + n)}`,
  email: `dealer${n}@example.test`,
  businessName: `Paint House ${n}`,
  businessType: 'Proprietorship',
  address: `${n} Market Road`,
  city: 'Delhi',
  state: 'Delhi',
  pinCode: '110001',
  country: 'India',
  credentialMode: 'invite',
  ...extra,
});

const tokenFromLink = (link) => link.split('#token=')[1];

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await pool.end();
});

test('first-run setup creates the owner once', async () => {
  const status = await api('GET', '/api/admin/auth/setup-status');
  assert.equal(status.body.needsSetup, true);

  const weak = await api('POST', '/api/admin/auth/setup', { body: { ...owner, password: 'short' } });
  assert.equal(weak.status, 400);
  assert.ok(weak.body.error.fields.password);

  const created = await api('POST', '/api/admin/auth/setup', { body: owner });
  assert.equal(created.status, 201);
  assert.equal(created.body.admin.role, 'owner');
  ownerToken = created.body.accessToken;
  ownerCookie = created.cookie;
  assert.match(ownerCookie, /^pd_admin_rt=/);

  const again = await api('POST', '/api/admin/auth/setup', { body: { ...owner, email: 'other@example.test' } });
  assert.equal(again.status, 403);
});

test('admin routes reject missing, forged and dealer tokens', async () => {
  assert.equal((await api('GET', '/api/admin/dealers')).status, 401);
  assert.equal((await api('GET', '/api/admin/dealers', { token: 'not-a-jwt' })).status, 401);
  assert.equal((await api('GET', '/api/admin/dashboard')).status, 401);
});

test('admin login, refresh rotation and reuse detection', async () => {
  const bad = await api('POST', '/api/admin/auth/login', { body: { email: owner.email, password: `${owner.password}x` } });
  assert.equal(bad.status, 401);

  const login = await api('POST', '/api/admin/auth/login', { body: { email: owner.email, password: owner.password } });
  assert.equal(login.status, 200);
  const first = login.cookie;

  const refreshed = await api('POST', '/api/admin/auth/refresh', { cookie: first });
  assert.equal(refreshed.status, 200);
  assert.notEqual(refreshed.cookie, first);

  // A used token never works again. Inside the grace window (two tabs racing) the new one survives.
  assert.equal((await api('POST', '/api/admin/auth/refresh', { cookie: first })).status, 401);
  const second = await api('POST', '/api/admin/auth/refresh', { cookie: refreshed.cookie });
  assert.equal(second.status, 200);

  // Replayed later, the old token is treated as stolen and the whole family is revoked.
  await pool.query("UPDATE refresh_tokens SET revoked_at = revoked_at - interval '1 minute' WHERE revoked_at IS NOT NULL");
  assert.equal((await api('POST', '/api/admin/auth/refresh', { cookie: first })).status, 401);
  assert.equal((await api('POST', '/api/admin/auth/refresh', { cookie: second.cookie })).status, 401);

  const relogin = await api('POST', '/api/admin/auth/login', { body: { email: owner.email, password: owner.password } });
  ownerToken = relogin.body.accessToken;
  ownerCookie = relogin.cookie;
});

let dealer1;
let invite1;

test('onboarding validates input, issues a dealer ID and blocks duplicates', async () => {
  const invalid = await api('POST', '/api/admin/dealers', {
    token: ownerToken,
    body: dealerInput(1, { mobile: '12345', pinCode: '12', gstNumber: 'BAD', email: 'nope' }),
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(Object.keys(invalid.body.error.fields).sort(), ['email', 'gstNumber', 'mobile', 'pinCode']);

  const created = await api('POST', '/api/admin/dealers', {
    token: ownerToken,
    body: dealerInput(1, { gstNumber: '07abcde1234f1z5' }),
  });
  assert.equal(created.status, 201);
  dealer1 = created.body.dealer;
  invite1 = created.body.credentials;
  assert.match(dealer1.dealerCode, /^DLR-\d{5}$/);
  assert.equal(dealer1.status, 'pending');
  assert.equal(dealer1.gstNumber, '07ABCDE1234F1Z5');
  assert.equal(invite1.mode, 'invite');
  assert.equal(invite1.emailed, false);

  const dupe = await api('POST', '/api/admin/dealers', { token: ownerToken, body: dealerInput(1) });
  assert.equal(dupe.status, 409);
  assert.ok(dupe.body.error.fields.mobile || dupe.body.error.fields.email);

  const check = await api('POST', '/api/admin/dealers/check-duplicate', {
    token: ownerToken,
    body: { mobile: dealer1.mobile, email: 'new@example.test' },
  });
  assert.equal(check.body.duplicate, true);
  assert.ok(check.body.fields.mobile);
  assert.equal(check.body.fields.email, undefined);
});

let dealer1Password;
let dealer1Session;

test('a pending dealer cannot sign in until the invitation is accepted', async () => {
  dealer1Password = pw();
  const early = await api('POST', '/api/dealer/auth/login', { body: { identifier: dealer1.email, password: dealer1Password } });
  assert.equal(early.status, 401);

  const token = tokenFromLink(invite1.link);
  const inspect = await api('POST', '/api/account/token/inspect', { body: { token } });
  assert.equal(inspect.status, 200);
  assert.equal(inspect.body.accountType, 'dealer');
  assert.equal(inspect.body.dealerCode, dealer1.dealerCode);

  const done = await api('POST', '/api/account/token/complete', { body: { token, password: dealer1Password } });
  assert.equal(done.status, 200);
  assert.equal(done.body.activated, true);

  // The link is single use.
  assert.equal((await api('POST', '/api/account/token/complete', { body: { token, password: pw() } })).status, 400);

  // Sign in by mobile number as well as email.
  const login = await api('POST', '/api/dealer/auth/login', { body: { identifier: dealer1.mobile, password: dealer1Password } });
  assert.equal(login.status, 200);
  dealer1Session = login.body;
  assert.equal(dealer1Session.dealer.dealerCode, dealer1.dealerCode);
  assert.equal(dealer1Session.dealer.internalRemarks, undefined);

  const me = await api('GET', '/api/dealer/me', { token: dealer1Session.accessToken });
  assert.equal(me.body.dealer.id, dealer1.id);

  // A dealer token is useless on admin routes.
  assert.equal((await api('GET', '/api/admin/dealers', { token: dealer1Session.accessToken })).status, 401);
});

async function sampleWorkbook() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('T1');
  ws.addRows([
    [null, 'TEST PAINTS LTD'],
    [null, null, 'Dealers Price List'],
    [null, null, 'LIST NUMBER 01(A)'],
    [null, null, 'W.E.F. 1.01.2020'],
    ['TERMS & CONDITIONS'],
    ['1. Prices are exclusive of taxes.'],
    ['01. ALPHA Enamel'],
    ['A hard glossy enamel.'],
    ['S.No', 'Colour Name / Group', '20 Lt.', '1 Lt.'],
    ['A', 'White', 7350, 375.004],
    [null, 'SPECIAL SHADES'],
    ['B', 'Black', '5000 (25kg)', '-'],
    ['02. BETA Thinner'],
    ['S.No', 'Product Name', '5 Lt.'],
    ['A', 'Thinner', 945],
  ]);
  wb.addWorksheet('Empty').addRow(['nothing here']);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('price list import, publish and dealer visibility', async () => {
  const none = await api('GET', '/api/dealer/price-list', { token: dealer1Session.accessToken });
  assert.equal(none.status, 404);

  const file = await sampleWorkbook();
  const makeForm = (fields = {}) => {
    const form = new FormData();
    form.append('file', new Blob([file]), 'prices.xlsx');
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    return form;
  };

  const preview = await api('POST', '/api/admin/price-lists/preview', { token: ownerToken, form: makeForm() });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.sheets.length, 1);
  assert.deepEqual(
    { n: preview.body.sheets[0].listNumber, d: preview.body.sheets[0].effectiveFrom, i: preview.body.sheets[0].itemCount },
    { n: '01(A)', d: '2020-01-01', i: 3 },
  );

  const imported = await api('POST', '/api/admin/price-lists/import', {
    token: ownerToken,
    form: makeForm({ sheet: 'T1', listNumber: '01(A)', effectiveFrom: '2020-01-01' }),
  });
  assert.equal(imported.status, 201);
  const id = imported.body.id;

  // Drafts are not visible to dealers.
  assert.equal((await api('GET', '/api/dealer/price-list', { token: dealer1Session.accessToken })).status, 404);
  assert.equal((await api('POST', `/api/admin/price-lists/${id}/publish`, { token: ownerToken })).status, 200);

  const seen = await api('GET', '/api/dealer/price-list', { token: dealer1Session.accessToken });
  assert.equal(seen.status, 200);
  const [alpha, beta] = seen.body.priceList.sections;
  assert.equal(alpha.title, 'ALPHA Enamel');
  assert.equal(alpha.description, 'A hard glossy enamel.');
  assert.deepEqual(alpha.packSizes, ['20 Lt.', '1 Lt.']);
  assert.deepEqual(alpha.items.map((i) => [i.kind, i.code, i.name]), [
    ['item', 'A', 'White'],
    ['heading', null, 'SPECIAL SHADES'],
    ['item', 'B', 'Black'],
  ]);
  assert.deepEqual(alpha.items[0].prices, { '20 Lt.': 7350, '1 Lt.': 375 });
  assert.deepEqual(alpha.items[2].prices, { '20 Lt.': '5000 (25kg)' });
  assert.deepEqual(beta.items[0].prices, { '5 Lt.': 945 });
  assert.deepEqual(seen.body.priceList.terms, ['Prices are exclusive of taxes.']);
  assert.equal(seen.body.priceList.sourceFilename, undefined);

  // Published lists cannot be deleted.
  assert.equal((await api('DELETE', `/api/admin/price-lists/${id}`, { token: ownerToken })).status, 400);
});

test('suspending a dealer cuts off mobile access immediately', async () => {
  const noReason = await api('POST', `/api/admin/dealers/${dealer1.id}/status`, { token: ownerToken, body: { status: 'suspended' } });
  assert.equal(noReason.status, 400);

  const suspended = await api('POST', `/api/admin/dealers/${dealer1.id}/status`, {
    token: ownerToken,
    body: { status: 'suspended', reason: 'Payment dispute under review' },
  });
  assert.equal(suspended.body.dealer.status, 'suspended');

  // The access token issued before the suspension stops working at once.
  assert.notEqual((await api('GET', '/api/dealer/me', { token: dealer1Session.accessToken })).status, 200);
  const refresh = await api('POST', '/api/dealer/auth/refresh', { body: { refreshToken: dealer1Session.refreshToken } });
  assert.equal(refresh.status, 401);
  const login = await api('POST', '/api/dealer/auth/login', { body: { identifier: dealer1.email, password: dealer1Password } });
  assert.equal(login.status, 403);
  assert.equal(login.body.error.code, 'account_suspended');

  const reactivated = await api('POST', `/api/admin/dealers/${dealer1.id}/status`, { token: ownerToken, body: { status: 'active' } });
  assert.equal(reactivated.body.dealer.status, 'active');
  const back = await api('POST', '/api/dealer/auth/login', { body: { identifier: dealer1.email, password: dealer1Password } });
  assert.equal(back.status, 200);
  dealer1Session = back.body;
});

test('dealer app ordering, credit, payments, levels and benefits', async () => {
  const d = { token: dealer1Session.accessToken };
  const o = { token: ownerToken };
  const list = (await api('GET', '/api/dealer/price-list', d)).body.priceList;
  const [white, , black] = list.sections[0].items;
  const thinner = list.sections[1].items[0];

  // Starts at the first level with no credit.
  const start = await api('GET', '/api/dealer/rewards', d);
  assert.equal(start.status, 200);
  assert.equal(start.body.level.key, 'bronze');
  assert.deepEqual(start.body.credit, { limit: 0, used: 0, available: 0 });

  // Validation: empty order, unknown pack, credit without a limit.
  assert.equal((await api('POST', '/api/dealer/orders', { ...d, body: { items: [], paymentMethod: 'upi' } })).status, 400);
  const badPack = await api('POST', '/api/dealer/orders', {
    ...d, body: { items: [{ itemId: white.id, packSize: '999 Lt.', quantity: 1 }], paymentMethod: 'upi' },
  });
  assert.equal(badPack.body.error.code, 'price_list_changed');
  const noCredit = await api('POST', '/api/dealer/orders', {
    ...d, body: { items: [{ itemId: thinner.id, packSize: '5 Lt.', quantity: 10 }], paymentMethod: 'credit' },
  });
  assert.equal(noCredit.body.error.code, 'insufficient_credit');

  // Prices come from the server's price list, including text cells such as "5000 (25kg)".
  const placed = await api('POST', '/api/dealer/orders', {
    ...d,
    body: {
      items: [
        { itemId: white.id, packSize: '20 Lt.', quantity: 1 },
        { itemId: white.id, packSize: '20 Lt.', quantity: 1 },
        { itemId: black.id, packSize: '20 Lt.', quantity: 1 },
      ],
      paymentMethod: 'upi',
    },
  });
  assert.equal(placed.status, 201);
  const order1 = placed.body.order;
  assert.match(order1.orderNo, /^DR-\d+$/);
  assert.deepEqual([order1.subtotal, order1.gstAmount, order1.total], [19700, 3546, 23246]);
  assert.deepEqual(order1.items.map((i) => [i.code, i.quantity, i.unitPrice]), [['01A', 2, 7350], ['01B', 1, 5000]]);
  // No payment gateway: a UPI order stays due until an admin records the money.
  assert.deepEqual([order1.status, order1.payment.status], ['placed', 'due']);

  // Credit limit is set by an admin and enforced.
  const limit = await api('PUT', `/api/admin/orders/credit-limit/${dealer1.id}`, { ...o, body: { creditLimit: 30000 } });
  assert.equal(limit.body.credit.available, 30000);
  const onCredit = await api('POST', '/api/dealer/orders', {
    ...d, body: { items: [{ itemId: thinner.id, packSize: '5 Lt.', quantity: 10 }], paymentMethod: 'credit' },
  });
  assert.equal(onCredit.status, 201);
  assert.equal(onCredit.body.order.total, 11151);
  assert.ok(onCredit.body.order.payment.dueOn);
  assert.deepEqual(onCredit.body.credit, { limit: 30000, used: 11151, available: 18849 });
  const tooMuch = await api('POST', '/api/dealer/orders', {
    ...d, body: { items: [{ itemId: white.id, packSize: '20 Lt.', quantity: 3 }], paymentMethod: 'credit' },
  });
  assert.equal(tooMuch.body.error.code, 'insufficient_credit');

  // The dealer sees only their own orders.
  const mine = await api('GET', '/api/dealer/orders', d);
  assert.deepEqual(mine.body.items.map((x) => x.orderNo), [onCredit.body.order.orderNo, order1.orderNo]);
  assert.equal((await api('GET', `/api/dealer/orders/${crypto.randomUUID()}`, d)).status, 404);
  assert.equal((await api('GET', '/api/admin/orders', d)).status, 401);

  // Admin: list, review, move through the stages.
  const adminList = await api('GET', '/api/admin/orders?status=placed', o);
  assert.equal(adminList.body.counts.placed, 2);
  assert.equal(adminList.body.items[0].dealer.dealerCode, dealer1.dealerCode);
  const detail = await api('GET', `/api/admin/orders/${order1.id}`, o);
  assert.deepEqual(detail.body.order.allowedStatuses, ['confirmed', 'cancelled']);
  assert.equal(detail.body.order.items.length, 2);

  const move = (id, body) => api('POST', `/api/admin/orders/${id}/status`, { ...o, body });
  assert.equal((await move(order1.id, { status: 'delivered' })).status, 409);
  assert.equal((await move(order1.id, { status: 'cancelled' })).status, 400);
  assert.equal((await move(order1.id, { status: 'confirmed' })).status, 200);
  assert.equal((await move(order1.id, { status: 'dispatched', note: 'LR 4471, ABC Transport' })).status, 200);
  assert.equal((await move(order1.id, { status: 'delivered' })).status, 200);
  const seen = await api('GET', `/api/dealer/orders/${order1.id}`, d);
  assert.deepEqual([seen.body.order.status, seen.body.order.dispatchNote], ['delivered', 'LR 4471, ABC Transport']);

  // Recording payment frees the dealer's credit.
  const pay = (id, body) => api('POST', `/api/admin/orders/${id}/payment`, { ...o, body });
  assert.equal((await pay(onCredit.body.order.id, { status: 'paid', note: 'NEFT ref 1' })).status, 200);
  assert.equal((await api('GET', '/api/dealer/rewards', d)).body.credit.used, 0);
  assert.equal((await move(onCredit.body.order.id, { status: 'cancelled', note: 'x' })).status, 409);
  assert.equal((await api('GET', '/api/admin/orders/summary', o)).body.paymentsDue, 1);

  // Levels follow purchases (19,700 + 9,450 before tax) and the limits an owner sets.
  const badLevels = await api('PUT', '/api/admin/rewards/levels', {
    ...o, body: { levels: [{ key: 'gold', minPurchase: 900000 }] },
  });
  assert.equal(badLevels.status, 400);
  const levels = await api('PUT', '/api/admin/rewards/levels', { ...o, body: { levels: [{ key: 'gold', minPurchase: 25000 }] } });
  assert.equal(levels.status, 200);

  const mk = (levelKey, title) =>
    api('POST', '/api/admin/rewards/benefits', { ...o, body: { levelKey, kind: 'gift', title, titleHi: 'उपहार' } });
  const goldGift = (await mk('gold', 'Dinner set')).body.benefit;
  const platinumGift = (await mk('platinum', 'Trip')).body.benefit;

  const rewards = await api('GET', '/api/dealer/rewards', d);
  assert.equal(rewards.body.purchases, 29150);
  assert.equal(rewards.body.level.key, 'gold');
  assert.equal(rewards.body.nextLevel.key, 'platinum');
  assert.deepEqual(rewards.body.benefits.map((b) => [b.title, b.unlocked, b.request]), [
    ['Dinner set', true, null],
    ['Trip', false, null],
  ]);

  const ask = (id) => api('POST', `/api/dealer/benefits/${id}/request`, d);
  assert.equal((await ask(platinumGift.id)).body.error.code, 'benefit_locked');
  assert.equal((await ask(goldGift.id)).status, 201);
  assert.equal((await ask(goldGift.id)).status, 409);

  const requests = await api('GET', '/api/admin/rewards/requests?status=requested', o);
  assert.equal(requests.body.items.length, 1);
  const rid = requests.body.items[0].id;
  const decide = (body) => api('POST', `/api/admin/rewards/requests/${rid}/status`, { ...o, body });
  assert.equal((await decide({ status: 'delivered' })).status, 409);
  assert.equal((await decide({ status: 'approved' })).status, 200);
  assert.equal((await decide({ status: 'delivered' })).status, 200);
  const after = await api('GET', '/api/dealer/rewards', d);
  assert.equal(after.body.benefits[0].request.status, 'delivered');
  // A benefit that has been requested cannot be deleted, only hidden.
  assert.equal((await api('DELETE', `/api/admin/rewards/benefits/${goldGift.id}`, o)).status, 409);
  assert.equal((await api('DELETE', `/api/admin/rewards/benefits/${platinumGift.id}`, o)).status, 204);

  // The dealer can correct their own shop details; it is recorded.
  const address = (await api('GET', '/api/dealer/me', d)).body.dealer.address;
  const edited = await api('PATCH', '/api/dealer/me', { ...d, body: { address: 'Shop 14, Main Market' } });
  assert.equal(edited.body.dealer.address, 'Shop 14, Main Market');
  assert.equal((await api('PATCH', '/api/dealer/me', { ...d, body: { mobile: '12345' } })).status, 400);
  await api('PATCH', '/api/dealer/me', { ...d, body: { address } });

  const settings = await api('PUT', '/api/admin/rewards/settings', { ...o, body: { gstPercent: 18, creditDays: 45 } });
  assert.equal(settings.body.creditDays, 45);
});

test('revoking access signs the dealer out without changing status', async () => {
  const revoke = await api('POST', `/api/admin/dealers/${dealer1.id}/revoke-access`, { token: ownerToken });
  assert.equal(revoke.status, 200);
  assert.equal((await api('GET', '/api/dealer/me', { token: dealer1Session.accessToken })).status, 401);
  const refresh = await api('POST', '/api/dealer/auth/refresh', { body: { refreshToken: dealer1Session.refreshToken } });
  assert.equal(refresh.status, 401);
  const login = await api('POST', '/api/dealer/auth/login', { body: { identifier: dealer1.email, password: dealer1Password } });
  assert.equal(login.status, 200);
});

let dealer2;

test('temporary password forces a change before data is available', async () => {
  const created = await api('POST', '/api/admin/dealers', {
    token: ownerToken,
    body: dealerInput(2, { credentialMode: 'temporary_password', city: 'Jaipur', state: 'Rajasthan', pinCode: '302001' }),
  });
  assert.equal(created.status, 201);
  dealer2 = created.body.dealer;
  assert.equal(dealer2.status, 'active');
  const temp = created.body.credentials.temporaryPassword;
  assert.ok(temp.length >= 12);

  const login = await api('POST', '/api/dealer/auth/login', { body: { identifier: dealer2.email, password: temp } });
  assert.equal(login.status, 200);
  assert.equal(login.body.dealer.mustChangePassword, true);

  const gated = await api('GET', '/api/dealer/price-list', { token: login.body.accessToken });
  assert.equal(gated.status, 403);
  assert.equal(gated.body.error.code, 'password_change_required');

  const newPassword = pw();
  const changed = await api('POST', '/api/dealer/auth/change-password', {
    token: login.body.accessToken,
    body: { currentPassword: temp, newPassword },
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.dealer.mustChangePassword, false);
  assert.equal((await api('GET', '/api/dealer/price-list', { token: changed.body.accessToken })).status, 200);

  // Each dealer only ever sees their own record.
  const me = await api('GET', '/api/dealer/me', { token: changed.body.accessToken });
  assert.equal(me.body.dealer.id, dealer2.id);
});

test('editing a dealer records what changed', async () => {
  const { credentialMode, ...fields } = dealerInput(2, { city: 'Jaipur', state: 'Rajasthan', pinCode: '302001' });
  const updated = await api('PUT', `/api/admin/dealers/${dealer2.id}`, {
    token: ownerToken,
    body: { ...fields, city: 'Udaipur', pinCode: '313001', notes: 'Prefers morning deliveries' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.dealer.city, 'Udaipur');

  const clash = await api('PUT', `/api/admin/dealers/${dealer2.id}`, { token: ownerToken, body: { ...fields, mobile: dealer1.mobile } });
  assert.equal(clash.status, 409);

  const activity = await api('GET', `/api/admin/dealers/${dealer2.id}/activity`, { token: ownerToken });
  const edit = activity.body.items.find((i) => i.action === 'dealer.updated');
  assert.deepEqual(edit.changes.City, { from: 'Jaipur', to: 'Udaipur' });
  assert.ok(activity.body.items.some((i) => i.action === 'dealer.login' && i.actorType === 'dealer'));
});

test('listing supports search, filters, sorting, pagination and CSV export', async () => {
  const all = await api('GET', '/api/admin/dealers?sort=dealerCode&order=asc', { token: ownerToken });
  assert.equal(all.body.total, 2);
  assert.deepEqual(all.body.items.map((d) => d.dealerCode), [dealer1.dealerCode, dealer2.dealerCode]);

  const byCode = await api('GET', `/api/admin/dealers?q=${dealer2.dealerCode}`, { token: ownerToken });
  assert.equal(byCode.body.total, 1);
  const byState = await api('GET', '/api/admin/dealers?state=Rajasthan&status=active', { token: ownerToken });
  assert.equal(byState.body.items[0].id, dealer2.id);
  const paged = await api('GET', '/api/admin/dealers?pageSize=1&page=2', { token: ownerToken });
  assert.equal(paged.body.items.length, 1);
  assert.equal((await api('GET', '/api/admin/dealers?sort=drop%20table', { token: ownerToken })).status, 400);

  const csv = await api('GET', '/api/admin/dealers/export.csv', { token: ownerToken });
  assert.equal(csv.status, 200);
  assert.equal(csv.body.trim().split('\r\n').length, 3);

  assert.equal((await api('GET', '/api/admin/dealers/not-a-uuid', { token: ownerToken })).status, 404);
});

test('documents are type-checked, stored and removable', async () => {
  const upload = (bytes, name, type) => {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type }), name);
    form.append('kind', 'document');
    form.append('label', 'GST certificate');
    return api('POST', `/api/admin/dealers/${dealer1.id}/documents`, { token: ownerToken, form });
  };
  const fake = await upload(Buffer.from('<script>alert(1)</script>'), 'cert.pdf', 'application/pdf');
  assert.equal(fake.status, 400);
  assert.equal((await upload(Buffer.from('MZ'), 'run.exe', 'application/x-msdownload')).status, 400);

  const ok = await upload(Buffer.from('%PDF-1.4\n%test\n'), 'cert.pdf', 'application/pdf');
  assert.equal(ok.status, 201);
  const list = await api('GET', `/api/admin/dealers/${dealer1.id}/documents`, { token: ownerToken });
  assert.equal(list.body.items.length, 1);

  const id = ok.body.document.id;
  const download = await api('GET', `/api/admin/dealers/${dealer1.id}/documents/${id}/download`, { token: ownerToken });
  assert.equal(download.status, 200);
  // A document cannot be reached through another dealer's URL.
  assert.equal((await api('GET', `/api/admin/dealers/${dealer2.id}/documents/${id}/download`, { token: ownerToken })).status, 404);
  assert.equal((await api('DELETE', `/api/admin/dealers/${dealer1.id}/documents/${id}`, { token: ownerToken })).status, 204);
});

test('role-based access: admins cannot manage admin users', async () => {
  const created = await api('POST', '/api/admin/users', {
    token: ownerToken,
    body: { name: 'Second Admin', email: 'admin2@example.test', role: 'admin' },
  });
  assert.equal(created.status, 201);
  const password = pw();
  const set = await api('POST', '/api/account/token/complete', {
    body: { token: tokenFromLink(created.body.credentials.link), password },
  });
  assert.equal(set.body.accountType, 'admin');

  const login = await api('POST', '/api/admin/auth/login', { body: { email: 'admin2@example.test', password } });
  assert.equal(login.status, 200);
  assert.equal((await api('GET', '/api/admin/dealers', { token: login.body.accessToken })).status, 200);
  assert.equal((await api('GET', '/api/admin/users', { token: login.body.accessToken })).status, 403);

  // Disabling the admin invalidates the token they already hold.
  const disabled = await api('PATCH', `/api/admin/users/${created.body.admin.id}`, { token: ownerToken, body: { isActive: false } });
  assert.equal(disabled.body.admin.isActive, false);
  assert.equal((await api('GET', '/api/admin/dealers', { token: login.body.accessToken })).status, 401);

  // The only owner cannot be demoted or disabled.
  const me = await api('GET', '/api/admin/auth/me', { token: ownerToken });
  assert.equal((await api('PATCH', `/api/admin/users/${me.body.admin.id}`, { token: ownerToken, body: { isActive: false } })).status, 400);
});

test('dashboard, reports and audit trail reflect what happened', async () => {
  const dash = await api('GET', '/api/admin/dashboard', { token: ownerToken });
  assert.equal(dash.status, 200);
  assert.equal(dash.body.counts.total, 2);
  assert.equal(dash.body.counts.active, 2);
  assert.equal(dash.body.registrationTrend.length, 12);
  assert.equal(dash.body.registrationTrend.at(-1).count, 2);
  assert.equal(dash.body.loginActivity.length, 14);

  const reports = await api('GET', '/api/admin/reports', { token: ownerToken });
  assert.equal(reports.status, 200);
  assert.deepEqual(reports.body.byState.map((s) => s.label).sort(), ['Delhi', 'Rajasthan']);

  const logs = await api('GET', '/api/admin/audit-logs?pageSize=100', { token: ownerToken });
  const actions = new Set(logs.body.items.map((l) => l.action));
  for (const expected of [
    'admin.login', 'dealer.created', 'dealer.account_activated', 'dealer.suspended', 'dealer.activated',
    'dealer.access_revoked', 'dealer.updated', 'dealer.login', 'price_list.imported', 'price_list.published', 'admin.created',
  ]) {
    assert.ok(actions.has(expected), `missing audit action ${expected}`);
  }
  const filtered = await api('GET', '/api/admin/audit-logs?category=price_list', { token: ownerToken });
  assert.ok(filtered.body.items.every((l) => l.action.startsWith('price_list.')));
});

test('logout ends the admin session', async () => {
  assert.equal((await api('POST', '/api/admin/auth/logout', { cookie: ownerCookie })).status, 204);
  assert.equal((await api('POST', '/api/admin/auth/refresh', { cookie: ownerCookie })).status, 401);
});

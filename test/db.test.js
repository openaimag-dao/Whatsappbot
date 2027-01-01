import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { FileArchive, PgArchive, PgStore } from '../src/db.js';
import { SalesBot } from '../src/bot.js';
import { Store } from '../src/store.js';
import { loadCatalog } from '../src/catalog.js';
import { config } from '../src/config.js';
import { createApp } from '../src/app.js';

const catalog = loadCatalog(new URL('../data/catalog.json', import.meta.url).pathname);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bot-'));
const PG = process.env.TEST_DATABASE_URL;

test('архив в папке: сохранить, найти по заявке, отдать файл', async () => {
  const a = new FileArchive(tmp());
  const id1 = await a.save({ kind: 'kp', number: 'КП-0101-01', orderNumber: 1001, filename: 'КП-0101-01.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-1') });
  await a.save({ kind: 'kp', number: 'КП-0101-02', orderNumber: 1002, filename: 'КП-0101-02.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-2') });
  assert.deepEqual((await a.list()).map((d) => d.number), ['КП-0101-02', 'КП-0101-01']);
  assert.deepEqual((await a.list({ orderNumber: 1001 })).map((d) => d.id), [id1]);
  assert.equal((await a.get(id1)).content.toString(), '%PDF-1');
  assert.equal(await a.get('999'), null);
});

test('бот кладёт в архив КП, счёт, накладную и черновик ЭСФ', async () => {
  const archive = new FileArchive(tmp());
  const sent = [];
  const channel = {
    text: async (to, body) => sent.push({ to, body }), buttons: async (to, body, buttons) => sent.push({ to, body, buttons }),
    list: async () => {}, document: async (to, pdf, filename) => sent.push({ to, filename }),
  };
  const shop = { ...config.shop, managerPhone: '70000000000' };
  const store = new Store(null);
  const company = { ...config.sellers.bereke, stampPath: '' };
  const bot = new SalesBot({ channel, store, catalog, shop, company, sellers: { bereke: company }, archive, logger: { error() {} } });
  const say = (m, from = '77010001122') => bot.handle({ from, ...m });
  await say({ text: 'Изолятор ШФ-20Г 40 шт' });
  await say({ replyId: 'checkout' });
  await say({ text: 'ТОО Энерго, Шымкент, БИН 060340007296' });
  const order = store.data.orders[0];
  await say({ replyId: `agree:${order.number}|${order.kp.number}` });
  await say({ text: `оплачено ${order.number}` }, shop.managerPhone);
  const docs = await archive.list({ orderNumber: order.number });
  assert.deepEqual(docs.map((d) => d.kind).sort(), ['esf', 'invoice', 'kp', 'waybill']);
  assert.equal(order.documents.length, 4);
  const kp = docs.find((d) => d.kind === 'kp');
  assert.equal((await archive.get(kp.id)).content.subarray(0, 4).toString(), '%PDF');
});

test('документы по ссылке: /documents и /documents/<id> только с ADMIN_TOKEN', async () => {
  const archive = new FileArchive(tmp());
  const id = await archive.save({ kind: 'invoice', number: '0101-01', orderNumber: 1001, filename: 'Счет_0101-01.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-x') });
  const { app } = createApp({ ...config, adminToken: 'secret', simulatorEnabled: false }, { catalog, store: new Store(null), archive, assistant: null, ekt: null, spec: null, procurement: null, whatsapp: {} });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/documents`)).status, 403);
    const list = await (await fetch(`${base}/documents?token=secret&order=1001`)).json();
    assert.equal(list[0].filename, 'Счет_0101-01.pdf');
    const file = await fetch(`${base}/documents/${id}?token=secret`);
    assert.equal(file.headers.get('content-type'), 'application/pdf');
    assert.equal(await file.text(), '%PDF-x');
    assert.equal((await fetch(`${base}/documents/77?token=secret`)).status, 404);
  } finally {
    server.close();
  }
});

// --- PostgreSQL: запускается, если задан TEST_DATABASE_URL (на пустой тестовой базе) ---
test('PostgreSQL: перенос из файла, запись, перезапуск, заявки в таблице, ежедневная копия', { skip: !PG && 'нет TEST_DATABASE_URL' }, async () => {
  const pool = new pg.Pool({ connectionString: PG });
  try {
    await pool.query('drop table if exists bot_state, bot_state_history, orders, documents');
    const file = path.join(tmp(), 'db.json');
    fs.writeFileSync(file, JSON.stringify({ sessions: {}, orders: [{ number: 1001, status: 'kp_sent', phone: '7701', name: 'ТОО А', kp: { number: 'КП-0101-01', total: 1160 } }], lastBackupDay: null, lastOrderNumber: 1001, counters: { 'kp-20270101': 1 } }));
    const day = (d) => () => new Date(d);
    const s1 = await PgStore.open(pool, { importFile: file, now: day('2027-01-01T10:00:00+05:00') });
    assert.equal(s1.imported, file);
    assert.equal((await pool.query('select count(*)::int as n from orders')).rows[0].n, 1);

    const o = s1.createOrder({ phone: '7702', name: 'ТОО Б', status: 'new', items: [] });
    assert.equal(o.number, 1002, 'счётчик заявок перенесён');
    s1.save();
    await s1.flushed();

    // Перезапуск: данные читаются из базы, файл больше не нужен
    fs.rmSync(file);
    const s2 = await PgStore.open(pool, { importFile: file, now: day('2027-01-02T10:00:00+05:00') });
    assert.equal(s2.imported, undefined);
    assert.equal(s2.data.orders.length, 2);
    assert.deepEqual(s2.next('kp', new Date('2027-01-01T12:00:00')), { mmdd: '0101', nn: '02' }, 'нумерация КП продолжается');
    s2.order(1002).status = 'invoice_sent';
    s2.save();
    await s2.flushed();
    const rows = (await pool.query('select number, status, name from orders order by number')).rows;
    assert.deepEqual(rows, [{ number: 1001, status: 'kp_sent', name: 'ТОО А' }, { number: 1002, status: 'invoice_sent', name: 'ТОО Б' }]);
    const days = (await pool.query('select day::text from bot_state_history order by day')).rows.map((r) => r.day);
    assert.deepEqual(days, ['2027-01-01', '2027-01-02'], 'одна копия в день');

    // Архив в базе
    const a = new PgArchive(pool);
    const id = await a.save({ kind: 'kp', number: 'КП-0102-01', orderNumber: 1002, filename: 'КП-0102-01.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-pg') });
    assert.equal((await a.list({ orderNumber: 1002 }))[0].id, String(id));
    assert.equal((await a.get(id)).content.toString(), '%PDF-pg');
  } finally {
    await pool.end();
  }
});

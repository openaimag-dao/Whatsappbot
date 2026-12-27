import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SalesBot } from '../src/bot.js';
import { Store } from '../src/store.js';
import { loadCatalog } from '../src/catalog.js';
import { config } from '../src/config.js';
import { Procurement, pickSuppliers, priceFromSupplier, rfqEmail, rfqTag } from '../src/procurement.js';
import { buildRaw, emailOf, messageText } from '../src/mail.js';

const catalog = loadCatalog(new URL('../data/catalog.json', import.meta.url).pathname);
const shop = { name: 'AIMAG ELECTRIC', currency: '₸', phone: '+7 705 615-17-17', hours: 'Пн–Пт', managerPhone: '70000000000' };
const PHONE = '77010001122';
const pricing = { targetMargin: 0.2, deliveryPct: 0.05, maxSuppliers: 5 };

test('цена от поставщика: без НДС + доставка + наценка, затем НДС', () => {
  const p = priceFromSupplier({ price: 116000, vatIncluded: true, qty: 2, deliveryShare: null }, pricing);
  assert.equal(p.costNet, 100000);
  assert.equal(p.delivery, 5000); // 5% от закупки без НДС
  assert.equal(p.landed, 105000);
  assert.equal(p.priceVat, 146160); // 105000 × 1.2 × 1.16
  // Доставка, названная поставщиком (без НДС, на всю позицию), делится на количество
  const q = priceFromSupplier({ price: 100000, vatIncluded: false, qty: 2, deliveryShare: 3000 }, pricing);
  assert.equal(q.delivery, 1500);
  assert.equal(q.priceVat, Math.round(101500 * 1.2 * 1.16));
});

test('поставщики: сначала по ключевым словам, затем общие, не больше max', () => {
  const list = [
    { email: 'a@x.kz', name: 'Кабель-А', keywords: ['кабель', 'провод'] },
    { email: 'b@x.kz', name: 'Разъединители', keywords: ['рлнд'] },
    { email: 'c@x.kz', name: 'Общий', keywords: [] },
    { email: 'd@x.kz', name: 'Выключен', keywords: [], disabled: true },
  ];
  const items = [{ title: 'Разъединитель РЛНД-10/1000 У1' }];
  assert.deepEqual(pickSuppliers(list, items).map((s) => s.name), ['Разъединители', 'Общий']);
  assert.deepEqual(pickSuppliers(list, items, 1).map((s) => s.name), ['Разъединители']);
});

test('письмо-запрос: тег в теме, позиции, только телефон в подписи', () => {
  const { subject, text } = rfqEmail({ orderNumber: 1023, items: [{ title: 'РЛНД-10/1000', qty: 2, unit: 'шт', sku: '' }], shop });
  assert.equal(subject, `Запрос цены ${rfqTag(1023)}: 1 поз.`);
  assert.match(text, /1\. РЛНД-10\/1000 — 2 шт/);
  assert.match(text, /\+7 705 615-17-17/);
  assert.doesNotMatch(text, /@|www\./);
});

test('Gmail: письмо с кириллицей, разбор ответа, адрес отправителя', () => {
  const raw = Buffer.from(buildRaw({ to: 'a@x.kz', subject: 'Запрос RFQ-1', text: 'Цена?' }), 'base64url').toString();
  assert.match(raw, /Subject: =\?UTF-8\?B\?/);
  assert.match(raw, /Content-Type: text\/plain; charset=UTF-8/);
  const b64 = (t) => Buffer.from(t).toString('base64url');
  const payload = { parts: [{ mimeType: 'text/html', body: { data: b64('<p>HTML</p>') } }, { mimeType: 'text/plain', body: { data: b64('Цена 180000') } }] };
  assert.equal(messageText(payload), 'Цена 180000');
  assert.equal(messageText({ mimeType: 'text/html', body: { data: b64('Цена<br>есть') } }).trim(), 'Цена\nесть');
  assert.equal(emailOf('"Электро" <Sales@Electro.KZ>'), 'sales@electro.kz');
});

// Почта и разбор ответа без сети: письма лежат в массиве, «Claude» читает JSON из текста письма.
function setup({ withMail = true } = {}) {
  const sent = [];
  const outbox = [];
  const inbox = [];
  const channel = {
    text: async (to, body) => sent.push({ to, type: 'text', body }),
    buttons: async (to, body, buttons) => sent.push({ to, type: 'buttons', body, buttons }),
    list: async (to, body, _b, rows) => sent.push({ to, type: 'list', body, rows }),
    document: async (to, pdf, filename) => sent.push({ to, type: 'document', pdf, filename }),
  };
  const mailer = {
    enabled: withMail,
    send: async (m) => outbox.push(m),
    search: async (q) => inbox.filter((m) => q.includes(m.subject.match(/RFQ-\d+/)[0])),
  };
  const reader = { read: async (_items, text) => JSON.parse(text) };
  const store = new Store(null);
  const procurement = new Procurement({ store, mailer, reader, shop, pricing, now: () => new Date('2026-12-25T10:00:00') });
  const company = { ...config.sellers.bereke, stampPath: '' };
  const bot = new SalesBot({ channel, store, catalog, shop, company, sellers: { bereke: company }, procurement, now: () => new Date('2026-12-25T10:00:00'), logger: { error() {} } });
  const order = store.createOrder({
    phone: PHONE, name: 'ТОО Тест', city: 'Актобе', seller: 'bereke', status: 'new',
    items: [
      { id: 'cat-1', title: 'Кабель ВВГнг(А) 5х2,5', qty: 100, unit: 'м', price: 1100, priceVat: 1276, inStock: true, source: 'catalog' },
      { id: 'spec-1', title: 'Разъединитель РЛНД-10/1000 У1', qty: 2, unit: 'шт', price: 0, priceVat: 0, inStock: false, source: 'spec' },
    ],
  });
  const manager = (text) => bot.handle({ from: shop.managerPhone, text });
  return { bot, store, sent, outbox, inbox, order, manager, procurement };
}

const offer = (supplier, price, extra = {}) =>
  JSON.stringify({ supplier, delivery: 0, currency: 'KZT', items: [{ index: 0, price, vatIncluded: true, unit: 'шт', available: true, leadDays: 10, comment: '', ...extra }] });

test('нет цены → письма поставщикам → ответы с почты → черновик → «ок» → КП с позицией под заказ', async () => {
  const { bot, sent, outbox, inbox, order, manager, procurement } = setup();
  await manager('поставщик sales@rlnd.kz Разъединители КЗ; рлнд, разъединитель');
  await manager('поставщик info@electro.kz Электро-Опт');
  assert.equal(procurement.suppliers().length, 2);

  await bot.requestQuotes(order);
  assert.deepEqual(outbox.map((m) => m.to), ['sales@rlnd.kz', 'info@electro.kz']);
  assert.match(outbox[0].subject, /RFQ-\d+/);
  assert.match(outbox[0].text, /Разъединитель РЛНД-10\/1000 У1 — 2 шт/);
  assert.doesNotMatch(outbox[0].text, /Кабель/, 'позиции с ценой не запрашиваем');
  assert.match(sent.at(-1).body, /запрос цен на 1 поз\. отправлен: Разъединители КЗ, Электро-Опт/);

  const tag = rfqTag(order.number);
  inbox.push({ id: 'm1', from: 'Электро <info@electro.kz>', subject: `Re: Запрос цены ${tag}`, text: offer('', 232000) });
  inbox.push({ id: 'm2', from: 'sales@rlnd.kz', subject: `RE: Запрос цены ${tag}`, text: offer('', 220400, { leadDays: 14, comment: 'аналог РЛНД-10/1000 УХЛ1' }) });
  assert.equal(await bot.checkSupplierMail(), 1);
  assert.equal(await bot.checkSupplierMail(), 0, 'письмо разбирается один раз');

  const draft = sent.findLast((m) => m.to === shop.managerPhone).body;
  assert.match(draft, /ответы поставщиков \(2 из 2\)/);
  assert.match(draft, /Разъединители КЗ \(лучшее из 2\)/);
  // 220400 с НДС → 190000 без НДС + 5% доставка = 199500 × 1.2 × 1.16
  assert.match(draft, /277 704,00 ₸/);
  assert.match(draft, /14 дн\./);
  assert.match(draft, new RegExp(`«ок ${order.number}»`));
  assert.ok(!sent.some((m) => m.to === PHONE), 'клиенту до подтверждения ничего не уходит');

  await manager(`ок ${order.number}`);
  const item = order.items[1];
  assert.equal(item.priceVat, 277704);
  assert.equal(item.leadDays, 14);
  assert.equal(item.source, 'supplier');
  assert.equal(item.quote.costVat, 231420); // (190000 + 9500) × 1.16
  assert.equal(order.supplierDraft, undefined);
  const kp = sent.find((m) => m.to === PHONE && m.type === 'document');
  assert.ok(kp, 'КП ушло клиенту');
  assert.equal(order.kp.lines.length, 2);
  assert.equal(order.kp.lines[1].leadTime, '14 дн.');
  assert.match(sent.findLast((m) => m.to === shop.managerPhone).body, /дополнено \(1 поз\. под заказ\)/);
});

test('ответ по телефону: «ответ <номер> …» без почты', async () => {
  const { sent, order, manager } = setup({ withMail: false });
  await manager(`ответ ${order.number} ${offer('ТОО Энергия', 200000)}`);
  const draft = sent.findLast((m) => m.to === shop.managerPhone).body;
  assert.match(draft, /ТОО Энергия: закупка 172 413,79 без НДС/);
  assert.ok(order.supplierDraft);
  await manager('поставщики');
  assert.match(sent.at(-1).body, /Список поставщиков пуст/);
});

test('валюта не тенге — черновика нет, менеджер пересчитывает', async () => {
  const { sent, order, manager } = setup({ withMail: false });
  await manager(`ответ ${order.number} ${JSON.stringify({ supplier: 'ООО Рос', delivery: 0, currency: 'RUB', items: [{ index: 0, price: 30000, vatIncluded: true, unit: 'шт', available: true, leadDays: 20, comment: '' }] })}`);
  assert.match(sent.at(-1).body, /не в тенге/);
  assert.equal(order.supplierDraft, undefined);
});

test('после счёта черновик не применяется', async () => {
  const { sent, order, manager } = setup({ withMail: false });
  await manager(`ответ ${order.number} ${offer('ТОО Энергия', 200000)}`);
  order.invoice = { number: '1225-01' };
  await manager(`ок ${order.number}`);
  assert.match(sent.at(-1).body, /уже выставлен счёт/);
  assert.equal(order.items[1].priceVat, 0);
});

test('OfferReader: запрос к Claude со схемой и номера позиций с нуля', async () => {
  const { OfferReader } = await import('../src/procurement.js');
  let req;
  const client = {
    beta: {
      messages: {
        create: async (r) => {
          req = r;
          const out = { supplier_name: 'ТОО Энергия', delivery_cost: 5000, currency: 'KZT', items: [
            { position: 1, price: 200000, vat: 'not_stated', unit: 'шт', available: true, lead_days: 7, comment: '' },
            { position: 9, price: 1, vat: 'with', unit: 'шт', available: true, lead_days: 0, comment: 'лишняя' },
          ] };
          return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(out) }] };
        },
      },
    },
  };
  const r = await new OfferReader({ model: 'claude-opus-5-5', client }).read([{ title: 'РЛНД-10/1000', qty: 2, unit: 'шт' }], 'Цена 200 000 с НДС, 7 дней');
  assert.equal(req.output_config.format.type, 'json_schema');
  assert.match(req.messages[0].content[0].text, /1\. РЛНД-10\/1000 — 2 шт[\s\S]*Цена 200 000/);
  assert.deepEqual(r.items, [{ index: 0, price: 200000, vatIncluded: true, vatStated: false, unit: 'шт', available: true, leadDays: 7, comment: '' }]);
  assert.equal(r.supplier, 'ТОО Энергия');
  assert.equal(r.delivery, 5000);
});

test('список текстом → оформление одним сообщением → письма по позициям без цены', async () => {
  const { bot, store, outbox, manager } = setup();
  await manager('поставщик sales@rlnd.kz Разъединители КЗ; рлнд');
  const say = (m) => bot.handle({ from: '77019998877', ...m });
  await say({ text: 'Изолятор ШФ-20Г 40 шт\nРазъединитель РЛНД-10/1000 — 2 шт' });
  await say({ replyId: 'checkout' });
  await say({ text: 'ТОО Энерго, Шымкент' });
  const order = store.data.orders.at(-1);
  assert.equal(order.phone, '77019998877');
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].to, 'sales@rlnd.kz');
  assert.match(outbox[0].text, /РЛНД-10\/1000 — 2 шт/);
  assert.doesNotMatch(outbox[0].text, /ШФ-20Г/);
});

test('черновик показывает допущения: НДС не указан, доставка не названа', async () => {
  const { sent, order, manager } = setup({ withMail: false });
  await manager(`ответ ${order.number} ${offer('ТОО Энергия', 200000, { vatStated: false })}`);
  assert.match(sent.at(-1).body, /⚠️ НДС не указан — считаю, что цена с НДС; доставка не названа — 5% от закупа/);
  await manager(`ответ ${order.number} ${JSON.stringify({ supplier: 'ТОО Свет', delivery: 11600, currency: 'KZT', items: [{ index: 0, price: 150000, vatIncluded: false, vatStated: true, unit: 'шт', available: true, leadDays: 3, comment: '' }] })}`);
  const body = sent.at(-1).body;
  assert.match(body, /ТОО Свет \(лучшее из 2\)/);
  assert.match(body, /доставка 5 000,00/); // 11 600 с НДС на 2 шт → 10 000 без НДС → 5 000 на шт
  assert.doesNotMatch(body.split('ТОО Свет')[1].split('\n•')[0], /⚠️/);
});

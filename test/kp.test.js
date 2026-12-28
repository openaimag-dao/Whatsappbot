import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parsePrice, SalesBot } from '../src/bot.js';
import { Store } from '../src/store.js';
import { loadCatalog } from '../src/catalog.js';
import { amountInWords, numberToWords, vatIncluded } from '../src/money.js';
import { matchEkt, parseEktSearch, priceFromEkt } from '../src/ekt.js';
import { config } from '../src/config.js';
import { formatPhone } from '../src/documents.js';

const catalog = loadCatalog(new URL('../data/catalog.json', import.meta.url).pathname);
const shop = { name: 'Тест', currency: '₸', phone: '+7 700 000-00-00', hours: 'Пн–Пт', managerPhone: '70000000000' };
const ektItems = parseEktSearch(fs.readFileSync(new URL('./fixtures/ekt-search.md', import.meta.url), 'utf8'));
const pricing = { ektUndercut: 0.05, ektDiscount: 0.2, ektDiscountByCategory: {}, minMargin: 0.1 };
const PHONE = '77010001122';

test('сумма прописью и НДС как в счёте AIMAG', () => {
  assert.equal(amountInWords(34565700), 'Тридцать четыре миллиона пятьсот шестьдесят пять тысяч семьсот тенге 00 тиын');
  assert.equal(vatIncluded(34565700), 4767682.76);
  assert.equal(numberToWords(21002), 'двадцать одна тысяча два');
  assert.equal(numberToWords(1000000), 'один миллион');
  assert.equal(amountInWords(1277.5), 'Одна тысяча двести семьдесят семь тенге 50 тиын');
});

test('ekt.kz: разбор поиска, подбор и цена −5%', () => {
  assert.equal(ektItems.length, 9);
  const noPrice = ektItems.find((i) => i.title.startsWith('ВВГ нг LS 3х2,5'));
  assert.equal(noPrice.price, 0);
  assert.equal(noPrice.onOrder, true);

  const found = matchEkt('кабель ВВГнг 5х2,5', ektItems);
  assert.deepEqual(found.map((i) => i.price), [1344, 1407]);
  assert.equal(found[0].unit, 'м');

  const q = priceFromEkt(found[0], pricing);
  assert.equal(q.priceVat, 1277); // 1344 × 0.95
  assert.equal(q.margin, 0.19); // 1277 / (1344 × 0.8) − 1
  assert.equal(q.needsApproval, false);
  assert.equal(priceFromEkt(found[0], { ...pricing, ektDiscount: 0.1 }).needsApproval, true);
});

function setup({ approveAll = false, discount = 0.2, sellers = null, store: givenStore = null, now = '2026-10-17T10:00:00' } = {}) {
  const sent = [];
  const channel = {
    text: async (to, body) => sent.push({ to, type: 'text', body }),
    buttons: async (to, body, buttons) => sent.push({ to, type: 'buttons', body, buttons }),
    list: async (to, body, button, rows) => sent.push({ to, type: 'list', body, rows }),
    document: async (to, pdf, filename, caption) => sent.push({ to, type: 'document', pdf, filename, caption }),
  };
  const ekt = {
    enabled: true,
    search: async (q) =>
      matchEkt(q, ektItems)
        .filter((i) => i.price > 0)
        .map((i) => ({ ...i, quote: priceFromEkt(i, { ...pricing, ektDiscount: discount }) })),
  };
  const store = givenStore ?? new Store(null);
  const company = { ...config.sellers.aimag, stampPath: '' };
  const bot = new SalesBot({ channel, store, catalog, shop, ekt, company, sellers, pricing, approveAll, now: () => new Date(now), logger: { error() {} } });
  return { store, sent, say: (m, from = PHONE) => bot.handle({ from, ...m }) };
}

async function orderFromEkt(say, sent) {
  await say({ text: 'кабель ввгнг (а) 5х2,5 гост ekt' });
  const list = sent.at(-1);
  assert.equal(list.type, 'list');
  assert.match(list.body, /партнёра-поставщика/);
  const row = list.rows[0];
  await say({ replyId: row.id });
  await say({ replyId: `add:${row.id.slice(5)}` });
  await say({ text: '100' });
  await say({ replyId: 'checkout' });
  await say({ text: 'ТОО Тест, Актобе' });
}

test('ekt.kz → заявка → КП в PDF → «Согласен» → счёт', async () => {
  const { store, sent, say } = setup();
  await orderFromEkt(say, sent);

  const order = store.data.orders[0];
  assert.equal(order.status, 'kp_sent');
  assert.equal(order.kp.number, 'КП-1017-01');
  assert.equal(order.kp.total, 127700);
  const kp = sent.find((m) => m.type === 'document' && m.to === PHONE);
  assert.equal(kp.filename, 'КП-1017-01.pdf');
  assert.equal(kp.pdf.subarray(0, 4).toString(), '%PDF');
  assert.ok(sent.some((m) => m.type === 'document' && m.to === shop.managerPhone), 'КП уходит и менеджеру');
  const offer = sent.findLast((m) => m.to === PHONE && m.type === 'buttons');
  assert.match(offer.body, /127 700,00 ₸/);

  await say({ replyId: offer.buttons[0].id });
  assert.match(sent.at(-1).body, /реквизиты/);
  await say({ text: 'БИН 060340007296, ТОО «Тест», г. Актобе, ул. Бурабай, 139Б' });

  assert.equal(order.status, 'invoice_sent');
  assert.equal(order.invoice.number, '1017-01');
  assert.equal(order.buyer.text, 'БИН 060340007296, ТОО «Тест», г. Актобе, ул. Бурабай, 139Б');
  const inv = sent.findLast((m) => m.type === 'document' && m.to === PHONE);
  assert.equal(inv.filename, 'Счет_1017-01.pdf');

  // Оплата → накладная + черновик ЭСФ менеджеру, из тех же строк, что счёт
  await say({ text: `оплачено ${order.number}` }, shop.managerPhone);
  assert.equal(order.status, 'paid');
  assert.equal(order.waybill.number, '1017-01');
  const wb = sent.find((m) => m.filename === 'Накладная_1017-01.pdf');
  assert.equal(wb.to, shop.managerPhone);
  assert.equal(wb.pdf.subarray(0, 4).toString(), '%PDF');
  const esf = JSON.parse(sent.find((m) => m.filename === 'ЭСФ_черновик_1017-01.txt').pdf.toString());
  assert.equal(esf.buyer.tin, '060340007296');
  assert.equal(esf.totals.sumTotal, 127700);
  assert.equal(esf.totals.vatSum, vatIncluded(127700));
  assert.equal(esf.items[0].vatRate, 16);
  assert.equal(esf.warnings.length, 0);
  await say({ text: `оплачено ${order.number}` }, shop.managerPhone);
  assert.match(sent.at(-1).body, /уже сделана/);
});

test('низкая прибыль: КП только после «ок <номер>» менеджера', async () => {
  const { store, sent, say } = setup({ discount: 0.1 });
  await orderFromEkt(say, sent);
  const order = store.data.orders[0];
  assert.equal(order.status, 'awaiting_approval');
  assert.ok(!sent.some((m) => m.type === 'document' && m.to === PHONE), 'клиенту КП ещё не уходит');
  assert.match(sent.findLast((m) => m.to === shop.managerPhone).body, new RegExp(`ок ${order.number}`));

  await say({ text: `ок ${order.number}` }, shop.managerPhone);
  assert.equal(order.status, 'kp_sent');
  assert.ok(sent.some((m) => m.type === 'document' && m.to === PHONE));
});

const BEREKE = { key: 'bereke', brand: 'BEREKE', tagline: '', name: 'ИП «Bereke»', idLabel: 'БИН', iin: '050404601141', director: 'Тест', address: 'Шымкент', phone: '+7 705 615-17-17', bank: 'Банк', bik: 'BIK', iik: 'KZ00', knp: '710', stampPath: '' };

test('«береке <номер>»: КП перевыставляется от Bereke, счёт тоже от Bereke', async () => {
  const sellers = { aimag: { ...config.sellers.aimag, stampPath: '' }, bereke: BEREKE };
  const { store, sent, say } = setup({ sellers });
  await orderFromEkt(say, sent);
  const order = store.data.orders[0];
  assert.equal(order.seller, 'aimag');

  await say({ text: `береке ${order.number}` }, shop.managerPhone);
  assert.equal(order.seller, 'bereke');
  assert.equal(order.kp.seller, 'bereke');
  assert.equal(order.kp.number, 'КП-1017-02');
  assert.match(sent.findLast((m) => m.to === shop.managerPhone && m.type === 'text').body, /перевыставлено от ИП «Bereke»/);
  const kpPdf = sent.findLast((m) => m.type === 'document' && m.to === PHONE).pdf;
  assert.equal(kpPdf.subarray(0, 4).toString(), '%PDF');

  const offer = sent.findLast((m) => m.to === PHONE && m.type === 'buttons');
  await say({ replyId: offer.buttons[0].id });
  await say({ text: 'БИН 060340007296, ТОО «Тест», г. Актобе' });
  assert.equal(order.status, 'invoice_sent');
  await say({ text: `аймаг ${order.number}` }, shop.managerPhone);
  assert.equal(order.seller, 'bereke', 'после счёта продавец не меняется');
});

test('Bereke не настроена — понятный ответ менеджеру', async () => {
  const { store, sent, say } = setup();
  await orderFromEkt(say, sent);
  await say({ text: `береке ${store.data.orders[0].number}` }, shop.managerPhone);
  assert.match(sent.at(-1).body, /не заданы/);
});

test('память цен: вторая заявка получает цену из прошлого КП и пересчёт прибыли', async () => {
  const store = new Store(null);
  const first = setup({ store });
  await orderFromEkt(first.say, first.sent);
  const key = SalesBot.priceKey(store.data.orders[0].items[0]);
  assert.equal(store.quoted(key).priceVat, 1277);
  assert.equal(store.quoted(key).kp, 'КП-1017-01');

  // Цену в прошлом КП дали ниже — новая заявка должна получить её же, а прибыль пересчитаться.
  store.quoted(key, { ...store.quoted(key), priceVat: 1150 });
  const second = setup({ store, now: '2026-10-20T10:00:00' });
  await orderFromEkt((m, from = '77019998877') => second.say(m, from), second.sent);
  const order = store.data.orders[1];
  assert.equal(order.items[0].priceVat, 1150);
  assert.equal(order.items[0].priceFromKp.kp, 'КП-1017-01');
  assert.equal(order.items[0].quote.margin, 0.07); // 1150 / (1344 × 0.8) − 1
  assert.equal(order.status, 'awaiting_approval', 'прибыль ниже минимума — на подтверждение');
  assert.match(second.sent.findLast((m) => m.to === shop.managerPhone).body, /Цены из прошлых КП[\s\S]*КП-1017-01/);
});

test('память цен: старше PRICE_MEMORY_DAYS не используется', async () => {
  const store = new Store(null);
  const first = setup({ store });
  await orderFromEkt(first.say, first.sent);
  const key = SalesBot.priceKey(store.data.orders[0].items[0]);
  store.quoted(key, { ...store.quoted(key), priceVat: 1150 });
  const later = setup({ store, now: '2026-12-01T10:00:00' });
  await orderFromEkt((m, from = '77019998877') => later.say(m, from), later.sent);
  assert.equal(store.data.orders[1].items[0].priceVat, 1277);
});

test('продавец по умолчанию — ИП Bereke с реквизитами, в документах только телефон', async () => {
  assert.equal(config.defaultSeller, 'bereke');
  const b = config.company;
  assert.equal(b.name, 'ИП Bereke');
  assert.equal(`${b.idLabel} ${b.iin}`, 'БИН 050404601141');
  assert.equal(b.address, 'г. Шымкент, ул. Кайтпас, 285/1');
  assert.equal(b.bank, 'АО «Home Credit Bank» (ДБ АО «ForteBank»)');
  assert.equal(b.bik, 'INLMKZKA');
  assert.equal(b.iik, 'KZ53886A220121015657');
  assert.equal(b.kbe, '19');
  for (const s of Object.values(config.sellers)) {
    assert.equal(s.phone, '+7 705 615-17-17');
    assert.equal(s.email, undefined);
    assert.equal(s.site, undefined);
  }
  const src = fs.readFileSync(new URL('../src/documents.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /www\.aimag\.kz|@|email|company\.site/, 'в КП и счёте нет сайта и email');
});

test('номер клиента в КП — в блоке покупателя, в удобном виде', () => {
  assert.equal(formatPhone('+77010001122'), '+7\u00a0701\u00a0000-11-22');
  assert.equal(formatPhone('12345'), '12345');
});

test('разбор цены из команды менеджера', () => {
  assert.deepEqual(parsePrice('1 500'), { value: 1500, noVat: false });
  assert.deepEqual(parsePrice('1200,50 без ндс 15%', true), { value: 1200.5, noVat: true, markup: 0.15 });
  assert.equal(parsePrice('12 500 000 тг').value, 12500000);
  for (const bad of ['1.500', '0', 'abc', '100 15%', '15 20']) assert.equal(parsePrice(bad), null, bad);
});

test('менеджер ставит цены → новое КП; старое «Согласен» не действует, счёт — по отправленному КП', async () => {
  const { store, sent, say } = setup();
  const mgr = (text) => say({ text }, shop.managerPhone);
  await orderFromEkt(say, sent);
  const order = store.data.orders[0];
  const n = order.number;
  const oldAgree = sent.findLast((m) => m.to === PHONE && m.type === 'buttons').buttons[0].id;
  order.items.push({ id: 'spec-1', title: 'Траверса ТМ-5', sku: '', unit: 'шт', qty: 2, price: 0, priceVat: 0, inStock: false, source: 'spec' });

  const before = sent.filter((m) => m.to === PHONE).length;
  await mgr(`закуп ${n} 2 1000 без ндс\nцена ${n} 9 100`);
  assert.equal(order.items[1].priceVat, 1392); // 1000 × 1.16 × 1.2
  assert.match(sent.at(-1).body, /нет позиции 9/);
  assert.match(sent.at(-1).body, /закуп 1 160,00, наценка 20%/);
  assert.equal(sent.filter((m) => m.to === PHONE).length, before, 'до «кп» клиенту ничего не уходит');

  await mgr(`кп ${n}`);
  assert.equal(order.kp.number, 'КП-1017-02');
  assert.equal(order.kp.total, 127700 + 2784);
  assert.doesNotMatch(sent.filter((m) => m.to === PHONE).map((m) => m.body ?? m.caption).join('\n'), /закуп|наценка/i, 'закуп клиенту не виден');

  await say({ replyId: oldAgree });
  assert.match(sent.at(-1).body, /обновлено[\s\S]*КП-1017-02/);
  await say({ replyId: sent.findLast((m) => m.to === PHONE && m.type === 'buttons').buttons[0].id });
  await mgr(`цена ${n} 2 9999`); // правка без отправки в счёт не попадает
  await say({ text: 'БИН 060340007296, ТОО «Тест», г. Актобе' });
  assert.equal(order.invoice.total, order.kp.total);
  await mgr(`цена ${n} 2 5`);
  assert.match(sent.at(-1).body, /уже выставлен счёт/);
});

test('APPROVE_ALL_KP: любое КП ждёт «ок»', async () => {
  const { store, sent, say } = setup({ approveAll: true });
  await orderFromEkt(say, sent);
  const order = store.data.orders[0];
  assert.equal(order.status, 'awaiting_approval');
  assert.ok(!sent.some((m) => m.type === 'document'));
  await say({ text: `ок ${order.number}` }, shop.managerPhone);
  assert.equal(order.status, 'kp_sent');
});

test('клиент не может менять цены командами менеджера', async () => {
  const { store, sent, say } = setup();
  await orderFromEkt(say, sent);
  await say({ text: `цена ${store.data.orders[0].number} 1 1` });
  assert.equal(store.data.orders[0].items[0].priceVat, 1277);
});

test('точность цены: ekt.kz «под заказ», целые тенге, дата цен каталога', async () => {
  const { SalesBot } = await import('../src/bot.js');
  const { Store } = await import('../src/store.js');
  const sent = [];
  const channel = { text: async (to, body) => sent.push({ to, body }), buttons: async (to, body) => sent.push({ to, body }), list: async () => {}, document: async () => {} };
  const store = new Store(null);
  const bot = new SalesBot({ channel, store, catalog, shop, company: { ...config.sellers.bereke, stampPath: '' }, now: () => new Date('2026-12-27T10:00:00Z'), logger: { error() {} } });
  // ekt.kz: «Под заказ» на сайте → не «в наличии»
  const onOrder = ektItems.find((i) => i.onOrder && i.price > 0) ?? { ...ektItems[0], onOrder: true };
  const saved = bot.saveEkt({ ...onOrder, quote: priceFromEkt(onOrder, pricing) });
  assert.equal(saved.inStock, false);
  assert.equal(bot.saveEkt({ ...ektItems[0], onOrder: false, quote: priceFromEkt(ektItems[0], pricing) }).inStock, true);
  // Цена с НДС за единицу — целые тенге: 839 × 1.16 = 973.24 → 973
  assert.equal(bot.priceVat({ price: 839 }), 973);
  assert.equal(bot.priceVat({ price: 100, priceVat: 116 }), 116);
  // Дата цен каталога в уведомлении менеджеру
  const note = bot.catalogNote({ items: [{ source: 'catalog', priceVat: 973 }] });
  assert.match(note, /⚠️ Цены каталога от 16\.10\.2026 \(\d+ дн\. назад\)/);
  assert.equal(bot.catalogNote({ items: [{ source: 'ekt', priceVat: 1277 }] }), '');
});

test('менеджер: «заявки», «ок» без номера, справка вместо поиска, опечатка «оплочено»', async () => {
  const { store, sent, say } = setup();
  await orderFromEkt(say, sent);
  const order = store.data.orders[0];
  const mgr = (text) => say({ text }, shop.managerPhone);
  await mgr('заявки');
  assert.match(sent.at(-1).body, new RegExp(`Открытые заявки \\(1\\):\\n№${order.number} .* — КП у клиента`));
  await mgr('ок');
  assert.match(sent.at(-1).body, /Укажите номер заявки, например «ок 1023»/);
  await mgr('как дела');
  assert.match(sent.at(-1).body, /Не понял команду «как дела»\. Команды менеджера:/);
  await mgr('привет');
  assert.match(sent.at(-1).body, /^Команды менеджера:/);
  await mgr(`цена ${order.number} 1 сто`);
  assert.match(sent.at(-1).body, /Пример: «цена 1023 2 1500»/);
  const offer = sent.findLast((m) => m.to === PHONE && m.type === 'buttons');
  await say({ replyId: offer.buttons[0].id });
  await say({ text: 'БИН 060340007296, ТОО «Тест», г. Актобе' });
  await mgr(`оплочено ${order.number}`);
  assert.equal(order.status, 'paid');
});

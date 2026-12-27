import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SalesBot } from '../src/bot.js';
import { Store } from '../src/store.js';
import { loadCatalog } from '../src/catalog.js';
import { config } from '../src/config.js';
import { looksLikeRequest, parseRequestText } from '../src/request.js';

const catalog = loadCatalog(new URL('../data/catalog.json', import.meta.url).pathname);
const shop = { name: 'AIMAG ELECTRIC', currency: '₸', phone: '+7 705 615-17-17', hours: 'Пн–Пт', managerPhone: '70000000000' };
const PHONE = '77010001122';

test('разбор заявки текстом: разные форматы строк', () => {
  const p = parseRequestText('Здравствуйте, нужно КП:\n1. ВВГнг 3х2,5 — 200 м\n2) автомат 25А 10шт\n- Изолятор ШФ-20Г: 40\n200 м СИП-4 4х16\nПровод СИП-2 3х50+1х54,6 — 1,2 км\nКабель ВВГнг 3х2,5 мм2 100 м');
  assert.deepEqual(
    p.map((x) => [x.name, x.qty, x.unit]),
    [
      ['ВВГнг 3х2,5', 200, 'м'],
      ['автомат 25А', 10, 'шт'],
      ['Изолятор ШФ-20Г', 40, 'шт'],
      ['СИП-4 4х16', 200, 'м'],
      ['Провод СИП-2 3х50+1х54,6', 1.2, 'км'],
      ['Кабель ВВГнг 3х2,5 мм2', 100, 'м'],
    ],
  );
  assert.equal(p.at(-1).query, 'Кабель ВВГнг 3х2,5', '«мм2» не мешает поиску');
});

test('не заявка: поиск и вопросы остаются поиском', () => {
  for (const t of ['автомат 25А', 'кабель 2.5 мм', 'ВВГнг 3х2,5', 'Сколько стоит доставка в Алматы 2 дня?', 'СИП-4 4х16', 'привет']) {
    assert.equal(looksLikeRequest(t), false, t);
  }
  assert.equal(looksLikeRequest('ВВГнг 3х2,5 200 м'), true);
});

function setup({ spec = null } = {}) {
  const sent = [];
  const channel = {
    text: async (to, body) => sent.push({ to, type: 'text', body }),
    buttons: async (to, body, buttons) => sent.push({ to, type: 'buttons', body, buttons }),
    list: async (to, body, _b, rows) => sent.push({ to, type: 'list', body, rows }),
    document: async (to, pdf, filename) => sent.push({ to, type: 'document', pdf, filename }),
  };
  const store = new Store(null);
  const company = { ...config.sellers.bereke, stampPath: '' };
  const bot = new SalesBot({ channel, store, catalog, shop, spec, company, sellers: { bereke: company }, now: () => new Date('2026-12-25T10:00:00'), logger: { error() {} } });
  return { store, sent, say: (m) => bot.handle({ from: PHONE, ...m }) };
}

test('список текстом без Claude → заявка → КП → «Согласен» → счёт', async () => {
  const { store, sent, say } = setup();
  await say({ text: 'Здравствуйте, нужно КП:\nВВГнг 3х2,5 — 200 м\nавтомат 25А — 10 шт\nИзолятор ШФ-20Г 40 шт\nРазъединитель РЛНД-10/1000 — 2 шт' });
  const summary = sent.at(-1);
  assert.match(summary.body, /Разобрал заявку: \*4\* поз\./);
  assert.match(summary.body, /✅ Кабель ВВГ нг 3×2,5 — 200 м/);
  assert.match(summary.body, /✅ Изолятор ШФ-20Г — 40 шт/);
  // Несколько подходящих товаров — не угадываем, просим уточнить
  assert.match(summary.body, /🔎 автомат 25А — 10 шт\n   ❔ уточните: .*ВА96-29/);
  assert.match(summary.body, /🔎 Разъединитель РЛНД-10\/1000 — 2 шт/);
  assert.ok(summary.buttons.some((b) => b.id === 'checkout'));

  for (const m of [{ replyId: 'checkout' }, { text: 'ТОО Тест, Шымкент' }]) await say(m);
  const order = store.data.orders[0];
  assert.equal(order.items.length, 4);
  assert.equal(order.status, 'kp_sent');
  assert.equal(order.kp.lines.length, 2, 'в КП — позиции с ценой');
  const offer = sent.findLast((m) => m.to === PHONE && m.type === 'buttons');
  assert.match(offer.body, /По позициям без цены \(2\) уточняем у поставщиков/);

  await say({ replyId: offer.buttons[0].id });
  await say({ text: '060340007296, ТОО «Энерго», г. Актобе, ул. Бурабай, 139Б' });
  assert.equal(order.status, 'invoice_sent');
  assert.ok(sent.some((m) => m.to === PHONE && m.type === 'document' && /^Счет_/.test(m.filename)));
});

test('с Claude заявку текстом разбирает модель', async () => {
  const calls = [];
  const spec = {
    extract: async (files, text) => {
      calls.push({ files: files.length, text });
      return { positions: [{ name: 'Изолятор ШФ-20Г', query: 'Изолятор ШФ-20Г', codes: ['ШФ-20Г'], qty: 40, unit: 'шт' }], note: '' };
    },
    match: async (positions) => positions.map((p) => ({ productId: p.candidates[0]?.id ?? null, kind: 'exact', comment: '' })),
  };
  const { sent, say } = setup({ spec });
  await say({ text: 'нужны изоляторы шф20г сорок штук\nи скобы — 10 шт' });
  assert.deepEqual(calls, [{ files: 0, text: 'нужны изоляторы шф20г сорок штук\nи скобы — 10 шт' }]);
  assert.match(sent.at(-1).body, /Разобрал заявку: \*1\* поз\.[\s\S]*Изолятор ШФ-20Г — 40 шт/);
});

test('Claude не ответил — разбор строк', async () => {
  const spec = { extract: async () => { throw new Error('overloaded'); }, match: async () => { throw new Error('overloaded'); } };
  const { sent, say } = setup({ spec });
  await say({ text: 'Изолятор ШФ-20Г 40 шт\nВВГнг 3х2,5 — 200 м' });
  assert.match(sent.at(-1).body, /Разобрал заявку: \*2\* поз\.[\s\S]*Есть у нас \(2\)/);
});

test('оформление одним сообщением: компания, город, БИН', () => {
  assert.deepEqual(SalesBot.parseContact('ТОО «Энерго», Актобе, ул. Бурабай 139Б, БИН 060340007296'), { name: 'ТОО «Энерго»', city: 'Актобе, ул. Бурабай 139Б', bin: '060340007296' });
  assert.deepEqual(SalesBot.parseContact('Ерлан, самовывоз'), { name: 'Ерлан', city: 'самовывоз', bin: '' });
  assert.deepEqual(SalesBot.parseContact('060340007296 ТОО Энерго\nШымкент'), { name: 'ТОО Энерго', city: 'Шымкент', bin: '060340007296' });
});

test('список → «Получить КП» → одно сообщение с БИН → КП → «Согласен» → счёт без вопроса о реквизитах', async () => {
  const { store, sent, say } = setup();
  await say({ text: 'Изолятор ШФ-20Г 40 шт\nВВГнг 3х2,5 — 200 м' });
  await say({ replyId: 'checkout' });
  await say({ text: 'ТОО «Энерго», Актобе, БИН 060340007296' });
  const order = store.data.orders[0];
  assert.equal(order.name, 'ТОО «Энерго»');
  assert.equal(order.city, 'Актобе');
  assert.equal(order.status, 'kp_sent');
  const offer = sent.findLast((m) => m.to === PHONE && m.type === 'buttons');
  await say({ replyId: offer.buttons[0].id });
  assert.equal(order.status, 'invoice_sent');
  assert.equal(order.buyer.text, 'БИН 060340007296, ТОО «Энерго», Актобе');
  assert.ok(!sent.some((m) => m.to === PHONE && /пришлите реквизиты/.test(m.body || '')), 'реквизиты не спрашиваем');
});

test('без БИН: после «Согласен» бот просит реквизиты', async () => {
  const { store, sent, say } = setup();
  await say({ text: 'Изолятор ШФ-20Г 40 шт' });
  await say({ replyId: 'checkout' });
  await say({ text: 'Ерлан' });
  const order = store.data.orders[0];
  assert.equal(order.city, 'уточним');
  const offer = sent.findLast((m) => m.to === PHONE && m.type === 'buttons');
  await say({ replyId: offer.buttons[0].id });
  assert.match(sent.at(-1).body, /пришлите реквизиты/);
});

test('разбор живых сообщений: несколько позиций в строке, приветствие, «3 на 2.5», «сто метров», количество впереди', () => {
  const cases = {
    'Добрый день! Прошу выставить КП на кабель ВВГнг-LS 3х2.5 - 500м и АВВГ 4х16 - 200м': [['кабель ВВГнг-LS 3х2.5', 500, 'м'], ['АВВГ 4х16', 200, 'м']],
    'Здравствуйте нужен провод сип 4х16 200м и зажимы анкерные 10 шт': [['провод сип 4х16', 200, 'м'], ['зажимы анкерные', 10, 'шт']],
    'Сәлеметсіз бе, бағасы қанша? Кабель ВВГ 3*2,5 100 метр': [['Кабель ВВГ 3*2,5', 100, 'м']],
    'кабель ввг 3 на 2.5 сто метров': [['кабель ввг 3х2.5', 100, 'м']],
    'Счет на оплату выставьте пожалуйста на изоляторы ШФ-20Г 50шт, БИН 060340007296 ТОО Энерго': [['изоляторы ШФ-20Г', 50, 'шт']],
    'нужно 2 шт скоба СК-7-1А и 300 м кабеля ВВГ 3х2,5': [['скоба СК-7-1А', 2, 'шт'], ['кабеля ВВГ 3х2,5', 300, 'м']],
    'КТП 400 кВа - 1 компл': [['КТП 400 кВа', 1, 'компл']],
  };
  for (const [text, want] of Object.entries(cases)) {
    assert.deepEqual(parseRequestText(text).map((p) => [p.name, p.qty, p.unit]), want, text);
  }
  // Окончания в поисковом запросе: «изоляторы» → «изолятор», «анкерные» → «анкерн»
  assert.equal(parseRequestText('изоляторы ШФ-20Г 50 шт')[0].query, 'изолятор ШФ-20Г');
  assert.equal(parseRequestText('зажимы анкерные 10 шт')[0].query, 'зажим анкерн');
});

test('БИН в заявке запоминается: компания и город одним сообщением → КП → «Согласен» → счёт', async () => {
  const { store, sent, say } = setup();
  await say({ text: 'Счет на оплату выставьте пожалуйста на изоляторы ШФ-20Г 50шт, БИН 060340007296 ТОО Энерго' });
  assert.match(sent.at(-1).body, /✅ Изолятор ШФ-20Г — 50 шт/);
  await say({ replyId: 'checkout' });
  assert.match(sent.at(-1).body, /БИН 060340007296 записал/);
  await say({ text: 'ТОО Энерго, Шымкент' });
  const order = store.data.orders[0];
  const offer = sent.findLast((m) => m.to === PHONE && m.type === 'buttons');
  await say({ replyId: offer.buttons[0].id });
  assert.equal(order.status, 'invoice_sent');
  assert.equal(order.buyer.text, 'БИН 060340007296, ТОО Энерго, Шымкент');
});

test('спецификация: аналог помечен клиенту и в КП, товар каталога без цены — в «уточним»', async () => {
  const noPrice = catalog.search('Трансформатор ТМГ-400/10/0,4У1', 3).items.find((p) => !(p.price > 0));
  const rlnd = catalog.search('Разъединитель РЛНД-10/400А с приводом', 1).items[0];
  const spec = {
    extract: async () => ({
      positions: [
        { name: 'Разъединитель РЛНД-10/400 У1', query: 'Разъединитель РЛНД-10/400', codes: [], qty: 3, unit: 'шт' },
        { name: 'Трансформатор ТМГ-400/10/0,4', query: 'Трансформатор ТМГ-400/10/0,4', codes: [], qty: 1, unit: 'шт' },
      ],
      note: '',
    }),
    match: async () => [
      { productId: rlnd.id, kind: 'analog', comment: 'с приводом ПРНЗ' },
      { productId: noPrice.id, kind: 'exact', comment: '' },
    ],
  };
  const { store, sent, say } = setup({ spec });
  await say({ media: [{ buffer: Buffer.from([0xff, 0xd8, 0xff]), mime: 'image/jpeg', filename: 'a.jpg' }] });
  const summary = sent.find((m) => /Разобрал спецификацию/.test(m.body || '')).body;
  assert.match(summary, /Есть у нас \(1\):\*\n✅ Разъединитель РЛНД-10\/400А[^\n]*\n   ↔️ аналог для «Разъединитель РЛНД-10\/400 У1»/);
  assert.match(summary, /Уточним у поставщиков \(1\):\*\n🔎 [^\n]*ТМГ[^\n]*\(есть в каталоге, цену уточним\)/);
  await say({ replyId: 'checkout' });
  await say({ text: 'ТОО Тест, Шымкент' });
  const line = store.data.orders[0].kp.lines[0];
  assert.match(line.title, /^Разъединитель РЛНД-10\/400А.* \(аналог для «Разъединитель РЛНД-10\/400 У1»\)$/);
});

test('счёт физлицу: «ИИН» в реквизитах покупателя, а не «БИН»', async () => {
  const { store, sent, say } = setup();
  await say({ text: 'Изолятор ШФ-20Г 4 шт' });
  await say({ replyId: 'checkout' });
  await say({ text: 'Иванов Иван, самовывоз' });
  const offer = sent.findLast((m) => m.to === PHONE && m.type === 'buttons');
  await say({ replyId: offer.buttons[0].id });
  await say({ text: 'Иванов Иван Иванович, ИИН 890101300123' });
  assert.equal(store.data.orders[0].buyer.text, 'ИИН 890101300123, Иванов Иван Иванович');
});

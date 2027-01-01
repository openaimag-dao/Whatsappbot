import crypto from 'node:crypto';
import { formatPrice, normalize } from './catalog.js';
import { buildEsfDraft, longDate, renderInvoice, renderKP, renderWaybill, totals } from './documents.js';
import { money, round2, VAT_RATE } from './money.js';
import { convertQty, excelToText } from './spec.js';
import { Procurement } from './procurement.js';
import { findBin, looksLikeRequest, parseRequestText } from './request.js';

const MENU_WORDS = ['меню', 'menu', 'start', 'старт', 'привет', 'здравствуйте', 'сәлем', 'салем', 'hi', 'hello', '/start'];
const MAX_HISTORY = 12;
const PAGE = 9; // 10-я строка списка WhatsApp — «Ещё ▶»
const MAX_SPEC_FILES = 10;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// «1 500», «1200,50 без ндс», «1200 15%» → { value, noVat, markup? }; null — не разобрали.
// «1.500» отклоняем: непонятно, это 1500 или 1,5.
export function parsePrice(text, allowMarkup = false) {
  let rest = text.toLowerCase();
  const pct = rest.match(/\+?\s*(\d+(?:[.,]\d+)?)\s*%/);
  if (pct && !allowMarkup) return null;
  if (pct) rest = rest.replace(pct[0], ' ');
  const noVat = /без\s*ндс/.test(rest);
  rest = rest.replace(/(без|с)\s*ндс/, ' ').replace(/₸|тенге|тг\.?/g, ' ').trim().replace(/(\d)[\s\u00a0](?=\d{3}(?!\d))/g, '$1');
  if (!/^\d+([.,]\d{1,2})?$/.test(rest)) return null;
  const value = Number(rest.replace(',', '.'));
  return value > 0 ? { value, noVat, ...(pct ? { markup: Number(pct[1].replace(',', '.')) / 100 } : {}) } : null;
}

// Кандидат для подбора позиции спецификации (Claude видит только эти поля).
const candidate = (c) => ({ id: c.id, title: c.title, sku: c.sku, brand: c.brand, price: c.price, unit: c.unit, source: c.source || 'catalog' });

// Логика диалога. Не зависит от HTTP — принимает входящее сообщение и шлёт ответы через канал (WhatsApp, эмулятор…).
export class SalesBot {
  constructor({
    channel, store, catalog, shop, assistant = null, ekt = null, company = null, sellers = null, pricing = {}, priceMemoryDays = 30,
    approveAll = false, defaultMarkup = 0.2,
    docs = { renderKP, renderInvoice, renderWaybill },
    spec = null, specBatchMs = 0, defer = (_key, fn) => fn(), source = 'whatsapp', now = () => new Date(), logger = console,
    procurement = null, archive = null,
  }) {
    // Архив отправленных документов (src/db.js): КП, счёт, накладная, черновик ЭСФ
    this.archive = archive;
    // Запросы цен у других поставщиков (письма, разбор ответов). null — выключено.
    this.procurement = procurement;
    this.channel = channel;
    this.spec = spec;
    // Клиент часто шлёт спецификацию несколькими фото подряд — ждём паузу и разбираем всё вместе.
    this.specBatchMs = specBatchMs;
    this.defer = defer;
    this.specTimers = new Map();
    this.source = source;
    this.ekt = ekt;
    this.company = company;
    // Продавцы по ключу (aimag, bereke). Продавец по умолчанию — company.
    this.sellers = sellers ?? (company ? { [company.key || 'aimag']: company } : {});
    this.minMargin = pricing.minMargin ?? 0.1;
    this.priceMemoryDays = priceMemoryDays;
    this.approveAll = approveAll;
    this.defaultMarkup = defaultMarkup;
    this.docs = docs;
    this.now = now;
    this.store = store;
    this.catalog = catalog;
    this.shop = shop;
    this.assistant = assistant;
    this.log = logger;
  }

  // Товар из каталога aimag.kz или найденный на ekt.kz
  product(id) {
    return this.catalog.products.get(id) || this.store.external(id);
  }

  // Цена за единицу с НДС для КП и счёта
  // Цена с НДС за единицу — в целых тенге (НДС «в том числе» в итогах считается точно, до тиына).
  priceVat(p) {
    return p.priceVat ?? Math.round(p.price * (1 + VAT_RATE));
  }

  price(p) {
    return p.price > 0 ? `${formatPrice(p.price, this.shop.currency)}/${p.unit}` : 'цена по запросу';
  }

  // msg: { from, name, text?, replyId? }
  async handle(msg) {
    const s = this.store.session(msg.from);
    if (msg.name) s.profileName = msg.name;
    try {
      await this.#route(s, msg);
    } finally {
      this.store.save();
    }
  }

  async #route(s, msg) {
    const { from } = msg;
    const text = (msg.text || '').trim();
    const lower = text.toLowerCase();
    const id = msg.replyId || '';

    // Менеджер подтверждает КП, ожидающее проверки: «ок 1023»
    if (from === this.shop.managerPhone) {
      const m = lower.match(/^(?:ок|ok|да|отправ\S*)\s*№?\s*(\d{3,})/);
      if (m) return this.approveOrder(from, Number(m[1]));
      // Выставить заявку от другого продавца: «береке 1023», «аймаг 1023»
      const sm = lower.match(/^(береке|bereke|аймаг|aimag)\s*№?\s*(\d{3,})/);
      if (sm) return this.setSeller(from, Number(sm[2]), /^(береке|bereke)$/.test(sm[1]) ? 'bereke' : 'aimag');
      // После оплаты: «оплачено 1023» → накладная PDF + черновик ЭСФ менеджеру
      const paid = lower.match(/^(?:оплач|оплоч|оплат)\S*\s*№?\s*(\d{3,})/);
      if (paid) return this.markPaid(from, Number(paid[1]));
      // Цены по заявке: «цены 1023», «цена 1023 2 1500», «закуп 1023 2 1200 15%», затем «кп 1023»
      const show = lower.match(/^цены\s*№?\s*(\d{3,})$/);
      if (show) return this.showPrices(from, Number(show[1]));
      if (/^(цена|закуп)\s/.test(lower)) return this.setPrices(from, lower);
      const kp = lower.match(/^кп\s*№?\s*(\d{3,})$/);
      if (kp) return this.resendKP(from, Number(kp[1]));
      if (this.procurement) {
        const handled = await this.supplierCommand(from, text, lower);
        if (handled !== false) return handled;
      }
      if (/^(заявки|список|открытые)$/.test(lower)) return this.listOrders(from);
      // Команда без номера заявки: «ок», «кп», «оплачено», «цены»
      const bare = lower.match(/^(ок|ok|кп|цены|оплач\S*|оплоч\S*|запрос|почта?)$/);
      if (bare && !/^почта$/.test(lower)) return this.channel.text(from, `Укажите номер заявки, например «${bare[1].startsWith('опл') ? 'оплачено' : bare[1]} 1023».\n\n${this.ordersText()}`);
      // Любой другой текст от менеджера — не поиск по каталогу, а подсказка по командам
      if (text && !id && !msg.media?.length) return this.managerHelp(from, MENU_WORDS.includes(lower) || /^(помощь|команды|help|\?)$/.test(lower) ? '' : text);
    }

    // Клиент общается с менеджером — бот молчит, пока не попросят меню.
    if (s.state === 'manager' && !MENU_WORDS.includes(lower) && id !== 'menu') return;

    // Фото, PDF или Excel — спецификация
    if (msg.media?.length) return this.receiveSpec(from, s, msg);
    if (msg.specReady) return this.processSpec(from, s);

    if (id === 'menu' || MENU_WORDS.includes(lower)) return this.mainMenu(from, s);
    if (id === 'catalog' || lower === 'каталог') return this.showCategories(from, s, 0);
    if (id === 'cart' || ['корзина', 'заявка'].includes(lower)) return this.showCart(from, s);
    if (id === 'manager' || lower === 'менеджер') return this.callManager(from, s);
    if (id === 'search') {
      s.state = 'idle';
      return this.channel.text(from, '🔎 Напишите название, марку или артикул. Например: «ВВГнг 3х2,5», «СИП-4 4х50», «автомат 25А», «изолятор ШФ-20».');
    }
    if (id === 'cart_clear') {
      s.cart = {};
      s.cartNotes = {};
      s.state = 'idle';
      return this.channel.buttons(from, 'Заявка очищена.', [
        { id: 'catalog', title: 'Каталог' },
        { id: 'menu', title: 'Меню' },
      ]);
    }
    if (id === 'checkout') return this.startCheckout(from, s);
    if (id === 'confirm_order') return this.confirmOrder(from, s);
    if (id === 'cancel_order') {
      s.state = 'idle';
      return this.channel.buttons(from, 'Отправка отменена. Позиции остались в заявке.', [
        { id: 'cart', title: 'Заявка' },
        { id: 'menu', title: 'Меню' },
      ]);
    }
    if (id.startsWith('agree:')) return this.askBuyer(from, s, ...id.slice(6).split('|'));
    if (s.state === 'invoice_buyer' && text) return this.sendInvoice(from, s, text);
    if (id.startsWith('cats:')) return this.showCategories(from, s, Number(id.slice(5)) || 0);
    if (id.startsWith('cat:')) {
      const [, cat, offset] = id.split(':');
      return this.showProducts(from, s, cat, Number(offset) || 0);
    }
    if (id.startsWith('found:')) return this.showFound(from, s, Number(id.slice(6)) || 0);
    if (id.startsWith('prod:')) return this.showProduct(from, s, id.slice(5));
    if (id.startsWith('add:')) return this.askQuantity(from, s, id.slice(4));

    if (s.state === 'qty' && text) return this.addToCart(from, s, text);
    if (s.state === 'checkout_quick' && text) {
      const c = SalesBot.parseContact(text);
      let buyerText = text;
      if (!c.bin && s.requestBin) {
        c.bin = s.requestBin;
        buyerText = `БИН ${c.bin}, ${text}`;
      }
      delete s.requestBin;
      s.checkout = {
        name: c.name || s.profileName || 'Клиент',
        city: c.city || 'уточним',
        comment: c.bin ? `БИН ${c.bin}` : '',
        ...(c.bin ? { buyer: buyerText.slice(0, 300) } : {}),
      };
      s.state = 'checkout_confirm';
      return this.confirmOrder(from, s);
    }
    if (s.state === 'checkout_name' && text) {
      s.checkout.name = text.slice(0, 150);
      s.state = 'checkout_city';
      return this.channel.text(from, 'Спасибо! Укажите город и адрес доставки (или напишите «самовывоз» — склад в Шымкенте)');
    }
    if (s.state === 'checkout_city' && text) {
      s.checkout.city = text.slice(0, 200);
      s.state = 'checkout_comment';
      return this.channel.buttons(from, 'Есть комментарий к заявке? (БИН для счёта, сроки, нужны сертификаты и т.п.) Напишите его или нажмите «Без комментария».', [
        { id: 'no_comment', title: 'Без комментария' },
      ]);
    }
    if (s.state === 'checkout_comment' && (text || id === 'no_comment')) {
      s.checkout.comment = id === 'no_comment' ? '' : text.slice(0, 500);
      s.state = 'checkout_confirm';
      return this.showOrderSummary(from, s);
    }

    // Заявка списком: «ВВГнг 3х2,5 — 200 м» (строки с количеством) → сразу в заявку с ценами
    if (text && looksLikeRequest(text)) return this.textRequest(from, s, text);
    if (text) return this.freeText(from, s, text);
    return this.mainMenu(from, s);
  }

  mainMenu(to, s) {
    s.state = 'idle';
    const hello = s.profileName ? `Здравствуйте, ${s.profileName}!` : 'Здравствуйте!';
    const count = this.cartItems(s).length;
    return this.channel.buttons(
      to,
      `${hello} Это *${this.shop.name}* — электротехника для бизнеса с доставкой по Казахстану.\n\n` +
        `В каталоге ${(Math.floor(this.catalog.size / 100) * 100).toLocaleString('ru-RU')}+ позиций: кабель и провод, СИП, арматура, изоляторы, автоматы, трансформаторы.\n\n` +
        '🔎 Просто напишите, что ищете (например, «ВВГнг 3х2,5»), или выберите действие:',
      [
        { id: 'catalog', title: '📦 Каталог' },
        { id: 'cart', title: count ? `📝 Заявка (${count})` : '📝 Заявка на КП' },
        { id: 'manager', title: '👤 Менеджер' },
      ],
    );
  }

  // Строки списка с пагинацией: до 9 элементов + «Ещё ▶».
  #paged(rows, offset, moreId) {
    const page = rows.slice(offset, offset + PAGE);
    if (offset + PAGE < rows.length) {
      page.push({ id: moreId(offset + PAGE), title: 'Ещё ▶', description: `Показаны ${offset + 1}–${offset + PAGE} из ${rows.length}` });
    }
    return page;
  }

  showCategories(to, s, offset) {
    s.state = 'idle';
    const rows = this.catalog.categories.map((c) => ({
      id: `cat:${c.id}:0`,
      title: c.title,
      description: `${this.catalog.byCategory(c.id).length} позиций`,
    }));
    return this.channel.list(to, '📦 Выберите раздел каталога:', 'Разделы', this.#paged(rows, offset, (o) => `cats:${o}`));
  }

  productRow(p) {
    return {
      id: `prod:${p.id}`,
      title: p.title,
      // Заголовок строки обрезается WhatsApp до 24 символов — хвост названия переносим в описание.
      description: `${p.title.length > 24 ? `…${p.title.slice(23)} · ` : ''}${this.price(p)}${p.inStock ? '' : ' · под заказ'}`,
    };
  }

  showProducts(to, s, categoryId, offset) {
    const cat = this.catalog.category(categoryId);
    const items = this.catalog.byCategory(categoryId);
    if (!cat || !items.length) return this.channel.text(to, 'В этом разделе пока нет товаров.');
    const rows = this.#paged(items.map((p) => this.productRow(p)), offset, (o) => `cat:${categoryId}:${o}`);
    return this.channel.list(
      to,
      `*${cat.title}* — ${items.length} позиций.\nСовет: быстрее найти нужное можно поиском — просто напишите марку и сечение.`,
      'Товары',
      rows,
    );
  }

  showFound(to, s, offset) {
    const items = (s.lastSearch?.ids ?? []).map((id) => this.product(id)).filter(Boolean);
    if (!items.length) return this.channel.text(to, 'Напишите, что ищете, — я найду в каталоге.');
    const head = s.lastSearch.source === 'ekt'
      ? `В нашем каталоге «${s.lastSearch.query}» нет, но есть у партнёра-поставщика (${items.length}). Цены ниже рыночных:`
      : s.lastSearch.exact
      ? `🔎 По запросу «${s.lastSearch.query}» найдено: ${items.length}`
      : `Точного совпадения по «${s.lastSearch.query}» нет. Похожие позиции (${items.length}):`;
    return this.channel.list(to, head, 'Результаты', this.#paged(items.map((p) => this.productRow(p)), offset, (o) => `found:${o}`));
  }

  showProduct(to, s, productId) {
    const p = this.product(productId);
    if (!p) return this.channel.text(to, 'Товар не найден. Напишите «меню».');
    const lines = [
      `*${p.title}*`,
      p.brand ? `Производитель: ${p.brand}` : null,
      p.sku ? `Артикул: ${p.sku}` : null,
      ...(p.params || []),
      '',
      p.price > 0 ? `Цена: *${this.price(p)}* (без НДС)` : 'Цена: по запросу',
      p.inStock ? '✅ В наличии' : '🕒 Под заказ',
      p.unit === 'м' ? 'Режем по метражу. От 100 м — цена ниже, пришлём в КП.' : null,
      p.url && p.source !== 'ekt' ? `\n${p.url}` : null,
    ];
    return this.channel.buttons(to, lines.filter((l) => l !== null).join('\n'), [
      { id: `add:${p.id}`, title: '➕ В заявку' },
      p.category ? { id: `cat:${p.category}:0`, title: '⬅️ К разделу' } : { id: 'found:0', title: '⬅️ К результатам' },
      { id: 'cart', title: '📝 Заявка' },
    ]);
  }

  askQuantity(to, s, productId) {
    const p = this.product(productId);
    if (!p) return this.channel.text(to, 'Товар не найден.');
    s.state = 'qty';
    s.pendingProduct = p.id;
    return this.channel.text(to, `Сколько нужно «${p.title}»? Напишите количество в ${p.unit} (например, ${p.unit === 'м' ? '150' : '10'}).`);
  }

  addToCart(to, s, text) {
    const p = this.product(s.pendingProduct);
    const qty = Number(text.replace(',', '.').match(/\d+(\.\d+)?/)?.[0]);
    if (!p) {
      s.state = 'idle';
      return this.mainMenu(to, s);
    }
    if (!qty || qty <= 0 || qty > 1e6) {
      return this.channel.text(to, `Не понял количество 🙂 Напишите число, например «${p.unit === 'м' ? '150' : '10'}».`);
    }
    s.cart[p.id] = (s.cart[p.id] || 0) + qty;
    s.state = 'idle';
    s.pendingProduct = null;
    return this.channel.buttons(
      to,
      `✅ Добавлено: «${p.title}» — ${s.cart[p.id]} ${p.unit}.\nВ заявке позиций: ${this.cartItems(s).length}. Ориентировочно: ${formatPrice(this.cartTotal(s), this.shop.currency)} без НДС.`,
      [
        { id: 'checkout', title: 'Отправить заявку' },
        { id: 'search', title: '🔎 Найти ещё' },
        { id: 'cart', title: '📝 Заявка' },
      ],
    );
  }

  cartItems(s) {
    return Object.entries(s.cart)
      .map(([id, qty]) => ({ product: this.product(id), qty }))
      .filter((i) => i.product && i.qty > 0);
  }

  cartTotal(s) {
    return this.cartItems(s).reduce((sum, i) => sum + i.product.price * i.qty, 0);
  }

  cartText(s) {
    const items = this.cartItems(s);
    const lines = items.map((i, n) => {
      const sum = i.product.price > 0 ? ` = ${formatPrice(i.product.price * i.qty, this.shop.currency)}` : ' (цена по запросу)';
      const note = s.cartNotes?.[i.product.id] ? ` (${s.cartNotes[i.product.id]})` : '';
      return `${n + 1}. ${i.product.title}${i.product.sku ? ` [${i.product.sku}]` : ''} — ${i.qty} ${i.product.unit}${sum}${note}`;
    });
    const unpriced = items.some((i) => !(i.product.price > 0));
    return (
      `${lines.join('\n')}\n\n*Ориентировочно: ${formatPrice(this.cartTotal(s), this.shop.currency)}* без НДС` +
      `${unpriced ? ' (без позиций по запросу)' : ''}\nТочную цену, наличие и доставку пришлём в КП.`
    );
  }

  async showCart(to, s) {
    s.state = 'idle';
    if (!this.cartItems(s).length) {
      return this.channel.buttons(to, 'Заявка пока пуста. Найдите товары в каталоге или напишите, что нужно.', [
        { id: 'catalog', title: '📦 Каталог' },
        { id: 'search', title: '🔎 Поиск' },
      ]);
    }
    await this.buttonsLong(to, `📝 *Заявка на КП:*\n${this.cartText(s)}`, [
      { id: 'checkout', title: 'Отправить заявку' },
      { id: 'search', title: '🔎 Добавить ещё' },
      { id: 'cart_clear', title: 'Очистить' },
    ]);
  }

  // Оформление одним сообщением: «компания, город» (+ БИН — тогда счёт без отдельного запроса реквизитов).
  startCheckout(to, s) {
    if (!this.cartItems(s).length) return this.showCart(to, s);
    s.checkout = {};
    s.state = 'checkout_quick';
    return this.channel.buttons(
      to,
      s.requestBin
        ? `📝 БИН ${s.requestBin} записал. Напишите одним сообщением: *компания, город доставки*.\n\nНапример: «ТОО Энерго, Актобе» или «ТОО Энерго, самовывоз».`
        : '📝 Для КП напишите одним сообщением: *компания или имя, город доставки*.\nДобавьте БИН — счёт выставим сразу после «Согласен».\n\nНапример: «ТОО Энерго, Актобе, БИН 060340007296» или «Ерлан, самовывоз».',
      [{ id: 'cancel_order', title: '❌ Отмена' }],
    );
  }

  // «ТОО Энерго, Актобе, ул. Бурабай 139Б, БИН 060340007296» → { name, city, bin }
  static parseContact(text) {
    const bin = text.match(/(?<!\d)\d{12}(?!\d)/)?.[0] || '';
    const rest = text
      .replace(bin || '\u0000', '')
      .replace(/(^|[\s,;])(БИН|ИИН)(?=[\s:№,]|$)[:\s№]*/gi, '$1')
      .split(/\s*[,;\n]\s*/)
      .map((x) => x.trim())
      .filter(Boolean);
    const [name = '', ...place] = rest;
    return { name: name.slice(0, 150), city: place.join(', ').slice(0, 200), bin };
  }

  showOrderSummary(to, s) {
    const c = s.checkout;
    return this.buttonsLong(
      to,
      `Проверьте заявку:\n\n${this.cartText(s)}\n\n👤 ${c.name}\n📍 ${c.city}\n📞 +${to}${c.comment ? `\n💬 ${c.comment}` : ''}`,
      [
        { id: 'confirm_order', title: '✅ Отправить' },
        { id: 'cancel_order', title: '❌ Отмена' },
      ],
      'Всё верно? Отправляем заявку?',
    );
  }

  async confirmOrder(to, s) {
    if (s.state !== 'checkout_confirm' || !this.cartItems(s).length) return this.mainMenu(to, s);
    const order = this.store.createOrder({
      channel: this.source,
      phone: to,
      name: s.checkout.name,
      city: s.checkout.city,
      comment: s.checkout.comment,
      seller: this.company?.key || 'aimag',
      items: this.applyQuoted(this.cartItems(s).map((i) => ({
        id: i.product.id,
        sku: i.product.sku,
        title: i.product.title,
        price: i.product.price,
        priceVat: i.product.price > 0 ? this.priceVat(i.product) : 0,
        unit: i.product.unit,
        qty: i.qty,
        inStock: Boolean(i.product.inStock),
        source: i.product.source || 'catalog',
        url: i.product.url,
        ...(i.product.quote ? { quote: i.product.quote } : {}),
        ...(s.cartNotes?.[i.product.id] ? { note: s.cartNotes[i.product.id] } : {}),
      }))),
      total: this.cartTotal(s),
      status: 'new',
      // Реквизиты, указанные при оформлении (с БИН) — счёт по «Согласен» без лишнего вопроса
      ...(s.checkout.buyer ? { buyerText: s.checkout.buyer } : {}),
    });
    const summary = this.cartText(s);
    s.cart = {};
    s.cartNotes = {};
    s.checkout = {};
    s.state = 'idle';
    const contact = `👤 ${order.name}\n📍 ${order.city}\n📞 +${to}${order.comment ? `\n💬 ${order.comment}` : ''}` + this.quotedNote(order) + this.catalogNote(order);
    const priced = order.items.filter((i) => i.priceVat > 0);
    const risky = order.items.filter((i) => i.quote?.needsApproval);

    // Нечего считать автоматически (или нет реквизитов для документов) — как раньше, через менеджера.
    if (!priced.length || !this.company) {
      await this.channel.text(
        to,
        `🎉 Заявка *№${order.number}* принята!\nМенеджер проверит наличие и пришлёт коммерческое предложение в рабочее время (${this.shop.hours}).\n\nСрочно? Звоните: ${this.shop.phone}`,
      );
      await this.notifyManager(`🆕 Заявка на КП №${order.number}\n\n${summary}\n\n${contact}${this.company ? `\n\n${this.priceHelp(order)}` : ''}`);
      return this.requestQuotes(order);
    }

    // Прибыль по ценам ekt.kz ниже минимума — КП уходит только после подтверждения менеджера.
    if (risky.length || this.approveAll) {
      order.status = 'awaiting_approval';
      await this.channel.text(
        to,
        `🎉 Заявка *№${order.number}* принята! Проверяем цены и наличие — коммерческое предложение пришлём в течение рабочего дня (${this.shop.hours}).`,
      );
      const low = risky.length ? `\n\n⚠️ Прибыль ниже минимума: ${risky.map((i) => i.title).join('; ')}` : '';
      await this.notifyManager(
        `🆕 Заявка на КП №${order.number} ждёт проверки\n\n${contact}${low}\n\n${this.priceTable(order)}\n\nОтветьте «ок ${order.number}», чтобы отправить КП клиенту.\n${this.priceHelp(order)}`,
      );
      return this.requestQuotes(order);
    }

    await this.notifyManager(`🆕 Заявка на КП №${order.number}\n\n${summary}\n\n${contact}\n\nКП отправлено клиенту автоматически.${order.items.length > priced.length ? `\n\n${this.priceHelp(order)}` : ''}`);
    await this.sendKP(order);
    return this.requestQuotes(order);
  }

  // Строки документа из позиций заявки (только с ценой).
  docLines(order) {
    return order.items
      .filter((i) => i.priceVat > 0)
      .map((i) => ({
        // Замена должна быть видна в КП и счёте: «… (аналог для «РЛНД-10/400 У1»)»
        title: /^аналог для «/.test(i.note || '') ? `${i.title} (${i.note.match(/^аналог для «.+?»/)[0]})` : i.title,
        code: i.sku || '',
        qty: i.qty,
        unit: i.unit,
        priceVat: i.priceVat,
        status: i.inStock ? 'stock' : 'order',
        leadTime: i.inStock ? '' : i.leadDays ? `${i.leadDays} дн.` : 'срок уточним',
      }));
  }

  async sendKP(order) {
    const date = this.now();
    const { mmdd, nn } = this.store.next('kp', date);
    const number = `КП-${mmdd}-${nn}`;
    const lines = this.docLines(order);
    const pending = order.items.filter((i) => !(i.priceVat > 0)).map((i) => `${i.title} — ${i.qty} ${i.unit}`);
    const pdf = await this.docs.renderKP(
      {
        number,
        date,
        validUntil: new Date(date.getTime() + 7 * 24 * 3600 * 1000),
        buyer: { name: order.name, address: order.city, phone: `+${order.phone}` },
        lines,
        pending,
      },
      this.sellerFor(order),
    );
    const { total } = totals(lines);
    // lines — то, что увидел клиент: счёт и накладная строятся только по ним, даже если цены потом правили.
    order.kp = { number, date: date.toISOString(), total, lines, seller: this.sellerFor(order).key || 'aimag' };
    this.rememberPrices(order, number, date);
    order.status = 'kp_sent';
    const file = `${number}.pdf`;
    await this.archiveDoc('kp', number, order, file, pdf);
    await this.channel.document(order.phone, pdf, file, `Коммерческое предложение ${number} по заявке №${order.number}`);
    await this.channel.buttons(
      order.phone,
      `📄 Коммерческое предложение *${number}* на сумму *${money(total)} ₸* (с НДС ${Math.round(VAT_RATE * 100)}%). Действует 7 дней.` +
        (pending.length ? `\n\nПо позициям без цены (${pending.length}) уточняем у поставщиков и дополним сегодня.` : '') +
        '\n\nВсё устраивает? Нажмите «Согласен» — пришлём счёт на оплату.',
      [
        { id: `agree:${order.number}|${number}`, title: '✅ Согласен' },
        { id: 'manager', title: '👤 Менеджер' },
      ],
    );
    await this.notifyManagerDoc(pdf, file, `${number} от ${this.sellerFor(order).name} → +${order.phone} (заявка №${order.number})`);
  }

  // Продавец заявки (AIMAG или Bereke). Неизвестный или не настроенный — продавец по умолчанию.
  sellerFor(order) {
    return this.sellers[order.seller] || this.company;
  }

  async setSeller(to, number, key) {
    const order = this.store.order(number);
    if (!order) return this.channel.text(to, `Заявка №${number} не найдена.`);
    const seller = this.sellers[key];
    if (!seller) return this.channel.text(to, `Реквизиты ${key === 'bereke' ? 'Bereke' : 'AIMAG'} не заданы на сервере (см. BEREKE_* в .env).`);
    if (order.invoice) return this.channel.text(to, `По заявке №${number} уже выставлен счёт ${order.invoice.number} — продавца не меняю.`);
    order.seller = key;
    if (order.status === 'kp_sent') {
      await this.sendKP(order);
      return this.channel.text(to, `✅ КП по заявке №${number} перевыставлено от ${seller.name} и отправлено клиенту.`);
    }
    return this.channel.text(to, `✅ Заявка №${number} будет выставлена от ${seller.name}.` + (order.status === 'awaiting_approval' ? ` Для отправки КП ответьте «ок ${number}».` : ''));
  }

  // Ключ позиции для памяти цен: артикул, иначе нормализованное название.
  static priceKey(item) {
    if (item.sku) return `sku:${String(item.sku).trim().toLowerCase()}`;
    const t = String(item.title || '').toLowerCase().replace(/ё/g, 'е').replace(/[×х*]/g, 'x').replace(/,/g, '.').replace(/[\s"«»()]+/g, ' ').trim();
    return t ? `t:${t}` : '';
  }

  // Цена, которая уже уходила клиентам в КП, повторяется: одна позиция — одна цена во всех КП.
  applyQuoted(items) {
    const maxAge = this.priceMemoryDays * 24 * 3600 * 1000;
    const now = this.now().getTime();
    for (const item of items) {
      const mem = this.store.quoted(SalesBot.priceKey(item));
      if (!mem || !(mem.priceVat > 0) || now - new Date(mem.date).getTime() > maxAge) continue;
      if (mem.priceVat === item.priceVat) continue;
      item.priceFromKp = { kp: mem.kp, current: item.priceVat || 0 };
      item.priceVat = mem.priceVat;
      item.price = round2(mem.priceVat / (1 + VAT_RATE));
      // Для позиций ekt.kz закупка известна — пересчитываем прибыль по старой цене.
      if (item.quote?.costVat > 0) {
        const margin = round2(mem.priceVat / item.quote.costVat - 1);
        item.quote = { ...item.quote, priceVat: mem.priceVat, price: item.price, margin, needsApproval: margin < this.minMargin };
      }
    }
    return items;
  }

  // Возраст цен каталога: менеджер видит, от какого числа цена (старше 7 дней — с предупреждением).
  catalogNote(order) {
    const at = this.catalog.importedAt;
    if (!at || !order.items.some((i) => i.source === 'catalog' && i.priceVat > 0)) return '';
    const days = Math.floor((this.now() - at) / (24 * 3600 * 1000));
    const date = at.toLocaleDateString('ru-RU', { timeZone: 'Asia/Almaty' });
    return days > 7 ? `\n\n⚠️ Цены каталога от ${date} (${days} дн. назад) — проверьте актуальность.` : `\n\nЦены каталога от ${date}.`;
  }

  quotedNote(order) {
    const used = order.items.filter((i) => i.priceFromKp);
    if (!used.length) return '';
    const rows = used.map((i) => {
      const cur = i.priceFromKp.current;
      const diff = cur > 0 ? ` (сейчас ${money(cur)} ₸, ${cur > i.priceVat ? '+' : ''}${Math.round((cur / i.priceVat - 1) * 100)}%)` : ' (сейчас без цены)';
      return `• ${i.title}: ${money(i.priceVat)} ₸ из ${i.priceFromKp.kp}${diff}`;
    });
    return `\n\n💾 Цены из прошлых КП:\n${rows.join('\n')}`;
  }

  rememberPrices(order, kp, date) {
    for (const i of order.items) {
      const key = SalesBot.priceKey(i);
      if (key && i.priceVat > 0) this.store.quoted(key, { priceVat: i.priceVat, kp, date: date.toISOString(), title: i.title });
    }
  }

  outdatedText(order) {
    return `Это предложение обновлено. Действует ${order.kp.number} на ${money(order.kp.total)} ₸ — нажмите «Согласен» под ним.`;
  }

  priceHelp(order) {
    const n = order.number;
    const open = order.items.map((i, k) => (i.priceVat > 0 ? 0 : k + 1)).filter(Boolean);
    return (
      (open.length ? `❓ Без цены позиции: ${open.join(', ')}.\n` : '') +
      `Цена с НДС: «цена ${n} ${open[0] ?? 1} 1500»\nОт закупа с НДС: «закуп ${n} ${open[0] ?? 1} 1200 20%» (или «1200 без ндс»)\nПосмотреть: «цены ${n}», отправить клиенту: «кп ${n}»`
    );
  }

  // Позиции заявки с закупом и наценкой — только для менеджера.
  priceTable(order) {
    const rows = order.items.map((i, k) => {
      const head = `${k + 1}. ${i.title} — ${i.qty} ${i.unit}`;
      if (!(i.priceVat > 0)) return `${head}: ❓ нет цены`;
      const cost = i.quote?.costVat;
      return `${head} × ${money(i.priceVat)} = ${money(i.qty * i.priceVat)} ₸` + (cost > 0 ? ` (закуп ${money(cost)}, наценка ${Math.round((i.priceVat / cost - 1) * 100)}%)` : ' (закуп не указан)');
    });
    return `${rows.join('\n')}\n*Итого с НДС: ${money(totals(this.docLines(order)).total)} ₸*`;
  }

  // --- Менеджер: список заявок и подсказка по командам ---

  static STATUS = {
    new: 'нужны цены',
    awaiting_approval: 'ждёт «ок»',
    kp_sent: 'КП у клиента',
    invoice_sent: 'счёт выставлен, ждём оплату',
    paid: 'оплачено',
  };

  // Открытые заявки (не оплаченные), новые сверху.
  ordersText(limit = 15) {
    const open = this.store.data.orders.filter((o) => o.status !== 'paid').slice(-limit).reverse();
    if (!open.length) return 'Открытых заявок нет.';
    const rows = open.map((o) => {
      const sum = o.kp?.total ?? totals(this.docLines(o)).total;
      const draft = o.supplierDraft ? ', 📦 есть ответ поставщика' : '';
      return `№${o.number} ${o.name || '+' + o.phone} — ${money(sum)} ₸ — ${SalesBot.STATUS[o.status] || o.status}${draft}`;
    });
    return `📋 Открытые заявки (${open.length}):\n${rows.join('\n')}`;
  }

  listOrders(to) {
    return this.channel.text(to, `${this.ordersText()}\n\nПодробно: «цены <номер>».`);
  }

  managerHelp(to, unknown = '') {
    return this.channel.text(
      to,
      (unknown ? `Не понял команду «${unknown.slice(0, 40)}». ` : '') +
        'Команды менеджера:\n' +
        '• «заявки» — открытые заявки\n' +
        '• «цены 1023» — позиции, закуп, наценка\n' +
        '• «цена 1023 2 1500» — цена с НДС для позиции 2\n' +
        '• «закуп 1023 2 1200 20%» — закуп с НДС и наценка\n' +
        '• «ок 1023» / «кп 1023» — отправить КП клиенту\n' +
        '• «береке 1023» / «аймаг 1023» — сменить продавца\n' +
        '• «оплачено 1023» — накладная и черновик ЭСФ\n' +
        (this.procurement ? '• «ответ 1023 <текст>» — ответ поставщика; «поставщики», «почта»\n' : '') +
        '\nПроверить бота как клиент — с другого номера или в эмуляторе.',
    );
  }

  // Заявка, в которой менеджер ещё может менять цены; иначе — текст отказа.
  editable(number) {
    const order = this.store.order(number);
    if (!order) return { error: `Заявка №${number} не найдена.` };
    if (order.invoice) return { error: `По заявке №${number} уже выставлен счёт ${order.invoice.number} — цены не меняю.` };
    return { order };
  }

  showPrices(to, number) {
    const order = this.store.order(number);
    if (!order) return this.channel.text(to, `Заявка №${number} не найдена.`);
    return this.channel.text(to, `Заявка №${number}\n${this.priceTable(order)}${order.invoice ? '' : `\n\n${this.priceHelp(order)}`}`);
  }

  // Одна или несколько строк: «цена 1023 2 1500», «закуп 1023 3 1200 без ндс 15%». Клиенту ничего не уходит до «кп <номер>».
  async setPrices(to, text) {
    const errors = [];
    const touched = new Set();
    for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
      const m = line.match(/^(цена|закуп)\s*№?\s*(\d{3,})\s+(\d{1,3})\s+(.+)$/);
      const parsed = m && parsePrice(m[4], m[1] === 'закуп');
      if (!parsed) {
        errors.push(`Не понял: «${line}». Пример: «цена 1023 2 1500» или «закуп 1023 2 1200 20%»`);
        continue;
      }
      const { order, error } = this.editable(Number(m[2]));
      const item = order?.items[Number(m[3]) - 1];
      if (!item) {
        errors.push(error ?? `В заявке №${m[2]} нет позиции ${m[3]}`);
        continue;
      }
      const value = parsed.noVat ? round2(parsed.value * (1 + VAT_RATE)) : parsed.value;
      const costVat = m[1] === 'закуп' ? value : item.quote?.costVat;
      item.priceVat = m[1] === 'закуп' ? Math.round(value * (1 + (parsed.markup ?? this.defaultMarkup))) : value;
      item.price = round2(item.priceVat / (1 + VAT_RATE));
      delete item.priceFromKp;
      if (costVat > 0) {
        const margin = round2(item.priceVat / costVat - 1);
        item.quote = { ...item.quote, costVat, priceVat: item.priceVat, price: item.price, margin, needsApproval: margin < this.minMargin };
      }
      touched.add(order);
    }
    const parts = [...touched].map((o) => `Заявка №${o.number}\n${this.priceTable(o)}\n\nОтправить клиенту: «кп ${o.number}»`);
    return this.channel.text(to, [errors.length ? `⚠️ ${errors.join('\n⚠️ ')}` : '', ...parts].filter(Boolean).join('\n\n'));
  }

  async resendKP(to, number) {
    const { order, error } = this.editable(number);
    if (error) return this.channel.text(to, error);
    if (!this.company) return this.channel.text(to, 'Реквизиты продавца не заданы на сервере.');
    if (!this.docLines(order).length) return this.channel.text(to, `В заявке №${number} нет ни одной цены.\n${this.priceHelp(order)}`);
    await this.sendKP(order);
    return this.channel.text(to, `✅ ${order.kp.number} по заявке №${number} на ${money(order.kp.total)} ₸ отправлено клиенту.`);
  }

  async approveOrder(to, number) {
    const order = this.store.order(number);
    if (!order) return this.channel.text(to, `Заявка №${number} не найдена.`);
    if (order.supplierDraft) return this.applySupplierDraft(to, order);
    if (order.status !== 'awaiting_approval') return this.channel.text(to, `Заявка №${number}: статус «${order.status}», подтверждение не требуется.`);
    await this.sendKP(order);
    return this.channel.text(to, `✅ КП по заявке №${number} отправлено клиенту.`);
  }

  // --- Другие поставщики (src/procurement.js) ---

  // Позиции без цены → письма поставщикам. Менеджер видит, кому ушёл запрос.
  async requestQuotes(order) {
    if (!this.procurement || !Procurement.pendingItems(order).length) return;
    let res;
    try {
      res = await this.procurement.request(order);
    } catch (err) {
      this.log.error('Запрос поставщикам:', err.message);
      return this.notifyManager(`⚠️ Запрос поставщикам по №${order.number} не ушёл: ${err.message}`);
    }
    if (!res) return;
    const n = Procurement.pendingItems(order).length;
    const hint = `Ответ поставщика по телефону/WhatsApp: «ответ ${order.number} <текст ответа>».`;
    if (!this.procurement.canMail) {
      return this.notifyManager(`📨 №${order.number}: ${n} поз. без цены. Почта не подключена — запросите цены сами.\n${hint}`);
    }
    if (!res.sent.length && !res.rfq.suppliers.length) {
      return this.notifyManager(`📨 №${order.number}: ${n} поз. без цены, а поставщиков в списке нет.\nДобавьте: «поставщик email@company.kz Название; кабель, провод», затем «запрос ${order.number}».\n${hint}`);
    }
    const names = res.sent.map((s) => s.name).join(', ');
    return this.notifyManager(
      `📨 №${order.number}: запрос цен на ${n} поз. отправлен${names ? `: ${names}` : ' ранее'}.` +
        (res.failed.length ? `\n⚠️ Не ушло: ${res.failed.map((s) => s.email).join(', ')}` : '') +
        `\nОтветы разберу автоматически и пришлю черновик. ${hint}`,
    );
  }

  // Команды менеджера по поставщикам. false — не команда.
  async supplierCommand(to, text, lower) {
    const p = this.procurement;
    let m = text.match(/^поставщик\s+(\S+@\S+)\s*([^;]*)(?:;\s*(.*))?$/is);
    if (m) {
      const keywords = (m[3] || '').split(',').map((k) => k.trim()).filter(Boolean);
      const s = p.addSupplier({ email: m[1], name: m[2].trim(), keywords });
      return this.channel.text(to, `✅ Поставщик ${s.name} <${s.email}>${s.keywords.length ? `, позиции: ${s.keywords.join(', ')}` : ' (все позиции)'}.`);
    }
    if (lower === 'поставщики') {
      const list = p.suppliers();
      return this.channel.text(
        to,
        list.length
          ? `📇 Поставщики (${list.length}):\n${list.map((s) => `• ${s.name} <${s.email}>${s.keywords?.length ? ` — ${s.keywords.join(', ')}` : ''}`).join('\n')}`
          : 'Список поставщиков пуст. Добавьте: «поставщик email@company.kz Название; кабель, провод».',
      );
    }
    m = lower.match(/^запрос\s*№?\s*(\d{3,})$/);
    if (m) {
      const order = this.store.order(Number(m[1]));
      if (!order) return this.channel.text(to, `Заявка №${m[1]} не найдена.`);
      if (!Procurement.pendingItems(order).length) return this.channel.text(to, `В заявке №${m[1]} нет позиций без цены.`);
      return this.requestQuotes(order);
    }
    if (lower === 'почта') {
      const n = await this.checkSupplierMail();
      return n ? undefined : this.channel.text(to, p.canMail ? 'Новых ответов поставщиков нет.' : 'Почта не подключена (GMAIL_* в .env).');
    }
    m = text.match(/^ответ\s*№?\s*(\d{3,})[\s:,-]+([\s\S]+)$/i);
    if (m) {
      const number = Number(m[1]);
      const order = this.store.order(number);
      if (!order) return this.channel.text(to, `Заявка №${number} не найдена.`);
      if (!p.rfq(number)) await p.request(order);
      if (!p.rfq(number)) return this.channel.text(to, `В заявке №${number} нет позиций без цены.`);
      try {
        await p.addOffer(number, m[2], { source: 'manager' });
      } catch (err) {
        return this.channel.text(to, `Не смог разобрать ответ: ${err.message}`);
      }
      return this.supplierDraft(order);
    }
    return false;
  }

  // Проверить почту и прислать черновики по заявкам с новыми ответами. → число заявок.
  async checkSupplierMail() {
    if (!this.procurement?.canMail) return 0;
    const open = Object.keys(this.store.data.rfqs || {})
      .map(Number)
      .filter((n) => {
        const o = this.store.order(n);
        return o && !o.invoice && Procurement.pendingItems(o).length;
      });
    const updated = await this.procurement.pollMail(open);
    for (const n of updated) await this.supplierDraft(this.store.order(n));
    this.store.save();
    return updated.length;
  }

  // Черновик дополнения КП: лучшее предложение по каждой позиции → менеджеру на «ок <номер>».
  async supplierDraft(order) {
    const rows = this.procurement.best(order.number);
    const rfq = this.procurement.rfq(order.number);
    const found = rows.filter((r) => r.best);
    const replied = rfq.offers.length;
    const head = `📦 №${order.number}: ответы поставщиков (${replied}${rfq.suppliers.length ? ` из ${rfq.suppliers.length}` : ''}).`;
    if (!found.length) {
      delete order.supplierDraft;
      const skipped = rfq.offers.filter((o) => o.currency && o.currency !== 'KZT').length;
      return this.notifyManager(`${head}\nЦен по позициям пока нет.${skipped ? `\n⚠️ ${skipped} ответ(а) не в тенге — пересчитайте и пришлите «ответ ${order.number} …» в тенге.` : ''}`);
    }
    order.supplierDraft = found.map((r) => ({
      id: r.item.id, supplier: r.best.supplier, price: r.best.price, priceVat: r.best.priceVat, costNet: r.best.costNet, delivery: r.best.delivery,
      margin: r.best.margin, leadDays: r.best.leadDays, comment: r.best.comment,
    }));
    const pct = (x) => `${Math.round(x * 100)}%`;
    const lines = found.map((r) => {
      const b = r.best;
      return `• ${r.item.title} — ${r.item.qty} ${r.item.unit}\n  ${b.supplier}${r.offers > 1 ? ` (лучшее из ${r.offers})` : ''}: закупка ${money(b.costNet)} без НДС + доставка ${money(b.delivery)}, наценка ${pct(b.margin)} → *${money(b.priceVat)} ₸* с НДС, ${b.leadDays ? `${b.leadDays} дн.` : 'со склада'}${b.comment ? `\n  ℹ️ ${b.comment}` : ''}${b.assumed?.length ? `\n  ⚠️ ${b.assumed.join('; ')}` : ''}`;
    });
    const missing = rows.filter((r) => !r.best).map((r) => `• ${r.item.title}`);
    const sum = found.reduce((acc, r) => acc + r.best.priceVat * r.item.qty, 0);
    return this.notifyManager(
      `${head}\n\n${lines.join('\n')}\n\nИтого по этим позициям: ${money(sum)} ₸ с НДС.` +
        (missing.length ? `\nЕщё без цены:\n${missing.join('\n')}` : '') +
        (order.invoice ? `\n\n⚠️ Счёт ${order.invoice.number} уже выставлен — дополнение оформите отдельным КП.` : `\n\nОтветьте «ок ${order.number}» — дополню КП и отправлю клиенту.`),
    );
  }

  // «ок <номер>» по черновику: цены поставщиков → в позиции заявки (как «закуп»), затем КП клиенту.
  async applySupplierDraft(to, order) {
    const { error } = this.editable(order.number);
    if (error) return this.channel.text(to, error);
    for (const d of order.supplierDraft) {
      const item = order.items.find((i) => i.id === d.id);
      if (!item) continue;
      // Закуп с доставкой, с НДС — чтобы «цены <номер>» показывала закуп и наценку, а «закуп …» могла их поправить
      const costVat = round2((d.costNet + d.delivery) * (1 + VAT_RATE));
      Object.assign(item, {
        price: d.price, priceVat: d.priceVat, inStock: false, leadDays: d.leadDays, source: 'supplier',
        supplier: { name: d.supplier, costNet: d.costNet, delivery: d.delivery },
        quote: { costVat, priceVat: d.priceVat, price: d.price, margin: round2(d.priceVat / costVat - 1), needsApproval: false },
        ...(d.comment ? { note: d.comment } : {}),
      });
      delete item.priceFromKp;
    }
    const n = order.supplierDraft.length;
    delete order.supplierDraft;
    await this.sendKP(order);
    return this.channel.text(to, `✅ КП по заявке №${order.number} дополнено (${n} поз. под заказ) и отправлено клиенту.`);
  }

  askBuyer(to, s, number, kpNumber) {
    const order = this.store.order(number);
    if (!order || order.phone !== to || !order.kp) return this.channel.text(to, 'Не нашёл это предложение. Напишите «менеджер» — поможем.');
    if (order.invoice) return this.channel.text(to, `Счёт № ${order.invoice.number} по этой заявке уже выставлен.`);
    if (kpNumber && kpNumber !== order.kp.number) return this.channel.text(to, this.outdatedText(order));
    s.state = 'invoice_buyer';
    s.invoiceOrder = order.number;
    s.invoiceKp = order.kp.number;
    if (order.buyerText) return this.sendInvoice(to, s, order.buyerText);
    return this.channel.text(
      to,
      '🧾 Отлично! Для счёта пришлите реквизиты покупателя одним сообщением:\n*БИН/ИИН, название, адрес*\n\nНапример: «060340007296, ТОО «Энерго», г. Актобе, ул. Бурабай, 139Б».\nЕсли покупаете как физлицо — напишите ФИО и ИИН.',
    );
  }

  async sendInvoice(to, s, text) {
    const order = this.store.order(s.invoiceOrder);
    s.state = 'idle';
    if (!order) return this.mainMenu(to, s);
    if (s.invoiceKp && s.invoiceKp !== order.kp.number) return this.channel.text(to, this.outdatedText(order));
    const bin = text.match(/(?<!\d)\d{12}(?!\d)/)?.[0];
    const rest = text
      .replace(bin || '\u0000', '')
      .replace(/(^|[\s,;])(БИН|ИИН)(?=[\s:№,]|$)[:\s№]*/gi, '$1')
      .replace(/^[\s,;:.-]+|[\s,;:-]+$/g, '')
      .replace(/\s*,\s*(,\s*)+/g, ', ')
      .slice(0, 300);
    // Физлицо пишет ИИН — в счёте тоже «ИИН», а не «БИН»
    const idLabel = /(^|[^а-яё])ИИН/i.test(text) && !/(^|[^а-яё])БИН/i.test(text) ? 'ИИН' : 'БИН';
    const buyer = { bin, text: bin ? `${idLabel} ${bin}, ${rest}` : rest };
    const date = this.now();
    const { mmdd, nn } = this.store.next('invoice', date);
    const number = `${mmdd}-${nn}`;
    const lines = order.kp.lines ?? this.docLines(order);
    const pdf = await this.docs.renderInvoice({ number, date, buyer, lines }, this.sellerFor(order));
    const { total } = totals(lines);
    order.buyer = buyer;
    order.invoice = { number, date: date.toISOString(), total };
    order.status = 'invoice_sent';
    const file = `Счет_${number}.pdf`;
    await this.archiveDoc('invoice', number, order, file, pdf);
    await this.channel.document(to, pdf, file, `Счёт на оплату № ${number}`);
    await this.channel.text(
      to,
      `🧾 Счёт № ${number} на ${money(total)} ₸ отправлен.\nПри оплате укажите номер и дату счёта. После оплаты пришлите, пожалуйста, платёжку в этот чат — сразу запустим отгрузку.`,
    );
    await this.notifyManagerDoc(pdf, file, `Счёт ${number} → ${buyer.text} (+${to}), заявка №${order.number}`);
  }

  // Оплата получена: готовим накладную (З-2) и черновик ЭСФ из тех же строк, что в счёте.
  // ЭСФ подписывается ЭЦП в ИС ЭСФ вручную — бот только готовит данные.
  async markPaid(to, number) {
    const order = this.store.order(number);
    if (!order) return this.channel.text(to, `Заявка №${number} не найдена.`);
    if (!order.invoice) return this.channel.text(to, `Заявка №${number}: счёт ещё не выставлен.`);
    if (order.waybill) return this.channel.text(to, `Заявка №${number}: накладная № ${order.waybill.number} уже сделана.`);
    const date = this.now();
    const { mmdd, nn } = this.store.next('waybill', date);
    const wbNumber = `${mmdd}-${nn}`;
    const lines = order.kp?.lines ?? this.docLines(order);
    const seller = this.sellerFor(order);
    const basis = `Счёт на оплату № ${order.invoice.number} от ${longDate(new Date(order.invoice.date))}`;
    const pdf = await this.docs.renderWaybill({ number: wbNumber, date, buyer: order.buyer, basis, lines }, seller);
    const esf = buildEsfDraft(order, lines, seller, date);
    order.status = 'paid';
    order.paidAt = date.toISOString();
    order.waybill = { number: wbNumber, date: date.toISOString() };
    order.esfDraft = esf;
    this.store.save?.();
    const esfFile = Buffer.from(JSON.stringify(esf, null, 2));
    await this.archiveDoc('waybill', wbNumber, order, `Накладная_${wbNumber}.pdf`, pdf);
    await this.archiveDoc('esf', wbNumber, order, `ЭСФ_черновик_${wbNumber}.txt`, esfFile, 'text/plain');
    await this.channel.document(to, pdf, `Накладная_${wbNumber}.pdf`, `Накладная № ${wbNumber} по заявке №${number}`);
    await this.channel.document(to, esfFile, `ЭСФ_черновик_${wbNumber}.txt`, 'Черновик ЭСФ — данные для ИС ЭСФ', 'text/plain');
    const warn = esf.warnings.length ? `\n⚠️ ${esf.warnings.join('; ')}` : '';
    return this.channel.text(
      to,
      `✅ Заявка №${number} отмечена оплаченной.\nНакладная № ${wbNumber} и черновик ЭСФ на ${money(esf.totals.sumTotal)} ₸ (НДС ${money(esf.totals.vatSum)} ₸) готовы.\nЭСФ выпишите в ИС ЭСФ после отгрузки и подпишите ЭЦП.${warn}`,
    );
  }

  async callManager(to, s) {
    s.state = 'manager';
    await this.channel.text(
      to,
      `Передал ваш запрос менеджеру 👤 Он ответит в этом чате в рабочее время (${this.shop.hours}).\n` +
        `Можно сразу прислать спецификацию (Excel/PDF) или список позиций.\nТелефон: ${this.shop.phone}\n\nЧтобы вернуться к боту, напишите «меню».`,
    );
    await this.notifyManager(`📞 Клиент +${to}${s.profileName ? ` (${s.profileName})` : ''} просит связаться с менеджером.`);
  }

  // Копия отправленного документа в архив. Сбой архива не мешает отправке клиенту — только в лог.
  async archiveDoc(kind, number, order, filename, content, mime = 'application/pdf') {
    if (!this.archive) return;
    try {
      const id = await this.archive.save({ kind, number, orderNumber: order.number, filename, mime, content });
      (order.documents ??= []).push({ id: String(id), kind, number, filename });
    } catch (err) {
      this.log.error(`Архив (${filename}):`, err.message);
    }
  }

  async notifyManagerDoc(pdf, filename, caption) {
    if (!this.shop.managerPhone) return;
    try {
      await this.channel.document(this.shop.managerPhone, pdf, filename, caption);
    } catch (err) {
      this.log.error('Не удалось отправить документ менеджеру:', err.message);
    }
  }

  async notifyManager(text) {
    if (!this.shop.managerPhone) return;
    try {
      await this.channel.text(this.shop.managerPhone, text);
    } catch (err) {
      this.log.error('Не удалось уведомить менеджера:', err.message);
    }
  }

  // Кнопки WhatsApp допускают до 1024 символов текста — длинный текст уходит отдельным сообщением.
  async buttonsLong(to, text, buttons, short = 'Выберите действие:') {
    if (text.length <= 1024) return this.channel.buttons(to, text, buttons);
    await this.channel.text(to, text);
    return this.channel.buttons(to, short, buttons);
  }

  // --- Спецификации: фото / PDF / Excel ---

  async receiveSpec(to, s, msg) {
    s.specInbox ??= [];
    for (const m of msg.media) if (s.specInbox.length < MAX_SPEC_FILES) s.specInbox.push(m);
    if (msg.text) s.specCaption = [s.specCaption, msg.text].filter(Boolean).join('\n');
    if (s.state.startsWith('checkout') || s.state === 'qty') s.state = 'idle';

    if (this.specBatchMs > 0) {
      // Первое фото — сразу подтверждаем получение, остальные молча добавляем в пачку.
      if (!this.specTimers.has(to)) await this.channel.text(to, '📄 Получил, разбираю спецификацию… Если фото несколько — присылайте все, я подожду пару секунд.');
      clearTimeout(this.specTimers.get(to));
      this.specTimers.set(
        to,
        setTimeout(() => {
          this.specTimers.delete(to);
          this.defer(to, () => this.handle({ from: to, specReady: true }));
        }, this.specBatchMs),
      );
      return;
    }
    await this.channel.text(to, '📄 Получил, разбираю спецификацию…');
    return this.processSpec(to, s);
  }

  async processSpec(to, s) {
    const inbox = s.specInbox ?? [];
    const caption = s.specCaption ?? '';
    s.specInbox = [];
    s.specCaption = '';
    if (!inbox.length) return;

    const fallback = async (reason) => {
      if (reason) this.log.error('Разбор спецификации:', reason);
      await this.channel.text(
        to,
        `Спасибо! Передал спецификацию менеджеру — он посчитает и пришлёт КП в рабочее время (${this.shop.hours}).\nСрочно? Звоните: ${this.shop.phone}`,
      );
      await this.notifyManager(`📄 Клиент +${to}${s.profileName ? ` (${s.profileName})` : ''} прислал спецификацию (${inbox.length} файл.)${caption ? `:\n${caption}` : ''}\nАвтоматически разобрать не удалось${reason ? `: ${reason}` : ''}. Посмотрите в чате с клиентом.`);
    };
    if (!this.spec) return fallback();

    let files;
    try {
      files = await Promise.all(inbox.map((m) => this.loadMedia(m)));
    } catch (err) {
      return fallback(`не удалось скачать файл: ${err.message}`);
    }
    const unsupported = files.filter((f) => !f.supported);
    files = files.filter((f) => f.supported);
    if (!files.length) {
      return this.channel.text(to, `Этот формат не умею читать (${unsupported.map((f) => f.filename || f.mime).join(', ')}). Пришлите фото, PDF или Excel (.xlsx).`);
    }

    let extracted;
    try {
      extracted = await this.spec.extract(files, caption);
    } catch (err) {
      return fallback(err.message);
    }
    if (!extracted.positions.length) return fallback('позиции не найдены');

    return this.applyPositions(to, s, extracted, 'спецификацию');
  }

  // Заявка текстом. С Claude — разбор моделью (понимает любой формат), без него или при ошибке — разбор строк.
  async textRequest(to, s, text) {
    // БИН в заявке («… 50шт, БИН 060340007296 ТОО Энерго») — для счёта, чтобы не спрашивать ещё раз
    const bin = findBin(text);
    if (bin) s.requestBin = bin;
    let extracted = null;
    if (this.spec) {
      try {
        extracted = await this.spec.extract([], text);
      } catch (err) {
        this.log.error('Разбор заявки текстом:', err.message);
      }
    }
    if (!extracted?.positions?.length) extracted = { positions: parseRequestText(text), note: '' };
    if (!extracted.positions.length) return this.freeText(to, s, text);
    return this.applyPositions(to, s, extracted, 'заявку');
  }

  // Позиции (из файла или текста) → кандидаты → подбор → найденные в заявку, остальные «уточним у поставщиков».
  async applyPositions(to, s, extracted, what) {
    const positions = await this.findCandidates(extracted.positions);
    const matches = await this.matchSpec(positions);
    await this.matchOnEkt(positions, matches);

    s.cartNotes ??= {};
    const found = [];
    const missing = [];
    positions.forEach((p, i) => {
      const m = matches[i];
      const product = m.productId && this.product(m.productId);
      if (product) {
        const qty = convertQty(p.qty, p.unit, product.unit);
        s.cart[product.id] = (s.cart[product.id] || 0) + qty;
        if (m.kind === 'analog') s.cartNotes[product.id] = `аналог для «${p.name}»${m.comment ? `: ${m.comment}` : ''}`;
        found.push({ p, product, qty, kind: m.kind });
      } else {
        // Позиция без цены: остаётся в заявке, уточняем у поставщиков.
        const id = `spec-${crypto.createHash('sha1').update(`${p.name}|${p.unit}`).digest('hex').slice(0, 10)}`;
        this.store.external(id, { id, source: 'spec', title: p.name, sku: p.codes?.[0] || '', unit: p.unit || 'шт', price: 0, inStock: false, params: [] });
        s.cart[id] = (s.cart[id] || 0) + p.qty;
        missing.push({ p, comment: m.comment });
      }
    });

    // Товар каталога без цены в КП не попадает — показываем его среди «уточним», а не «есть у нас».
    const priced = found.filter((f) => f.product.price > 0);
    const unpriced = found.filter((f) => !(f.product.price > 0));
    const sum = priced.reduce((acc, f) => acc + f.product.price * f.qty, 0);
    const foundLines = priced.map(
      (f) => `✅ ${f.product.title} — ${f.qty} ${f.product.unit}, ${this.price(f.product)}${f.kind === 'analog' ? `\n   ↔️ аналог для «${f.p.name}»` : ''}`,
    );
    const missingLines = [
      ...unpriced.map((f) => `🔎 ${f.product.title} — ${f.qty} ${f.product.unit} (есть в каталоге, цену уточним)`),
      ...missing.map((m) => `🔎 ${m.p.name} — ${m.p.qty} ${m.p.unit}${m.comment?.startsWith('уточните') ? `\n   ❔ ${m.comment}` : ''}`),
    ];
    const text =
      `📋 Разобрал ${what}: *${positions.length}* поз.\n\n` +
      (foundLines.length ? `*Есть у нас (${foundLines.length}):*\n${foundLines.join('\n')}\n\n` : '') +
      (missingLines.length ? `*Уточним у поставщиков (${missingLines.length}):*\n${missingLines.join('\n')}\n\n` : '') +
      (sum > 0 ? `Ориентировочно по найденным: *${formatPrice(sum, this.shop.currency)}* без НДС.\n` : '') +
      (extracted.note ? `\n⚠️ ${extracted.note}\n` : '') +
      '\nВсё верно? Нажмите «Получить КП» — пришлём коммерческое предложение' +
      (missingLines.length ? ', а остальные позиции дополним после ответа поставщиков.' : '.');
    await this.buttonsLong(to, text, [
      { id: 'checkout', title: '📄 Получить КП' },
      { id: 'cart', title: '📝 Заявка' },
      { id: 'manager', title: '👤 Менеджер' },
    ], 'Всё верно? Нажмите «Получить КП».');
  }

  // Файл из сообщения: из канала (WhatsApp media id) или уже переданный буфер (эмулятор).
  async loadMedia(m) {
    const file = m.buffer ? { ...m } : { ...m, ...(await this.channel.download(m)) };
    file.mime = (file.mime || '').split(';')[0].trim();
    if (file.mime === XLSX || /\.xlsx$/i.test(file.filename || '')) {
      file.text = await excelToText(file.buffer);
      file.supported = true;
    } else {
      // Лимиты Claude: изображение до 5 МБ, PDF до 32 МБ
      const limit = file.mime === 'application/pdf' ? 32 : 5;
      file.supported = (file.mime.startsWith('image/') || file.mime === 'application/pdf') && file.buffer.length <= limit * 1024 * 1024;
    }
    return file;
  }

  // Кандидаты из каталога (если в каталоге пусто — с ekt.kz) для каждой позиции.
  async findCandidates(positions) {
    return Promise.all(
      positions.map(async (p) => {
        const seen = new Map();
        for (const q of [p.query, ...(p.codes || []), p.name]) {
          if (!q) continue;
          for (const item of this.catalog.search(q, 6).items) if (!seen.has(item.id)) seen.set(item.id, item);
          if (seen.size >= 8) break;
        }
        if (!seen.size) for (const item of await this.ektCandidates(p)) seen.set(item.id, item);
        return { ...p, candidates: [...seen.values()].slice(0, 8).map(candidate) };
      }),
    );
  }

  async ektCandidates(p) {
    if (!this.ekt?.enabled) return [];
    try {
      return (await this.ekt.search(p.query, 5)).map((it) => this.saveEkt(it));
    } catch (err) {
      this.log.error('ekt.kz:', err.message);
      return [];
    }
  }

  async matchSpec(positions) {
    if (!this.spec) return this.localMatch(positions);
    try {
      return await this.spec.match(positions);
    } catch (err) {
      this.log.error('Подбор позиций:', err.message);
      return this.localMatch(positions);
    }
  }

  // Подбор без модели: товар каталога, в названии которого есть все слова позиции; иначе первый товар ekt.kz
  // (там поиск и так требует все слова). Похожие, но не точные товары не подставляем — уточнит поставщик.
  localMatch(positions) {
    return positions.map((p) => {
      const ids = new Set(p.candidates.map((c) => c.id));
      const { items, exact } = this.catalog.search(p.query, 3);
      if (exact && items[0] && ids.has(items[0].id)) {
        // Однозначно: единственный товар или название совпадает с запросом (с точностью до «Кабель»/«Провод»)
        const flat = (t) => normalize(t).replace(/^(кабель|провод)\s+/, '').replace(/\s+/g, '');
        if (items.length === 1 || flat(items[0].title) === flat(p.query)) return { productId: items[0].id, kind: 'exact', comment: '' };
        return { productId: null, kind: 'none', comment: `уточните: ${items.map((i) => i.title).join('; ')}` };
      }
      const ekt = p.candidates.find((c) => c.source === 'ekt');
      if (ekt && p.candidates.every((c) => c.source === 'ekt')) return { productId: ekt.id, kind: 'exact', comment: '' };
      return { productId: null, kind: 'none', comment: '' };
    });
  }

  // Порядок поиска: каталог → ekt.kz → другие поставщики. Позиции, для которых в каталоге нашлись
  // похожие товары, но ни один не подошёл, ищем на ekt.kz и подбираем ещё раз (matches меняются на месте).
  async matchOnEkt(positions, matches) {
    const retry = positions
      .map((p, i) => ({ p, i }))
      .filter(({ p, i }) => !matches[i].productId && p.candidates.length && !p.candidates.some((c) => c.source === 'ekt'));
    if (!retry.length || !this.ekt?.enabled) return;
    const withEkt = [];
    for (const r of retry) {
      const candidates = (await this.ektCandidates(r.p)).map(candidate);
      if (candidates.length) withEkt.push({ ...r, p: { ...r.p, candidates } });
    }
    if (!withEkt.length) return;
    const again = await this.matchSpec(withEkt.map((r) => r.p));
    withEkt.forEach((r, j) => {
      if (again[j].productId) matches[r.i] = again[j];
    });
  }

  // Свободный текст: поиск по каталогу + (если включён) ответ AI-консультанта.
  async freeText(to, s, text) {
    let { items, exact } = this.catalog.search(text, 40);
    let source = 'catalog';
    // Нет в каталоге — ищем на ekt.kz (цена −5%).
    if (!items.length && this.ekt?.enabled) {
      items = (await this.ekt.search(text)).map((it) => this.saveEkt(it));
      exact = true;
      source = 'ekt';
    }
    if (items.length) s.lastSearch = { query: text.slice(0, 60), ids: items.map((p) => p.id), exact, source };

    if (this.assistant) {
      const answered = await this.#askAssistant(to, s, text, items);
      if (items.length) await this.showFound(to, s, 0);
      if (answered || items.length) return;
    } else if (items.length) {
      return this.showFound(to, s, 0);
    }

    return this.channel.buttons(
      to,
      `По запросу «${text.slice(0, 60)}» ничего не нашёл в каталоге 🤔\nМногие позиции поставляем под заказ — менеджер уточнит наличие и цену. Или попробуйте написать иначе (марка, сечение, артикул).`,
      [
        { id: 'manager', title: '👤 Менеджер' },
        { id: 'catalog', title: '📦 Каталог' },
      ],
    );
  }

  saveEkt(it) {
    const id = `ekt-${crypto.createHash('sha1').update(it.url).digest('hex').slice(0, 10)}`;
    return this.store.external(id, {
      id,
      source: 'ekt',
      title: it.title,
      sku: '',
      unit: it.unit,
      price: it.quote.price,
      priceVat: it.quote.priceVat,
      // «Под заказ» на ekt.kz — и в КП «под заказ», а не «в наличии»
      inStock: !it.onOrder,
      url: it.url,
      params: [],
      quote: it.quote,
      supplierCode: it.code,
      sitePrice: it.price,
    });
  }

  async #askAssistant(to, s, text, found) {
    const content = this.assistant.userTurn ? this.assistant.userTurn(text.slice(0, 2000), found.slice(0, 15)) : text.slice(0, 2000);
    s.history.push({ role: 'user', content });
    let answer = null;
    try {
      answer = await this.assistant.reply(s.history);
    } catch (err) {
      this.log.error('Ошибка AI-консультанта:', err.message);
    }
    if (!answer) {
      s.history.pop();
      return false;
    }
    s.history.push({ role: 'assistant', content: answer });
    // Храним последние сообщения парами, история всегда начинается с реплики клиента.
    if (s.history.length > MAX_HISTORY) s.history = s.history.slice(-MAX_HISTORY);
    await this.channel.text(to, answer);
    return true;
  }
}

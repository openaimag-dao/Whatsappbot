// Запросы цен у других поставщиков (третий шаг поиска после каталога и ekt.kz).
// Позиции заявки без цены → письмо-запрос 3–5 поставщикам → ответы (почта или текст от менеджера) разбирает Claude →
// цена клиенту = (закупка без НДС + доставка до Шымкента) × (1 + наценка) → черновик менеджеру → «ок <номер>» → КП.
import Anthropic from '@anthropic-ai/sdk';
import { askJson } from './spec.js';
import { emailOf } from './mail.js';
import { round2, VAT_RATE } from './money.js';
import { normalize } from './catalog.js';

export const rfqTag = (orderNumber) => `RFQ-${orderNumber}`;

const OFFER_SCHEMA = {
  type: 'object',
  properties: {
    supplier_name: { type: 'string', description: 'Название поставщика из подписи или текста; пусто, если не указано' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          position: { type: 'integer', description: 'Номер позиции из запроса' },
          price: { type: 'number', description: 'Цена за единицу из запроса в тенге; 0, если цены нет' },
          vat: { type: 'string', enum: ['with', 'without', 'not_stated'], description: 'Цена с НДС, без НДС или про НДС в ответе ничего не сказано' },
          unit: { type: 'string', description: 'Единица, к которой относится цена (шт, м, км…)' },
          available: { type: 'boolean', description: 'Есть в наличии или может поставить' },
          lead_days: { type: 'integer', description: 'Срок поставки в календарных днях; 0 — со склада сразу' },
          comment: { type: 'string', description: 'Аналог, мин. партия, кратность и т.п.; пусто, если нечего добавить' },
        },
        required: ['position', 'price', 'vat', 'unit', 'available', 'lead_days', 'comment'],
        additionalProperties: false,
      },
    },
    delivery_cost: { type: 'number', description: 'Стоимость доставки до Шымкента за весь заказ в тенге, если указана; иначе 0' },
    currency: { type: 'string', enum: ['KZT', 'RUB', 'USD', 'OTHER'] },
  },
  required: ['supplier_name', 'items', 'delivery_cost', 'currency'],
  additionalProperties: false,
};

const OFFER_SYSTEM = [
  'Ты разбираешь ответ поставщика на запрос цены электротехнической компании из Шымкента (Казахстан).',
  'Дан список позиций запроса с номерами и текст ответа (письмо или пересказ телефонного разговора).',
  'Для каждой позиции, о которой есть сведения в ответе, верни цену за единицу запроса, наличие и срок.',
  'Если цена указана за другую единицу (например за км вместо м или за упаковку) — пересчитай за единицу запроса и отметь в comment.',
  'Позиции, о которых в ответе ничего нет, не выдумывай — пропусти их. Если поставщик отказал по позиции — available=false, price=0.',
  'Цитаты и прошлые письма ниже ответа («-----Original Message-----», «>») не учитывай.',
].join('\n');

export class OfferReader {
  constructor({ apiKey, model, client }) {
    this.client = client ?? new Anthropic({ apiKey });
    this.model = model;
  }

  // items: [{ title, qty, unit }] → { supplier, delivery, currency, items: [{ index, price, vatIncluded, unit, available, leadDays, comment }] }
  async read(items, text) {
    const list = items.map((it, i) => `${i + 1}. ${it.title} — ${it.qty} ${it.unit}`).join('\n');
    const r = await askJson(this.client, this.model, OFFER_SYSTEM, [{ type: 'text', text: `Позиции запроса:\n${list}\n\nОтвет поставщика:\n${text.slice(0, 20000)}` }], OFFER_SCHEMA);
    return {
      supplier: r.supplier_name,
      delivery: r.delivery_cost || 0,
      currency: r.currency,
      items: r.items
        .filter((x) => x.position >= 1 && x.position <= items.length)
        .map((x) => ({ index: x.position - 1, price: x.price, vatIncluded: x.vat !== 'without', vatStated: x.vat !== 'not_stated', unit: x.unit, available: x.available, leadDays: x.lead_days, comment: x.comment })),
    };
  }
}

// Текст письма-запроса.
export function rfqEmail({ orderNumber, items, shop }) {
  const lines = items.map((it, i) => `${i + 1}. ${it.title} — ${it.qty} ${it.unit}${it.sku ? ` (арт. ${it.sku})` : ''}`);
  return {
    subject: `Запрос цены ${rfqTag(orderNumber)}: ${items.length} поз.`,
    text: [
      'Здравствуйте!',
      '',
      'Просим сообщить цену, наличие и срок поставки по позициям:',
      '',
      ...lines,
      '',
      'Укажите, пожалуйста:',
      '— цену за единицу (с НДС или без НДС),',
      '— наличие на складе или срок поставки,',
      '— стоимость доставки до г. Шымкент (если считаете), возможные аналоги.',
      '',
      `Ответьте, пожалуйста, на это письмо, не меняя тему (${rfqTag(orderNumber)}).`,
      '',
      'С уважением,',
      `отдел снабжения ${shop.name}`,
      shop.phone,
    ].join('\n'),
  };
}

// Поставщики под позиции: совпадение ключевых слов с названиями позиций, иначе все; не больше max.
export function pickSuppliers(suppliers, items, max = 5) {
  const active = suppliers.filter((s) => s.email && !s.disabled);
  const words = items.map((it) => ` ${normalize(it.title)} `);
  const score = (s) => (s.keywords || []).filter((k) => words.some((w) => w.includes(normalize(k)))).length;
  const scored = active.map((s) => ({ s, n: score(s) }));
  const matched = scored.filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  const general = scored.filter((x) => x.n === 0 && !(x.s.keywords || []).length);
  return [...matched, ...general].slice(0, max).map((x) => x.s);
}

// Цена клиенту по закупке: без НДС + доставка до Шымкента, затем наценка.
export function priceFromSupplier({ price, vatIncluded, qty, deliveryShare }, { targetMargin, deliveryPct }) {
  const costNet = vatIncluded ? price / (1 + VAT_RATE) : price;
  const delivery = deliveryShare != null ? deliveryShare / qty : costNet * deliveryPct; // на единицу, без НДС
  const landed = costNet + delivery;
  const priceNet = landed * (1 + targetMargin);
  const priceVat = Math.round(priceNet * (1 + VAT_RATE));
  return { costNet: round2(costNet), delivery: round2(delivery), landed: round2(landed), priceVat, price: round2(priceVat / (1 + VAT_RATE)), margin: targetMargin };
}

export class Procurement {
  constructor({ store, mailer = null, reader = null, shop, pricing, now = () => new Date(), logger = console }) {
    this.store = store;
    this.mailer = mailer;
    this.reader = reader;
    this.shop = shop;
    this.pricing = { targetMargin: 0.15, deliveryPct: 0.05, maxSuppliers: 5, ...pricing };
    this.now = now;
    this.log = logger;
  }

  get canRead() {
    return Boolean(this.reader);
  }

  get canMail() {
    return Boolean(this.mailer?.enabled);
  }

  suppliers() {
    this.store.data.suppliers ??= [];
    return this.store.data.suppliers;
  }

  // «поставщик email@x.kz Название; кабель, провод» — добавить или обновить.
  addSupplier({ email, name, keywords = [], phone = '' }) {
    const list = this.suppliers();
    const key = email.toLowerCase();
    const existing = list.find((s) => s.email === key);
    const entry = { ...(existing || {}), email: key, name: name || existing?.name || key, keywords: keywords.length ? keywords : existing?.keywords || [], phone: phone || existing?.phone || '' };
    if (existing) Object.assign(existing, entry);
    else list.push(entry);
    return entry;
  }

  rfq(orderNumber) {
    this.store.data.rfqs ??= {};
    return this.store.data.rfqs[orderNumber];
  }

  // Позиции заявки без цены, которые нужно запросить.
  static pendingItems(order) {
    return order.items.filter((i) => !(i.priceVat > 0));
  }

  // Разослать запрос по заявке. → { sent: [поставщики], failed: [...] } или null, если нечего/некому отправлять.
  async request(order) {
    const items = Procurement.pendingItems(order).map((i) => ({ id: i.id, title: i.title, qty: i.qty, unit: i.unit, sku: i.sku || '' }));
    if (!items.length) return null;
    this.store.data.rfqs ??= {};
    const rfq = (this.store.data.rfqs[order.number] ??= { orderNumber: order.number, items, createdAt: this.now().toISOString(), suppliers: [], offers: [], seenMail: [] });
    rfq.items = items;
    if (!this.canMail) return { sent: [], failed: [], rfq };
    const targets = pickSuppliers(this.suppliers(), items, this.pricing.maxSuppliers).filter((s) => !rfq.suppliers.some((x) => x.email === s.email));
    const { subject, text } = rfqEmail({ orderNumber: order.number, items, shop: this.shop });
    const sent = [];
    const failed = [];
    for (const s of targets) {
      try {
        await this.mailer.send({ to: s.email, subject, text });
        rfq.suppliers.push({ email: s.email, name: s.name, sentAt: this.now().toISOString() });
        sent.push(s);
      } catch (err) {
        this.log.error(`Письмо поставщику ${s.email}:`, err.message);
        failed.push(s);
      }
    }
    return { sent, failed, rfq };
  }

  // Разобрать ответ поставщика и сохранить предложение. source: 'email' | 'manager'.
  async addOffer(orderNumber, text, { email = '', source = 'manager', name = '' } = {}) {
    const rfq = this.rfq(orderNumber);
    if (!rfq) throw new Error(`По заявке №${orderNumber} запроса поставщикам нет`);
    if (!this.reader) throw new Error('Разбор ответов выключен (нет ANTHROPIC_API_KEY)');
    const parsed = await this.reader.read(rfq.items, text);
    const supplier = this.suppliers().find((s) => email && s.email === email);
    const offer = {
      supplier: supplier?.name || parsed.supplier || name || email || 'поставщик (со слов менеджера)',
      email,
      source,
      currency: parsed.currency,
      delivery: parsed.delivery,
      receivedAt: this.now().toISOString(),
      items: parsed.items,
    };
    rfq.offers.push(offer);
    return offer;
  }

  // Новые письма-ответы по открытым запросам. → [номер заявки, у которой появились предложения]
  async pollMail(openOrders) {
    if (!this.canMail || !this.reader) return [];
    const updated = new Set();
    for (const number of openOrders) {
      const rfq = this.rfq(number);
      if (!rfq) continue;
      let mails;
      try {
        mails = await this.mailer.search(`subject:${rfqTag(number)} -from:me newer_than:30d`);
      } catch (err) {
        this.log.error('Почта:', err.message);
        return [...updated];
      }
      for (const m of mails) {
        if (rfq.seenMail.includes(m.id)) continue;
        rfq.seenMail.push(m.id);
        try {
          await this.addOffer(number, m.text, { email: emailOf(m.from), source: 'email', name: m.from.replace(/<[^>]+>/, '').replace(/"/g, '').trim() });
          updated.add(number);
        } catch (err) {
          this.log.error(`Ответ поставщика по №${number}:`, err.message);
        }
      }
    }
    return [...updated];
  }

  // Лучшее предложение по каждой позиции запроса: минимальная цена с доставкой, при равенстве — короче срок.
  // → [{ item, best: { supplier, ...priceFromSupplier, leadDays, comment, offers } | null }]
  best(orderNumber) {
    const rfq = this.rfq(orderNumber);
    if (!rfq) return [];
    return rfq.items.map((item, index) => {
      const options = [];
      for (const offer of rfq.offers) {
        if (offer.currency && offer.currency !== 'KZT') continue; // валюту пересчитывает менеджер
        const totalCost = offer.items.reduce((s, x) => s + (x.available && x.price > 0 ? x.price * (rfq.items[x.index]?.qty || 0) : 0), 0);
        const x = offer.items.find((o) => o.index === index);
        if (!x || !x.available || !(x.price > 0)) continue;
        // Доставка из ответа делится на позиции пропорционально стоимости
        const deliveryShare = offer.delivery > 0 && totalCost > 0 ? offer.delivery / (1 + VAT_RATE) * ((x.price * item.qty) / totalCost) : null;
        const p = priceFromSupplier({ price: x.price, vatIncluded: x.vatIncluded, qty: item.qty, deliveryShare }, this.pricing);
        // Допущения расчёта — менеджер видит их в черновике
        const assumed = [
          x.vatStated === false ? 'НДС не указан — считаю, что цена с НДС' : '',
          deliveryShare == null ? `доставка не названа — ${Math.round(this.pricing.deliveryPct * 100)}% от закупа` : '',
        ].filter(Boolean);
        options.push({ supplier: offer.supplier, ...p, leadDays: x.leadDays, comment: x.comment, assumed });
      }
      options.sort((a, b) => a.landed - b.landed || a.leadDays - b.leadDays);
      return { item, best: options[0] || null, offers: options.length };
    });
  }
}

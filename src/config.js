const env = process.env;
const asset = (file) => new URL(`../templates/assets/${file}`, import.meta.url).pathname;

// Реквизиты продавцов. В КП и счёте — только телефон, без email и сайта.
export const SELLERS = {
  bereke: {
    key: 'bereke',
    name: 'ИП Bereke',
    logo: ['BEREKE'],
    idLabel: 'БИН',
    id: '050404601141',
    director: 'Сагимбек А. Е.',
    address: 'г. Шымкент, ул. Кайтпас, 285/1',
    phone: '+7 705 615-17-17',
    bank: 'АО «Home Credit Bank» (ДБ АО «ForteBank»)',
    bik: 'INLMKZKA',
    iik: 'KZ53886A220121015657',
    kbe: '',
    knp: '710',
    stampPath: env.STAMP_PATH_BEREKE || asset('stamp_bereke.png'),
  },
  aimag: {
    key: 'aimag',
    name: 'ИП «AIMAG»',
    logo: ['AIM', 'A', 'G'], // средняя часть — акцентным цветом
    idLabel: 'ИИН',
    id: '890922301639',
    director: 'Оразбаев Е. О.',
    address: 'Республика Казахстан, г. Шымкент, Байтерекова, 202',
    phone: '+7 705 615-17-17',
    bank: 'АО «Банк ЦентрКредит»',
    bik: 'KCJBKZKX',
    iik: 'KZ248562204135637519',
    kbe: '',
    knp: '710',
    stampPath: env.STAMP_PATH_AIMAG || env.STAMP_PATH || asset('stamp_sign.png'),
  },
};

export function seller(key) {
  const base = SELLERS[key];
  if (!base) throw new Error(`Неизвестный продавец SELLER=${key}. Есть: ${Object.keys(SELLERS).join(', ')}`);
  const pick = (name, field) => env[`COMPANY_${name}`] || base[field];
  return {
    ...base,
    name: pick('NAME', 'name'),
    id: pick('BIN', 'id'),
    director: pick('DIRECTOR', 'director'),
    address: pick('ADDRESS', 'address'),
    bank: pick('BANK', 'bank'),
    bik: pick('BIK', 'bik'),
    iik: pick('IIK', 'iik'),
    kbe: pick('KBE', 'kbe'),
    knp: pick('KNP', 'knp'),
  };
}

export const config = {
  port: Number(env.PORT || 3000),
  whatsapp: {
    token: env.WHATSAPP_TOKEN || '',
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
    verifyToken: env.WHATSAPP_VERIFY_TOKEN || '',
    appSecret: env.WHATSAPP_APP_SECRET || '',
    apiVersion: env.GRAPH_API_VERSION || 'v23.0',
  },
  shop: {
    name: env.SHOP_NAME || 'AIMAG ELECTRIC',
    currency: env.CURRENCY || '₸',
    phone: env.SHOP_PHONE || '+7 705 615-17-17',
    hours: env.SHOP_HOURS || 'Пн–Пт, 09:00–18:00',
    managerPhone: env.MANAGER_PHONE || '',
  },
  ai: {
    apiKey: env.ANTHROPIC_API_KEY || '',
    model: env.ANTHROPIC_MODEL || 'claude-opus-5-5',
  },
  // Пауза перед разбором спецификации в WhatsApp: ждём, пока клиент пришлёт все фото
  specBatchMs: Number(env.SPEC_BATCH_MS ?? 6000),
  // Токен для служебных страниц (эмулятор, заявки). Если пусто — эмулятор открыт всем.
  adminToken: env.ADMIN_TOKEN || '',
  simulatorEnabled: env.SIMULATOR_ENABLED !== 'false',
  // Продавец в КП и счёте: SELLER=bereke (по умолчанию) или aimag. COMPANY_* переопределяют поля выбранного.
  company: seller(env.SELLER || 'bereke'),
  pricing: {
    // Цена клиенту = цена ekt.kz × (1 − EKT_UNDERCUT)
    ektUndercut: Number(env.EKT_UNDERCUT ?? 0.05),
    // Скидка AIMAG у Электрокомплекта от цены сайта (по умолчанию для всех категорий)
    ektDiscount: Number(env.EKT_DISCOUNT ?? 0.2),
    // Скидки по разделам ekt.kz: JSON {"kabel_provod":0.2,"svetilniki_lampy":0.15}
    ektDiscountByCategory: JSON.parse(env.EKT_DISCOUNT_BY_CATEGORY || '{}'),
    // Ниже этой прибыли (от закупки) позиция уходит менеджеру на подтверждение
    minMargin: Number(env.MIN_MARGIN ?? 0.1),
  },
  firecrawl: {
    apiKey: env.FIRECRAWL_API_KEY || '',
    apiUrl: env.FIRECRAWL_API_URL || 'https://api.firecrawl.dev/v2/scrape',
  },
  dbPath: env.DB_PATH || new URL('../data/db.json', import.meta.url).pathname,
  shopInfoPath: env.SHOP_INFO_PATH || new URL('../data/shop-info.md', import.meta.url).pathname,
  catalogPath: env.CATALOG_PATH || new URL('../data/catalog.json', import.meta.url).pathname,
};

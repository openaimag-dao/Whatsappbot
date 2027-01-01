const env = process.env;
// Контакт продавца в КП и счёте — только этот телефон, без email и сайта.
export const PHONE = '+7 705 615-17-17';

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
  // Продавцы, от имени которых бот выставляет КП и счёт. Менеджер переключает продавца заявки командой
  // «береке 1023» / «аймаг 1023». По умолчанию — ИП Bereke.
  sellers: buildSellers(),
  defaultSeller: env.DEFAULT_SELLER || 'bereke',
  // Цена, уже отправленная клиенту в КП, повторяется в следующих КП на эту позицию N дней
  priceMemoryDays: Number(env.PRICE_MEMORY_DAYS ?? 30),
  // true — каждое КП уходит клиенту только после «ок <номер>» от менеджера
  approveAll: env.APPROVE_ALL_KP === 'true',
  // Наценка для команды «закуп», если менеджер не указал процент
  defaultMarkup: Number(env.DEFAULT_MARKUP ?? 0.2),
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
  // Запросы цен у других поставщиков: письма через Gmail, ответы разбирает Claude.
  procurement: {
    // Наценка к закупке с доставкой; по умолчанию как у «закуп …» (DEFAULT_MARKUP, 20%)
    targetMargin: Number(env.SUPPLIER_MARGIN ?? env.DEFAULT_MARKUP ?? 0.2),
    // Доставка до Шымкента, если поставщик её не назвал: доля от закупки без НДС
    deliveryPct: Number(env.SUPPLIER_DELIVERY_PCT ?? 0.05),
    maxSuppliers: Number(env.SUPPLIER_MAX ?? 5),
  },
  gmail: {
    clientId: env.GMAIL_CLIENT_ID || '',
    clientSecret: env.GMAIL_CLIENT_SECRET || '',
    refreshToken: env.GMAIL_REFRESH_TOKEN || '',
    // Отправитель, например «AIMAG ELECTRIC <openaimag@gmail.com>»; пусто — адрес аккаунта
    from: env.GMAIL_FROM || '',
  },
  // Как часто проверять почту на ответы поставщиков, мс (0 — только по команде «почта»)
  mailPollMs: Number(env.MAIL_POLL_MS ?? 5 * 60 * 1000),
  firecrawl: {
    apiKey: env.FIRECRAWL_API_KEY || '',
    apiUrl: env.FIRECRAWL_API_URL || 'https://api.firecrawl.dev/v2/scrape',
  },
  dbPath: env.DB_PATH || new URL('../data/db.json', import.meta.url).pathname,
  // PostgreSQL: заявки, состояние, ежедневные копии, архив документов. Без него — файл dbPath и архив в archiveDir.
  databaseUrl: env.DATABASE_URL || '',
  backupDays: Number(env.BACKUP_DAYS ?? 30),
  archiveDir: env.ARCHIVE_DIR || new URL('../data/archive', import.meta.url).pathname,
  shopInfoPath: env.SHOP_INFO_PATH || new URL('../data/shop-info.md', import.meta.url).pathname,
  catalogPath: env.CATALOG_PATH || new URL('../data/catalog.json', import.meta.url).pathname,
};

// Продавец по умолчанию (для совместимости: раньше реквизиты были в config.company)
config.company = config.sellers[config.defaultSeller] ?? config.sellers.bereke;

function buildSellers() {
  const sellers = {
    aimag: {
      key: 'aimag',
      brand: 'AIMAG',
      tagline: 'Кабельно-проводниковая продукция и электрооборудование',
      name: env.COMPANY_NAME || 'ИП «AIMAG»',
      idLabel: 'ИИН',
      iin: env.COMPANY_IIN || '890922301639',
      director: env.COMPANY_DIRECTOR || 'Оразбаев Е. О.',
      address: env.COMPANY_ADDRESS || 'Республика Казахстан, г. Шымкент, Байтерекова, 202',
      phone: PHONE,
      bank: env.COMPANY_BANK || 'АО «Банк ЦентрКредит»',
      bik: env.COMPANY_BIK || 'KCJBKZKX',
      iik: env.COMPANY_IIK || 'KZ248562204135637519',
      kbe: env.COMPANY_KBE || '',
      knp: env.COMPANY_KNP || '710',
      stampPath: env.STAMP_PATH || new URL('../templates/assets/stamp_sign.png', import.meta.url).pathname,
    },
  };
  // Bereke: свои реквизиты, печать и факсимиле руководителя. Шапка с логотипом AIMAG ELECTRIC в КП остаётся
  // (BEREKE_BRAND=BEREKE — вместо логотипа название Bereke). Поля можно переопределить через BEREKE_* в .env.
  sellers.bereke = {
    key: 'bereke',
    brand: env.BEREKE_BRAND || 'AIMAG',
    tagline: env.BEREKE_TAGLINE ?? 'Кабельно-проводниковая продукция и электрооборудование',
    name: env.BEREKE_NAME || 'ИП Bereke',
    idLabel: 'БИН',
    iin: env.BEREKE_BIN || '050404601141',
    director: env.BEREKE_DIRECTOR || 'Сагимбек А. Е.', // Сагимбек Аяулым Ергаликызы
    address: env.BEREKE_ADDRESS || 'г. Шымкент, ул. Кайтпас, 285/1',
    phone: PHONE,
    bank: env.BEREKE_BANK || 'АО «Home Credit Bank» (ДБ АО «ForteBank»)',
    bik: env.BEREKE_BIK || 'INLMKZKA',
    iik: env.BEREKE_IIK || 'KZ53886A220121015657',
    kbe: env.BEREKE_KBE || '19',
    knp: env.BEREKE_KNP || '710',
    stampPath: env.BEREKE_STAMP_PATH || new URL('../templates/assets/stamp_bereke.png', import.meta.url).pathname,
  };
  return sellers;
}

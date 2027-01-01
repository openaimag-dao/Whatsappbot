import pg from 'pg';
import { config } from './config.js';
import { createApp } from './app.js';
import { FileArchive, PgArchive, PgStore } from './db.js';

// Хранилище: PostgreSQL (DATABASE_URL) или файл data/db.json; архив документов — в базе или в папке.
let store;
let archive;
let pool;
if (config.databaseUrl) {
  pool = new pg.Pool({ connectionString: config.databaseUrl, max: 5 });
  store = await PgStore.open(pool, { importFile: config.dbPath, backupDays: config.backupDays });
  archive = new PgArchive(pool);
  console.log(`База данных: PostgreSQL${store.imported ? ` (перенесены данные из ${store.imported})` : ''}. Заявок: ${store.data.orders.length}.`);
} else {
  archive = new FileArchive(config.archiveDir);
  console.warn(`⚠️  DATABASE_URL не задан — заявки в файле ${config.dbPath}, документы в ${config.archiveDir}.`);
}

const { app, bot, catalog, assistant, ekt, procurement } = createApp(config, { ...(store ? { store } : {}), archive });

// Остановка сервиса (деплой, перезапуск): дописать последние изменения в базу
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, async () => {
    try {
      await store?.flushed();
      await pool?.end();
    } finally {
      process.exit(0);
    }
  });
}

app.listen(config.port, () => {
  console.log(
    `Бот «${config.shop.name}» (${catalog.size} товаров) слушает порт ${config.port}. AI-консультант: ${assistant ? 'включён' : 'выключен'}. ` +
      `Поиск на ekt.kz: ${ekt.enabled ? 'включён' : 'выключен (нет FIRECRAWL_API_KEY)'}`,
  );
  if (config.simulatorEnabled) {
    console.log(`Эмулятор: http://localhost:${config.port}/simulator${config.adminToken ? '?token=<ADMIN_TOKEN>' : ''}`);
    if (!config.adminToken) console.warn('⚠️  ADMIN_TOKEN не задан — эмулятор доступен всем, у кого есть адрес.');
  }
  if (procurement.canMail && config.mailPollMs > 0) {
    // Ответы поставщиков: черновики приходят менеджеру в WhatsApp
    setInterval(() => bot.checkSupplierMail().catch((err) => console.error('Почта поставщиков:', err.message)), config.mailPollMs).unref();
  }
  console.log(`Запросы поставщикам по почте: ${procurement.canMail ? 'включены' : 'выключены (нет GMAIL_*)'}. Разбор ответов: ${procurement.canRead ? 'включён' : 'выключен (нет ANTHROPIC_API_KEY)'}`);
  if (!config.whatsapp.token || !config.whatsapp.phoneNumberId) {
    console.warn('⚠️  WhatsApp не подключён (WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID) — работает только эмулятор.');
  }
});

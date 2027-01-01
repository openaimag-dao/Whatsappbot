// Хранение в PostgreSQL (DATABASE_URL): состояние бота, заявки для отчётов, ежедневные копии, архив документов.
// Без DATABASE_URL бот работает как раньше — с файлом data/db.json и архивом в папке.
//
// Бот держит данные в памяти (store.data) и после каждого сообщения вызывает store.save().
// PgStore записывает снимок в bot_state (одна строка JSONB), заявки — построчно в orders (для выборок и отчётов),
// раз в сутки кладёт копию в bot_state_history (хранится BACKUP_DAYS дней). Записи идут по очереди, без гонок.
// Рассчитан на один экземпляр бота (одна реплика сервиса).
import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store.js';

const SCHEMA = `
create table if not exists bot_state (
  id int primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
create table if not exists bot_state_history (
  id bigserial primary key,
  day date not null unique,
  data jsonb not null,
  created_at timestamptz not null default now()
);
create table if not exists orders (
  number int primary key,
  status text,
  phone text,
  name text,
  seller text,
  total numeric(16,2),
  kp_number text,
  invoice_number text,
  created_at timestamptz,
  updated_at timestamptz not null default now(),
  data jsonb not null
);
create index if not exists orders_status_idx on orders (status);
create table if not exists documents (
  id bigserial primary key,
  kind text not null,
  number text not null,
  order_number int,
  filename text not null,
  mime text not null,
  size int not null,
  content bytea not null,
  created_at timestamptz not null default now()
);
create index if not exists documents_order_idx on documents (order_number);
create index if not exists documents_number_idx on documents (number);
`;

export async function migrate(pool) {
  await pool.query(SCHEMA);
}

export class PgStore extends Store {
  constructor(pool, { backupDays = 30, logger = console, now = () => new Date() } = {}) {
    super(null);
    this.pool = pool;
    this.backupDays = backupDays;
    this.log = logger;
    this.now = now;
    this.queue = Promise.resolve();
    this.orderHashes = new Map();
    this.lastBackupDay = null;
  }

  // Загрузить состояние из базы. При первом запуске — перенести data/db.json, если он есть.
  static async open(pool, { importFile = null, ...opts } = {}) {
    await migrate(pool);
    const store = new PgStore(pool, opts);
    const { rows } = await pool.query('select data from bot_state where id = 1');
    if (rows[0]) {
      store.data = { ...store.data, ...rows[0].data };
    } else if (importFile && fs.existsSync(importFile)) {
      store.data = { ...store.data, ...JSON.parse(fs.readFileSync(importFile, 'utf8')) };
      store.imported = importFile;
    }
    for (const o of store.data.orders) store.orderHashes.set(o.number, JSON.stringify(o));
    const last = await pool.query('select max(day)::text as day from bot_state_history');
    store.lastBackupDay = last.rows[0]?.day ?? null;
    if (store.imported) {
      store.orderHashes.clear(); // все заявки из файла — в таблицу orders
      store.save();
      await store.flushed();
    }
    return store;
  }

  // Запись по очереди: следующий снимок пишется после предыдущего. Ошибки — в лог, бот продолжает работать.
  save() {
    const snapshot = JSON.stringify(this.data);
    this.queue = this.queue.then(() => this.#write(snapshot)).catch((err) => this.log.error('Запись в базу не удалась:', err.message));
    return this.queue;
  }

  flushed() {
    return this.queue;
  }

  async #write(snapshot) {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(
        'insert into bot_state (id, data, updated_at) values (1, $1, now()) on conflict (id) do update set data = excluded.data, updated_at = now()',
        [snapshot],
      );
      const data = JSON.parse(snapshot);
      for (const o of data.orders) {
        const json = JSON.stringify(o);
        if (this.orderHashes.get(o.number) === json) continue;
        await client.query(
          `insert into orders (number, status, phone, name, seller, total, kp_number, invoice_number, created_at, updated_at, data)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now(), $10)
           on conflict (number) do update set status = excluded.status, phone = excluded.phone, name = excluded.name,
             seller = excluded.seller, total = excluded.total, kp_number = excluded.kp_number,
             invoice_number = excluded.invoice_number, updated_at = now(), data = excluded.data`,
          [o.number, o.status ?? null, o.phone ?? null, o.name ?? null, o.seller ?? null, o.kp?.total ?? o.total ?? null,
            o.kp?.number ?? null, o.invoice?.number ?? null, o.createdAt ?? null, json],
        );
        this.orderHashes.set(o.number, json);
      }
      // Ежедневная копия (по дате Алматы) и удаление старых
      const day = this.now().toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
      if (this.lastBackupDay !== day) {
        await client.query('insert into bot_state_history (day, data) values ($1, $2) on conflict (day) do nothing', [day, snapshot]);
        await client.query(`delete from bot_state_history where day < ($1::date - $2::int)`, [day, this.backupDays]);
        this.lastBackupDay = day;
      }
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}

// Архив отправленных документов: КП, счёт, накладная, черновик ЭСФ.
// doc: { kind: 'kp'|'invoice'|'waybill'|'esf', number, orderNumber, filename, mime, content: Buffer }
export class PgArchive {
  constructor(pool) {
    this.pool = pool;
  }

  async save(doc) {
    const { rows } = await this.pool.query(
      'insert into documents (kind, number, order_number, filename, mime, size, content) values ($1, $2, $3, $4, $5, $6, $7) returning id',
      [doc.kind, doc.number, doc.orderNumber ?? null, doc.filename, doc.mime, doc.content.length, doc.content],
    );
    return rows[0].id;
  }

  // Последние документы; orderNumber — только по заявке.
  async list({ orderNumber = null, limit = 50 } = {}) {
    const { rows } = await this.pool.query(
      `select id, kind, number, order_number as "orderNumber", filename, mime, size, created_at as "createdAt"
       from documents where ($1::int is null or order_number = $1) order by id desc limit $2`,
      [orderNumber, limit],
    );
    return rows.map((r) => ({ ...r, id: String(r.id) }));
  }

  async get(id) {
    const { rows } = await this.pool.query('select filename, mime, content from documents where id = $1', [id]);
    return rows[0] ?? null;
  }
}

// Архив в папке (когда базы нет): <dir>/ГГГГ-ММ/<заявка>_<файл> и индекс index.json.
export class FileArchive {
  constructor(dir) {
    this.dir = dir;
    this.indexPath = path.join(dir, 'index.json');
  }

  #index() {
    return fs.existsSync(this.indexPath) ? JSON.parse(fs.readFileSync(this.indexPath, 'utf8')) : [];
  }

  async save(doc) {
    const index = this.#index();
    const id = String((index.at(-1)?.id ? Number(index.at(-1).id) : 0) + 1);
    const month = new Date().toISOString().slice(0, 7);
    const rel = path.join(month, `${doc.orderNumber ?? 'без-заявки'}_${id}_${doc.filename.replace(/[\\/]/g, '_')}`);
    fs.mkdirSync(path.join(this.dir, month), { recursive: true });
    fs.writeFileSync(path.join(this.dir, rel), doc.content);
    index.push({ id, kind: doc.kind, number: doc.number, orderNumber: doc.orderNumber ?? null, filename: doc.filename, mime: doc.mime, size: doc.content.length, createdAt: new Date().toISOString(), file: rel });
    fs.writeFileSync(this.indexPath, JSON.stringify(index, null, 1));
    return id;
  }

  async list({ orderNumber = null, limit = 50 } = {}) {
    return this.#index()
      .filter((d) => orderNumber == null || d.orderNumber === Number(orderNumber))
      .slice(-limit)
      .reverse()
      .map(({ file, ...d }) => d);
  }

  async get(id) {
    const d = this.#index().find((x) => x.id === String(id));
    if (!d) return null;
    return { filename: d.filename, mime: d.mime, content: fs.readFileSync(path.join(this.dir, d.file)) };
  }
}

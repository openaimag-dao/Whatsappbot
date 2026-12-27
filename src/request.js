// Заявка текстом в чате: «ВВГнг 3х2,5 — 200 м», «автомат 25А 10 шт», «200м СИП-4 4х16»,
// «Прошу КП на кабель ВВГ 3х2.5 - 500м и АВВГ 4х16 - 200м».
// Разбор без модели: позиция = название + количество с единицей (или количество после «—», «:», «=»).
// В одной строке может быть несколько позиций; приветствие и «прошу выставить КП на» отбрасываются.

const UNIT = '(м\\.?|мп|п\\.?м\\.?|метр(?:ов|а)?|км|шт\\.?|штук[аи]?|кг|тн?|компл(?:ект(?:ов|а)?)?\\.?|к-т|упак(?:овк[аи])?\\.?|уп\\.?|пач(?:к[аи])?\\.?|рул(?:он(?:ов|а)?)?\\.?|бух(?:т[аы])?|бар(?:абан(?:ов|а)?)?)';
const NUM = '(\\d+(?:[.,]\\d+)?)';
const END = '(?![а-яёa-z0-9])';
// Количество с единицей в любом месте строки: «… 500м», «… — 20 шт.»
const QTY = new RegExp(`${NUM}\\s*${UNIT}${END}\\.?`, 'gi');
// «200 м ВВГ 3х2,5» — количество в начале
const HEAD = new RegExp(`^${NUM}\\s*${UNIT}${END}\\.?\\s+(.+)$`, 'i');
// «название — 200» (единица не указана, но есть разделитель)
const TAIL_BARE = new RegExp(`^(.+?)\\s*[—–:=]\\s*${NUM}\\s*$|^(.+?)\\s+-\\s+${NUM}\\s*$`, 'i');

const CABLE = /кабел|провод|ввг|аввг|сип|кг-|пвс|шввп|nym|ппг|апвпу|асб|сб[лш]?|кввг|утп|utp|ftp/i;

// Слова в начале позиции, которые не относятся к товару: приветствие, просьба, связки.
const FILLER = new Set(
  ('здравствуйте здравствуй добрый доброе день утро вечер привет салам салем сәлем сәлеметсіз сәлеметсіздер бе '
    + 'прошу просим пожалуйста выставить выставьте выставите сделать сделайте дайте пришлите скиньте отправьте подготовьте '
    + 'нужно нужен нужна нужны надо необходимо требуется интересует интересуют хотим хочу купить закупить '
    + 'кп коммерческое предложение счет счёт оплату на оплата цена цену цены стоимость бағасы қанша сколько стоит '
    + 'и а также еще ещё ещe плюс тоже нам мне').split(' '),
);

// Числительные словами: «сто метров» → «100 метров»
const NUMBER_WORDS = {
  один: 1, одна: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10,
  пятнадцать: 15, двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50, шестьдесят: 60, семьдесят: 70, восемьдесят: 80, девяносто: 90,
  сто: 100, двести: 200, триста: 300, четыреста: 400, пятьсот: 500, шестьсот: 600, семьсот: 700, восемьсот: 800, девятьсот: 900,
  тысяча: 1000, тысячу: 1000, полтысячи: 500,
};

export function normalizeUnit(raw, name = '') {
  const u = String(raw || '').toLowerCase().replace(/\./g, '');
  if (!u) return CABLE.test(name) ? 'м' : 'шт';
  if (/^(м|мп|пм|метр)/.test(u)) return 'м';
  if (u === 'км') return 'км';
  if (/^шт/.test(u)) return 'шт';
  if (u === 'кг') return 'кг';
  if (/^тн?$/.test(u)) return 'т';
  if (/^(компл|к-т)/.test(u)) return 'компл';
  if (/^уп/.test(u)) return 'упак';
  if (/^пач/.test(u)) return 'пачка';
  if (/^рул/.test(u)) return 'рулон';
  if (/^бух/.test(u)) return 'бухта';
  if (/^бар/.test(u)) return 'барабан';
  return u;
}

// «3 на 2.5» → «3х2.5», «сто метров» → «100 метров»
function prepare(line) {
  return line
    .replace(/(\d)\s+на\s+(\d)/gi, '$1х$2')
    .replace(/(^|[\s,;:—–-])([а-яё]+)(?=\s+(?:м|метр|км|шт|штук|компл|кг)[а-яё.]*(?![а-яё]))/gi, (all, pre, word) =>
      NUMBER_WORDS[word.toLowerCase()] ? `${pre}${NUMBER_WORDS[word.toLowerCase()]}` : all,
    );
}

// Название позиции: без приветствия, просьбы и разделителей по краям.
function cleanName(raw) {
  let s = raw
    .replace(/^\s*(?:\d{1,3}\s*[.)]\s+|[-–—•*·]\s*)/, '') // «1. », «2) », «- », «• »
    .replace(/[\s,;:=—–-]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Предложение-приветствие до «!» или «?» — не товар
  const parts = s.split(/[!?]\s*/);
  if (parts.length > 1) s = parts.filter((p) => p.trim()).pop() || '';
  // Слова-просьбы в начале
  const words = s.split(' ');
  const filler = (w) => FILLER.has(w.toLowerCase().replace(/[,.:;]+$/, ''));
  while (words.length > 1 && filler(words[0])) words.shift();
  while (words.length > 1 && filler(words.at(-1))) words.pop();
  s = words.join(' ').replace(/^[\s,;:=—–-]+/, '').trim();
  return s;
}

// Только приветствие, просьба и связки — товара нет.
function onlyFiller(text) {
  const words = text.toLowerCase().split(/[^а-яёa-z0-9-]+/i).filter(Boolean);
  return words.every((w) => FILLER.has(w));
}

function position(name, qty, unit) {
  const clean = cleanName(name);
  const value = Number(String(qty).replace(',', '.'));
  // Название должно содержать буквы; количество — положительное
  if (!/[а-яёa-z]{2,}/i.test(clean) || !(value > 0)) return null;
  // Поисковый запрос: без «мм2»/«кв.мм» (в названиях каталога их не пишут) и без окончаний множественного
  // числа и падежа у слов («изоляторы» → «изолятор», «кабеля» → «кабел»): поиск ищет подстроку.
  const query =
    clean
      .replace(/\s*(?:мм2|мм²|кв\.?\s?мм)(?![а-яёa-z0-9])/gi, '')
      .split(' ')
      .map((w) => (/^[а-яё]{6,}$/i.test(w) ? w.replace(/(ами|ями|ые|ый|ой|ая|ое|ие|ий|ую|ых|ым|ов|ев|ей|ы|и|а|я)$/i, '') : w))
      .join(' ')
      .trim() || clean;
  return { name: clean, query, codes: [], qty: value, unit: normalizeUnit(unit, clean) };
}

// Одна строка → позиции (обычно одна, но бывает «… 500м и … 200м»).
export function parseLine(line) {
  const text = prepare(String(line || '').trim());
  if (text.length < 3) return [];
  const head = text.match(HEAD);
  if (head && !text.slice(head[0].length - head[3].length).match(QTY)) {
    const p = position(head[3], head[1], head[2]);
    return p ? [p] : [];
  }
  const out = [];
  const found = [...text.matchAll(QTY)];
  // Количество перед названием: «нужно 2 шт автомат ВА47 и 300 м кабеля»
  const qtyFirst = found.length && onlyFiller(text.slice(0, found[0].index));
  found.forEach((m, k) => {
    const end = m.index + m[0].length;
    const name = qtyFirst ? text.slice(end, found[k + 1]?.index ?? text.length) : text.slice(k ? found[k - 1].index + found[k - 1][0].length : 0, m.index);
    const p = position(name, m[1], m[2]);
    if (p) out.push(p);
  });
  if (out.length) return out; // текст после последнего количества («, БИН …») — не позиция
  const bare = text.match(TAIL_BARE);
  if (bare) {
    const p = position(bare[1] ?? bare[3], bare[2] ?? bare[4], '');
    return p ? [p] : [];
  }
  return [];
}

// Текст сообщения → позиции. Строки без количества (приветствие, «нужно КП») пропускаются.
export function parseRequestText(text) {
  return String(text || '')
    .split(/\n|;/)
    .flatMap(parseLine);
}

// Похоже ли сообщение на заявку списком: есть позиции с количеством
// (одна строка «ВВГнг 3х2,5 200 м» — тоже заявка).
export function looksLikeRequest(text) {
  return parseRequestText(text).length > 0;
}

// БИН/ИИН в тексте заявки («… БИН 060340007296 ТОО Энерго») — пригодится для счёта.
export function findBin(text) {
  return String(text || '').match(/(?<!\d)\d{12}(?!\d)/)?.[0] || '';
}

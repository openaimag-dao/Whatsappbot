// Заявка текстом в чате: «ВВГнг 3х2,5 — 200 м», «автомат 25А 10 шт», «200м СИП-4 4х16».
// Разбор без модели: строка = позиция, если в ней есть количество с единицей
// (или количество после явного разделителя «—», «-», «:», «=»).

const UNIT = '(м\\.?|мп|п\\.?м\\.?|метр(?:ов|а)?|км|шт\\.?|штук[аи]?|кг|тн?|компл(?:ект(?:ов|а)?)?\\.?|к-т|упак(?:овк[аи])?\\.?|уп\\.?|пач(?:к[аи])?\\.?|рул(?:он(?:ов|а)?)?\\.?|бух(?:т[аы])?|бар(?:абан(?:ов|а)?)?)';
const NUM = '(\\d+(?:[.,]\\d+)?)';
const END = '(?![а-яёa-z0-9])';
// «название — 200 м», «название 200м», «название: 200 шт.»
const TAIL = new RegExp(`^(.+?)[\\s,;:=—–-]+${NUM}\\s*${UNIT}${END}\\.?\\s*$`, 'i');
// «название — 200» (единица не указана, но есть разделитель)
const TAIL_BARE = new RegExp(`^(.+?)\\s*[—–:=]\\s*${NUM}\\s*$|^(.+?)\\s+-\\s+${NUM}\\s*$`, 'i');
// «200 м ВВГ 3х2,5»
const HEAD = new RegExp(`^${NUM}\\s*${UNIT}${END}\\.?\\s+(.+)$`, 'i');

const CABLE = /кабел|провод|ввг|аввг|сип|кг-|пвс|шввп|nym|ппг|апвпу|асб|сб[лш]?|кввг|утп|utp|ftp/i;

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

const clean = (s) =>
  s
    .replace(/^\s*(?:\d{1,3}\s*[.)]\s+|[-–—•*·]\s*)/, '') // «1. », «2) », «- », «• »
    .replace(/[\s,;:=—–-]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

// Одна строка → позиция или null.
export function parseLine(line) {
  const text = clean(line);
  if (!text || text.length < 3) return null;
  let name;
  let qty;
  let unit = '';
  let m = text.match(TAIL);
  if (m) [, name, qty, unit] = m;
  else if ((m = text.match(HEAD))) [, qty, unit, name] = m;
  else if ((m = text.match(TAIL_BARE))) {
    name = m[1] ?? m[3];
    qty = m[2] ?? m[4];
  } else return null;
  name = clean(name);
  const value = Number(String(qty).replace(',', '.'));
  // Название должно содержать буквы; количество — положительное
  if (!/[а-яёa-z]{2,}/i.test(name) || !(value > 0)) return null;
  // «мм2», «кв.мм» в названиях каталога не пишут — из поискового запроса убираем
  const query = name.replace(/\s*(?:мм2|мм²|кв\.?\s?мм)(?![а-яёa-z0-9])/gi, '').trim() || name;
  return { name, query, codes: [], qty: value, unit: normalizeUnit(unit, name) };
}

// Текст сообщения → позиции. Строки без количества (приветствие, «нужно КП») пропускаются.
export function parseRequestText(text) {
  return String(text || '')
    .split(/\n|;/)
    .map(parseLine)
    .filter(Boolean);
}

// Похоже ли сообщение на заявку списком: есть позиции с количеством
// (одна строка «ВВГнг 3х2,5 200 м» — тоже заявка).
export function looksLikeRequest(text) {
  return parseRequestText(text).length > 0;
}

// Почта для запросов поставщикам: Gmail API (REST) с OAuth refresh token.
// Нужны GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN (scope gmail.modify). Без них почта выключена.

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

// Заголовок письма в RFC 2047 (кириллица в теме и имени отправителя).
const encodeHeader = (text) => (/^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text).toString('base64')}?=`);

export function buildRaw({ from, to, subject, text, replyTo }) {
  const lines = [
    from ? `From: ${from}` : null,
    `To: ${to}`,
    replyTo ? `Reply-To: ${replyTo}` : null,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(text).toString('base64').replace(/.{76}/g, '$&\r\n'),
  ].filter((l) => l !== null);
  return Buffer.from(lines.join('\r\n')).toString('base64url');
}

const header = (msg, name) => msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

// Текст письма: text/plain из частей; если его нет — text/html без тегов.
export function messageText(payload) {
  const parts = [];
  const walk = (p) => {
    if (!p) return;
    if (p.parts) p.parts.forEach(walk);
    else if (p.body?.data) parts.push({ mime: p.mimeType, text: Buffer.from(p.body.data, 'base64url').toString('utf8') });
  };
  walk(payload);
  const plain = parts.filter((p) => p.mime === 'text/plain').map((p) => p.text).join('\n');
  if (plain) return plain;
  return parts
    .filter((p) => p.mime === 'text/html')
    .map((p) => p.text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' '))
    .join('\n');
}

// Адрес из «Имя <email>».
export const emailOf = (from) => (from.match(/<([^>]+)>/)?.[1] || from).trim().toLowerCase();

export class GmailMailer {
  constructor({ clientId, clientSecret, refreshToken, from = '', fetchImpl = fetch }) {
    this.creds = { clientId, clientSecret, refreshToken };
    this.from = from;
    this.fetch = fetchImpl;
    this.token = null;
  }

  get enabled() {
    return Boolean(this.creds.clientId && this.creds.clientSecret && this.creds.refreshToken);
  }

  async #accessToken() {
    if (this.token && this.token.expires > Date.now() + 60_000) return this.token.value;
    const res = await this.fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.creds.clientId,
        client_secret: this.creds.clientSecret,
        refresh_token: this.creds.refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    if (!res.ok) throw new Error(`Gmail OAuth ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    this.token = { value: json.access_token, expires: Date.now() + (json.expires_in || 3600) * 1000 };
    return this.token.value;
  }

  async #api(path, init = {}) {
    const res = await this.fetch(`${API}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${await this.#accessToken()}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
    });
    if (!res.ok) throw new Error(`Gmail ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }

  // → { id, threadId }
  async send({ to, subject, text, replyTo }) {
    const raw = buildRaw({ from: this.from, to, subject, text, replyTo });
    return this.#api('/messages/send', { method: 'POST', body: JSON.stringify({ raw }) });
  }

  // Входящие письма по запросу Gmail (например «subject:RFQ-1023 newer_than:14d -from:me»).
  // → [{ id, threadId, from, subject, text, date }]
  async search(query, max = 20) {
    const list = await this.#api(`/messages?q=${encodeURIComponent(query)}&maxResults=${max}`);
    const out = [];
    for (const { id } of list.messages || []) {
      const msg = await this.#api(`/messages/${id}?format=full`);
      out.push({
        id,
        threadId: msg.threadId,
        from: header(msg, 'From'),
        subject: header(msg, 'Subject'),
        date: new Date(Number(msg.internalDate) || Date.now()).toISOString(),
        text: messageText(msg.payload),
      });
    }
    return out;
  }
}

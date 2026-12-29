'use strict';
/*
 * Uranium Browser v3 mail client: IMAP (list/read) + SMTP (send).
 * Node CommonJS, no dependencies (net/tls/crypto only).
 *
 *   imapList({host, port, user, pass, secure=true, limit=20, mailbox='INBOX'})
 *     -> {ok, total, messages:[{uid, from, subject, date, seen}]}  (newest first)
 *   imapRead({host, port, user, pass, secure, uid, mailbox='INBOX'})
 *     -> {ok, uid, from, subject, date, text, seen}  (marks \Seen via STORE)
 *   smtpSend({host, port, user, pass, secure=true, from, to, subject, text})
 *     -> {ok}
 *
 * Failures return {ok:false, error} instead of throwing. Credentials are
 * never logged and never embedded in error messages. `secure:false` means
 * plain TCP (local mocks / tests); for SMTP a server advertising STARTTLS
 * is upgraded automatically. Optional `timeoutMs` (default 20000) bounds
 * the whole operation. Default ports: IMAP 993/143, SMTP 465/587.
 */
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

/* ---------------- connection: buffered line + literal reader ---------------- */

class Conn {
  constructor(sock, timeoutMs) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.ended = false;
    this.err = null;
    this.waiters = [];
    this._onData = (d) => { this.buf = Buffer.concat([this.buf, d]); this._wake(); };
    this._onError = (e) => this.fail(e);
    this._onClose = () => { this.ended = true; this._wake(); };
    this._attach(sock);
    this.timer = setTimeout(() => this.fail(new Error('Connection timed out')), timeoutMs);
    if (this.timer.unref) this.timer.unref();
  }
  _attach(sock) {
    this.sock = sock;
    sock.on('data', this._onData);
    sock.on('error', this._onError);
    sock.on('close', this._onClose);
  }
  _detach() {
    this.sock.removeListener('data', this._onData);
    this.sock.removeListener('error', this._onError);
    this.sock.removeListener('close', this._onClose);
  }
  _wake() { this.waiters.splice(0).forEach((fn) => fn()); }
  fail(e) {
    if (!this.err) this.err = e instanceof Error ? e : new Error(String(e));
    try { this.sock.destroy(); } catch (_) { /* already gone */ }
    this._wake();
  }
  async _wait() {
    if (this.err) throw this.err;
    if (this.ended) return;
    await new Promise((r) => this.waiters.push(r));
    if (this.err) throw this.err;
  }
  async readLine() {
    for (;;) {
      const i = this.buf.indexOf(10); // \n
      if (i >= 0) {
        const line = this.buf.slice(0, i).toString('utf8').replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        return line;
      }
      if (this.ended) throw this.err || new Error('Connection closed by server');
      await this._wait();
    }
  }
  async readBytes(n) {
    while (this.buf.length < n) {
      if (this.ended) throw this.err || new Error('Connection closed by server');
      await this._wait();
    }
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }
  /* One logical IMAP response: a line plus any {n} literals inlined as
   * \u0001<index>\u0002 placeholders, literal bodies in `literals`. */
  async readResponse() {
    let text = '';
    const literals = [];
    for (;;) {
      const line = await this.readLine();
      const m = line.match(/\{(\d+)\+?\}$/);
      if (!m) { text += line; break; }
      text += line.slice(0, m.index) + '\u0001' + literals.length + '\u0002';
      literals.push((await this.readBytes(parseInt(m[1], 10))).toString('utf8'));
    }
    return { text, literals };
  }
  write(s) {
    return new Promise((resolve, reject) => {
      if (this.err) return reject(this.err);
      this.sock.write(s, 'utf8', (e) => (e ? reject(e) : resolve()));
    });
  }
  async upgradeTLS(host) { // SMTP STARTTLS
    const plain = this.sock;
    this._detach();
    this.buf = Buffer.alloc(0);
    const secureSock = tls.connect({
      socket: plain,
      servername: net.isIP(host) ? undefined : host,
    });
    this._attach(secureSock);
    await waitConnected(secureSock, true);
  }
  close() {
    clearTimeout(this.timer);
    try { this.sock.end(); } catch (_) { /* ignore */ }
    const t = setTimeout(() => { try { this.sock.destroy(); } catch (_) { /* ignore */ } }, 250);
    if (t.unref) t.unref();
  }
}

function waitConnected(sock, secure) {
  return new Promise((resolve, reject) => {
    const ev = secure ? 'secureConnect' : 'connect';
    const cleanup = () => {
      sock.removeListener('error', onErr);
      sock.removeListener('close', onClose);
      sock.removeListener(ev, onOk);
    };
    const onErr = (e) => { cleanup(); reject(e); };
    const onClose = () => { cleanup(); reject(new Error('Connection closed by server')); };
    const onOk = () => { cleanup(); resolve(); };
    sock.once('error', onErr);
    sock.once('close', onClose);
    sock.once(ev, onOk);
  });
}

async function connect(host, port, secure, timeoutMs) {
  if (!host) throw new Error('Mail server host is required');
  const sock = secure
    ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host })
    : net.connect({ host, port });
  const conn = new Conn(sock, timeoutMs);
  try {
    await waitConnected(sock, secure);
  } catch (e) {
    conn.fail(e);
    throw conn.err || e;
  }
  return conn;
}

const delay = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });
const timeoutOf = (o) => o.timeoutMs || o.timeout || 20000;

/* ---------------- MIME helpers ---------------- */

function decodeBytes(buf, charset) {
  const cs = String(charset || 'utf-8').toLowerCase();
  if (cs.includes('8859') || cs.includes('1252') || cs.includes('latin')) return buf.toString('latin1');
  if (cs.includes('utf-16')) return buf.toString('utf16le');
  return buf.toString('utf8');
}

function decodeQuotedPrintable(s, charset) {
  const clean = String(s).replace(/=\r?\n/g, ''); // soft line breaks
  const bytes = [];
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(clean.slice(i + 1, i + 3))) {
      bytes.push(parseInt(clean.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const ch = String.fromCodePoint(clean.codePointAt(i));
      for (const x of Buffer.from(ch, 'utf8')) bytes.push(x);
      i += ch.length - 1;
    }
  }
  return decodeBytes(Buffer.from(bytes), charset);
}

function decodeTransfer(body, encoding, charset) {
  const enc = String(encoding || '').toLowerCase().trim();
  if (enc === 'base64') {
    return decodeBytes(Buffer.from(String(body).replace(/[^A-Za-z0-9+/=]/g, ''), 'base64'), charset);
  }
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body, charset);
  return String(body); // 7bit / 8bit / binary: already utf8-decoded off the wire
}

/* RFC 2047 encoded-words in headers, e.g. =?UTF-8?Q?Caf=C3=A9?= */
function decodeMimeWords(value) {
  if (!value) return '';
  return String(value)
    .replace(/(\?=)[ \t]+(=\?)/g, '$1$2') // whitespace between words is dropped
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, charset, kind, data) => {
      try {
        if (kind.toUpperCase() === 'B') return decodeBytes(Buffer.from(data, 'base64'), charset);
        return decodeQuotedPrintable(data.replace(/_/g, ' '), charset);
      } catch (_) { return data; }
    })
    .trim();
}

function parseHeaders(block) {
  const headers = {};
  let last = null;
  for (const rawLine of String(block || '').split(/\r?\n/)) {
    if (/^[ \t]/.test(rawLine) && last) { // folded continuation
      headers[last] += ' ' + rawLine.trim();
      continue;
    }
    const m = rawLine.match(/^([^:\s]+):\s?(.*)$/);
    if (m) { last = m[1].toLowerCase(); if (!(last in headers)) headers[last] = m[2]; }
    else last = null;
  }
  return headers;
}

function parseContentType(value) {
  const parts = String(value || 'text/plain').split(';');
  const type = parts[0].trim().toLowerCase() || 'text/plain';
  const params = {};
  for (const p of parts.slice(1)) {
    const m = p.match(/^\s*([^=]+)="?([^"]*)"?\s*$/);
    if (m) params[m[1].trim().toLowerCase()] = m[2];
  }
  return { type, params };
}

function stripHtml(html) {
  return String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* Best-effort plain text from a (possibly multipart) message body. */
function extractText(headers, body) {
  const { type, params } = parseContentType(headers['content-type']);
  if (type.startsWith('multipart/') && params.boundary) {
    const chunks = String(body).split('--' + params.boundary);
    let plain = '';
    let html = '';
    for (const chunk of chunks.slice(1)) {
      if (chunk.startsWith('--')) break; // closing delimiter
      const part = chunk.replace(/^\r?\n/, '');
      const splitAt = part.search(/\r?\n\r?\n/);
      if (splitAt < 0) continue;
      const partHeaders = parseHeaders(part.slice(0, splitAt));
      const partBody = part.slice(splitAt).replace(/^\r?\n\r?\n/, '');
      if (/attachment/i.test(partHeaders['content-disposition'] || '')) continue;
      const partType = parseContentType(partHeaders['content-type']).type;
      const text = extractText(partHeaders, partBody);
      if (partType === 'text/plain' && !plain) plain = text;
      else if (partType === 'text/html' && !html) html = text;
      else if (!plain && text) plain = text; // nested multipart etc.
    }
    return (plain || html).trim();
  }
  const decoded = decodeTransfer(body, headers['content-transfer-encoding'], params.charset);
  return (type === 'text/html' ? stripHtml(decoded) : decoded).replace(/\r\n/g, '\n').trim();
}

/* ---------------- IMAP ---------------- */

function imapQuote(s) {
  const v = String(s == null ? '' : s);
  if (/[\r\n]/.test(v)) throw new Error('Invalid characters in IMAP argument');
  return '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

async function imapSession(opts, fn) {
  const secure = opts.secure !== false;
  const port = opts.port || (secure ? 993 : 143);
  if (!opts.user || opts.pass == null) throw new Error('IMAP user and password are required');
  const conn = await connect(opts.host, port, secure, timeoutOf(opts));
  let tagN = 0;
  const cmd = async (command) => {
    const tag = 'a' + String(++tagN).padStart(3, '0');
    await conn.write(tag + ' ' + command + '\r\n');
    const untagged = [];
    for (;;) {
      const r = await conn.readResponse();
      if (r.text.startsWith(tag + ' ')) {
        const rest = r.text.slice(tag.length + 1).trim();
        const status = rest.split(' ')[0].toUpperCase();
        if (status !== 'OK') throw new Error('IMAP command failed: ' + rest);
        return { untagged, tagged: r.text };
      }
      if (r.text.startsWith('+')) continue; // continuation request: we send no literals
      untagged.push(r);
    }
  };
  try {
    const greeting = await conn.readResponse();
    if (/^\* BYE/i.test(greeting.text)) throw new Error('IMAP server refused connection: ' + greeting.text);
    await cmd('LOGIN ' + imapQuote(opts.user) + ' ' + imapQuote(opts.pass));
    return await fn(cmd);
  } finally {
    try { await Promise.race([cmd('LOGOUT'), delay(1500)]); } catch (_) { /* best effort */ }
    conn.close();
  }
}

/* Parse one "* n FETCH (...)" response, sorting literals by the item they
 * belong to (header fields / text / whole message). */
function parseFetch(r) {
  const m = r.text.match(/^\* (\d+) FETCH \(/i);
  if (!m) return null;
  const uidM = r.text.match(/\bUID (\d+)/i);
  const flagsM = r.text.match(/FLAGS \(([^)]*)\)/i);
  const out = {
    seq: parseInt(m[1], 10),
    uid: uidM ? parseInt(uidM[1], 10) : parseInt(m[1], 10),
    seen: flagsM ? /\\Seen\b/i.test(flagsM[1]) : false,
    headerLit: null, textLit: null, fullLit: null,
  };
  const re = /(BODY(?:\.PEEK)?\[([^\]]*)\]|RFC822(?:\.(?:TEXT|HEADER))?)\s*\u0001(\d+)\u0002/gi;
  let lm;
  while ((lm = re.exec(r.text)) !== null) {
    const item = (lm[2] != null ? lm[2] : lm[1]).toUpperCase();
    const lit = r.literals[parseInt(lm[3], 10)];
    if (item.includes('HEADER')) out.headerLit = lit;
    else if (item === 'TEXT' || item.endsWith('.TEXT')) out.textLit = lit;
    else out.fullLit = lit; // BODY[] / RFC822
  }
  return out;
}

function splitMessage(full) {
  const at = String(full).search(/\r?\n\r?\n/);
  if (at < 0) return { headers: parseHeaders(full), body: '' };
  return {
    headers: parseHeaders(String(full).slice(0, at)),
    body: String(full).slice(at).replace(/^\r?\n\r?\n/, ''),
  };
}

async function imapList(opts = {}) {
  try {
    const limit = Math.max(1, Math.min(500, opts.limit || 20));
    const mailbox = opts.mailbox || 'INBOX';
    return await imapSession(opts, async (cmd) => {
      const sel = await cmd('EXAMINE ' + imapQuote(mailbox));
      let total = 0;
      for (const r of sel.untagged) {
        const m = r.text.match(/^\* (\d+) EXISTS/i);
        if (m) total = parseInt(m[1], 10);
      }
      if (!total) return { ok: true, total: 0, messages: [] };
      const start = Math.max(1, total - limit + 1);
      const res = await cmd(
        'FETCH ' + start + ':' + total +
        ' (UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])'
      );
      const messages = [];
      for (const r of res.untagged) {
        const f = parseFetch(r);
        if (!f) continue;
        const headers = f.headerLit != null
          ? parseHeaders(f.headerLit)
          : splitMessage(f.fullLit || '').headers;
        messages.push({
          uid: f.uid,
          from: decodeMimeWords(headers.from || ''),
          subject: decodeMimeWords(headers.subject || ''),
          date: (headers.date || '').trim(),
          seen: f.seen,
        });
      }
      messages.reverse(); // newest first
      return { ok: true, total, messages };
    });
  } catch (e) {
    return { ok: false, total: 0, messages: [], error: e.message };
  }
}

async function imapRead(opts = {}) {
  try {
    if (opts.uid == null) throw new Error('Message uid is required');
    const mailbox = opts.mailbox || 'INBOX';
    const uid = parseInt(opts.uid, 10);
    if (!Number.isFinite(uid)) throw new Error('Invalid message uid');
    return await imapSession(opts, async (cmd) => {
      await cmd('SELECT ' + imapQuote(mailbox)); // read-write, for STORE \Seen
      const res = await cmd(
        'UID FETCH ' + uid +
        ' (UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT])'
      );
      let found = null;
      for (const r of res.untagged) {
        const f = parseFetch(r);
        if (f && (f.headerLit != null || f.textLit != null || f.fullLit != null)) found = f;
      }
      if (!found) throw new Error('Message not found');
      let headers;
      let body;
      if (found.fullLit != null && found.textLit == null) {
        ({ headers, body } = splitMessage(found.fullLit));
      } else {
        headers = parseHeaders(found.headerLit || '');
        body = found.textLit != null ? found.textLit : '';
      }
      let seen = found.seen;
      try {
        await cmd('UID STORE ' + uid + ' +FLAGS.SILENT (\\Seen)');
        seen = true;
      } catch (_) { /* reading succeeded; marking seen is best effort */ }
      return {
        ok: true,
        uid,
        from: decodeMimeWords(headers.from || ''),
        subject: decodeMimeWords(headers.subject || ''),
        date: (headers.date || '').trim(),
        text: extractText(headers, body),
        seen,
      };
    });
  } catch (e) {
    return { ok: false, uid: opts.uid, from: '', subject: '', date: '', text: '', error: e.message };
  }
}

/* ---------------- SMTP ---------------- */

const cleanHeader = (s) => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').trim();

function extractAddress(s) {
  const v = cleanHeader(s);
  const m = v.match(/<([^<>]+)>/);
  return (m ? m[1] : v).trim();
}

function encodeSubject(subject) {
  const s = cleanHeader(subject);
  if (!/[^\x20-\x7e]/.test(s)) return s;
  // RFC 2047 encoded-words, chunked so each word stays short.
  const words = [];
  let chunk = '';
  for (const ch of s) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 42) { words.push(chunk); chunk = ''; }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => '=?UTF-8?B?' + Buffer.from(w, 'utf8').toString('base64') + '?=').join(' ');
}

async function smtpRead(conn) {
  const lines = [];
  for (;;) {
    const line = await conn.readLine();
    lines.push(line);
    if (!/^\d{3}-/.test(line)) break; // "250-..." continues, "250 ..." ends
  }
  const code = parseInt(lines[lines.length - 1].slice(0, 3), 10) || 0;
  return { code, lines, text: lines.join(' ') };
}

async function smtpSend(opts = {}) {
  let conn = null;
  try {
    const secure = opts.secure !== false;
    const port = opts.port || (secure ? 465 : 587);
    const fromAddr = extractAddress(opts.from || opts.user || '');
    const recipients = (Array.isArray(opts.to) ? opts.to : String(opts.to || '').split(/[,;]/))
      .map((r) => extractAddress(r)).filter(Boolean);
    if (!fromAddr) throw new Error('Sender address is required');
    if (!recipients.length) throw new Error('Recipient address is required');
    conn = await connect(opts.host, port, secure, timeoutOf(opts));
    const expect = (resp, codes, what) => {
      if (!codes.includes(resp.code)) {
        throw new Error('SMTP ' + what + ' failed (' + resp.code + '): ' + resp.text.slice(0, 200));
      }
      return resp;
    };
    const command = async (line, codes, what) => {
      await conn.write(line + '\r\n');
      return expect(await smtpRead(conn), codes, what);
    };
    expect(await smtpRead(conn), [220], 'greeting');
    const ehlo = async () => {
      await conn.write('EHLO uranium-browser.local\r\n');
      const resp = await smtpRead(conn);
      if (resp.code !== 250) return command('HELO uranium-browser.local', [250], 'HELO');
      return resp;
    };
    let hello = await ehlo();
    if (!secure && hello.lines.some((l) => /^\d{3}[ -]STARTTLS\b/i.test(l))) {
      await command('STARTTLS', [220], 'STARTTLS');
      await conn.upgradeTLS(opts.host);
      hello = await ehlo();
    }
    if (opts.user) {
      await command('AUTH LOGIN', [334], 'AUTH');
      await command(Buffer.from(String(opts.user), 'utf8').toString('base64'), [334], 'AUTH user');
      await command(Buffer.from(String(opts.pass == null ? '' : opts.pass), 'utf8').toString('base64'), [235], 'AUTH password');
    }
    await command('MAIL FROM:<' + fromAddr + '>', [250], 'MAIL FROM');
    for (const rcpt of recipients) {
      await command('RCPT TO:<' + rcpt + '>', [250, 251], 'RCPT TO');
    }
    await command('DATA', [354], 'DATA');
    const text = String(opts.text == null ? '' : opts.text).replace(/\r?\n/g, '\r\n');
    const needsBase64 = /[^\x00-\x7f]/.test(text) || text.split('\r\n').some((l) => l.length > 900);
    const domain = (fromAddr.split('@')[1] || 'uranium-browser.local').replace(/[^A-Za-z0-9.-]/g, '');
    const headers = [
      'From: ' + cleanHeader(opts.from || fromAddr),
      'To: ' + recipients.join(', '),
      'Subject: ' + encodeSubject(opts.subject || ''),
      'Date: ' + new Date().toUTCString(),
      'Message-ID: <' + crypto.randomBytes(12).toString('hex') + '@' + domain + '>',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: ' + (needsBase64 ? 'base64' : '8bit'),
    ];
    let body;
    if (needsBase64) {
      body = Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
    } else {
      body = text.replace(/^\./gm, '..'); // dot-stuffing
    }
    if (!body.endsWith('\r\n')) body += '\r\n';
    await command(headers.join('\r\n') + '\r\n\r\n' + body + '.', [250], 'message delivery');
    try { await Promise.race([command('QUIT', [221], 'QUIT'), delay(1500)]); } catch (_) { /* best effort */ }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (conn) conn.close();
  }
}

module.exports = { imapList, imapRead, smtpSend };

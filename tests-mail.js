'use strict';
/*
 * Standalone tests for mail.js: local mock IMAP (plain) + mock SMTP servers
 * on ephemeral ports, no network, no real credentials.
 * Run: node tests-mail.js   (exit code nonzero on any failure)
 */
const net = require('net');
const { imapList, imapRead, smtpSend } = require('./mail');

const USER = 'test@example.com';
const PASS = 'mock-app-password';

const MESSAGES = [
  {
    uid: 101, seen: true,
    from: 'Alice Example <alice@example.com>',
    subject: 'Welcome to the mock inbox',
    date: 'Wed, 16 Dec 2026 09:00:00 +0530',
    contentType: 'text/plain; charset=utf-8', encoding: '7bit',
    body: 'Hello from Alice.\r\nSecond line.\r\n',
  },
  {
    uid: 102, seen: false,
    from: 'Bob Example <bob@example.com>',
    subject: '=?UTF-8?Q?Goose_Browser_mail_test?=',
    date: 'Wed, 16 Dec 2026 10:30:00 +0530',
    contentType: 'text/plain; charset=utf-8', encoding: 'quoted-printable',
    body: 'Caf=C3=A9 body =E2=80=94 with a soft=\r\nbreak here.\r\nSecond line.\r\n',
  },
  {
    uid: 103, seen: false,
    from: 'Carol Example <carol@example.com>',
    subject: 'Third fake message',
    date: 'Wed, 16 Dec 2026 12:45:00 +0530',
    contentType: 'multipart/alternative; boundary="goose-boundary-42"', encoding: '7bit',
    body:
      '--goose-boundary-42\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n\r\n' +
      'Plain part wins.\r\n' +
      '--goose-boundary-42\r\n' +
      'Content-Type: text/html; charset=utf-8\r\n\r\n' +
      '<p>HTML part loses.</p>\r\n' +
      '--goose-boundary-42--\r\n',
  },
];
const storeCalls = [];
const smtpCaptured = [];
const liveSockets = new Set();

function track(server) {
  server.on('connection', (sock) => {
    liveSockets.add(sock);
    sock.on('close', () => liveSockets.delete(sock));
    sock.on('error', () => { /* test client going away is fine */ });
  });
  return server;
}

function headerBlock(msg, fields) {
  const all = {
    FROM: 'From: ' + msg.from,
    SUBJECT: 'Subject: ' + msg.subject,
    DATE: 'Date: ' + msg.date,
    'CONTENT-TYPE': 'Content-Type: ' + msg.contentType,
    'CONTENT-TRANSFER-ENCODING': 'Content-Transfer-Encoding: ' + msg.encoding,
  };
  const wanted = fields && fields.length ? fields : Object.keys(all);
  return wanted.filter((f) => all[f]).map((f) => all[f]).join('\r\n') + '\r\n\r\n';
}

function unquoteArgs(rest) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"/g;
  let m;
  while ((m = re.exec(rest)) !== null) out.push(m[1].replace(/\\(.)/g, '$1'));
  return out;
}

/* ---------------- mock IMAP (plain, secure:false) ---------------- */
function mockImap() {
  return track(net.createServer((sock) => {
    sock.setEncoding('utf8');
    let buf = '';
    const send = (s) => sock.write(s);
    send('* OK Mock IMAP ready\r\n');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (line) handle(line);
      }
    });
    function fetchResponse(seq, msg, items) {
      const upper = items.toUpperCase();
      let out = '* ' + seq + ' FETCH (UID ' + msg.uid +
        ' FLAGS (' + (msg.seen ? '\\Seen' : '') + ')';
      const literal = (item, data) => {
        out += ' ' + item + ' {' + Buffer.byteLength(data) + '}\r\n' + data;
      };
      const fieldsM = upper.match(/HEADER\.FIELDS \(([^)]*)\)/);
      if (fieldsM) {
        const fields = fieldsM[1].split(/\s+/);
        literal('BODY[HEADER.FIELDS (' + fields.join(' ') + ')]', headerBlock(msg, fields));
      }
      if (upper.includes('[TEXT]')) literal('BODY[TEXT]', msg.body);
      if (upper.includes('BODY[]') || upper.includes('BODY.PEEK[]') || upper.includes('RFC822')) {
        literal('BODY[]', headerBlock(msg, null) + msg.body);
      }
      send(out + ')\r\n');
    }
    function handle(line) {
      const parts = line.split(' ');
      const tag = parts[0];
      const cmd = (parts[1] || '').toUpperCase();
      const rest = line.slice(tag.length + cmd.length + 2);
      if (cmd === 'CAPABILITY') {
        send('* CAPABILITY IMAP4rev1 LITERAL+\r\n' + tag + ' OK CAPABILITY completed\r\n');
      } else if (cmd === 'LOGIN') {
        const [user, pass] = unquoteArgs(rest);
        if (user === USER && pass === PASS) send(tag + ' OK LOGIN completed\r\n');
        else send(tag + ' NO [AUTHENTICATIONFAILED] Invalid credentials\r\n');
      } else if (cmd === 'EXAMINE' || cmd === 'SELECT') {
        send('* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n');
        send('* ' + MESSAGES.length + ' EXISTS\r\n* 0 RECENT\r\n');
        send('* OK [UIDVALIDITY 1] UIDs valid\r\n');
        send(tag + ' OK [' + (cmd === 'EXAMINE' ? 'READ-ONLY' : 'READ-WRITE') + '] ' + cmd + ' completed\r\n');
      } else if (cmd === 'FETCH') {
        const range = (rest.split(' ')[0] || '').split(':');
        const lo = parseInt(range[0], 10) || 1;
        const hi = range[1] === '*' ? MESSAGES.length : parseInt(range[1] || range[0], 10);
        for (let seq = Math.max(1, lo); seq <= Math.min(hi, MESSAGES.length); seq++) {
          fetchResponse(seq, MESSAGES[seq - 1], rest);
        }
        send(tag + ' OK FETCH completed\r\n');
      } else if (cmd === 'UID') {
        const sub = (rest.split(' ')[0] || '').toUpperCase();
        const subRest = rest.slice(sub.length + 1);
        if (sub === 'FETCH') {
          const uid = parseInt(subRest.split(' ')[0], 10);
          const idx = MESSAGES.findIndex((m) => m.uid === uid);
          if (idx >= 0) fetchResponse(idx + 1, MESSAGES[idx], subRest);
          send(tag + ' OK FETCH completed\r\n');
        } else if (sub === 'STORE') {
          const uid = parseInt(subRest.split(' ')[0], 10);
          const msg = MESSAGES.find((m) => m.uid === uid);
          if (!msg) { send(tag + ' NO No such message\r\n'); return; }
          if (/\\Seen/i.test(subRest)) { msg.seen = true; storeCalls.push(uid); }
          send(tag + ' OK STORE completed\r\n');
        } else {
          send(tag + ' BAD Unknown UID command\r\n');
        }
      } else if (cmd === 'LOGOUT') {
        send('* BYE Mock IMAP logging out\r\n' + tag + ' OK LOGOUT completed\r\n');
        sock.end();
      } else if (cmd === 'NOOP') {
        send(tag + ' OK NOOP completed\r\n');
      } else {
        send(tag + ' BAD Unknown command ' + cmd + '\r\n');
      }
    }
  }));
}

/* ---------------- mock SMTP (plain, secure:false) ---------------- */
function mockSmtp() {
  return track(net.createServer((sock) => {
    sock.setEncoding('utf8');
    let buf = '';
    let stage = 'cmd'; // cmd | auth-user | auth-pass | data
    const cap = { authUser: null, mailFrom: null, rcpts: [], rawLines: [], data: '' };
    const send = (s) => sock.write(s + '\r\n');
    send('220 mock.example ESMTP ready');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        handle(line);
      }
    });
    function handle(line) {
      if (stage === 'data') {
        if (line === '.') {
          cap.data = cap.rawLines.map((l) => (l.startsWith('.') ? l.slice(1) : l)).join('\r\n');
          smtpCaptured.push(cap);
          stage = 'cmd';
          send('250 OK message accepted');
        } else {
          cap.rawLines.push(line);
        }
        return;
      }
      if (stage === 'auth-user') {
        cap.authUser = Buffer.from(line, 'base64').toString('utf8');
        stage = 'auth-pass';
        send('334 UGFzc3dvcmQ6'); // "Password:"
        return;
      }
      if (stage === 'auth-pass') {
        const pass = Buffer.from(line, 'base64').toString('utf8');
        stage = 'cmd';
        if (cap.authUser === USER && pass === PASS) send('235 Authentication successful');
        else send('535 Authentication credentials invalid');
        return;
      }
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO')) {
        sock.write('250-mock.example greets you\r\n250 AUTH LOGIN\r\n');
      } else if (upper.startsWith('HELO')) {
        send('250 mock.example');
      } else if (upper === 'AUTH LOGIN') {
        stage = 'auth-user';
        send('334 VXNlcm5hbWU6'); // "Username:"
      } else if (upper.startsWith('MAIL FROM:')) {
        cap.mailFrom = line.slice(line.indexOf('<') + 1, line.indexOf('>'));
        send('250 OK');
      } else if (upper.startsWith('RCPT TO:')) {
        cap.rcpts.push(line.slice(line.indexOf('<') + 1, line.indexOf('>')));
        send('250 OK');
      } else if (upper === 'DATA') {
        stage = 'data';
        send('354 End data with <CR><LF>.<CR><LF>');
      } else if (upper === 'QUIT') {
        send('221 Bye');
        sock.end();
      } else if (upper === 'RSET' || upper === 'NOOP') {
        send('250 OK');
      } else {
        send('502 Command not implemented');
      }
    }
  }));
}

/* ---------------- test run ---------------- */
let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS ' + name); }
  else {
    failed++;
    console.log('FAIL ' + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 400) : ''));
  }
}
const listen = (server) => new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

async function main() {
  const imapServer = mockImap();
  const smtpServer = mockSmtp();
  const imapPort = await listen(imapServer);
  const smtpPort = await listen(smtpServer);
  const imapOpts = { host: '127.0.0.1', port: imapPort, user: USER, pass: PASS, secure: false };
  const smtpOpts = { host: '127.0.0.1', port: smtpPort, user: USER, pass: PASS, secure: false };
  try {
    // imapList: latest N, newest first, encoded-word subject decoded
    const list2 = await imapList({ ...imapOpts, limit: 2 });
    check('imapList ok with total', list2.ok && list2.total === 3, list2);
    check('imapList limit=2 returns 2', list2.messages.length === 2, list2.messages);
    check('imapList newest first (Carol, uid 103)',
      list2.messages[0] && list2.messages[0].uid === 103 &&
      list2.messages[0].subject === 'Third fake message' &&
      list2.messages[0].from.includes('carol@example.com') &&
      list2.messages[0].seen === false, list2.messages[0]);
    check('imapList decodes encoded-word subject (Bob)',
      list2.messages[1] && list2.messages[1].uid === 102 &&
      list2.messages[1].subject === 'Goose Browser mail test', list2.messages[1]);

    const listAll = await imapList(imapOpts);
    check('imapList default returns all 3, Alice seen',
      listAll.ok && listAll.messages.length === 3 &&
      listAll.messages[2].uid === 101 && listAll.messages[2].seen === true &&
      listAll.messages[2].date.includes('16 Dec 2026'), listAll.messages);

    // imapRead: quoted-printable body + STORE \Seen
    const readBob = await imapRead({ ...imapOpts, uid: 102 });
    check('imapRead Bob ok with headers',
      readBob.ok && readBob.from.includes('bob@example.com') &&
      readBob.subject === 'Goose Browser mail test', readBob);
    check('imapRead decodes quoted-printable UTF-8 body',
      readBob.text.includes('Café body') && readBob.text.includes('softbreak here.') &&
      readBob.text.includes('Second line.'), readBob.text);
    check('imapRead marks \\Seen via STORE', storeCalls.includes(102) && readBob.seen === true, storeCalls);
    const listAfter = await imapList(imapOpts);
    const bobAfter = listAfter.messages.find((m) => m.uid === 102);
    check('imapList shows Bob seen after read', !!bobAfter && bobAfter.seen === true, bobAfter);

    // imapRead: multipart/alternative prefers the text/plain part
    const readCarol = await imapRead({ ...imapOpts, uid: 103 });
    check('imapRead multipart returns plain part',
      readCarol.ok && readCarol.text === 'Plain part wins.', readCarol);

    // imapRead: unknown uid and bad password fail cleanly, no credential leak
    const readMissing = await imapRead({ ...imapOpts, uid: 999 });
    check('imapRead unknown uid -> ok:false', readMissing.ok === false && !!readMissing.error, readMissing);
    const badList = await imapList({ ...imapOpts, pass: 'wrong-password-xyz' });
    check('imapList bad password -> ok:false without leaking it',
      badList.ok === false && !String(badList.error).includes('wrong-password-xyz'), badList);

    // smtpSend: AUTH LOGIN, two recipients, headers, dot-stuffing round-trip
    const sent = await smtpSend({
      ...smtpOpts,
      from: 'Test User <test@example.com>',
      to: 'dave@example.com, erin@example.com',
      subject: 'Hello from Goose',
      text: 'First line\n.dot line\nLast line',
    });
    check('smtpSend ok', sent.ok === true, sent);
    const cap = smtpCaptured[smtpCaptured.length - 1] || {};
    check('smtpSend AUTH LOGIN user', cap.authUser === USER, cap.authUser);
    check('smtpSend envelope from/rcpts',
      cap.mailFrom === 'test@example.com' &&
      JSON.stringify(cap.rcpts) === JSON.stringify(['dave@example.com', 'erin@example.com']), cap);
    check('smtpSend headers present',
      (cap.data || '').includes('Subject: Hello from Goose') &&
      cap.data.includes('From: Test User <test@example.com>') &&
      cap.data.includes('To: dave@example.com, erin@example.com'), cap.data);
    check('smtpSend dot-stuffs leading-dot line on the wire',
      (cap.rawLines || []).includes('..dot line'), cap.rawLines);
    check('smtpSend body round-trips after un-stuffing',
      (cap.data || '').includes('First line\r\n.dot line\r\nLast line'), cap.data);

    const badSend = await smtpSend({
      ...smtpOpts, pass: 'wrong-password-xyz',
      from: 'test@example.com', to: 'dave@example.com', subject: 'x', text: 'y',
    });
    check('smtpSend bad password -> ok:false without leaking it',
      badSend.ok === false && !String(badSend.error).includes('wrong-password-xyz'), badSend);
  } finally {
    for (const sock of liveSockets) sock.destroy();
    imapServer.close();
    smtpServer.close();
  }
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
}

const guard = setTimeout(() => {
  console.log('FAIL test run timed out');
  process.exit(1);
}, 30000);
main()
  .catch((e) => { console.log('FAIL unexpected error :: ' + (e && e.stack || e)); process.exitCode = 1; })
  .finally(() => clearTimeout(guard));

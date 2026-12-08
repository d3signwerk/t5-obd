// Testet kline.js gegen ein simuliertes VW-Motorsteuergerät (KWP2000 und KW1281)
const { KLine, hex } = require('../kline.js');
const now = () => performance.now();

function makeEcu(mode) {
  const t = { onData: null, breakOn: false, edges: [], state: 'idle', buf: [], cnt: 0 };
  const send = (bytes, delay = 2) => setTimeout(() => t.onData && t.onData(bytes), delay);
  const sendSeq = (arr, gap = 3) => arr.forEach((b, i) => setTimeout(() => t.onData([b]), 5 + i * gap));
  const triplets = { 3: [1, 200, 20, 25, 140, 60, 25, 140, 55, 33, 128, 90], 11: [1, 200, 20, 18, 250, 70, 18, 250, 60, 33, 128, 120] };
  t.setBreak = async on => {
    if (on !== t.breakOn) t.edges.push([now(), on]);
    t.breakOn = on;
    if (!on && t.edges.length >= 2 && t.state === 'idle') {
      // 5-Baud dekodieren: nach Ende des letzten Bits prüfen
      clearTimeout(t.decT);
      t.decT = setTimeout(() => {
        const e = t.edges; if (!e.length) return;
        const start = e.find(x => x[1] === true);
        if (!start) return;
        const dur = e[e.length - 1][0] - start[0];
        if (dur < 60 && e.length === 2) { t.state = 'fast'; t.edges = []; return; }   // Fast-Init
        if (now() - start[0] < 1790) return;                     // 5-Baud noch nicht fertig
        // Bits samplen
        let addr = 0; const level = tt => { let l = 0; for (const x of e) if (x[0] <= tt) l = x[1] ? 0 : 1; return l; };
        for (let i = 0; i < 7; i++) addr |= level(start[0] + 200 * (i + 1) + 100) << i;
        t.edges = []; t.addr = addr;
        if (addr !== 1) return;
        t.state = 'kb';
        if (mode === 'kwp') sendSeq([0x55, 0xEF, 0x8F], 3); else sendSeq([0x55, 0x01, 0x8A], 3);
      }, 20);
    }
  };
  t.write = async bytes => {
    send(Array.from(bytes), 1);                 // Echo
    for (const b of bytes) handle(b);
  };
  function kwpReply(data) {
    const msg = [0x80 | data.length, 0xF1, 0x01, ...data];
    msg.push(msg.reduce((s, b) => (s + b) & 0xFF, 0));
    setTimeout(() => t.onData(msg), 30);
  }
  // KW1281: Senden mit Byte-Quittung
  t.kwOut = []; t.kwWaitAck = false;
  function kwSendBlock(title, data) {
    t.cnt = (t.cnt + 1) & 0xFF;
    t.kwOut = [data.length + 3, t.cnt, title, ...data, 0x03];
    kwNext();
  }
  function kwNext() {
    if (!t.kwOut.length) return;
    const b = t.kwOut.shift(); const isEnd = t.kwOut.length === 0;
    t.kwLast = b; t.kwWaitAck = !isEnd;
    setTimeout(() => t.onData([b]), 3);
    if (isEnd) { t.state = 'kwRecv'; t.in = []; }
  }
  const idBlocks = ['070906016AB   ', '2.5l R5 EDC  G000AG  1234'];
  function handle(b) {
    if (t.state === 'kb') {
      const exp = mode === 'kwp' ? (~0x8F) & 0xFF : (~0x8A) & 0xFF;
      if (b === exp) {
        if (mode === 'kwp') { t.state = 'kwp'; setTimeout(() => t.onData([0xFE]), 30); }
        else { t.state = 'kwSend'; t.idIdx = 0; t.cnt = 0; setTimeout(() => kwSendBlock(0xF6, [...Buffer.from(idBlocks[0])]), 30); }
      }
      return;
    }
    if (t.state === 'fast' || t.state === 'kwp') {
      t.buf.push(b);
      const fmt = t.buf[0], len = fmt & 0x3F;
      if (t.buf.length === 3 + len + 1) {
        const data = t.buf.slice(3, 3 + len); t.buf = [];
        if (t.state === 'fast' && data[0] === 0x81) { t.state = 'kwp'; kwpReply([0xC1, 0xEF, 0x8F]); return; }
        if (data[0] === 0x10) kwpReply([0x50, 0x89]);
        else if (data[0] === 0x1A) kwpReply([0x5A, 0x9B, ...Buffer.from('070906016AB 2.5l R5 EDC')]);
        else if (data[0] === 0x21) { const g = data[1]; if (triplets[g]) kwpReply([0x61, g, ...triplets[g]]); else kwpReply([0x7F, 0x21, 0x12]); }
        else if (data[0] === 0x18) kwpReply([0x58, 1, 0x04, 0x01, 0x60]);
        else if (data[0] === 0x3E) kwpReply([0x7E]);
      }
      return;
    }
    if (t.state === 'kwSend' && t.kwWaitAck) {
      if (b === ((~t.kwLast) & 0xFF)) { t.kwWaitAck = false; kwNext(); }
      return;
    }
    if (t.state === 'kwRecv') {
      t.in.push(b);
      if (b === 0x03 && t.in.length === t.in[0] + 1) {
        const title = t.in[2], data = t.in.slice(3, -1); t.cnt = t.in[1]; t.in = [];
        t.state = 'kwSend';
        if (title === 0x09) {
          t.idIdx++;
          if (t.idIdx < idBlocks.length) kwSendBlock(0xF6, [...Buffer.from(idBlocks[t.idIdx])]);
          else kwSendBlock(0x09, []);
        } else if (title === 0x29) { const g = data[0]; kwSendBlock(triplets[g] ? 0xE7 : 0x0A, triplets[g] || []); }
        else if (title === 0x07) { t.dtcSent = true; kwSendBlock(0xFC, [0x04, 0x01, 0x23]); }
        else kwSendBlock(0x09, []);
        return;
      }
      setTimeout(() => t.onData([(~b) & 0xFF]), 2);   // Byte quittieren
    }
  }
  return t;
}

async function run(mode, init) {
  const t = makeEcu(mode);
  const k = new KLine(t, m => console.log('  log:', m));
  const r = init === 'fast' ? await k.initFast(1) : await k.init5baud(1);
  console.log(mode, init, '→', r.proto, r.info || '');
  await k.startSession();
  console.log('  Ident:', await k.readIdent());
  for (const g of [3, 11, 99]) {
    const res = await k.readGroup(g);
    console.log('  Gruppe', g, res.ok ? res.values.map(v => v.value + ' ' + v.unit).join(' | ') : 'keine Daten ' + hex(res.raw));
  }
  console.log('  DTC:', JSON.stringify(await k.readDTC()));
  await k.keepAlive();
  console.log('  KeepAlive OK');
}
(async () => {
  await run('kwp', '5baud');
  await run('kwp', 'fast');
  await run('kw1281', '5baud');
  console.log('ALLE TESTS DURCHGELAUFEN');
})().catch(e => { console.error('FEHLER:', e); process.exit(1); });

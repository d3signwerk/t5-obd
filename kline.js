/* K-Line Diagnose für VW (KKL-Kabel): 5-Baud-/Fast-Init, KWP2000 und KW1281.
   Transport-Schnittstelle: { write(Uint8Array), setBreak(bool), onData = (bytes)=>{} } */
(function () {
'use strict';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
async function sleepUntil(t) { for (;;) { const d = t - now(); if (d <= 0) return; await sleep(d > 4 ? d - 2 : 0); } }

/* VW-Messwert-Formeln (Typ, a, b) -> [Wert, Einheit] */
const F = {
  1: [(a, b) => a * b / 5, '/min'], 2: [(a, b) => a * 0.002 * b, '%'], 3: [(a, b) => a * b * 0.002, '°'],
  4: [(a, b) => Math.abs(b - 127) * 0.01 * a, '°'], 5: [(a, b) => a * (b - 100) * 0.1, '°C'], 6: [(a, b) => 0.001 * a * b, 'V'],
  7: [(a, b) => 0.01 * a * b, 'km/h'], 8: [(a, b) => 0.1 * a * b, ''], 9: [(a, b) => (b - 127) * 0.02 * a, '°'],
  11: [(a, b) => 0.0001 * a * (b - 128) + 1, ''], 12: [(a, b) => 0.001 * a * b, 'Ω'], 13: [(a, b) => (b - 127) * 0.001 * a, 'mm'],
  14: [(a, b) => 0.005 * a * b, 'bar'], 15: [(a, b) => 0.01 * a * b, 'ms'], 18: [(a, b) => 0.04 * a * b, 'mbar'],
  19: [(a, b) => a * b * 0.01, 'l'], 20: [(a, b) => a * (b - 128) / 128, '%'], 21: [(a, b) => 0.001 * a * b, 'V'],
  22: [(a, b) => 0.001 * a * b, 'ms'], 23: [(a, b) => b / 256 * a, '%'], 25: [(a, b) => (b * 1.421) + (a / 182), 'g/s'],
  26: [(a, b) => b - a, '°C'], 27: [(a, b) => Math.abs(b - 128) * 0.01 * a, '°'], 31: [(a, b) => b / 2560 * a, '°C'],
  33: [(a, b) => (a === 0 ? 100 * b : 100 * b / a), '%'], 34: [(a, b) => (b - 128) * 0.01 * a, 'kW'], 35: [(a, b) => 0.01 * a * b, 'l/h'],
  36: [(a, b) => a * 2560 + b * 10, 'km'], 39: [(a, b) => b / 256 * a, 'mg/H'], 40: [(a, b) => b * 0.1 + 25.5 * a - 400, 'A'],
  41: [(a, b) => b + a * 255, 'Ah'], 42: [(a, b) => b * 0.1 + 25.5 * a - 400, 'kW'], 43: [(a, b) => b * 0.1 + 25.5 * a, 'V'],
  49: [(a, b) => (b / 4) * a * 0.1, 'mg/H'], 50: [(a, b) => (a === 0 ? 0 : (b - 128) / (0.01 * a)), 'mbar'],
  51: [(a, b) => ((b - 128) / 255) * a, 'mg/H'], 52: [(a, b) => b * 0.02 * a - a, 'Nm'], 53: [(a, b) => (b - 128) * 1.4222 + 0.006 * a, 'g/s'],
  54: [(a, b) => a * 256 + b, ''], 55: [(a, b) => a * b / 200, 's'], 56: [(a, b) => a * 256 + b, ''], 57: [(a, b) => a * 256 + b + 65536, ''],
  59: [(a, b) => (a * 256 + b) / 32768, ''], 60: [(a, b) => (a * 256 + b) * 0.01, 's'], 62: [(a, b) => 0.256 * a * b, 's'],
  64: [(a, b) => a + b, 'Ω'], 65: [(a, b) => 0.01 * a * (b - 127), 'mm'], 66: [(a, b) => (a * b) / 511.12, 'V'],
  67: [(a, b) => (640 * a) + b * 2.5, '°'], 68: [(a, b) => (256 * a + b) / 7.365, 'deg/s'], 69: [(a, b) => (256 * a + b) * 0.3254, 'Bar'],
  70: [(a, b) => (256 * a + b) * 0.192, 'm/s²']
};
function decodeTriplets(bytes) {
  const out = [];
  for (let i = 0; i + 2 < bytes.length && out.length < 8; i += 3) {
    const t = bytes[i], a = bytes[i + 1], b = bytes[i + 2];
    const f = F[t];
    if (f) { const v = f[0](a, b); out.push({ type: t, a, b, value: Math.round(v * 1000) / 1000, unit: f[1] }); }
    else out.push({ type: t, a, b, value: null, unit: '', raw: `Typ ${t}: ${a}/${b}` });
  }
  return out;
}

class KLine {
  constructor(transport, log) {
    this.t = transport; this.log = log || (() => {});
    this.rx = []; this.waiter = null; this.proto = null; this.addr = 0x01; this.counter = 0;
    this.ecuInfo = []; this.busy = false; this.p4 = 5;
    transport.onData = bytes => { for (const b of bytes) this.rx.push(b); if (this.waiter) { const w = this.waiter; this.waiter = null; w(); } };
  }
  clear() { this.rx = []; }
  async readN(n, timeout) {
    const t0 = now();
    while (this.rx.length < n) {
      const left = timeout - (now() - t0);
      if (left <= 0) return null;
      await new Promise(r => { this.waiter = r; setTimeout(r, Math.min(left, 15)); });
      this.waiter = null;
    }
    return this.rx.splice(0, n);
  }
  async write(bytes) {               // schreibt (mit Pause zwischen den Bytes) und verwirft das K-Line-Echo
    if (bytes.length > 1 && this.p4 > 0) {
      for (const b of bytes) { await this.t.write(new Uint8Array([b])); await sleep(this.p4); }
    } else await this.t.write(new Uint8Array(bytes));
    const echo = await this.readN(bytes.length, 150 + bytes.length * (2 + this.p4));
    if (!echo) throw new Error('Kein Echo vom Kabel – ist das KKL-Kabel richtig eingesteckt (Zündung an)?');
    return echo;
  }

  /* ---------- Initialisierung ---------- */
  async init5baud(addr = 0x01) {
    this.addr = addr;
    const bits = [0]; let ones = 0;
    for (let i = 0; i < 7; i++) { const b = (addr >> i) & 1; bits.push(b); ones += b; }
    bits.push(ones % 2 === 0 ? 1 : 0);       // ungerade Parität
    await this.t.setBreak(false); await sleep(400); this.clear();
    const t0 = now();
    for (let i = 0; i < bits.length; i++) { await this.t.setBreak(bits[i] === 0); await sleepUntil(t0 + 200 * (i + 1)); }
    await this.t.setBreak(false);            // Stoppbit
    await sleep(3); this.clear();
    // Sync 0x55 suchen
    const tEnd = now() + 1200; let sync = false;
    while (now() < tEnd) { const b = await this.readN(1, tEnd - now()); if (!b) break; if (b[0] === 0x55) { sync = true; break; } }
    if (!sync) throw new Error('Steuergerät antwortet nicht auf 5-Baud-Init (kein Sync 0x55).');
    const kb = await this.readN(2, 250);
    if (!kb) throw new Error('Keine Keywords nach Sync.');
    this.log(`Sync 0x55, Keywords ${hex(kb)}`);
    await sleep(30);
    await this.write([(~kb[1]) & 0xFF]);
    if (kb[1] === 0x8A && kb[0] === 0x01) {   // KW1281
      this.proto = 'KW1281'; this.counter = 0;
      this.ecuInfo = await this.kw1281ReadIdBlocks();
      return { proto: this.proto, info: this.ecuInfo };
    }
    const inv = await this.readN(1, 300);
    if (!inv || inv[0] !== ((~addr) & 0xFF)) this.log('Hinweis: invertierte Adresse fehlt (' + (inv ? hex(inv) : '–') + '), versuche trotzdem KWP2000');
    this.proto = 'KWP2000';
    return { proto: this.proto, keywords: kb };
  }
  async initFast(addr = 0x01) {
    this.addr = addr;
    await this.t.setBreak(false); await sleep(400); this.clear();
    const t0 = now();
    await this.t.setBreak(true); await sleepUntil(t0 + 25);
    await this.t.setBreak(false); await sleepUntil(t0 + 50);
    this.clear();
    this.proto = 'KWP2000';
    const r = await this.kwp([0x81], 0);
    if (!r || r[0] !== 0xC1) throw new Error('Fast-Init: keine positive Antwort auf StartCommunication.');
    this.log('Fast-Init OK, Keywords ' + hex(r.slice(1)));
    return { proto: this.proto };
  }

  /* ---------- KWP2000 ---------- */
  async kwp(data, p3 = 60) {
    if (p3) await sleep(p3);
    const tgt = this.target != null ? this.target : this.addr;
    const msg = data.length < 64 ? [0x80 | data.length, tgt, 0xF1, ...data] : [0x80, tgt, 0xF1, data.length, ...data];
    msg.push(msg.reduce((s, b) => (s + b) & 0xFF, 0));
    // warten, bis die Leitung ruhig ist (keine verspätete Antwort mehr unterwegs)
    for (let i = 0; i < 20; i++) { const n = this.rx.length; await sleep(25); if (this.rx.length === n) break; }
    if (this.rx.length) this.log('Verworfen (verspätet): ' + hex(this.rx));
    this.clear();
    const echo = await this.write(msg);
    if (hex(echo) !== hex(msg)) this.log('Echo weicht ab: gesendet ' + hex(msg) + ' / Echo ' + hex(echo));
    const r = await this.kwpRecv(3000);
    if (!r) this.log('Keine Antwort auf ' + hex(data) + (this.rx.length ? ' (empfangen: ' + hex(this.rx) + ')' : ''));
    return r;
  }
  async kwpRecv(timeout) {
    for (;;) {
      const h = await this.readN(1, timeout); if (!h) return null;
      const fmt = h[0]; let len = fmt & 0x3F; const head = [fmt];
      if (fmt & 0x80) { const a = await this.readN(2, 100); if (!a) return null; head.push(...a); }
      if (len === 0) { const l = await this.readN(1, 100); if (!l) return null; len = l[0]; head.push(len); }
      const rest = await this.readN(len + 1, 400); if (!rest) return null;
      const data = rest.slice(0, len);
      const cs = [...head, ...data].reduce((s, b) => (s + b) & 0xFF, 0);
      if (cs !== rest[len]) this.log('Prüfsumme falsch: ' + hex([...head, ...rest]));
      if (data[0] === 0x7F && data[2] === 0x78) { timeout = 5000; continue; }   // Antwort folgt
      return data;
    }
  }

  /* ---------- KW1281 ---------- */
  async kwRecvByteAck() { const b = await this.readN(1, 1000); if (!b) throw new Error('KW1281: Timeout'); await sleep(2); await this.write([(~b[0]) & 0xFF]); return b[0]; }
  async kwRecvBlock() {
    const len = await this.kwRecvByteAck();
    const cnt = await this.kwRecvByteAck();
    const title = await this.kwRecvByteAck();
    const data = [];
    for (let i = 0; i < len - 3; i++) data.push(await this.kwRecvByteAck());
    const end = await this.readN(1, 1000);
    if (!end || end[0] !== 0x03) throw new Error('KW1281: Blockende fehlt');
    this.counter = cnt;
    return { title, data };
  }
  async kw1281ReadIdBlocks() {
    const info = [];
    let blk = await this.kwRecvBlock();
    for (let i = 0; i < 10 && blk.title === 0xF6; i++) {
      info.push(String.fromCharCode(...blk.data).trim());
      blk = await this.kwSendBlockRaw(0x09);
    }
    return info;
  }
  async kwSendBlockRaw(title, data = []) {   // sendet Block, Zähler = letzter+1, liefert Antwortblock
    const cnt = (this.counter + 1) & 0xFF;
    const bytes = [data.length + 3, cnt, title, ...data];
    await sleep(10);
    for (const b of bytes) {
      await this.write([b]);
      const c = await this.readN(1, 500);
      if (!c || c[0] !== ((~b) & 0xFF)) throw new Error('KW1281: Steuergerät quittiert nicht');
    }
    await this.write([0x03]);
    this.counter = cnt;
    return this.kwRecvBlock();
  }

  /* ---------- Gemeinsame Funktionen ---------- */
  async startSession() {
    if (this.proto !== 'KWP2000') return true;
    // Zieladresse im KWP-Kopf: 0x10 (KWP2000-Motor), sonst Init-Adresse
    for (const tgt of [0x10, this.addr, 0x11]) {
      this.target = tgt;
      let r = await this.kwp([0x10, 0x89]);
      this.log(`Diagnosesitzung 10 89 an Adresse ${hex([tgt])} → ` + (r ? hex(r) : 'keine Antwort'));
      if (r) return r[0] === 0x50;
      r = await this.kwp([0x1A, 0x9B]);
      if (r) { this.log(`Steuergerät antwortet auf Adresse ${hex([tgt])}`); return true; }
    }
    this.target = 0x10;
    return false;
  }
  async readIdent() {
    if (this.proto === 'KW1281') return this.ecuInfo.join(' | ');
    const r = await this.kwp([0x1A, 0x9B]);
    if (r && r[0] === 0x5A) return String.fromCharCode(...r.slice(2).filter(c => c >= 32 && c < 127)).replace(/\s+/g, ' ').trim();
    return r ? 'Antwort: ' + hex(r) : '';
  }
  async readGroup(g) {
    if (this.proto === 'KW1281') {
      const r = await this.kwSendBlockRaw(0x29, [g]);
      if (r.title !== 0xE7) return { ok: false, raw: [r.title, ...r.data] };
      return { ok: true, raw: r.data, values: decodeTriplets(r.data) };
    }
    const r = await this.kwp([0x21, g]);
    if (!r || r[0] !== 0x61 || r[1] !== g) return { ok: false, raw: r || [] };
    const d = r.slice(2);
    return { ok: true, raw: d, values: decodeTriplets(d) };
  }
  async readDTC() {
    if (this.proto === 'KW1281') {
      const codes = [];
      let r = await this.kwSendBlockRaw(0x07);
      for (let i = 0; i < 10 && r.title === 0xFC; i++) {
        for (let k = 0; k + 2 < r.data.length; k += 3) {
          const code = r.data[k] * 256 + r.data[k + 1];
          if (code !== 0xFFFF) codes.push({ code: String(code).padStart(5, '0'), status: r.data[k + 2] });
        }
        r = await this.kwSendBlockRaw(0x09);
      }
      return codes;
    }
    let r = null;
    for (const req of [[0x18, 0x02, 0xFF, 0x00], [0x18, 0x00, 0xFF, 0x00], [0x18, 0x02, 0x00, 0x00], [0x18, 0x00, 0x00, 0x00]]) {
      r = await this.kwp(req);
      this.log('Fehlerspeicher-Anfrage ' + hex(req) + ' → ' + (r ? hex(r) : 'keine Antwort'));
      if (r && r[0] === 0x58) break;
    }
    if (!r || r[0] !== 0x58) return r ? [{ code: 'Antwort ' + hex(r), status: 0 }] : null;
    const n = r[1], codes = [];
    for (let i = 0; i < n; i++) {
      const hi = r[2 + i * 3], lo = r[3 + i * 3], st = r[4 + i * 3];
      if (hi === undefined) break;
      const p = 'PCBU'[hi >> 6] + ((hi >> 4) & 3) + (hi & 0x0F).toString(16).toUpperCase() + lo.toString(16).toUpperCase().padStart(2, '0');
      codes.push({ code: `${p} (VAG ${String(hi * 256 + lo).padStart(5, '0')})`, status: st });
    }
    return codes;
  }
  async keepAlive() {
    if (this.proto === 'KW1281') { await this.kwSendBlockRaw(0x09); return; }
    await this.kwp([0x3E, 0x01]);
  }
}
function hex(a) { return Array.from(a || []).map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' '); }

const api = { KLine, decodeTriplets, hex, sleep };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else globalThis.KLineLib = api;
})();

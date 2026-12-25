const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { WebSocketServer } = require("ws");

const RTL_HOST = process.env.RTL_HOST || "193.24.208.6";
const RTL_PORT = Number(process.env.RTL_PORT || 1240);
const PORT = Number(process.env.PORT || 8080);

const CONFIG = path.join(__dirname, "config.js");

const RATES = [
  250000, 1024000, 1200000,
  1800000, 2048000, 2400000
];

const FILES = {
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/config.js": ["config.js", "text/javascript"],
  "/icon.png": ["icon.png", "image/png"],
  "/assets/BDP.png": ["assets/BDP.png", "image/png"],
  "/assets/background.png": ["assets/background.png", "image/png"],
  "/BDP.png": ["assets/BDP.png", "image/png"],
  "/background.png": ["assets/background.png", "image/png"]
};

let tunnel = null;
let tunnelRetry = null;
let stopping = false;
let nextId = 1;

const clients = new Map();

// ==================== SERVER STATS ====================

let lastCpu = process.cpuUsage();
let lastCpuTime = process.hrtime.bigint();
let cpuPercent = 0;

function getServerStats() {
  const now = process.hrtime.bigint();
  const cpu = process.cpuUsage();

  const elapsedUs = Number(now - lastCpuTime) / 1000;

  if (elapsedUs >= 1000000) {
    const usedUs =
      (cpu.user - lastCpu.user) +
      (cpu.system - lastCpu.system);

    cpuPercent = (usedUs / elapsedUs) * 100;

    lastCpu = cpu;
    lastCpuTime = now;
  }

  return {
    listeners: clients.size,
    uptime: Math.floor(process.uptime()),
    cpu: Number(cpuPercent.toFixed(1)),
    ramMB: Number(
      (process.memoryUsage().rss / 1048576).toFixed(1)
    ),
    platform: os.platform(),
    status: stopping ? "Offline" : (slots[0].connected ? "Online" : "Radio offline")
  };
}

function writeConfig(url) {
  try {
    fs.writeFileSync(
      CONFIG,
      "// Automatically updated by bridge.js\n" +
      `window.BRIDGE_URL = ${JSON.stringify(url)};\n`
    );
  } catch (error) {
    console.error("Could not write config.js:", error.message);
  }
}

// ==================== HTTP SERVER ====================

const web = http.createServer((req, res) => {
  const url = (req.url || "/").split("?")[0];

  // Allow GitHub Pages to read the bridge statistics.
  if (url === "/stats") {
    return res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin":
        "https://michaelnxdstann.github.io"
    }).end(JSON.stringify(getServerStats()));
  }

  const route = url === "/" ? "/index.html" : url;

  if (!Object.prototype.hasOwnProperty.call(FILES, route)) {
    return res.writeHead(404).end("Not found");
  }

  const [file, type] = FILES[route];

  fs.readFile(path.join(__dirname, file), (err, data) => {
    if (err) {
      return res.writeHead(404).end("File not found");
    }

    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store"
    }).end(data);
  });
});

const server = new WebSocketServer({
  server: web,
  maxPayload: 4096
});

// ==================== CHAT ====================

function chatBroadcast(data) {
  const msg = JSON.stringify(data);

  for (const ws of clients.keys()) {
    if (ws.readyState === 1 && ws.bufferedAmount < 1000000) {
      ws.send(msg);
    }
  }
}

// ==================== SIGNAL PROCESSING ====================

function decimator(cutoff, rate, factor, length = 101) {
  const taps = new Float32Array(length);
  let sum = 0;

  for (let i = 0; i < length; i++) {
    const x = (2 * cutoff / rate) * (i - (length - 1) / 2);
    const sinc = x === 0
      ? 1
      : Math.sin(Math.PI * x) / (Math.PI * x);

    sum += taps[i] = sinc *
      (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (length - 1)));
  }

  for (let i = 0; i < length; i++) taps[i] /= sum;

  let history = new Float32Array(length - 1);

  return input => {
    const data = new Float32Array(length - 1 + input.length);
    data.set(history);
    data.set(input, length - 1);
    history = data.slice(input.length);

    const out = new Float32Array(Math.ceil(input.length / factor));

    for (let n = 0; n < out.length; n++) {
      let total = 0;

      for (let k = 0; k < length; k++) {
        total += data[n * factor + k] * taps[k];
      }

      out[n] = total;
    }

    return out;
  };
}

class FM {
  constructor(rate) {
    const factor = Math.max(1, Math.round(rate / 240000));

    this.ifRate = rate / factor;
    this.block = Math.floor(rate / 20 / factor) * factor;
    this.filterI = decimator(100000, rate, factor);
    this.filterQ = decimator(100000, rate, factor);
    this.filterAudio = decimator(15000, this.ifRate, 1);

    this.lastI = 0;
    this.lastQ = 0;
    this.tail = 0;
    this.position = 0;
    this.level = 0;
  }

  process(i, q) {
    const fi = this.filterI(i);
    const fq = this.filterQ(q);
    const demod = new Float32Array(fi.length);
    const gain = this.ifRate / (2 * Math.PI * 75000);

    for (let n = 0; n < fi.length; n++) {
      demod[n] = gain * Math.atan2(
        fq[n] * this.lastI - fi[n] * this.lastQ,
        fi[n] * this.lastI + fq[n] * this.lastQ
      );

      this.lastI = fi[n];
      this.lastQ = fq[n];
    }

    this.mpx = demod;

    const audio = this.filterAudio(demod);
    const y = new Float32Array(audio.length + 1);

    y[0] = this.tail;
    y.set(audio, 1);
    this.tail = y[audio.length];

    const step = this.ifRate / 48000;
    const a = 1 - Math.exp(-1 / (48000 * 50e-6));
    const out = [];

    let t = this.position;

    for (; t < audio.length; t += step) {
      const n = Math.floor(t);
      const sample = y[n] + (y[n + 1] - y[n]) * (t - n);

      this.level += a * (sample - this.level);

      out.push(
        Math.max(-1, Math.min(1, this.level * 0.8)) * 32767
      );
    }

    this.position = t - audio.length;

    return Int16Array.from(out);
  }
}

function fft(re, im) {
  const n = re.length;

  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;

    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;

    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }

  for (let size = 2; size <= n; size *= 2) {
    for (let k = 0; k < size / 2; k++) {
      const c = Math.cos((-2 * Math.PI * k) / size);
      const s = Math.sin((-2 * Math.PI * k) / size);

      for (let a = k; a < n; a += size) {
        const b = a + size / 2;
        const x = re[b] * c - im[b] * s;
        const y = re[b] * s + im[b] * c;

        re[b] = re[a] - x;
        im[b] = im[a] - y;
        re[a] += x;
        im[a] += y;
      }
    }
  }
}

function spectrum(i, q) {
  const power = new Float64Array(1024);

  for (let frame = 0; frame < 8; frame++) {
    const re = new Float64Array(1024);
    const im = new Float64Array(1024);

    for (let n = 0; n < 1024; n++) {
      const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / 1023);
      re[n] = i[frame * 1024 + n] * window;
      im[n] = q[frame * 1024 + n] * window;
    }

    fft(re, im);

    for (let n = 0; n < 1024; n++) {
      power[n] += (re[n] ** 2 + im[n] ** 2) / 8;
    }
  }

  const db = Array.from(
    power,
    (_, n) => 10 * Math.log10(power[(n + 512) % 1024] + 1e-12)
  );

  const floor = [...db].sort((a, b) => a - b)[204];

  return Uint8Array.from(
    db,
    v => Math.max(0, Math.min(255, ((v - floor) * 255) / 45))
  );
}

// ==================== RDS DECODER ====================

const OFFSETS = {
  A: 0x0fc,
  B: 0x198,
  C: 0x168,
  c: 0x350,
  D: 0x1b4
};

function offsetOf(block) {
  let crc = (block >>> 10) << 10;

  for (let bit = 25; bit >= 10; bit--) {
    if (crc & (1 << bit)) crc ^= 0x5b9 << (bit - 10);
  }

  return (crc ^ block) & 0x3ff;
}

const rdsChar = c => c >= 32 && c < 127
  ? String.fromCharCode(c)
  : c >= 0x80 && c < 0xa0
    ? "áàéèíìóòúùÑÇŞβ¡Ĳâäêëîïôöûüñçşǧıĳ"[c - 0x80]
    : " ";

class RDS {
  constructor(rate) {
    this.rate = rate;

    const factor = Math.floor(rate / 19000);

    this.filterI = decimator(2400, rate, factor, 511);
    this.filterQ = decimator(2400, rate, factor, 511);
    this.step = rate / factor / 19000;

    this.osc = 0;
    this.position = 0;
    this.lastI = 0;
    this.lastQ = 0;
    this.theta = 0;
    this.drift = 0;
    this.power = 0;

    this.window = new Float32Array(16);
    this.energy = new Float32Array(16);

    this.count = 0;
    this.lastSample = 0;
    this.previous = 0;
    this.register = 0;
    this.bits = 0;
    this.lastA = 0;
    this.wait = 0;
    this.index = 0;
    this.errors = 0;
    this.synced = false;

    this.group = [];
    this.ps = Array(8).fill(" ");
    this.rt = Array(64).fill(" ");
    this.data = { pi: "", ps: "", rt: "" };
    this.changed = false;
  }

  process(mpx) {
    const i = new Float32Array(mpx.length);
    const q = new Float32Array(mpx.length);

    for (let n = 0; n < mpx.length; n++) {
      i[n] = mpx[n] * Math.cos(this.osc);
      q[n] = -mpx[n] * Math.sin(this.osc);

      this.osc = (
        this.osc + (2 * Math.PI * 57000) / this.rate
      ) % (2 * Math.PI);
    }

    const fi = [this.lastI, ...this.filterI(i)];
    const fq = [this.lastQ, ...this.filterQ(q)];

    let t = this.position;

    for (; t < fi.length - 1; t += this.step) {
      const n = Math.floor(t);
      const f = t - n;

      this.sample(
        fi[n] + (fi[n + 1] - fi[n]) * f,
        fq[n] + (fq[n + 1] - fq[n]) * f
      );
    }

    this.position = t - (fi.length - 1);
    this.lastI = fi[fi.length - 1];
    this.lastQ = fq[fq.length - 1];
  }

  sample(i, q) {
    const c = Math.cos(this.theta);
    const s = Math.sin(this.theta);

    const x = i * c + q * s;
    const y = q * c - i * s;

    this.power += 0.002 * (x * x + y * y - this.power);

    const error = (x * y) / (this.power + 1e-12);

    this.drift += 0.00002 * error;
    this.theta = (
      this.theta + this.drift + 0.01 * error
    ) % (2 * Math.PI);

    const phase = this.count++ % 16;
    this.window[phase] = x;

    let sum = 0;

    for (let k = 0; k < 16; k++) {
      sum += this.window[(phase + 1 + k) % 16] *
        (k < 8 ? 1 : -1);
    }

    this.energy[phase] += 0.02 *
      (Math.abs(sum) - this.energy[phase]);

    let best = 0;

    for (let k = 1; k < 16; k++) {
      if (this.energy[k] > this.energy[best]) best = k;
    }

    if (phase !== best || this.count - this.lastSample < 8) return;

    this.lastSample = this.count;

    const bit = sum > 0 ? 1 : 0;
    this.bit(bit ^ this.previous);
    this.previous = bit;
  }

  bit(value) {
    this.register = ((this.register << 1) | value) & 0x3ffffff;
    this.bits++;

    if (!this.synced) {
      const offset = offsetOf(this.register);

      if (offset === OFFSETS.A) {
        this.lastA = this.bits;
        this.first = this.register >>> 10;
      } else if (
        offset === OFFSETS.B &&
        this.bits - this.lastA === 26
      ) {
        this.synced = true;
        this.group = [this.first, this.register >>> 10];
        this.index = 2;
        this.wait = 0;
        this.errors = 0;
      }

      return;
    }

    if (++this.wait < 26) return;
    this.wait = 0;

    const offset = offsetOf(this.register);
    const ok = offset === OFFSETS["ABCD"[this.index]] ||
      (this.index === 2 && offset === OFFSETS.c);

    this.group[this.index] = ok ? this.register >>> 10 : null;
    this.errors = ok ? 0 : this.errors + 1;

    if (this.errors > 12) this.synced = false;
    if (this.index === 3) this.decode(...this.group);

    this.index = (this.index + 1) % 4;
  }

  decode(a, b, c, d) {
    if (a != null) {
      this.set("pi", a.toString(16).toUpperCase().padStart(4, "0"));
    }

    if (b == null) return;

    const type = b >> 12;
    const versionB = (b >> 11) & 1;

    const put = (text, at, word) => {
      text[at] = word >> 8 === 13 ? "\r" : rdsChar(word >> 8);
      text[at + 1] = (word & 255) === 13
        ? "\r"
        : rdsChar(word & 255);
    };

    if (type === 0 && d != null) {
      put(this.ps, (b & 3) * 2, d);
      this.set("ps", this.ps.join(""));
    } else if (type === 2) {
      const flag = (b >> 4) & 1;

      if (flag !== this.flag) this.rt.fill(" ");
      this.flag = flag;

      if (!versionB && c != null) {
        put(this.rt, (b & 15) * 4, c);
      }

      if (d != null) {
        put(this.rt, versionB ? (b & 15) * 2 : (b & 15) * 4 + 2, d);
      }

      this.set("rt", this.rt.join("").split("\r")[0].trim());
    }
  }

  set(key, value) {
    if (this.data[key] !== value) this.changed = true;
    this.data[key] = value;
  }
}

// ==================== MPX SPECTRUM ====================

function mpxSpectrum(mpx, rate) {
  const power = new Float64Array(1024);
  const frames = Math.floor(mpx.length / 2048);

  for (let frame = 0; frame < frames; frame++) {
    const re = new Float64Array(2048);
    const im = new Float64Array(2048);

    for (let n = 0; n < 2048; n++) {
      re[n] = mpx[frame * 2048 + n] *
        (0.5 - 0.5 * Math.cos((2 * Math.PI * n) / 2047));
    }

    fft(re, im);

    for (let n = 0; n < 1024; n++) {
      power[n] += (re[n] ** 2 + im[n] ** 2) / frames;
    }
  }

  return Uint8Array.from({ length: 1024 }, (_, x) => {
    const bin = Math.round((((x / 1024) * 67000) / rate) * 2048);
    const db = 10 * Math.log10(power[bin] / 512 ** 2 + 1e-12);

    return Math.max(0, Math.min(255, ((db + 90) * 255) / 90));
  });
}

function packet(type, data) {
  return Buffer.concat([
    Buffer.from([type, 0]),
    Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  ]);
}

// ==================== EIGHT VIRTUAL RECEIVER SLOTS ====================

const crypto = require("crypto");
const banned = new Set();
const ADMIN_PASSWORD = process.env.BDP_ADMIN_PASSWORD || "";
const OWNER_PASSWORD = process.env.BDP_OWNER_PASSWORD || "";

// Slot #1 is the only slot connected to the real RTL-TCP receiver.
// Slots #2-#8 are independent simulator receivers with generated test signals.
const state = {
  locked: false,
  chatEnabled: true,
  maintenance: false
};

const slots = Array.from({ length: 8 }, (_, index) => {
  const id = index + 1;
  return {
    id,
    frequency: Number((99.7 + index * 0.1).toFixed(2)),
    sampleRate: 1024000,
    connected: id !== 1,
    simulated: id !== 1,
    agc: false,
    gain: id === 1 ? 0 : 20,
    gains: 29
  };
});

let radio = null;
let dsp = null;
let rds = null;
let retry = null;
let pending = Buffer.alloc(0);
let greeted = false;
let chatHistory = [];

function matches(value, secret) {
  if (!secret || typeof value !== "string" || value.length > 256) return false;
  const hash = s => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(hash(value), hash(secret));
}

function getSlot(id) {
  const n = Number(id);
  return Number.isInteger(n) && n >= 1 && n <= 8 ? slots[n - 1] : slots[0];
}

function slotListenerCount(id) {
  let count = 0;
  for (const c of clients.values()) if (c.active && c.slotId === id) count++;
  return count;
}

function slotSummaries() {
  return slots.map(slot => ({
    id: slot.id,
    frequency: slot.frequency,
    simulated: slot.simulated,
    connected: slot.connected,
    listeners: slotListenerCount(slot.id),
    status: slot.id === 1
      ? (slot.connected ? "LIVE" : "OFFLINE")
      : "SIMULATED"
  }));
}

function send(ws, data) {
  if (ws.readyState === 1 && ws.bufferedAmount < 512000) {
    ws.send(Buffer.isBuffer(data) ? data : JSON.stringify(data));
  }
}

function broadcast(data) {
  for (const ws of clients.keys()) send(ws, data);
}

function snapshotFor(c) {
  const slot = getSlot(c.slotId);
  return {
    ...slot,
    ...state,
    slotId: slot.id,
    simulated: slot.simulated,
    listeners: slotListenerCount(slot.id),
    slots: slotSummaries()
  };
}

function publish() {
  for (const [ws, c] of clients) send(ws, snapshotFor(c));
}

function roster() {
  const list = [...clients.values()].map(c => ({
    id: c.id,
    name: c.name,
    owner: c.owner,
    slotId: c.slotId
  }));

  for (const [ws, c] of clients) {
    send(ws, { listeners: list });
    if (c.admin) send(ws, { adminUsers: list, bannedTokens: [...banned] });
  }
}

function sendSlot(ws, c) {
  const slot = getSlot(c.slotId);
  send(ws, snapshotFor(c));
  if (slot.id === 1) {
    send(ws, { rds: rds ? rds.data : { pi: "", ps: "", rt: "" } });
  } else {
    send(ws, {
      rds: {
        pi: "S" + String(slot.id).padStart(3, "0"),
        ps: "SIM SLOT " + String(slot.id).padStart(2, "0"),
        rt: "SIMULATED RECEIVER - NO LIVE RF SIGNAL"
      }
    });
  }
}

function command(code, value) {
  if (!radio || !greeted || radio.destroyed) return;
  const b = Buffer.alloc(5);
  b[0] = code;
  b.writeUInt32BE(value, 1);
  radio.write(b);
}

function applyLiveGain() {
  // Slot #1's TCP gain is intentionally fixed at gain index 0.
  const live = slots[0];
  live.agc = false;
  live.gain = 0;
  command(0x08, 0);
  command(0x03, 1);
  command(0x0d, 0);
}

function restartRadio() {
  clearTimeout(retry);
  if (radio) {
    const old = radio;
    radio = null;
    old.destroy();
  }
  slots[0].connected = false;
  greeted = false;
  pending = Buffer.alloc(0);
  dsp = null;
  rds = null;
  publish();
  if (!stopping) connectRadio();
}

function sendToSlot(id, data) {
  for (const [ws, c] of clients) {
    if (c.active && !c.blocked && c.slotId === id && !state.maintenance) {
      send(ws, data);
    }
  }
}

function connectRadio() {
  if (stopping || radio) return;
  pending = Buffer.alloc(0);
  greeted = false;

  const sock = net.connect(RTL_PORT, RTL_HOST);
  radio = sock;
  sock.setNoDelay(true);
  sock.setTimeout(10000, () => {
    if (!greeted) sock.destroy(new Error("RTL-TCP handshake timed out"));
  });
  sock.on("error", error => console.log("RTL-TCP:", error.message));

  sock.on("data", chunk => {
    if (radio !== sock || stopping) return;
    pending = Buffer.concat([pending, chunk]);

    if (!greeted) {
      if (pending.length < 12) return;
      if (pending.toString("latin1", 0, 4) !== "RTL0") {
        sock.destroy(new Error("Server is not RTL-TCP"));
        return;
      }

      greeted = true;
      sock.setTimeout(0);
      const gainCount = pending.readUInt32BE(8);
      slots[0].gains = gainCount || 29;
      slots[0].gain = 0;
      pending = pending.subarray(12);
      dsp = new FM(slots[0].sampleRate);
      rds = null;
      command(0x02, slots[0].sampleRate);
      command(0x01, Math.round(slots[0].frequency * 1e6));
      applyLiveGain();
      slots[0].connected = true;
      publish();
      console.log("Slot #1 connected to RTL-TCP at gain index 0");
    }

    while (dsp && pending.length >= dsp.block * 2) {
      const size = dsp.block * 2;
      const raw = pending.subarray(0, size);
      pending = pending.subarray(size);
      const i = new Float32Array(dsp.block);
      const q = new Float32Array(dsp.block);

      for (let n = 0; n < dsp.block; n++) {
        i[n] = (raw[n * 2] - 127.5) / 127.5;
        q[n] = (raw[n * 2 + 1] - 127.5) / 127.5;
      }

      sendToSlot(1, packet(1, dsp.process(i, q)));
      sendToSlot(1, packet(2, spectrum(i, q)));

      if ([...clients.values()].some(c => c.active && c.slotId === 1 && c.mpx)) {
        sendToSlot(1, packet(3, mpxSpectrum(dsp.mpx, dsp.ifRate)));
      }

      rds ??= new RDS(
        slots[0].sampleRate /
        Math.max(1, Math.round(slots[0].sampleRate / 240000))
      );

      rds.process(dsp.mpx);
      if (rds.changed) {
        rds.changed = false;
        for (const [ws, c] of clients) {
          if (c.active && c.slotId === 1) send(ws, { rds: rds.data });
        }
      }
    }
  });

  sock.on("close", () => {
    if (radio !== sock) return;
    radio = null;
    slots[0].connected = false;
    greeted = false;
    dsp = null;
    rds = null;
    publish();
    if (!stopping) retry = setTimeout(connectRadio, 5000);
  });
}

function changeTuning(c, req) {
  const slot = getSlot(c.slotId);
  const frequency = Number(req.frequency ?? slot.frequency);
  const sampleRate = Number(req.sampleRate ?? slot.sampleRate);
  if (!Number.isFinite(frequency) || frequency < 24 || frequency > 1700 || !RATES.includes(sampleRate)) return;

  const frequencyChanged = frequency !== slot.frequency;
  const rateChanged = sampleRate !== slot.sampleRate;
  if (!frequencyChanged && !rateChanged) return;

  slot.frequency = frequency;
  slot.sampleRate = sampleRate;

  if (slot.id === 1 && greeted) {
    pending = Buffer.alloc(0);
    dsp = new FM(sampleRate);
    rds = null;
    command(0x02, sampleRate);
    command(0x01, Math.round(frequency * 1e6));
  }

  if (slot.id === 1) {
    for (const [ws, user] of clients) {
      if (user.active && user.slotId === 1) send(ws, { rds: { ps: "", pi: "", rt: "" } });
    }
  } else {
    sendSlotRds(slot);
  }
  publish();
}

function sendSlotRds(slot) {
  const data = {
    pi: "S" + String(slot.id).padStart(3, "0"),
    ps: "SIM SLOT " + String(slot.id).padStart(2, "0"),
    rt: "SIMULATED RECEIVER - NO LIVE RF SIGNAL"
  };
  for (const [ws, c] of clients) if (c.active && c.slotId === slot.id) send(ws, { rds: data });
}

// Generate clearly-labelled test audio and spectrum for simulator slots.
// These are not RF recordings and do not represent real stations.
function simulateSlot(slot) {
  const audio = new Int16Array(2400); // 50 ms at 48 kHz
  const tone = 260 + slot.id * 73;
  const phaseOffset = Date.now() / 1000;
  for (let i = 0; i < audio.length; i++) {
    const t = phaseOffset + i / 48000;
    const sample = Math.sin(2 * Math.PI * tone * t) * 0.055 + (Math.random() - 0.5) * 0.012;
    audio[i] = Math.max(-32767, Math.min(32767, sample * 32767));
  }

  const waterfall = new Uint8Array(1024);
  for (let i = 0; i < waterfall.length; i++) waterfall[i] = 12 + Math.floor(Math.random() * 25);
  const peaks = [150 + slot.id * 11, 430 + slot.id * 7, 760 - slot.id * 9];
  for (const center of peaks) {
    for (let d = -12; d <= 12; d++) {
      const at = center + d;
      if (at >= 0 && at < waterfall.length) waterfall[at] = Math.max(waterfall[at], 190 - Math.abs(d) * 8);
    }
  }

  const mpx = new Uint8Array(1024);
  for (let i = 0; i < mpx.length; i++) mpx[i] = 18 + Math.floor(Math.random() * 15);
  for (const center of [10, 430, 870]) {
    for (let d = -8; d <= 8; d++) {
      const at = center + d;
      if (at >= 0 && at < mpx.length) mpx[at] = Math.max(mpx[at], 165 - Math.abs(d) * 9);
    }
  }

  sendToSlot(slot.id, packet(1, audio));
  sendToSlot(slot.id, packet(2, waterfall));
  if ([...clients.values()].some(c => c.active && c.slotId === slot.id && c.mpx)) {
    sendToSlot(slot.id, packet(3, mpx));
  }
}

const simulatorTimer = setInterval(() => {
  for (let i = 1; i < slots.length; i++) simulateSlot(slots[i]);
}, 50);

// ==================== WEBSOCKET CLIENTS ====================

server.on("connection", ws => {
  const id = nextId++;
  const c = {
    id,
    name: "Listener " + id,
    slotId: 1,
    admin: false,
    owner: false,
    active: false,
    mpx: false,
    blocked: false,
    attempts: 0,
    lastAttempt: 0,
    lastChat: 0,
    token: ""
  };
  clients.set(ws, c);
  send(ws, snapshotFor(c));
  send(ws, { chatName: c.name });
  ws.on("error", () => {});

  ws.on("message", raw => {
    let req;
    try { req = JSON.parse(raw.toString()); } catch { return; }
    if (!req || typeof req !== "object" || c.blocked) return;

    if (typeof req.clientToken === "string" && /^[a-f0-9]{32}$/.test(req.clientToken)) {
      if (banned.has(req.clientToken)) {
        send(ws, { removed: true });
        ws.close(1008, "Banned");
        return;
      }
      c.token = req.clientToken;
    }

    if (typeof req.listenerName === "string") {
      const name = req.listenerName.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 24);
      if (name) {
        c.name = name;
        c.active = true;
      }
    }

    if (Number.isInteger(Number(req.slotId)) && req.slotId !== undefined) {
      c.slotId = Math.max(1, Math.min(8, Number(req.slotId)));
    }

    if (typeof req.mpx === "boolean") c.mpx = req.mpx;

    if (req.adminLogin !== undefined || req.ownerLogin !== undefined) {
      const now = Date.now();
      if (now - c.lastAttempt > 60000) { c.attempts = 0; c.lastAttempt = now; }
      if (++c.attempts > 5) {
        send(ws, { adminResult: "Too many attempts. Wait one minute." });
        return;
      }
      if (req.adminLogin !== undefined) {
        c.admin = matches(req.adminLogin, ADMIN_PASSWORD);
        if (!c.admin) c.owner = false;
        send(ws, { adminResult: c.admin ? "Authenticated" : "Invalid admin password", admin: c.admin });
        if (c.admin) roster();
      } else if (c.admin) {
        if (matches(req.ownerLogin, OWNER_PASSWORD)) {
          c.owner = true;
          send(ws, { owner: true, adminResult: "Owner tag enabled" });
        } else send(ws, { adminResult: "Invalid owner password" });
        roster();
      }
      return;
    }

    if (req.adminAction && c.admin) {
      const action = req.adminAction;
      if (action === "logout") {
        c.admin = false; c.owner = false;
        send(ws, { admin: false, owner: false });
      }
      if (action === "ownerOff") { c.owner = false; send(ws, { owner: false }); }
      if (action === "lock") state.locked = !state.locked;
      if (action === "chat") state.chatEnabled = !state.chatEnabled;
      if (action === "maintenance") state.maintenance = !state.maintenance;
      if (action === "restart") restartRadio();
      if (action === "clear") { chatHistory = []; broadcast({ clearChat: true }); }
      if (action === "kick" || action === "ban") {
        for (const [other, user] of clients) {
          if (user.id === Number(req.target) && other !== ws) {
            if (action === "ban" && user.token) banned.add(user.token);
            send(other, { removed: true });
            other.close(1008, "Removed by admin");
          }
        }
      }
      if (action === "unban") banned.delete(String(req.target));
      publish();
      roster();
    }

    if (req.chat !== undefined && typeof req.chat === "string" && c.active && state.chatEnabled && !state.maintenance) {
      const message = req.chat.trim().slice(0, 300);
      const now = Date.now();
      if (message && now - c.lastChat >= 1000) {
        c.lastChat = now;
        const item = { chat: { name: c.name, text: message, owner: c.owner, slotId: c.slotId } };
        chatHistory.push(item);
        if (chatHistory.length > 100) chatHistory.shift();
        broadcast(item);
      }
    }

    if (req.slotId !== undefined) {
      sendSlot(ws, c);
      roster();
      publish();
    }

    if ((c.admin || (!state.locked && !state.maintenance)) &&
        (req.frequency !== undefined || req.sampleRate !== undefined)) {
      changeTuning(c, req);
    }
  });

  ws.on("close", () => {
    clients.delete(ws);
    roster();
    publish();
  });

  c.ip = ws._socket.remoteAddress;
  for (const item of chatHistory) send(ws, item);
  roster();
});

// ==================== CLOUDFLARE TUNNEL ====================

function startTunnel() {
  if (stopping || tunnel) return;

  const program = path.join(__dirname, "cloudflared.exe");

  if (!fs.existsSync(program)) {
    console.error("cloudflared.exe not found at:", program);
    return;
  }

  console.log("Starting:", program);

  tunnel = spawn(
    program,
    ["tunnel", "--url", `http://127.0.0.1:${PORT}`],
    {
      cwd: __dirname,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    }
  );

  let linked = false;
  let log = "";
  let spawnFailed = false;

  function readOutput(data) {
    const output = data.toString();
    process.stdout.write(output);

    log = (log + output).slice(-16000);

    const match = log.match(
      /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i
    );

    if (match && !linked) {
      linked = true;

      const publicUrl = match[0];
      const bridgeUrl = publicUrl.replace("https://", "wss://");

      writeConfig(bridgeUrl);
      clearTimeout(waiting);

      console.log("\n========================================");
      console.log("Public receiver:", publicUrl);
      console.log("WebSocket:", bridgeUrl);
      console.log("Stats:", publicUrl + "/stats");
      console.log("config.js updated.");
      console.log("========================================");
    }
  }

  tunnel.stdout.on("data", readOutput);
  tunnel.stderr.on("data", readOutput);

  const waiting = setTimeout(() => {
    if (!linked) {
      console.log(
        "No tunnel URL after 30 seconds. " +
        "Check the Cloudflare output above."
      );
    }
  }, 30000);

  tunnel.on("error", error => {
    spawnFailed = true;
    clearTimeout(waiting);
    console.error("Could not start cloudflared.exe:", error.message);
  });

  tunnel.on("close", code => {
    clearTimeout(waiting);
    console.log("cloudflared exited with code:", code);

    tunnel = null;
    writeConfig("");

    if (!stopping && !spawnFailed) {
      console.log("Restarting tunnel in 5 seconds...");
      tunnelRetry = setTimeout(startTunnel, 5000);
    }
  });
}

// ==================== SHUTDOWN ====================

function stop() {
  stopping = true;
  clearInterval(simulatorTimer);
  clearTimeout(tunnelRetry);

  if (tunnel) tunnel.kill();

  writeConfig("");
  process.exit();
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

// ==================== START ====================

web.on("error", error => {
  console.error("HTTP server error:", error.message);
  process.exit(1);
});

web.listen(PORT, "0.0.0.0", () => {
  console.log("========================================");
  console.log("       BUDAPEST RECEIVER SERVER");
  console.log("========================================");

  console.log(`Local: http://localhost:${PORT}/index.html`);

  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const address of interfaces || []) {
      if (
        (address.family === "IPv4" || address.family === 4) &&
        !address.internal
      ) {
        console.log(
          `LAN: http://${address.address}:${PORT}/index.html`
        );
      }
    }
  }

  console.log("Stats: http://localhost:" + PORT + "/stats");
  console.log("========================================");

  writeConfig("");
  connectRadio();
  startTunnel();
});

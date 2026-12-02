/**
 * Core NRO Resource Protocol Engine (Browser + Node.js compatible)
 * Ported faithfully from NroResTool.Core (Writer, Reader, Session, Puller, Store).
 */

export const DEFAULT_VERSIONS = [
  'Pc platform xxx|2.4.7',
  'Pc platform xxx|2.5.1',
  'Pc platform xxx|2.6.1',
  'Pc platform xxx|2.7.9',
];

export const BIG_COMMANDS = new Set([-32, -66, 11, -67, -74, -87, 66, 12]);
export const MAX_PACKET_SIZE = 67108864; // 64 MiB

export class ConnectionLostError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConnectionLostError';
  }
}

export class PullAbortedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PullAbortedError';
  }
}

export class PullCancelledError extends Error {
  constructor(message = 'Đã dừng theo yêu cầu') {
    super(message);
    this.name = 'PullCancelledError';
  }
}

export function isBigCommand(cmd) {
  return BIG_COMMANDS.has(toSByte(cmd));
}

export function toSByte(value) {
  return (value << 24) >> 24;
}

export function versionNumber(version) {
  let text = String(version ?? '').trim();
  const pipeIdx = text.lastIndexOf('|');
  if (pipeIdx >= 0) {
    text = text.slice(pipeIdx + 1);
  }
  let digits = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      digits += text[i];
    }
  }
  const parsed = Number.parseInt(digits, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function formatHex(data, limit = 32) {
  if (!data || data.length === 0) return '(rỗng)';
  const len = Math.min(data.length, limit);
  const parts = [];
  for (let i = 0; i < len; i++) {
    parts.push(data[i].toString(16).toUpperCase().padStart(2, '0'));
  }
  return parts.join(' ');
}

export function isRetryableError(err) {
  if (!err) return false;
  if (err instanceof ConnectionLostError) return true;
  if (err.name === 'ConnectionLostError' || err.name === 'TimeoutError') return true;
  const code = err.code || '';
  return (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'EHOSTUNREACH'
  );
}

/**
 * Binary writer matching Java DataOutputStream / NroResTool Writer.cs
 * including Modified UTF-8 encoding.
 */
export class NroWriter {
  constructor(initialCapacity = 64) {
    this.buf = new Uint8Array(initialCapacity);
    this.len = 0;
  }

  _ensure(extra) {
    if (this.len + extra <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < this.len + extra) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.len), 0);
    this.buf = next;
  }

  byte(value) {
    this._ensure(1);
    this.buf[this.len++] = value & 0xff;
    return this;
  }

  bool(value) {
    return this.byte(value ? 1 : 0);
  }

  short(value) {
    this._ensure(2);
    this.buf[this.len++] = (value >> 8) & 0xff;
    this.buf[this.len++] = value & 0xff;
    return this;
  }

  int(value) {
    this._ensure(4);
    this.buf[this.len++] = (value >>> 24) & 0xff;
    this.buf[this.len++] = (value >>> 16) & 0xff;
    this.buf[this.len++] = (value >>> 8) & 0xff;
    this.buf[this.len++] = value & 0xff;
    return this;
  }

  raw(bytes) {
    if (!bytes || bytes.length === 0) return this;
    this._ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
    return this;
  }

  utf(value) {
    const encoded = NroWriter.encodeModifiedUtf8(value);
    this.short(encoded.length);
    this.raw(encoded);
    return this;
  }

  data() {
    return this.buf.slice(0, this.len);
  }

  static encodeModifiedUtf8(value) {
    if (!value) return new Uint8Array(0);
    const out = [];
    for (let i = 0; i < value.length; i++) {
      const c = value.charCodeAt(i);
      if (c >= 0x0001 && c <= 0x007f) {
        out.push(c);
      } else if (c <= 0x07ff) {
        out.push(0xc0 | (c >> 6));
        out.push(0x80 | (c & 0x3f));
      } else {
        out.push(0xe0 | (c >> 12));
        out.push(0x80 | ((c >> 6) & 0x3f));
        out.push(0x80 | (c & 0x3f));
      }
    }
    return new Uint8Array(out);
  }
}

/**
 * Binary reader matching NroResTool Reader.cs
 */
export class NroReader {
  constructor(data) {
    this.data = data instanceof Uint8Array ? data : new Uint8Array(data || 0);
    this.pos = 0;
  }

  get left() {
    return this.data.length - this.pos;
  }

  byte() {
    if (this.pos >= this.data.length) {
      throw new Error('Gói tin không đủ dữ liệu');
    }
    return this.data[this.pos++] & 0xff;
  }

  sbyte() {
    return toSByte(this.byte());
  }

  bool() {
    return this.byte() !== 0;
  }

  short() {
    const b0 = this.byte();
    const b1 = this.byte();
    return ((b0 << 8) | b1) << 16 >> 16;
  }

  ushort() {
    const b0 = this.byte();
    const b1 = this.byte();
    return (b0 << 8) | b1;
  }

  int() {
    const b0 = this.byte();
    const b1 = this.byte();
    const b2 = this.byte();
    const b3 = this.byte();
    return (b0 << 24) | (b1 << 16) | (b2 << 8) | b3;
  }

  bytes(count) {
    if (count < 0 || this.pos + count > this.data.length) {
      throw new Error(`Không đủ ${count} byte trong gói tin`);
    }
    const slice = this.data.slice(this.pos, this.pos + count);
    this.pos += count;
    return slice;
  }

  rest() {
    return this.bytes(this.left);
  }

  skip(count) {
    if (count < 0 || this.pos + count > this.data.length) {
      throw new Error(`Không đủ ${count} byte để bỏ qua`);
    }
    this.pos += count;
  }

  utf() {
    const len = this.ushort();
    const arr = this.bytes(len);
    let result = '';
    let i = 0;
    while (i < arr.length) {
      const b1 = arr[i++];
      if (b1 < 128) {
        result += String.fromCharCode(b1);
      } else if ((b1 & 0xe0) === 0xc0 && i < arr.length) {
        const b2 = arr[i++];
        result += String.fromCharCode(((b1 & 0x1f) << 6) | (b2 & 0x3f));
      } else if ((b1 & 0xf0) === 0xe0 && i + 1 < arr.length) {
        const b2 = arr[i++];
        const b3 = arr[i++];
        result += String.fromCharCode(((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
      } else {
        result += '?';
      }
    }
    return result;
  }
}

export class NroMessage {
  constructor(command, data) {
    this.command = toSByte(command);
    this.data = data instanceof Uint8Array ? data : new Uint8Array(data || 0);
  }

  reader() {
    return new NroReader(this.data);
  }
}

/**
 * Clean filenames & build relative resource paths matching Store.cs
 */
const RESERVED_WINDOWS_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL']);

export function cleanFileName(name) {
  if (!name) return '_';
  let out = '';
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    const code = name.charCodeAt(i);
    if (ch === '/') {
      out += ' ; ';
    } else if (code < 32 || '\\:*?"<>|'.includes(ch)) {
      out += '_';
    } else {
      out += ch;
    }
  }
  out = out.replace(/[ .]+$/, '');
  if (!out) out = '_';
  if (out.length > 150) out = out.slice(0, 150);

  let upper = out.toUpperCase();
  const dotIdx = upper.indexOf('.');
  if (dotIdx >= 0) upper = upper.slice(0, dotIdx);
  const isReserved =
    RESERVED_WINDOWS_NAMES.has(upper) ||
    (upper.length === 4 &&
      (upper.startsWith('COM') || upper.startsWith('LPT')) &&
      upper[3] >= '1' &&
      upper[3] <= '9');
  return isReserved ? `_${out}` : out;
}

export const StorePaths = {
  imgSource(zoom, name) {
    return `x${zoom}/ImgSources/${cleanFileName(name)}.png`;
  },
  icon(zoom, id) {
    return `x${zoom}/icon/${id}.png`;
  },
  effect(zoom, id) {
    return `x${zoom}/effect/${id}.png`;
  },
  bgItem(zoom, id) {
    return `x${zoom}/bgItem/${id}.png`;
  },
  imgByName(zoom, name, frame) {
    return `x${zoom}/ImgByName/${cleanFileName(name)}_${frame}.png`;
  },
  mobImage(zoom, id, type) {
    return `Monster/x${zoom}/Image/ImageMonster_${id}_${type}.png`;
  },
  mobData(zoom, id, type) {
    return `Monster/x${zoom}/Data/DataMonster_${id}_${type}`;
  },
  mobFrame(id) {
    return `Monster/frameHT_NEWBOSS_${id}`;
  },
};

/**
 * Streaming packet decoder + XOR session cipher.
 * Safe across arbitrary TCP / WebSocket chunk boundaries.
 */
export class NroSession {
  constructor(transport) {
    this.transport = transport;
    this.key = new Uint8Array(0);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.hasKey = false;
    this.version = 0;
    this.keyLength = 0;

    this._buf = new Uint8Array(65536);
    this._bufStart = 0;
    this._bufEnd = 0;
    this._state = 'CMD'; // 'CMD' | 'LEN2' | 'LEN3' | 'BODY'
    this._pendingCmd = 0;
    this._pendingSize = 0;

    this._queue = [];
    this._waiter = null;
    this._closed = false;
    this._closeReason = null;

    this.transport.onData((chunk) => this._onChunk(chunk));
    this.transport.onClose(() => this._onTransportClosed('Server đã đóng kết nối'));
    this.transport.onError((err) =>
      this._onTransportClosed(err?.message || 'Lỗi kết nối socket')
    );
  }

  get closed() {
    return this._closed;
  }

  _available() {
    return this._bufEnd - this._bufStart;
  }

  _appendBytes(chunk) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (bytes.length === 0) return;
    const avail = this._available();
    if (this._bufEnd + bytes.length > this._buf.length) {
      if (avail + bytes.length <= this._buf.length) {
        this._buf.copyWithin(0, this._bufStart, this._bufEnd);
        this._bufStart = 0;
        this._bufEnd = avail;
      } else {
        let nextCap = Math.max(this._buf.length * 2, avail + bytes.length);
        const next = new Uint8Array(nextCap);
        if (avail > 0) {
          next.set(this._buf.subarray(this._bufStart, this._bufEnd), 0);
        }
        this._buf = next;
        this._bufStart = 0;
        this._bufEnd = avail;
      }
    }
    this._buf.set(bytes, this._bufEnd);
    this._bufEnd += bytes.length;
  }

  _readByte() {
    const b = this._buf[this._bufStart++];
    if (this._bufStart === this._bufEnd) {
      this._bufStart = 0;
      this._bufEnd = 0;
    }
    return b & 0xff;
  }

  _readSlice(count) {
    const slice = this._buf.slice(this._bufStart, this._bufStart + count);
    this._bufStart += count;
    if (this._bufStart === this._bufEnd) {
      this._bufStart = 0;
      this._bufEnd = 0;
    }
    return slice;
  }

  _decode(value) {
    const res = (value ^ this.key[this.readIndex]) & 0xff;
    this.readIndex = (this.readIndex + 1) % this.key.length;
    return res;
  }

  _encode(value) {
    const res = (value ^ this.key[this.writeIndex]) & 0xff;
    this.writeIndex = (this.writeIndex + 1) % this.key.length;
    return res;
  }

  _nextByte() {
    const b = this._readByte();
    return this.hasKey ? this._decode(b) : b;
  }

  _onChunk(chunk) {
    if (this._closed) return;
    try {
      this._appendBytes(chunk);
      while (true) {
        if (this._state === 'CMD') {
          if (this._available() < 1) break;
          const raw = this._readByte();
          const decoded = this.hasKey ? this._decode(raw) : raw;
          this._pendingCmd = toSByte(decoded);
          this._state = isBigCommand(this._pendingCmd) ? 'LEN3' : 'LEN2';
        } else if (this._state === 'LEN2') {
          if (this._available() < 2) break;
          const b0 = this._nextByte();
          const b1 = this._nextByte();
          this._pendingSize = (b0 << 8) | b1;
          if (this._pendingSize < 0 || this._pendingSize > MAX_PACKET_SIZE) {
            throw new Error(`Gói tin sai kích thước: ${this._pendingSize}`);
          }
          this._state = 'BODY';
        } else if (this._state === 'LEN3') {
          if (this._available() < 3) break;
          const b0 = this._nextByte();
          const b1 = this._nextByte();
          const b2 = this._nextByte();
          this._pendingSize =
            ((b0 + 128) & 0xff) |
            (((b1 + 128) & 0xff) << 8) |
            (((b2 + 128) & 0xff) << 16);
          if (this._pendingSize < 0 || this._pendingSize > MAX_PACKET_SIZE) {
            throw new Error(`Gói tin sai kích thước: ${this._pendingSize}`);
          }
          this._state = 'BODY';
        } else if (this._state === 'BODY') {
          if (this._available() < this._pendingSize) break;
          const payload = this._readSlice(this._pendingSize);
          if (this.hasKey) {
            for (let i = 0; i < payload.length; i++) {
              payload[i] = this._decode(payload[i]);
            }
          }
          const msg = new NroMessage(this._pendingCmd, payload);
          this._state = 'CMD';
          // Handle key initialization immediately so subsequent frames in the same chunk decode properly
          if (!this.hasKey && msg.command === -27) {
            this._applyKeyMessage(msg);
          }
          this._enqueue(msg);
        }
      }
    } catch (err) {
      this._onTransportClosed(err?.message || 'Lỗi giải mã gói tin');
    }
  }

  _applyKeyMessage(msg) {
    const keyLen = msg.data.length > 0 ? msg.data[0] : 0;
    if (keyLen <= 0 || keyLen >= 128 || msg.data.length < keyLen + 1) {
      throw new ConnectionLostError(
        `Gói key lạ (${msg.data.length} byte): ${formatHex(msg.data)}`
      );
    }
    const key = new Uint8Array(keyLen);
    for (let i = 0; i < keyLen; i++) {
      key[i] = i === 0 ? msg.data[1] : msg.data[1 + i] ^ key[i - 1];
    }
    this.key = key;
    this.keyLength = keyLen;
    this.readIndex = 0;
    this.writeIndex = 0;
    this.hasKey = true;
  }

  _enqueue(msg) {
    if (this._waiter) {
      const waiter = this._waiter;
      this._waiter = null;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(msg);
    } else {
      this._queue.push(msg);
    }
  }

  _onTransportClosed(reason) {
    if (this._closed) return;
    this._closed = true;
    this._closeReason = reason;
    if (this._waiter) {
      const waiter = this._waiter;
      this._waiter = null;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
  }

  hasQueued() {
    return this._queue.length > 0;
  }

  takeNow() {
    return this._queue.length > 0 ? this._queue.shift() : null;
  }

  take(timeoutMs) {
    if (this._queue.length > 0) {
      return Promise.resolve(this._queue.shift());
    }
    if (this._closed) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      let timer = null;
      const waiter = {
        resolve,
        timer: null,
      };
      if (timeoutMs >= 0) {
        timer = setTimeout(() => {
          if (this._waiter === waiter) {
            this._waiter = null;
            resolve(null);
          }
        }, timeoutMs);
        waiter.timer = timer;
      }
      this._waiter = waiter;
    });
  }

  send(command, data) {
    if (this._closed) {
      throw new ConnectionLostError('Chưa kết nối tới server');
    }
    const payload = data ? (data instanceof Uint8Array ? data : new Uint8Array(data)) : new Uint8Array(0);
    const out = new Uint8Array(payload.length + 3);
    const cmdByte = command & 0xff;
    out[0] = this.hasKey ? this._encode(cmdByte) : cmdByte;
    const len = payload.length;
    const lenHi = (len >> 8) & 0xff;
    const lenLo = len & 0xff;
    out[1] = this.hasKey ? this._encode(lenHi) : lenHi;
    out[2] = this.hasKey ? this._encode(lenLo) : lenLo;
    for (let i = 0; i < len; i++) {
      out[3 + i] = this.hasKey ? this._encode(payload[i]) : payload[i];
    }
    try {
      this.transport.write(out);
    } catch (err) {
      throw new ConnectionLostError(`Gửi gói tin lỗi: ${err?.message || err}`);
    }
  }

  async getKey(timeoutMs = 15000) {
    this.send(-27, null);
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new ConnectionLostError(`Server không phản hồi key (${timeoutMs}ms)`);
      }
      const msg = await this.take(remaining);
      if (!msg) {
        if (this._closed) {
          throw new ConnectionLostError(this._closeReason || 'Server đóng kết nối trước khi gửi key');
        }
        throw new ConnectionLostError(`Server không phản hồi key (${timeoutMs}ms)`);
      }
      if (msg.command !== -27) {
        throw new ConnectionLostError(`Server không gửi key (nhận CMD ${msg.command})`);
      }
      if (!this.hasKey) {
        throw new ConnectionLostError('Không khởi tạo được key từ gói -27');
      }
      return;
    }
  }

  setClientInfo(zoom, version) {
    const w = new NroWriter()
      .byte(2)
      .byte(0)
      .byte(zoom)
      .bool(false)
      .int(800)
      .int(600)
      .bool(true)
      .bool(false)
      .utf(version);
    this.send(-29, w.data());
  }

  login(user, pass, version) {
    const w = new NroWriter()
      .byte(0)
      .utf(user)
      .utf(pass)
      .utf(version)
      .byte(0);
    this.send(-29, w.data());
  }

  finishUpdate() {
    this.send(-38, null);
  }

  close() {
    if (this._closed) return;
    this._onTransportClosed('Đã đóng kết nối');
    try {
      this.transport.close();
    } catch {
      // ignore
    }
  }
}

export function generateImgByNameList(customNames = [], namesAll = true) {
  const set = new Set();
  for (const name of customNames) {
    const trimmed = String(name ?? '').trim();
    if (trimmed.length > 0) set.add(trimmed);
  }
  if (namesAll) {
    for (let i = 0; i <= 80; i++) {
      set.add(`mount_${i}`);
      for (let j = 0; j <= 2; j++) {
        set.add(`mount_${i}_${j}`);
      }
    }
    for (let k = 0; k <= 30; k++) {
      for (let l = 0; l <= 2; l++) {
        set.add(`aura_${k}_${l}`);
        set.add(`set_eff_${k}_${l}`);
      }
    }
    for (let m = 0; m <= 20; m++) {
      for (let n = 0; n <= 2; n++) {
        set.add(`hat_sau_${m}_${n}`);
      }
    }
    for (let s = 0; s <= 60; s++) {
      for (let lvl = 0; lvl <= 4; lvl++) {
        for (let fr = 0; fr <= 8; fr++) {
          set.add(`Skills_${s}_${lvl}_${fr}`);
        }
      }
    }
    for (let b = 0; b <= 60; b++) {
      set.add(`banner_${b}`);
      set.add(`log_${b}`);
    }
  }
  const list = Array.from(set);
  // Exact ordinal sort matching C# StringComparer.Ordinal
  list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return list;
}

function makeRange(from, to) {
  const list = [];
  const start = Math.max(0, from | 0);
  const end = to | 0;
  for (let i = start; i <= end; i++) {
    list.push(i);
  }
  return list;
}

function sliceIds(ids, part, parts) {
  if (parts <= 1 || ids.length === 0) return ids;
  const start = Math.floor((part * ids.length) / parts);
  const end = Math.floor(((part + 1) * ids.length) / parts);
  return ids.slice(start, Math.max(start, end));
}

function samplePayloads(ids, buildPayload) {
  const out = [];
  const count = Math.min(8, ids.length);
  for (let i = 0; i < count; i++) {
    const index = count > 1 ? Math.floor((i * (ids.length - 1)) / (count - 1)) : 0;
    out.push(buildPayload(ids[index]));
  }
  return out;
}

function imgByNameSamples(customNames, allNames) {
  const popular = [
    'mount_0_0', 'mount_3_0', 'mount_10_0', 'mount_40_0', 'mount_80_0', 'mount_5',
    'aura_0_0', 'aura_5_0', 'aura_30_0', 'set_eff_0_0', 'set_eff_5_0', 'set_eff_30_0',
    'hat_sau_0_0', 'hat_sau_20_0', 'Skills_1_1_1', 'Skills_5_2_3', 'Skills_10_2_0',
    'Skills_16_3_2', 'Skills_24_2_0', 'Skills_30_2_5', 'Skills_45_3_0', 'Skills_60_4_0',
    'banner_0', 'banner_20', 'log_0', 'log_20',
  ];
  const out = [];
  for (const name of customNames) {
    const t = String(name ?? '').trim();
    if (t.length > 0 && out.length < 24) {
      out.push(new NroWriter().utf(t).data());
    }
  }
  const set = new Set(allNames);
  for (const sample of popular) {
    if (out.length < 24 && set.has(sample)) {
      out.push(new NroWriter().utf(sample).data());
    }
  }
  if (out.length > 0) return out;
  const count = Math.min(24, allNames.length);
  for (let i = 0; i < count; i++) {
    const idx = count > 1 ? Math.floor((i * (allNames.length - 1)) / (count - 1)) : 0;
    out.push(new NroWriter().utf(allNames[idx]).data());
  }
  return out;
}

function readMessageText(msg) {
  try {
    return msg.reader().utf();
  } catch {
    return '(không đọc được)';
  }
}

export function normalizeOptions(input = {}) {
  return {
    host: String(input.host ?? '127.0.0.1').trim(),
    port: Number.parseInt(input.port ?? 14445, 10) || 14445,
    byAccount: Boolean(input.byAccount),
    user: String(input.user ?? '').trim(),
    pass: String(input.pass ?? ''),
    version: String(input.version ?? DEFAULT_VERSIONS[0]).trim() || DEFAULT_VERSIONS[0],
    zooms: Array.isArray(input.zooms) && input.zooms.length === 4
      ? input.zooms.map(Boolean)
      : [true, true, true, true],
    imgSources: input.imgSources !== false,
    imgByName: input.imgByName !== false,
    icon: input.icon !== false,
    bgItem: input.bgItem !== false,
    effect: input.effect !== false,
    mob: input.mob !== false,
    namesAll: input.namesAll !== false,
    names: Array.isArray(input.names) ? input.names : [],
    iconFrom: Math.max(0, Number.parseInt(input.iconFrom ?? 0, 10) || 0),
    iconTo: Math.max(0, Number.parseInt(input.iconTo ?? 18000, 10) || 0),
    bgItemFrom: Math.max(0, Number.parseInt(input.bgItemFrom ?? 0, 10) || 0),
    bgItemTo: Math.max(0, Number.parseInt(input.bgItemTo ?? 400, 10) || 0),
    effectFrom: Math.max(0, Number.parseInt(input.effectFrom ?? 0, 10) || 0),
    effectTo: Math.max(0, Number.parseInt(input.effectTo ?? 1100, 10) || 0),
    mobFrom: Math.max(0, Number.parseInt(input.mobFrom ?? 0, 10) || 0),
    mobTo: Math.max(0, Number.parseInt(input.mobTo ?? 120, 10) || 0),
    sessions: Math.max(1, Number.parseInt(input.sessions ?? 1, 10) || 1),
    window: Math.max(1, Number.parseInt(input.window ?? 48, 10) || 48),
    timeout: Math.max(500, Number.parseInt(input.timeout ?? 6000, 10) || 6000),
    connectTimeout: Math.max(1000, Number.parseInt(input.connectTimeout ?? 15000, 10) || 15000),
    idleTimeout: Math.max(1000, Number.parseInt(input.idleTimeout ?? 30000, 10) || 30000),
    reconnect: input.reconnect !== false,
    maxReconnect: Math.max(0, Number.parseInt(input.maxReconnect ?? 15, 10) || 0),
    reconnectWait: Math.max(1, Number.parseInt(input.reconnectWait ?? 8, 10) || 8),
  };
}

const yieldLoop = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Worker pulling one zoom slice (part / parts) using a pluggable transport factory.
 */
export class NroPuller {
  constructor({
    options,
    zoom,
    part = 0,
    parts = 1,
    createTransport,
    onSave,
    onLog,
    onProgress,
    isCancelled,
  }) {
    this.options = options;
    this.zoom = zoom;
    this.part = part;
    this.parts = parts;
    this.createTransport = createTransport;
    this.onSave = onSave;
    this.onLog = onLog || (() => {});
    this.onProgress = onProgress || (() => {});
    this.isCancelled = isCancelled || (() => false);

    this.version = options.version;
    this.versionInt = versionNumber(this.version);
    this.session = null;
    this.stats = { saved: 0, missing: 0, failed: 0 };
    this.info = { zoom, text: 'Chờ', saved: 0, missing: 0, failed: 0 };

    // Track completed phases/keys across auto-reconnects
    this.doneImgSources = false;
    this.doneStages = new Set();
    this.doneIdsByLabel = new Map();
    this.savedPaths = new Set();
  }

  _checkCancelled() {
    if (this.isCancelled()) {
      if (this.session) this.session.close();
      throw new PullCancelledError();
    }
  }

  _report() {
    this.info.saved = this.stats.saved;
    this.info.missing = this.stats.missing;
    this.info.failed = this.stats.failed;
    this.onProgress({ ...this.info });
  }

  async _sleep(ms) {
    const step = 200;
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      this._checkCancelled();
      await new Promise((r) => setTimeout(r, Math.min(step, ms - elapsed)));
    }
  }

  async _open() {
    this._checkCancelled();
    const transport = await this.createTransport(
      this.options.host,
      this.options.port,
      this.options.connectTimeout
    );
    const session = new NroSession(transport);
    session.version = versionNumber(this.version);
    this.versionInt = session.version;
    try {
      await session.getKey(this.options.connectTimeout);
      session.setClientInfo(this.zoom, this.version);
      return session;
    } catch (err) {
      session.close();
      throw err;
    }
  }

  async _saveFile(path, data, category) {
    if (!this.savedPaths.has(path)) {
      this.savedPaths.add(path);
    }
    await this.onSave({ path, data, zoom: this.zoom, category });
  }

  async run() {
    this.info.text = 'Bắt đầu';
    this._report();
    let retries = 0;
    try {
      while (true) {
        this._checkCancelled();
        let session = null;
        try {
          session = await this._open();
          this.session = session;
          if (this.options.byAccount) {
            await this._login();
          }
          if (this.options.imgSources && this.part === 0 && !this.doneImgSources) {
            await this._pullImgSources();
            this.doneImgSources = true;
          }
          if (this.options.imgByName && this.part === 0 && !this.doneStages.has('ImgByName')) {
            await this._pullImgByName();
            this.doneStages.add('ImgByName');
          }
          if (this.options.icon && !this.doneStages.has('icon')) {
            await this._pullIcons();
            this.doneStages.add('icon');
          }
          if (this.options.bgItem && !this.doneStages.has('bgItem')) {
            await this._pullBgItems();
            this.doneStages.add('bgItem');
          }
          if (this.options.effect && !this.doneStages.has('effect')) {
            await this._pullEffects();
            this.doneStages.add('effect');
          }
          if (this.options.mob && !this.doneStages.has('monster')) {
            await this._pullMobs();
            this.doneStages.add('monster');
          }
          this.info.text = 'Hoàn tất';
          this.onLog(
            `Xong: lưu ${this.stats.saved} file, thiếu ${this.stats.missing} ID, lỗi ${this.stats.failed}`
          );
          break;
        } catch (err) {
          if (
            err instanceof PullCancelledError ||
            err instanceof PullAbortedError ||
            !isRetryableError(err) ||
            !this.options.reconnect ||
            retries >= this.options.maxReconnect
          ) {
            throw err;
          }
          retries++;
          this.onLog(
            `Mất kết nối (${err.message}) - kết nối lại lần ${retries}/${this.options.maxReconnect}`
          );
          await this._sleep(this.options.reconnectWait * 1000);
        } finally {
          if (session) {
            session.close();
            this.session = null;
          }
        }
      }
    } catch (err) {
      if (err instanceof PullCancelledError) {
        this.info.text = 'Đã dừng';
      } else {
        this.info.text = 'Lỗi';
        this.onLog(`LỖI: ${err.message}`);
      }
      throw err;
    } finally {
      this._report();
    }
  }

  _nextVersion() {
    const idx = DEFAULT_VERSIONS.indexOf(this.version);
    if (idx < 0 || idx + 1 >= DEFAULT_VERSIONS.length) return false;
    this.version = DEFAULT_VERSIONS[idx + 1];
    this.options.version = this.version;
    return true;
  }

  async _login() {
    this.info.text = `Đăng nhập ${this.options.user}...`;
    this._report();
    this.session.login(this.options.user, this.options.pass, this.version);

    const start1 = Date.now();
    let gotResponse = false;
    while (Date.now() - start1 < 8000) {
      this._checkCancelled();
      if (this.session.closed) {
        throw new ConnectionLostError('Server đóng kết nối khi đăng nhập');
      }
      const msg = await this.session.take(200);
      if (!msg) {
        if (gotResponse) break;
        continue;
      }
      if (msg.command === -26 || msg.command === -101) {
        throw new PullAbortedError(`Đăng nhập thất bại: ${readMessageText(msg)}`);
      }
      if (msg.command === 122) {
        throw new PullAbortedError('Tài khoản đang có phiên đăng nhập khác');
      }
      gotResponse = true;
    }

    this.session.finishUpdate();
    const start2 = Date.now();
    while (Date.now() - start2 < 1500) {
      this._checkCancelled();
      if (this.session.closed) {
        if (this._nextVersion()) {
          const shortVer = this.version.slice(this.version.indexOf('|') + 1);
          throw new ConnectionLostError(`Server từ chối version cũ, thử ${shortVer}`);
        }
        throw new ConnectionLostError('Server đóng kết nối sau khi đăng nhập');
      }
      const msg = await this.session.take(100);
      if (msg && (msg.command === -26 || msg.command === -101)) {
        throw new PullAbortedError(`Đăng nhập thất bại: ${readMessageText(msg)}`);
      }
    }

    const shortVer = this.version.slice(this.version.indexOf('|') + 1);
    this.onLog(`Đăng nhập OK: ${this.options.user} (version ${shortVer})`);
  }

  async _pullImgSources() {
    this.info.text = 'ImgSources...';
    this._report();
    this.session.send(-74, new NroWriter().byte(0).data());
    this.session.send(-74, new NroWriter().byte(2).short(0).data());

    let count = 0;
    let lastActivity = Date.now();
    while (true) {
      this._checkCancelled();
      if (this.session.closed && !this.session.hasQueued()) {
        throw new ConnectionLostError('Mất kết nối khi kéo ImgSources');
      }
      const msg = await this.session.take(300);
      if (!msg) {
        if (Date.now() - lastActivity > this.options.idleTimeout) break;
        continue;
      }
      lastActivity = Date.now();
      if (msg.command !== -74) continue;
      const r = msg.reader();
      const sub = r.byte();
      if (sub === 2) {
        const name = r.utf();
        const data = r.bytes(r.int());
        await this._saveFile(StorePaths.imgSource(this.zoom, name), data, 'ImgSources');
        this.stats.saved++;
        count++;
        this.info.text = `ImgSources: ${count} file`;
        if (count % 8 === 0) this._report();
      } else if (sub === 3) {
        break;
      }
    }
    this._report();
    this.onLog(`ImgSources: ${count} file`);
  }

  async _pullImgByName() {
    const names = generateImgByNameList(this.options.names, this.options.namesAll);
    if (names.length === 0) return;
    this.onLog(`ImgByName: thử ${names.length} tên...`);

    const probeOk = await this._probe(
      66,
      imgByNameSamples(this.options.names, names),
      66,
      this.options.byAccount ? 6000 : 2500
    );
    if (!probeOk) {
      this.onLog('ImgByName: server không trả tên nào trong danh sách dò');
      this.stats.missing += names.length;
      this._report();
      return;
    }

    const index = new Map();
    const ids = [];
    for (let i = 0; i < names.length; i++) {
      index.set(names[i], i);
      ids.push(i);
    }

    await this._sendPipelined({
      ids,
      command: 66,
      buildPayload: (id) => new NroWriter().utf(names[id]).data(),
      replyCmd: 66,
      extractReplyId: (msg) => {
        try {
          const key = msg.reader().utf();
          return index.has(key) ? index.get(key) : -1;
        } catch {
          return -1;
        }
      },
      saveReply: async (_id, msg) => {
        const r = msg.reader();
        const name = r.utf();
        const frame = r.byte();
        const data = r.bytes(r.int());
        await this._saveFile(StorePaths.imgByName(this.zoom, name, frame), data, 'ImgByName');
      },
      windowSize: Math.max(this.options.window, 96),
      timeoutMs: Math.min(this.options.timeout, 2500),
      label: 'ImgByName',
    });
  }

  async _pullIcons() {
    this.info.text = 'icon...';
    this._report();
    const ids = sliceIds(makeRange(this.options.iconFrom, this.options.iconTo), this.part, this.parts);
    if (ids.length === 0) return;
    this.onLog(`icon: ${ids.length} ID`);
    const ok = await this._probe(
      -67,
      samplePayloads(ids, (id) => new NroWriter().int(id).data()),
      -67,
      this.options.byAccount ? 6000 : 2500
    );
    if (!ok) {
      this.onLog('icon: server không trả dữ liệu (cần chế độ Account?)');
      this.stats.missing += ids.length;
      this._report();
      return;
    }
    await this._sendPipelined({
      ids,
      command: -67,
      buildPayload: (id) => new NroWriter().int(id).data(),
      replyCmd: -67,
      extractReplyId: (msg) => msg.reader().int(),
      saveReply: async (_id, msg) => {
        const r = msg.reader();
        const id2 = r.int();
        const data = r.bytes(r.int());
        await this._saveFile(StorePaths.icon(this.zoom, id2), data, 'icon');
      },
      windowSize: this.options.window,
      timeoutMs: this.options.timeout,
      label: 'icon',
    });
  }

  async _pullBgItems() {
    this.info.text = 'bgItem...';
    this._report();
    const ids = sliceIds(makeRange(this.options.bgItemFrom, this.options.bgItemTo), this.part, this.parts);
    if (ids.length === 0) return;
    this.onLog(`bgItem: ${ids.length} ID`);
    const ok = await this._probe(
      -32,
      samplePayloads(ids, (id) => new NroWriter().short(id).data()),
      -32,
      this.options.byAccount ? 6000 : 2500
    );
    if (!ok) {
      this.onLog('bgItem: server không trả dữ liệu (cần chế độ Account?)');
      this.stats.missing += ids.length;
      this._report();
      return;
    }
    await this._sendPipelined({
      ids,
      command: -32,
      buildPayload: (id) => new NroWriter().short(id).data(),
      replyCmd: -32,
      extractReplyId: (msg) => msg.reader().ushort(),
      saveReply: async (_id, msg) => {
        const r = msg.reader();
        const id2 = r.ushort();
        const data = r.bytes(r.int());
        await this._saveFile(StorePaths.bgItem(this.zoom, id2), data, 'bgItem');
      },
      windowSize: this.options.window,
      timeoutMs: this.options.timeout,
      label: 'bgItem',
    });
  }

  async _pullEffects() {
    this.info.text = 'effect...';
    this._report();
    const ids = sliceIds(makeRange(this.options.effectFrom, this.options.effectTo), this.part, this.parts);
    if (ids.length === 0) return;
    this.onLog(`effect: ${ids.length} ID`);
    const ok = await this._probe(
      -66,
      samplePayloads(ids, (id) => new NroWriter().short(id).data()),
      -66,
      this.options.byAccount ? 6000 : 2500
    );
    if (!ok) {
      this.onLog('effect: server không trả dữ liệu (cần chế độ Account?)');
      this.stats.missing += ids.length;
      this._report();
      return;
    }
    await this._sendPipelined({
      ids,
      command: -66,
      buildPayload: (id) => new NroWriter().short(id).data(),
      replyCmd: -66,
      extractReplyId: (msg) => msg.reader().ushort(),
      saveReply: async (_id, msg) => {
        const r = msg.reader();
        const id2 = r.ushort();
        r.bytes(r.int()); // skip effect metadata bytes
        if (this.versionInt >= 218) {
          r.byte();
        }
        const data = r.bytes(r.int());
        await this._saveFile(StorePaths.effect(this.zoom, id2), data, 'effect');
      },
      windowSize: this.options.window,
      timeoutMs: this.options.timeout,
      label: 'effect',
    });
  }

  async _pullMobs() {
    this.info.text = 'monster...';
    this._report();
    const ids = sliceIds(makeRange(this.options.mobFrom, this.options.mobTo), this.part, this.parts);
    if (ids.length === 0) return;
    this.onLog(`Monster: ${ids.length} ID`);
    const buildReq = (id) => {
      const w = new NroWriter();
      if (this.versionInt >= 244) w.short(id);
      else w.byte(id);
      return w.data();
    };
    const extractId = (msg) => {
      const r = msg.reader();
      return this.versionInt >= 244 ? r.ushort() : r.byte();
    };
    const ok = await this._probe(
      11,
      samplePayloads(ids, buildReq),
      11,
      this.options.byAccount ? 10000 : 2500
    );
    if (!ok) {
      this.onLog('Monster: server không trả dữ liệu (cần chế độ Account)');
      this.stats.missing += ids.length;
      this._report();
      return;
    }
    await this._sendPipelined({
      ids,
      command: 11,
      buildPayload: buildReq,
      replyCmd: 11,
      extractReplyId: extractId,
      saveReply: async (_id, msg) => {
        const r = msg.reader();
        const id2 = this.versionInt >= 244 ? r.ushort() : r.byte();
        const type = r.byte();
        const dataBytes = r.bytes(r.int());
        const imgBytes = r.bytes(r.int());
        if (r.byte() === 1) {
          const frameBytes = r.rest();
          if (frameBytes.length > 0) {
            await this._saveFile(StorePaths.mobFrame(id2), frameBytes, 'Monster');
          }
        }
        if (dataBytes.length > 0) {
          await this._saveFile(StorePaths.mobData(this.zoom, id2, type), dataBytes, 'Monster');
        }
        if (imgBytes.length > 0) {
          await this._saveFile(StorePaths.mobImage(this.zoom, id2, type), imgBytes, 'Monster');
        }
      },
      windowSize: this.options.window,
      timeoutMs: this.options.timeout,
      label: 'monster',
    });
  }

  async _probe(command, payloads, replyCmd, timeoutMs) {
    for (const payload of payloads) {
      this.session.send(command, payload);
    }
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      this._checkCancelled();
      if (this.session.closed && !this.session.hasQueued()) {
        throw new ConnectionLostError('Mất kết nối khi kiểm tra dữ liệu');
      }
      const msg = await this.session.take(100);
      if (msg && msg.command === replyCmd) {
        return true;
      }
    }
    return false;
  }

  async _sendPipelined({
    ids,
    command,
    buildPayload,
    replyCmd,
    extractReplyId,
    saveReply,
    windowSize,
    timeoutMs,
    label,
  }) {
    let doneSet = this.doneIdsByLabel.get(label);
    if (!doneSet) {
      doneSet = new Set();
      this.doneIdsByLabel.set(label, doneSet);
    }
    const pendingIds = doneSet.size > 0 ? ids.filter((id) => !doneSet.has(id)) : ids;

    let saved = 0;
    let missing = 0;
    let failed = 0;
    let completed = 0;
    let nextIdx = 0;
    let lastReport = -1;
    let opsSinceYield = 0;
    const inFlight = new Map(); // id -> sentTimestamp

    while (completed < pendingIds.length) {
      this._checkCancelled();
      if (this.session.closed && !this.session.hasQueued()) {
        throw new ConnectionLostError('Mất kết nối tới server');
      }

      while (inFlight.size < windowSize && nextIdx < pendingIds.length) {
        const id = pendingIds[nextIdx++];
        this.session.send(command, buildPayload(id));
        inFlight.set(id, Date.now());
      }

      // Drain queued messages quickly, or wait up to 20ms for the next one
      let msg = this.session.takeNow();
      if (!msg) {
        msg = await this.session.take(20);
      }

      if (msg && msg.command === replyCmd) {
        let replyId = -1;
        try {
          replyId = extractReplyId(msg);
        } catch {
          replyId = -1;
        }
        if (replyId >= 0) {
          const isDuplicate = !inFlight.has(replyId) && doneSet.has(replyId);
          if (!isDuplicate) {
            try {
              await saveReply(replyId, msg);
              saved++;
              this.stats.saved++;
            } catch (err) {
              failed++;
              this.stats.failed++;
              this.onLog(`${label}: lỗi ID ${replyId} (${err.message})`);
            }
            doneSet.add(replyId);
            if (inFlight.delete(replyId)) {
              completed++;
            }
          }
        }
      }

      const now = Date.now();
      for (const [id, sentAt] of inFlight.entries()) {
        if (now - sentAt >= timeoutMs) {
          inFlight.delete(id);
          doneSet.add(id);
          completed++;
          missing++;
          this.stats.missing++;
        }
      }

      if (now - lastReport > 400) {
        lastReport = now;
        const totalDone = ids.length - pendingIds.length + completed;
        this.info.text = `${label}: ${totalDone}/${ids.length}`;
        this._report();
      }

      opsSinceYield++;
      if (opsSinceYield >= 32) {
        opsSinceYield = 0;
        await yieldLoop();
      }
    }

    this._report();
    this.onLog(`${label}: lưu ${saved}, thiếu ${missing}, lỗi ${failed}`);
  }
}

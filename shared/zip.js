/**
 * Zero-dependency ZIP Reader & Writer (Browser + Node.js ESM compatible).
 * Supports UTF-8 filenames, Store (0) + Deflate (8), Data Descriptors (via Central Directory),
 * and ZIP64 extra fields (essential for GitHub Actions upload-artifact ZIPs).
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

let nodeZlibPromise = null;
async function getNodeZlib() {
  if (typeof process !== 'undefined' && process.versions?.node) {
    if (!nodeZlibPromise) {
      nodeZlibPromise = import('node:zlib');
    }
    return nodeZlibPromise;
  }
  return null;
}

async function runStream(StreamCtor, bytes) {
  const ds = new StreamCtor('deflate-raw');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function deflateRaw(bytes) {
  const zlib = await getNodeZlib();
  if (zlib) {
    return new Uint8Array(zlib.deflateRawSync(bytes));
  }
  if (typeof CompressionStream !== 'undefined') {
    return runStream(CompressionStream, bytes);
  }
  return null;
}

async function inflateRaw(bytes) {
  const zlib = await getNodeZlib();
  if (zlib) {
    return new Uint8Array(zlib.inflateRawSync(bytes));
  }
  if (typeof DecompressionStream !== 'undefined') {
    return runStream(DecompressionStream, bytes);
  }
  throw new Error('Trình duyệt không hỗ trợ DecompressionStream(deflate-raw) để giải nén ZIP.');
}

function toDosTimeDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const mins = d.getMinutes();
  const secs = Math.floor(d.getSeconds() / 2);
  const dosTime = (hours << 11) | (mins << 5) | secs;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function shouldDeflatePath(path) {
  const lower = path.toLowerCase();
  return !(
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.webp') ||
    lower.endsWith('.zip') ||
    lower.endsWith('.gz')
  );
}

/**
 * Build a standard ZIP archive from `{ path, data }` entries.
 * Uses Store (0) for PNGs/already-compressed files and Deflate (8) for data/text files when beneficial.
 */
export async function buildZip(entries, { compress = true, onProgress } = {}) {
  const localRecords = [];
  let offset = 0;
  const { dosTime, dosDate } = toDosTimeDate();
  const total = entries.length;

  for (let i = 0; i < total; i++) {
    const entry = entries[i];
    const cleanPath = String(entry.path || '').replace(/^\/+/, '');
    const nameBytes = textEncoder.encode(cleanPath);
    const rawData =
      entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data || 0);
    const crc = crc32(rawData);

    let method = 0;
    let payload = rawData;

    if (compress && rawData.length > 64 && shouldDeflatePath(cleanPath)) {
      try {
        const deflated = await deflateRaw(rawData);
        if (deflated && deflated.length < rawData.length) {
          method = 8;
          payload = deflated;
        }
      } catch {
        // Fallback to Store if deflate unavailable
      }
    }

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const dv = new DataView(localHeader.buffer);
    dv.setUint32(0, 0x04034b50, true); // Local file header signature
    dv.setUint16(4, 20, true); // Version needed (2.0)
    dv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    dv.setUint16(8, method, true); // Compression method
    dv.setUint16(10, dosTime, true);
    dv.setUint16(12, dosDate, true);
    dv.setUint32(14, crc, true);
    dv.setUint32(18, payload.length >>> 0, true);
    dv.setUint32(22, rawData.length >>> 0, true);
    dv.setUint16(26, nameBytes.length, true);
    dv.setUint16(28, 0, true); // Extra len
    localHeader.set(nameBytes, 30);

    localRecords.push({
      nameBytes,
      method,
      crc,
      compSize: payload.length >>> 0,
      uncompSize: rawData.length >>> 0,
      offset,
      localHeader,
      payload,
    });

    offset += localHeader.length + payload.length;
    if (onProgress && (i % 100 === 0 || i === total - 1)) {
      onProgress(i + 1, total);
    }
  }

  const centralChunks = [];
  let centralSize = 0;
  for (const rec of localRecords) {
    const ch = new Uint8Array(46 + rec.nameBytes.length);
    const dv = new DataView(ch.buffer);
    dv.setUint32(0, 0x02014b50, true); // Central directory signature
    dv.setUint16(4, 20, true); // Version made by
    dv.setUint16(6, 20, true); // Version needed
    dv.setUint16(8, 0x0800, true); // UTF-8
    dv.setUint16(10, rec.method, true);
    dv.setUint16(12, dosTime, true);
    dv.setUint16(14, dosDate, true);
    dv.setUint32(16, rec.crc, true);
    dv.setUint32(20, rec.compSize, true);
    dv.setUint32(24, rec.uncompSize, true);
    dv.setUint16(28, rec.nameBytes.length, true);
    dv.setUint16(30, 0, true); // Extra len
    dv.setUint16(32, 0, true); // Comment len
    dv.setUint16(34, 0, true); // Disk number
    dv.setUint16(36, 0, true); // Internal attrs
    dv.setUint32(38, 0, true); // External attrs
    dv.setUint32(42, rec.offset >>> 0, true);
    ch.set(rec.nameBytes, 46);
    centralChunks.push(ch);
    centralSize += ch.length;
  }

  const eocd = new Uint8Array(22);
  const eocdDv = new DataView(eocd.buffer);
  eocdDv.setUint32(0, 0x06054b50, true); // EOCD signature
  eocdDv.setUint16(4, 0, true);
  eocdDv.setUint16(6, 0, true);
  eocdDv.setUint16(8, localRecords.length & 0xffff, true);
  eocdDv.setUint16(10, localRecords.length & 0xffff, true);
  eocdDv.setUint32(12, centralSize >>> 0, true);
  eocdDv.setUint32(16, offset >>> 0, true);
  eocdDv.setUint16(20, 0, true); // Comment len

  const totalSize = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  for (const rec of localRecords) {
    out.set(rec.localHeader, pos);
    pos += rec.localHeader.length;
    out.set(rec.payload, pos);
    pos += rec.payload.length;
  }
  for (const ch of centralChunks) {
    out.set(ch, pos);
    pos += ch.length;
  }
  out.set(eocd, pos);
  return out;
}

function readUint64(dv, offset) {
  const lo = dv.getUint32(offset, true);
  const hi = dv.getUint32(offset + 4, true);
  return hi * 4294967296 + lo;
}

/**
 * Parse a ZIP archive from Uint8Array or ArrayBuffer.
 * Returns Array<{ path, data, size, method }>.
 */
export async function readZip(input, { onProgress } = {}) {
  const bytes =
    input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  if (bytes.length < 22) {
    throw new Error('File ZIP không hợp lệ (quá nhỏ).');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (0x06054b50)
  const minOffset = Math.max(0, bytes.length - 65557);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      const commentLen = dv.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Không tìm thấy End of Central Directory trong file ZIP.');
  }

  let totalEntries = dv.getUint16(eocdOffset + 10, true);
  let cdOffset = dv.getUint32(eocdOffset + 16, true);
  let cdSize = dv.getUint32(eocdOffset + 12, true);

  // Check for ZIP64 EOCD Locator right before EOCD
  if (
    (cdOffset === 0xffffffff || totalEntries === 0xffff || cdSize === 0xffffffff) &&
    eocdOffset >= 20
  ) {
    const locOffset = eocdOffset - 20;
    if (dv.getUint32(locOffset, true) === 0x07064b50) {
      const zip64EocdOffset = readUint64(dv, locOffset + 8);
      if (
        zip64EocdOffset >= 0 &&
        zip64EocdOffset + 56 <= bytes.length &&
        dv.getUint32(zip64EocdOffset, true) === 0x06064b50
      ) {
        totalEntries = readUint64(dv, zip64EocdOffset + 32);
        cdSize = readUint64(dv, zip64EocdOffset + 40);
        cdOffset = readUint64(dv, zip64EocdOffset + 48);
      }
    }
  }

  const entries = [];
  let ptr = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let parsed = 0;

  while (ptr < cdEnd && ptr + 46 <= bytes.length) {
    const sig = dv.getUint32(ptr, true);
    if (sig !== 0x02014b50) break;

    const flags = dv.getUint16(ptr + 8, true);
    const method = dv.getUint16(ptr + 10, true);
    let compSize = dv.getUint32(ptr + 20, true);
    let uncompSize = dv.getUint32(ptr + 24, true);
    const nameLen = dv.getUint16(ptr + 28, true);
    const extraLen = dv.getUint16(ptr + 30, true);
    const commentLen = dv.getUint16(ptr + 32, true);
    let localHeaderOffset = dv.getUint32(ptr + 42, true);

    const nameBytes = bytes.subarray(ptr + 46, ptr + 46 + nameLen);
    const path = (flags & 0x0800) !== 0
      ? textDecoder.decode(nameBytes)
      : textDecoder.decode(nameBytes);

    // Parse ZIP64 extra field if needed
    if (
      extraLen > 0 &&
      (compSize === 0xffffffff ||
        uncompSize === 0xffffffff ||
        localHeaderOffset === 0xffffffff)
    ) {
      let exPos = ptr + 46 + nameLen;
      const exEnd = exPos + extraLen;
      while (exPos + 4 <= exEnd) {
        const headerId = dv.getUint16(exPos, true);
        const dataSize = dv.getUint16(exPos + 2, true);
        exPos += 4;
        if (headerId === 0x0001) {
          let fieldPos = exPos;
          if (uncompSize === 0xffffffff && fieldPos + 8 <= exPos + dataSize) {
            uncompSize = readUint64(dv, fieldPos);
            fieldPos += 8;
          }
          if (compSize === 0xffffffff && fieldPos + 8 <= exPos + dataSize) {
            compSize = readUint64(dv, fieldPos);
            fieldPos += 8;
          }
          if (localHeaderOffset === 0xffffffff && fieldPos + 8 <= exPos + dataSize) {
            localHeaderOffset = readUint64(dv, fieldPos);
            fieldPos += 8;
          }
          break;
        }
        exPos += dataSize;
      }
    }

    ptr += 46 + nameLen + extraLen + commentLen;
    parsed++;

    if (!path || path.endsWith('/')) continue;

    if (localHeaderOffset + 30 > bytes.length || dv.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(`Local header hỏng cho file ${path}`);
    }
    const localNameLen = dv.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = dv.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compSlice = bytes.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) {
      data = compSlice.slice();
    } else if (method === 8) {
      data = await inflateRaw(compSlice);
    } else {
      throw new Error(`Phương thức nén ZIP (${method}) không được hỗ trợ cho ${path}`);
    }

    entries.push({
      path,
      data,
      size: data.length,
      method,
    });

    if (onProgress && (parsed % 50 === 0 || parsed === totalEntries)) {
      onProgress(parsed, totalEntries);
    }
  }

  return entries;
}

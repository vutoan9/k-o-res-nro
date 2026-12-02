#!/usr/bin/env node
/**
 * NRO Resource Puller CLI (Node.js >= 20, zero external dependencies).
 * Used by GitHub Actions workflow_dispatch and local terminal.
 */

import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_VERSIONS,
  NroPuller,
  PullCancelledError,
  normalizeOptions,
} from '../shared/nro-protocol.js';
import { buildZip } from '../shared/zip.js';

function createTcpTransport(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    socket.setNoDelay(true);

    let settled = false;
    const dataHandlers = [];
    const closeHandlers = [];
    const errorHandlers = [];

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        const err = new Error(`Kết nối ${host}:${port} quá thời gian (${timeoutMs}ms)`);
        err.code = 'ETIMEDOUT';
        reject(err);
      }
    }, timeoutMs);

    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.setTimeout(60000);
      resolve({
        write(uint8) {
          socket.write(uint8);
        },
        close() {
          socket.destroy();
        },
        onData(cb) {
          dataHandlers.push(cb);
        },
        onClose(cb) {
          closeHandlers.push(cb);
        },
        onError(cb) {
          errorHandlers.push(cb);
        },
      });
    });

    socket.on('data', (buf) => {
      const copy = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      for (const cb of dataHandlers) cb(copy);
    });

    socket.on('timeout', () => {
      const err = new Error('Socket đọc quá thời gian chờ');
      err.code = 'ETIMEDOUT';
      for (const cb of errorHandlers) cb(err);
      socket.destroy();
    });

    socket.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const wrapped = new Error(`Kết nối ${host}:${port} lỗi: ${err.message}`);
        wrapped.code = err.code;
        reject(wrapped);
        return;
      }
      for (const cb of errorHandlers) cb(err);
    });

    socket.on('close', () => {
      for (const cb of closeHandlers) cb();
    });

    socket.connect(port, host);
  });
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq >= 0) {
      args[token.slice(2, eq)] = token.slice(eq + 1);
    } else {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = 'true';
      }
    }
  }
  return args;
}

function parseRanges(str, base) {
  if (!str) return;
  const parts = str.split(/[,;\s]+/).filter(Boolean);
  for (const part of parts) {
    const m = part.match(/^([a-zA-Z]+)\s*[:=]\s*(\d+)\s*[-:]\s*(\d+)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const from = Number.parseInt(m[2], 10);
    const to = Number.parseInt(m[3], 10);
    if (key === 'icon') {
      base.iconFrom = from;
      base.iconTo = to;
    } else if (key === 'bgitem' || key === 'bg') {
      base.bgItemFrom = from;
      base.bgItemTo = to;
    } else if (key === 'effect' || key === 'eff') {
      base.effectFrom = from;
      base.effectTo = to;
    } else if (key === 'mob' || key === 'monster') {
      base.mobFrom = from;
      base.mobTo = to;
    }
  }
}

function parseAdvanced(str, base) {
  if (!str) return;
  const parts = str.split(',').map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (key === 'version') base.version = val;
    else if (key === 'sessions') base.sessions = Number.parseInt(val, 10) || 1;
    else if (key === 'window') base.window = Number.parseInt(val, 10) || 48;
    else if (key === 'timeout') base.timeout = Number.parseInt(val, 10) || 6000;
    else if (key === 'connecttimeout') base.connectTimeout = Number.parseInt(val, 10) || 15000;
    else if (key === 'idletimeout') base.idleTimeout = Number.parseInt(val, 10) || 30000;
    else if (key === 'reconnect') base.reconnect = val !== '0' && val !== 'false';
    else if (key === 'maxreconnect') base.maxReconnect = Number.parseInt(val, 10) || 15;
    else if (key === 'reconnectwait') base.reconnectWait = Number.parseInt(val, 10) || 8;
  }
}

function parseZooms(str) {
  if (!str) return [true, true, true, true];
  const flags = [false, false, false, false];
  const matches = str.match(/[1-4]/g) || [];
  for (const m of matches) {
    flags[Number(m) - 1] = true;
  }
  return flags.some(Boolean) ? flags : [true, true, true, true];
}

function parseTypes(str, base) {
  if (!str) return;
  const tokens = str.toLowerCase().split(/[,;\s]+/).filter(Boolean);
  if (tokens.includes('all')) {
    base.imgSources = base.imgByName = base.icon = base.bgItem = base.effect = base.mob = true;
    return;
  }
  const set = new Set(tokens);
  base.imgSources = set.has('imgsources');
  base.imgByName = set.has('imgbyname');
  base.icon = set.has('icon');
  base.bgItem = set.has('bgitem');
  base.effect = set.has('effect');
  base.mob = set.has('mob') || set.has('monster');
}

function parseImgNames(str, base) {
  if (!str) return;
  const trimmed = str.trim();
  if (trimmed.toLowerCase() === 'none') {
    base.namesAll = false;
    base.names = [];
    return;
  }
  const items = trimmed.split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean);
  let hasAuto = false;
  const custom = [];
  for (const item of items) {
    if (item.toLowerCase() === 'auto') hasAuto = true;
    else custom.push(item);
  }
  base.namesAll = hasAuto;
  base.names = custom;
}

function printHelp() {
  console.log(`
NRO Resource Tool CLI

Cách dùng:
  node cli/nro-res.mjs --host <ip> [--port 14445] [options]

Tuỳ chọn:
  --host <ip/domain>     IP hoặc domain server NRO (bắt buộc)
  --port <port>          Port server (mặc định: 14445)
  --mode <session|account> Chế độ kết nối (mặc định: session)
  --user <username>      Tài khoản (khi mode=account)
  --pass <password>      Mật khẩu (ưu tiên dùng biến môi trường NRO_PASS)
  --zooms <1,2,3,4>      Các zoom cần kéo (mặc định: 1,2,3,4)
  --types <list>         ImgSources,ImgByName,Icon,BgItem,Effect,Mob (mặc định: all)
  --ranges <spec>        VD: icon:0-18000,bgItem:0-400,effect:0-1100,mob:0-120
  --img-names <spec>     "auto", "none", hoặc "auto,ten1,ten2"
  --advanced <spec>      VD: "version=Pc platform xxx|2.4.7,sessions=2,reconnect=1,window=48,timeout=6000"
  --out <dir>            Thư mục lưu file (mặc định: ./res)
  --zip <file.zip>       Đóng gói thêm file ZIP sau khi kéo xong
  --help                 Hiện hướng dẫn này
`);
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return 0;
  }

  let eventInputs = {};
  if (env.GITHUB_EVENT_PATH) {
    try {
      const eventJson = JSON.parse(await fs.readFile(env.GITHUB_EVENT_PATH, 'utf8'));
      eventInputs = eventJson?.inputs || {};
      if (eventInputs.password) {
        console.log(`::add-mask::${eventInputs.password}`);
      }
    } catch {
      // ignore if unreadable
    }
  }

  const raw = {
    host: args.host ?? env.NRO_HOST ?? '',
    port: args.port ?? env.NRO_PORT ?? 14445,
    byAccount: (args.mode ?? env.NRO_MODE ?? 'session').toLowerCase() === 'account',
    user: args.user ?? (eventInputs.username || env.NRO_USER) ?? '',
    pass: args.pass ?? (eventInputs.password || env.NRO_PASS) ?? '',
    version: args.version ?? env.NRO_VERSION ?? DEFAULT_VERSIONS[0],
  };

  raw.zooms = parseZooms(args.zooms ?? env.NRO_ZOOMS ?? '1,2,3,4');
  parseTypes(args.types ?? env.NRO_TYPES ?? 'all', raw);
  parseRanges(args.ranges ?? env.NRO_RANGES ?? '', raw);
  parseImgNames(args['img-names'] ?? env.NRO_IMG_NAMES ?? 'auto', raw);
  parseAdvanced(args.advanced ?? env.NRO_ADVANCED ?? '', raw);

  if (args.sessions) raw.sessions = Number.parseInt(args.sessions, 10);
  if (args.window) raw.window = Number.parseInt(args.window, 10);
  if (args.timeout) raw.timeout = Number.parseInt(args.timeout, 10);
  if (args.reconnect !== undefined) raw.reconnect = args.reconnect !== 'false' && args.reconnect !== '0';

  const options = normalizeOptions(raw);
  if (!options.host) {
    console.error('Lỗi: Thiếu --host hoặc NRO_HOST.');
    return 1;
  }
  if (options.byAccount && (!options.user || !options.pass)) {
    console.error('Lỗi: Chế độ account yêu cầu tài khoản và mật khẩu.');
    return 1;
  }
  if (
    options.iconTo < options.iconFrom ||
    options.bgItemTo < options.bgItemFrom ||
    options.effectTo < options.effectFrom ||
    options.mobTo < options.mobFrom
  ) {
    console.error('Lỗi: Dải ID không hợp lệ (To < From).');
    return 1;
  }

  const outDir = path.resolve(args.out ?? env.NRO_OUT ?? 'res');
  await fs.mkdir(outDir, { recursive: true });

  const createdDirs = new Set();
  const savedFiles = new Map(); // relPath -> Uint8Array (only kept in memory if --zip requested)
  const wantZip = Boolean(args.zip ?? env.NRO_ZIP);
  const categoryCounts = new Map();

  async function saveResource({ path: relPath, data, category }) {
    const absPath = path.join(outDir, relPath);
    const dir = path.dirname(absPath);
    if (!createdDirs.has(dir)) {
      await fs.mkdir(dir, { recursive: true });
      createdDirs.add(dir);
    }
    await fs.writeFile(absPath, data);
    if (wantZip) {
      savedFiles.set(relPath, data);
    }
    categoryCounts.set(category, (categoryCounts.get(category) || 0) + 1);
  }

  let cancelled = false;
  const onSignal = () => {
    if (!cancelled) {
      cancelled = true;
      console.error('\nĐang dừng các phiên kéo...');
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const zoomStates = new Map(); // zoom -> Array<workerInfo>
  const tasks = [];
  const startedAt = Date.now();

  console.log(
    `[NroResTool] Server: ${options.host}:${options.port} | Mode: ${
      options.byAccount ? `Account (${options.user})` : 'Session'
    } | Version: ${options.version} | Sessions/zoom: ${options.sessions}`
  );

  for (let z = 1; z <= 4; z++) {
    if (!options.zooms[z - 1]) continue;
    const workerInfos = new Array(options.sessions);
    zoomStates.set(z, workerInfos);

    for (let part = 0; part < options.sessions; part++) {
      const zoomNum = z;
      const partIdx = part;
      const puller = new NroPuller({
        options: { ...options },
        zoom: zoomNum,
        part: partIdx,
        parts: options.sessions,
        createTransport: createTcpTransport,
        onSave: saveResource,
        onLog(msg) {
          console.log(`[x${zoomNum}#${partIdx + 1}] ${msg}`);
        },
        onProgress(info) {
          workerInfos[partIdx] = info;
        },
        isCancelled: () => cancelled,
      });
      tasks.push(puller.run());
    }
  }

  const results = await Promise.allSettled(tasks);
  process.removeListener('SIGINT', onSignal);
  process.removeListener('SIGTERM', onSignal);

  let totalSaved = 0;
  let totalMissing = 0;
  let totalFailed = 0;
  const perZoomSummary = [];

  for (const [z, infos] of zoomStates.entries()) {
    let saved = 0;
    let missing = 0;
    let failed = 0;
    let lastStatus = 'Chờ';
    for (const info of infos) {
      if (!info) continue;
      saved += info.saved;
      missing += info.missing;
      failed += info.failed;
      lastStatus = info.text;
    }
    totalSaved += saved;
    totalMissing += missing;
    totalFailed += failed;
    perZoomSummary.push({ zoom: `x${z}`, status: lastStatus, saved, missing, failed });
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `\n[NroResTool] Kết thúc sau ${elapsedSec}s: Lưu ${totalSaved} file, Thiếu ${totalMissing}, Lỗi ${totalFailed}`
  );

  if (wantZip) {
    const zipPath = path.resolve(args.zip ?? env.NRO_ZIP);
    const entries = Array.from(savedFiles.entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([p, data]) => ({ path: p, data }));
    const zipBytes = await buildZip(entries, { compress: true });
    await fs.mkdir(path.dirname(zipPath), { recursive: true });
    await fs.writeFile(zipPath, zipBytes);
    console.log(`[NroResTool] Đã đóng gói ZIP: ${zipPath} (${entries.length} file, ${(zipBytes.length / 1024).toFixed(1)} KB)`);
  }

  const summaryPath = args.summary ?? env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const lines = [
      '## Kết quả Kéo Res NRO',
      '',
      `- **Server:** \`${options.host}:${options.port}\``,
      `- **Chế độ:** \`${options.byAccount ? 'Account' : 'Session'}\``,
      `- **Version:** \`${options.version}\``,
      `- **Thời gian chạy:** \`${elapsedSec}s\``,
      `- **Tổng cộng:** **${totalSaved}** file đã lưu, **${totalMissing}** thiếu, **${totalFailed}** lỗi`,
      '',
      '| Zoom | Trạng thái | Đã lưu | Thiếu | Lỗi |',
      '| --- | --- | ---: | ---: | ---: |',
      ...perZoomSummary.map(
        (r) => `| ${r.zoom} | ${r.status} | ${r.saved} | ${r.missing} | ${r.failed} |`
      ),
      '',
      '### Chi tiết theo loại tài nguyên',
      '',
      '| Loại | Số file |',
      '| --- | ---: |',
      ...Array.from(categoryCounts.entries()).map(([cat, cnt]) => `| ${cat} | ${cnt} |`),
      '',
    ];
    await fs.appendFile(summaryPath, lines.join('\n') + '\n', 'utf8');
  }

  const hadNonCancelFailure = results.some(
    (r) => r.status === 'rejected' && !(r.reason instanceof PullCancelledError)
  );
  if (hadNonCancelFailure && totalSaved === 0) {
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().then((code) => process.exit(code));
}

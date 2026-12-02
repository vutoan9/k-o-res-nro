import {
  ConnectionLostError,
  DEFAULT_VERSIONS,
  NroPuller,
  PullAbortedError,
  PullCancelledError,
  formatHex,
  normalizeOptions,
} from './shared/nro-protocol.js';
import { buildZip, readZip } from './shared/zip.js';

const STORAGE_KEY_SETTINGS = 'nro_res_tool_settings_v1';
const STORAGE_KEY_TOKEN = 'nro_res_tool_gh_token_v1';
const STORAGE_KEY_THEME = 'nro_res_tool_theme_v1';
const PAGE_SIZE = 96;

// --- DOM Helpers ---
const $ = (id) => document.getElementById(id);

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

function nowTime() {
  return new Date().toLocaleTimeString('vi-VN', { hour12: false });
}

function triggerDownloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// --- State ---
const state = {
  runner: 'actions', // 'actions' | 'bridge'
  running: false,
  cancelled: false,
  activeRunId: null,
  activeRunTimer: null,
  activeSockets: new Set(),

  pulledFiles: new Map(), // path -> { path, data, size }
  liveThumbUrls: [], // FIFO ring of { url, el }

  vaultEntries: [], // Array<{ path, name, zoom, category, idNum, data, size, isPng }>
  filteredEntries: [],
  vaultPage: 1,
  pageThumbUrls: [],
  inspectorUrl: null,
  selectedEntry: null,
};

// --- Initialization ---
function detectDefaultRepo() {
  const host = location.hostname.toLowerCase();
  const parts = location.pathname.split('/').filter(Boolean);
  if (host.endsWith('.github.io')) {
    const owner = host.slice(0, -'.github.io'.length);
    const repo = parts[0] || 'nro-res-tool';
    return `${owner}/${repo}`;
  }
  return 'qwertrang9-max/nro-res-tool';
}

function detectDefaultBridgeUrl() {
  if (
    (location.hostname === '127.0.0.1' || location.hostname === 'localhost') &&
    location.protocol.startsWith('http')
  ) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}`;
  }
  return 'ws://127.0.0.1:14446';
}

function initTheme() {
  const saved = localStorage.getItem(STORAGE_KEY_THEME) || 'dark';
  document.documentElement.setAttribute('data-theme', saved);
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') || 'dark';
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem(STORAGE_KEY_THEME, next);
}

function switchTab(tabName) {
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('is-active', panel.id === `tab-${tabName}`);
  });
}

function setRunnerMode(runner) {
  state.runner = runner;
  $('btnRunnerActions').classList.toggle('is-active', runner === 'actions');
  $('btnRunnerBridge').classList.toggle('is-active', runner === 'bridge');
  $('runnerActionsBox').classList.toggle('is-hidden', runner !== 'actions');
  $('runnerBridgeBox').classList.toggle('is-hidden', runner !== 'bridge');
  saveSettings();
}

function updateAccountFieldState() {
  const isAccount = $('cboMode').value === 'account';
  $('txtUser').disabled = !isAccount || state.running;
  $('txtPass').disabled = !isAccount || state.running;
}

function updateActionsLink() {
  const repo = ($('ghRepo').value || '').trim() || detectDefaultRepo();
  $('lnkGhActionsPage').href = `https://github.com/${repo}/actions/workflows/pull-res.yml`;
}

function appendLog(msg) {
  const el = $('logConsole');
  const line = `[${nowTime()}] ${msg}\n`;
  el.textContent += line;
  if ($('chkAutoScroll').checked) {
    el.scrollTop = el.scrollHeight;
  }
}

function setOverallStatus(text) {
  $('lblStatus').textContent = text;
}

function setRunningUI(running) {
  state.running = running;
  $('btnStart').disabled = running;
  $('btnStop').disabled = !running;
  const fieldsToLock = [
    'ghRepo',
    'ghBranch',
    'ghToken',
    'bridgeUrl',
    'txtHost',
    'numPort',
    'cboMode',
    'cboVersionPreset',
    'txtVersion',
    'chkZoom1',
    'chkZoom2',
    'chkZoom3',
    'chkZoom4',
    'chkImgSources',
    'chkImgByName',
    'chkIcon',
    'chkBgItem',
    'chkEffect',
    'chkMob',
    'numIconFrom',
    'numIconTo',
    'numBgItemFrom',
    'numBgItemTo',
    'numEffectFrom',
    'numEffectTo',
    'numMobFrom',
    'numMobTo',
    'numSessions',
    'numWindow',
    'numTimeout',
    'chkAutoReconnect',
    'chkImgAuto',
    'txtNames',
    'btnRunnerActions',
    'btnRunnerBridge',
  ];
  for (const id of fieldsToLock) {
    const el = $(id);
    if (el) el.disabled = running;
  }
  updateAccountFieldState();
}

// --- Settings Persistence ---
function saveSettings() {
  const data = {
    runner: state.runner,
    ghRepo: $('ghRepo').value.trim(),
    ghBranch: $('ghBranch').value.trim(),
    bridgeUrl: $('bridgeUrl').value.trim(),
    host: $('txtHost').value.trim(),
    port: $('numPort').value,
    mode: $('cboMode').value,
    user: $('txtUser').value.trim(),
    version: $('txtVersion').value.trim(),
    zooms: [
      $('chkZoom1').checked,
      $('chkZoom2').checked,
      $('chkZoom3').checked,
      $('chkZoom4').checked,
    ],
    imgSources: $('chkImgSources').checked,
    imgByName: $('chkImgByName').checked,
    icon: $('chkIcon').checked,
    bgItem: $('chkBgItem').checked,
    effect: $('chkEffect').checked,
    mob: $('chkMob').checked,
    iconFrom: $('numIconFrom').value,
    iconTo: $('numIconTo').value,
    bgItemFrom: $('numBgItemFrom').value,
    bgItemTo: $('numBgItemTo').value,
    effectFrom: $('numEffectFrom').value,
    effectTo: $('numEffectTo').value,
    mobFrom: $('numMobFrom').value,
    mobTo: $('numMobTo').value,
    sessions: $('numSessions').value,
    window: $('numWindow').value,
    timeout: $('numTimeout').value,
    reconnect: $('chkAutoReconnect').checked,
    namesAll: $('chkImgAuto').checked,
    namesText: $('txtNames').value,
  };
  localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(data));

  if ($('chkSaveToken').checked) {
    const tok = $('ghToken').value.trim();
    if (tok) localStorage.setItem(STORAGE_KEY_TOKEN, tok);
  } else {
    localStorage.removeItem(STORAGE_KEY_TOKEN);
  }
}

function loadSettings() {
  $('ghRepo').value = detectDefaultRepo();
  $('bridgeUrl').value = detectDefaultBridgeUrl();
  const savedTok = localStorage.getItem(STORAGE_KEY_TOKEN);
  if (savedTok) {
    $('ghToken').value = savedTok;
    $('chkSaveToken').checked = true;
  }

  try {
    const raw = localStorage.getItem(STORAGE_KEY_SETTINGS);
    if (!raw) return;
    const s = JSON.parse(raw);
    if (s.ghRepo) $('ghRepo').value = s.ghRepo;
    if (s.ghBranch) $('ghBranch').value = s.ghBranch;
    if (s.bridgeUrl) $('bridgeUrl').value = s.bridgeUrl;
    if (s.host !== undefined) $('txtHost').value = s.host;
    if (s.port) $('numPort').value = s.port;
    if (s.mode) $('cboMode').value = s.mode;
    if (s.user !== undefined) $('txtUser').value = s.user;
    if (s.version) {
      $('txtVersion').value = s.version;
      const preset = DEFAULT_VERSIONS.includes(s.version) ? s.version : 'custom';
      $('cboVersionPreset').value = preset;
    }
    if (Array.isArray(s.zooms) && s.zooms.length === 4) {
      $('chkZoom1').checked = s.zooms[0];
      $('chkZoom2').checked = s.zooms[1];
      $('chkZoom3').checked = s.zooms[2];
      $('chkZoom4').checked = s.zooms[3];
    }
    if (s.imgSources !== undefined) $('chkImgSources').checked = s.imgSources;
    if (s.imgByName !== undefined) $('chkImgByName').checked = s.imgByName;
    if (s.icon !== undefined) $('chkIcon').checked = s.icon;
    if (s.bgItem !== undefined) $('chkBgItem').checked = s.bgItem;
    if (s.effect !== undefined) $('chkEffect').checked = s.effect;
    if (s.mob !== undefined) $('chkMob').checked = s.mob;

    if (s.iconFrom !== undefined) $('numIconFrom').value = s.iconFrom;
    if (s.iconTo !== undefined) $('numIconTo').value = s.iconTo;
    if (s.bgItemFrom !== undefined) $('numBgItemFrom').value = s.bgItemFrom;
    if (s.bgItemTo !== undefined) $('numBgItemTo').value = s.bgItemTo;
    if (s.effectFrom !== undefined) $('numEffectFrom').value = s.effectFrom;
    if (s.effectTo !== undefined) $('numEffectTo').value = s.effectTo;
    if (s.mobFrom !== undefined) $('numMobFrom').value = s.mobFrom;
    if (s.mobTo !== undefined) $('numMobTo').value = s.mobTo;

    if (s.sessions) $('numSessions').value = s.sessions;
    if (s.window) $('numWindow').value = s.window;
    if (s.timeout) $('numTimeout').value = s.timeout;
    if (s.reconnect !== undefined) $('chkAutoReconnect').checked = s.reconnect;
    if (s.namesAll !== undefined) $('chkImgAuto').checked = s.namesAll;
    if (s.namesText !== undefined) $('txtNames').value = s.namesText;
    if (s.runner === 'bridge' || s.runner === 'actions') {
      setRunnerMode(s.runner);
    }
  } catch {
    // ignore corrupt saved state
  }
  updateAccountFieldState();
  updateActionsLink();
}

// --- Build & Validate Options ---
function buildOptions() {
  const host = $('txtHost').value.trim();
  if (!host) {
    alert('Nhập IP/Host của server.');
    $('txtHost').focus();
    return null;
  }
  const port = Number.parseInt($('numPort').value, 10);
  if (!port || port < 1 || port > 65535) {
    alert('Nhập Port hợp lệ (1..65535).');
    $('numPort').focus();
    return null;
  }
  const byAccount = $('cboMode').value === 'account';
  const user = $('txtUser').value.trim();
  const pass = $('txtPass').value;
  if (byAccount && (!user || !pass)) {
    alert('Chế độ Account cần tài khoản và mật khẩu.');
    return null;
  }
  const zooms = [
    $('chkZoom1').checked,
    $('chkZoom2').checked,
    $('chkZoom3').checked,
    $('chkZoom4').checked,
  ];
  if (!zooms.some(Boolean)) {
    alert('Chọn ít nhất 1 zoom (x1..x4).');
    return null;
  }

  const imgSources = $('chkImgSources').checked;
  const imgByName = $('chkImgByName').checked;
  const icon = $('chkIcon').checked;
  const bgItem = $('chkBgItem').checked;
  const effect = $('chkEffect').checked;
  const mob = $('chkMob').checked;
  if (!imgSources && !imgByName && !icon && !bgItem && !effect && !mob) {
    alert('Chọn ít nhất 1 loại tài nguyên.');
    return null;
  }

  const iconFrom = Number.parseInt($('numIconFrom').value, 10) || 0;
  const iconTo = Number.parseInt($('numIconTo').value, 10) || 0;
  const bgItemFrom = Number.parseInt($('numBgItemFrom').value, 10) || 0;
  const bgItemTo = Number.parseInt($('numBgItemTo').value, 10) || 0;
  const effectFrom = Number.parseInt($('numEffectFrom').value, 10) || 0;
  const effectTo = Number.parseInt($('numEffectTo').value, 10) || 0;
  const mobFrom = Number.parseInt($('numMobFrom').value, 10) || 0;
  const mobTo = Number.parseInt($('numMobTo').value, 10) || 0;

  if (iconTo < iconFrom || bgItemTo < bgItemFrom || effectTo < effectFrom || mobTo < mobFrom) {
    alert('Dải ID không hợp lệ (số đến nhỏ hơn số từ).');
    return null;
  }

  const names = $('txtNames')
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  return normalizeOptions({
    host,
    port,
    byAccount,
    user,
    pass,
    version: $('txtVersion').value.trim() || DEFAULT_VERSIONS[0],
    zooms,
    imgSources,
    imgByName,
    icon,
    bgItem,
    effect,
    mob,
    namesAll: $('chkImgAuto').checked,
    names,
    iconFrom,
    iconTo,
    bgItemFrom,
    bgItemTo,
    effectFrom,
    effectTo,
    mobFrom,
    mobTo,
    sessions: Number.parseInt($('numSessions').value, 10) || 1,
    window: Number.parseInt($('numWindow').value, 10) || 48,
    timeout: Number.parseInt($('numTimeout').value, 10) || 6000,
    reconnect: $('chkAutoReconnect').checked,
  });
}

// --- Zoom Table UI ---
function resetZoomTable(zooms) {
  for (let z = 1; z <= 4; z++) {
    setZoomRow(z, zooms[z - 1] ? 'Chờ...' : 'Không chọn', 0, 0, 0);
  }
  updateZoomTotals();
}

function setZoomRow(zoom, statusText, saved, missing, failed) {
  const row = document.querySelector(`#zoomTableBody tr[data-zoom="${zoom}"]`);
  if (!row) return;
  row.querySelector('.col-status').textContent = statusText;
  row.querySelector('.col-saved').textContent = String(saved);
  row.querySelector('.col-missing').textContent = String(missing);
  row.querySelector('.col-failed').textContent = String(failed);
}

function updateZoomTotals() {
  let saved = 0;
  let missing = 0;
  let failed = 0;
  document.querySelectorAll('#zoomTableBody tr').forEach((tr) => {
    saved += Number.parseInt(tr.querySelector('.col-saved').textContent, 10) || 0;
    missing += Number.parseInt(tr.querySelector('.col-missing').textContent, 10) || 0;
    failed += Number.parseInt(tr.querySelector('.col-failed').textContent, 10) || 0;
  });
  $('totalSaved').textContent = String(saved);
  $('totalMissing').textContent = String(missing);
  $('totalFailed').textContent = String(failed);
  return { saved, missing, failed };
}

// --- WebSocket Bridge Transport ---
function createWsTransport(bridgeUrl) {
  return (host, port, timeoutMs) =>
    new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(bridgeUrl);
      } catch (err) {
        reject(new Error(`URL Bridge không hợp lệ: ${err.message}`));
        return;
      }
      ws.binaryType = 'arraybuffer';
      state.activeSockets.add(ws);

      let settled = false;
      let wsOpened = false;
      const dataHandlers = [];
      const closeHandlers = [];
      const errorHandlers = [];

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new ConnectionLostError(`Bridge kết nối quá thời gian (${timeoutMs}ms)`));
        }
      }, timeoutMs + 2000);

      ws.onopen = () => {
        wsOpened = true;
        ws.send(JSON.stringify({ type: 'connect', host, port, timeout: timeoutMs }));
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          let msg;
          try {
            msg = JSON.parse(ev.data);
          } catch {
            return;
          }
          if (msg.type === 'connected') {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve({
                write(uint8) {
                  if (ws.readyState === WebSocket.OPEN) {
                    ws.send(uint8);
                  }
                },
                close() {
                  state.activeSockets.delete(ws);
                  try {
                    if (ws.readyState === WebSocket.OPEN) {
                      ws.send(JSON.stringify({ type: 'close' }));
                    }
                    ws.close();
                  } catch {
                    // ignore
                  }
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
            }
          } else if (msg.type === 'error') {
            const err = new ConnectionLostError(msg.message || 'Lỗi Bridge TCP');
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              try {
                ws.close();
              } catch {
                // ignore
              }
              reject(err);
            } else {
              for (const cb of errorHandlers) cb(err);
            }
          } else if (msg.type === 'closed') {
            for (const cb of closeHandlers) cb();
          }
          return;
        }

        if (ev.data instanceof ArrayBuffer) {
          const bytes = new Uint8Array(ev.data);
          for (const cb of dataHandlers) cb(bytes);
        }
      };

      ws.onerror = () => {
        const msg = `Không kết nối được tới Bridge (${bridgeUrl}). Hãy chạy: node bridge/nro-bridge.mjs`;
        const err = wsOpened ? new ConnectionLostError(msg) : new PullAbortedError(msg);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        } else {
          for (const cb of errorHandlers) cb(err);
        }
      };

      ws.onclose = () => {
        state.activeSockets.delete(ws);
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          const msg = wsOpened
            ? `Bridge đóng kết nối (${bridgeUrl})`
            : `Không kết nối được tới Bridge (${bridgeUrl}). Hãy chạy: node bridge/nro-bridge.mjs`;
          reject(wsOpened ? new ConnectionLostError(msg) : new PullAbortedError(msg));
        } else {
          for (const cb of closeHandlers) cb();
        }
      };
    });
}

async function testBridgeConnection() {
  const url = $('bridgeUrl').value.trim();
  const chip = $('bridgeChip');
  const txt = $('bridgeChipText');
  txt.textContent = 'Bridge: Đang thử...';
  chip.classList.remove('is-online');

  await new Promise((resolve) => {
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      txt.textContent = 'Bridge: URL lỗi';
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      txt.textContent = 'Bridge: Tắt';
      resolve();
    }, 2500);

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'ping' }));
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string' && ev.data.includes('pong')) {
        clearTimeout(timer);
        chip.classList.add('is-online');
        txt.textContent = 'Bridge: Sẵn sàng';
        ws.close();
        resolve();
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      txt.textContent = 'Bridge: Không phản hồi';
      resolve();
    };
  });
}

// --- Live Pulled Thumbnails ---
function clearPulledSession() {
  state.pulledFiles.clear();
  for (const item of state.liveThumbUrls) {
    URL.revokeObjectURL(item.url);
  }
  state.liveThumbUrls = [];
  $('liveThumbs').innerHTML = '';
  $('livePreviewStrip').classList.add('is-hidden');
  $('liveExportBar').classList.add('is-hidden');
}

function recordPulledFile({ path, data }) {
  state.pulledFiles.set(path, { path, data, size: data.length });
  $('liveExportBar').classList.remove('is-hidden');
  $('liveFilesCount').textContent = `${state.pulledFiles.size} file`;

  if (path.toLowerCase().endsWith('.png')) {
    $('livePreviewStrip').classList.remove('is-hidden');
    const blob = new Blob([data], { type: 'image/png' });
    const url = URL.createObjectURL(blob);
    const box = document.createElement('div');
    box.className = 'live-thumb-item';
    box.title = path;
    const img = document.createElement('img');
    img.src = url;
    img.alt = path;
    box.appendChild(img);

    const container = $('liveThumbs');
    container.prepend(box);
    state.liveThumbUrls.unshift({ url, el: box });
    while (state.liveThumbUrls.length > 16) {
      const removed = state.liveThumbUrls.pop();
      URL.revokeObjectURL(removed.url);
      removed.el.remove();
    }
  }
}

async function runViaBridge(options) {
  const bridgeUrl = $('bridgeUrl').value.trim();
  if (!bridgeUrl) {
    alert('Nhập địa chỉ WebSocket Bridge.');
    return;
  }

  clearPulledSession();
  $('actionsMonitor').classList.add('is-hidden');
  resetZoomTable(options.zooms);
  state.cancelled = false;
  setRunningUI(true);
  setOverallStatus('Đang kéo qua Bridge...');
  appendLog(`Bắt đầu kéo qua Bridge (${bridgeUrl}) -> ${options.host}:${options.port}`);

  const createTransport = createWsTransport(bridgeUrl);
  const workersByZoom = new Map();
  const tasks = [];

  for (let z = 1; z <= 4; z++) {
    if (!options.zooms[z - 1]) continue;
    const workerInfos = new Array(options.sessions);
    workersByZoom.set(z, workerInfos);

    for (let part = 0; part < options.sessions; part++) {
      const zoomNum = z;
      const partIdx = part;
      const puller = new NroPuller({
        options: { ...options },
        zoom: zoomNum,
        part: partIdx,
        parts: options.sessions,
        createTransport,
        onSave: async (file) => {
          recordPulledFile(file);
        },
        onLog(text) {
          appendLog(`[x${zoomNum}#${partIdx + 1}] ${text}`);
        },
        onProgress(info) {
          workerInfos[partIdx] = info;
          let saved = 0;
          let missing = 0;
          let failed = 0;
          for (const item of workerInfos) {
            if (!item) continue;
            saved += item.saved;
            missing += item.missing;
            failed += item.failed;
          }
          setZoomRow(zoomNum, info.text, saved, missing, failed);
          updateZoomTotals();
        },
        isCancelled: () => state.cancelled,
      });

      tasks.push(
        puller.run().catch((err) => {
          if (err instanceof PullCancelledError) {
            appendLog(`[x${zoomNum}#${partIdx + 1}] đã dừng`);
          } else {
            appendLog(`[x${zoomNum}#${partIdx + 1}] lỗi: ${err.message}`);
          }
        })
      );
    }
  }

  await Promise.allSettled(tasks);
  setRunningUI(false);
  const totals = updateZoomTotals();
  setOverallStatus(
    state.cancelled
      ? `Đã dừng: lưu ${totals.saved} file, thiếu ${totals.missing}, lỗi ${totals.failed}`
      : `Xong: lưu ${totals.saved} file, thiếu ${totals.missing}, lỗi ${totals.failed}`
  );
  testBridgeConnection();
}

// --- GitHub Actions Runner ---
async function ghApi(path, token, opts = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...opts,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.headers || {}),
    },
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { message: text };
  }
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status}: ${json?.message || text}`);
  }
  return json;
}

function buildWorkflowInputs(options) {
  const zooms = [];
  for (let i = 0; i < 4; i++) {
    if (options.zooms[i]) zooms.push(String(i + 1));
  }
  const types = [];
  if (options.imgSources) types.push('ImgSources');
  if (options.imgByName) types.push('ImgByName');
  if (options.icon) types.push('Icon');
  if (options.bgItem) types.push('BgItem');
  if (options.effect) types.push('Effect');
  if (options.mob) types.push('Mob');

  const ranges = [
    `icon:${options.iconFrom}-${options.iconTo}`,
    `bgItem:${options.bgItemFrom}-${options.bgItemTo}`,
    `effect:${options.effectFrom}-${options.effectTo}`,
    `mob:${options.mobFrom}-${options.mobTo}`,
  ].join(',');

  const nameTokens = [];
  if (options.namesAll) nameTokens.push('auto');
  for (const n of options.names) nameTokens.push(n);
  const imgNames = nameTokens.length > 0 ? nameTokens.join(',') : 'none';

  const advanced = [
    `version=${options.version}`,
    `sessions=${options.sessions}`,
    `reconnect=${options.reconnect ? 1 : 0}`,
    `window=${options.window}`,
    `timeout=${options.timeout}`,
  ].join(',');

  return {
    host: options.host,
    port: String(options.port),
    mode: options.byAccount ? 'account' : 'session',
    username: options.byAccount ? options.user : '',
    password: options.byAccount ? options.pass : '',
    zooms: zooms.join(','),
    types: types.join(','),
    ranges,
    img_names: imgNames,
    advanced,
  };
}

function renderRunMonitor(run, jobsResp, artifactsResp, repo, token) {
  const box = $('actionsMonitor');
  box.classList.remove('is-hidden');
  $('actionsRunTitle').textContent = `Run #${run.run_number || run.id}`;
  $('lnkRunUrl').href = run.html_url;

  const badge = $('actionsRunBadge');
  badge.className = 'run-badge';
  if (run.status !== 'completed') {
    badge.textContent = run.status === 'queued' ? 'Đang xếp hàng' : 'Đang chạy...';
  } else if (run.conclusion === 'success') {
    badge.classList.add('is-success');
    badge.textContent = 'Hoàn tất';
  } else {
    badge.classList.add('is-fail');
    badge.textContent = `Kết thúc: ${run.conclusion || 'failed'}`;
  }

  const stepsList = $('actionsStepsList');
  stepsList.innerHTML = '';
  const jobs = jobsResp?.jobs || [];
  if (jobs.length > 0) {
    for (const step of jobs[0].steps || []) {
      const row = document.createElement('div');
      row.className = 'step-item';
      const left = document.createElement('span');
      left.textContent = `${step.number}. ${step.name}`;
      const right = document.createElement('span');
      right.textContent =
        step.status === 'completed'
          ? step.conclusion === 'success'
            ? '✓ OK'
            : step.conclusion
          : step.status;
      row.append(left, right);
      stepsList.appendChild(row);
    }
  }

  const artBox = $('actionsArtifactsBox');
  const artifacts = artifactsResp?.artifacts || [];
  if (artifacts.length > 0) {
    artBox.classList.remove('is-hidden');
    artBox.innerHTML = '';
    for (const art of artifacts) {
      const row = document.createElement('div');
      row.className = 'inline-actions';
      const title = document.createElement('span');
      title.innerHTML = `Artifact: <code>${art.name}.zip</code> (${formatBytes(art.size_in_bytes)})`;

      const ghLink = document.createElement('a');
      ghLink.href = `${run.html_url}#artifacts`;
      ghLink.target = '_blank';
      ghLink.rel = 'noopener noreferrer';
      ghLink.className = 'btn-primary btn-xs';
      ghLink.textContent = 'Tải ZIP trên GitHub ↗';

      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'btn-secondary btn-xs';
      loadBtn.textContent = 'Nạp thẳng vào Kho Res';
      loadBtn.onclick = async () => {
        loadBtn.disabled = true;
        loadBtn.textContent = 'Đang tải...';
        try {
          const resp = await fetch(art.archive_download_url, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const buf = await resp.arrayBuffer();
          await loadZipIntoVault(buf, `${art.name}.zip`);
          switchTab('vault');
        } catch (err) {
          appendLog(
            `Không fetch được artifact trực tiếp do CORS redirect của GitHub (${err.message}). Hãy bấm "Tải ZIP trên GitHub ↗" rồi kéo thả file ZIP vào tab Kho Res.`
          );
          alert(
            'Trình duyệt chặn tải chéo miền (CORS) từ máy chủ lưu trữ Artifact của GitHub.\nHãy bấm nút "Tải ZIP trên GitHub ↗", sau đó kéo thả file ZIP vào tab "Kho Res & Lọc ZIP".'
          );
        } finally {
          loadBtn.disabled = false;
          loadBtn.textContent = 'Nạp thẳng vào Kho Res';
        }
      };

      row.append(title, ghLink, loadBtn);
      artBox.appendChild(row);
    }
  } else {
    artBox.classList.add('is-hidden');
  }
}

async function runViaGitHubActions(options) {
  const repo = $('ghRepo').value.trim();
  const branch = $('ghBranch').value.trim() || 'main';
  const token = $('ghToken').value.trim();

  if (!repo || !repo.includes('/')) {
    alert('Nhập đúng định dạng owner/repo (VD: qwertrang9-max/nro-res-tool).');
    return;
  }
  if (!token) {
    alert(
      'Chưa nhập GitHub PAT. Bạn có thể tạo Fine-grained PAT (quyền Actions Read/Write) hoặc bấm "Mở tab Actions trên GitHub ↗" để chạy trực tiếp không cần Token.'
    );
    return;
  }

  state.cancelled = false;
  setRunningUI(true);
  setOverallStatus('Đang gửi lệnh tới GitHub Actions...');
  appendLog(`Gửi workflow_dispatch tới ${repo} (branch ${branch})...`);

  try {
    const dispatchAt = Date.now();
    const inputs = buildWorkflowInputs(options);
    await ghApi(`/repos/${repo}/actions/workflows/pull-res.yml/dispatches`, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: branch, inputs }),
    });

    appendLog('Đã kích hoạt GitHub Actions! Đang chờ tìm Run ID...');
    setOverallStatus('Đang chờ GitHub khởi tạo runner...');

    let matchedRun = null;
    for (let attempt = 0; attempt < 20 && !state.cancelled; attempt++) {
      await new Promise((r) => setTimeout(r, 2000));
      const runsData = await ghApi(
        `/repos/${repo}/actions/workflows/pull-res.yml/runs?event=workflow_dispatch&per_page=8`,
        token
      );
      const runs = runsData?.workflow_runs || [];
      matchedRun = runs.find((r) => new Date(r.created_at).getTime() >= dispatchAt - 15000);
      if (matchedRun) break;
    }

    if (!matchedRun) {
      throw new Error('Đã gửi dispatch nhưng chưa thấy Run mới. Hãy mở tab Actions trên GitHub để kiểm tra.');
    }

    state.activeRunId = matchedRun.id;
    appendLog(`Đang theo dõi Run #${matchedRun.run_number} (${matchedRun.html_url})`);
    setOverallStatus(`GitHub Actions #${matchedRun.run_number}: ${matchedRun.status}`);

    const pollOnce = async () => {
      const [run, jobs, artifacts] = await Promise.all([
        ghApi(`/repos/${repo}/actions/runs/${state.activeRunId}`, token),
        ghApi(`/repos/${repo}/actions/runs/${state.activeRunId}/jobs`, token),
        ghApi(`/repos/${repo}/actions/runs/${state.activeRunId}/artifacts`, token),
      ]);
      renderRunMonitor(run, jobs, artifacts, repo, token);
      setOverallStatus(
        run.status === 'completed'
          ? `GitHub Actions #${run.run_number}: ${run.conclusion}`
          : `GitHub Actions #${run.run_number}: ${run.status}...`
      );
      return run;
    };

    $('btnRefreshRun').onclick = () => {
      if (state.activeRunId) pollOnce().catch((e) => appendLog(`Lỗi làm mới: ${e.message}`));
    };

    while (!state.cancelled) {
      const run = await pollOnce();
      if (run.status === 'completed') {
        appendLog(`GitHub Actions #${run.run_number} kết thúc: ${run.conclusion}`);
        break;
      }
      await new Promise((r) => setTimeout(r, 3500));
    }
  } catch (err) {
    appendLog(`Lỗi GitHub Actions: ${err.message}`);
    setOverallStatus(`Lỗi: ${err.message}`);
  } finally {
    setRunningUI(false);
  }
}

async function stopCurrentRun() {
  state.cancelled = true;
  setOverallStatus('Đang dừng...');
  for (const ws of state.activeSockets) {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  state.activeSockets.clear();

  if (state.runner === 'actions' && state.activeRunId) {
    const repo = $('ghRepo').value.trim();
    const token = $('ghToken').value.trim();
    if (repo && token) {
      try {
        await ghApi(`/repos/${repo}/actions/runs/${state.activeRunId}/cancel`, token, {
          method: 'POST',
        });
        appendLog(`Đã gửi yêu cầu huỷ Run #${state.activeRunId} trên GitHub.`);
      } catch (err) {
        appendLog(`Không huỷ được Run: ${err.message}`);
      }
    }
  }
}

// --- Vault & ZIP Studio ---
function normalizeVaultPath(rawPath) {
  const p = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = p.split('/');
  if (
    parts.length >= 3 &&
    !/^x[1-4]$/.test(parts[0]) &&
    parts[0] !== 'Monster' &&
    (/^x[1-4]$/.test(parts[1]) || parts[1] === 'Monster')
  ) {
    return parts.slice(1).join('/');
  }
  return p;
}

function classifyEntry(path, data) {
  const parts = path.split('/');
  const name = parts[parts.length - 1] || path;
  let zoom = 'root';
  let category = 'other';

  if (/^x[1-4]$/.test(parts[0])) {
    zoom = parts[0];
    const sub = parts[1] || '';
    if (sub === 'ImgSources') category = 'ImgSources';
    else if (sub === 'ImgByName') category = 'ImgByName';
    else if (sub === 'icon') category = 'icon';
    else if (sub === 'bgItem') category = 'bgItem';
    else if (sub === 'effect') category = 'effect';
  } else if (parts[0] === 'Monster') {
    if (parts[1] && /^x[1-4]$/.test(parts[1])) {
      zoom = parts[1];
      if (parts[2] === 'Image') category = 'Monster/Image';
      else if (parts[2] === 'Data') category = 'Monster/Data';
    } else if (name.startsWith('frameHT_NEWBOSS_')) {
      zoom = 'root';
      category = 'Monster/Frame';
    }
  }

  let idNum = null;
  const numMatch = name.match(/(\d+)/);
  if (numMatch) {
    idNum = Number.parseInt(numMatch[1], 10);
  }

  const isPng =
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47;

  return { path, name, zoom, category, idNum, data, size: data.length, isPng };
}

function setVaultEntries(entries, sourceLabel) {
  state.vaultEntries = entries;
  $('vaultCountBadge').textContent = String(entries.length);
  state.selectedEntry = null;
  renderInspector(null);
  applyVaultFilters();
  appendLog(`Kho Res: đã nạp ${entries.length} file từ ${sourceLabel}`);
}

async function loadZipIntoVault(arrayBuffer, filename) {
  $('vaultSummaryText').textContent = `Đang giải nén ${filename}...`;
  try {
    const rawEntries = await readZip(arrayBuffer);
    const classified = rawEntries
      .map((e) => classifyEntry(normalizeVaultPath(e.path), e.data))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    setVaultEntries(classified, filename);
  } catch (err) {
    $('vaultSummaryText').textContent = `Lỗi đọc ZIP: ${err.message}`;
    alert(`Không đọc được file ZIP (${filename}): ${err.message}`);
  }
}

async function loadDirectoryIntoVault(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;
  $('vaultSummaryText').textContent = `Đang đọc ${files.length} file...`;
  const classified = [];
  for (const file of files) {
    const rel = normalizeVaultPath(file.webkitRelativePath || file.name);
    const buf = new Uint8Array(await file.arrayBuffer());
    classified.push(classifyEntry(rel, buf));
  }
  classified.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  setVaultEntries(classified, 'thư mục máy tính');
}

function loadPulledFilesIntoVault() {
  const classified = Array.from(state.pulledFiles.values())
    .map((e) => classifyEntry(normalizeVaultPath(e.path), e.data))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  setVaultEntries(classified, 'phiên kéo vừa xong');
  switchTab('vault');
}

function applyVaultFilters() {
  const zoom = $('fltZoom').value;
  const cat = $('fltCategory').value;
  const q = $('fltSearch').value.trim();

  let rangeMin = null;
  let rangeMax = null;
  const rangeMatch = q.match(/^(\d+)\s*(?:-|\.\.)\s*(\d+)$/);
  if (rangeMatch) {
    rangeMin = Number.parseInt(rangeMatch[1], 10);
    rangeMax = Number.parseInt(rangeMatch[2], 10);
  }
  const qLower = q.toLowerCase();

  state.filteredEntries = state.vaultEntries.filter((e) => {
    if (zoom !== 'all' && e.zoom !== zoom) return false;
    if (cat !== 'all' && e.category !== cat) return false;
    if (q) {
      if (rangeMin !== null && rangeMax !== null) {
        if (e.idNum === null || e.idNum < rangeMin || e.idNum > rangeMax) return false;
      } else if (!e.path.toLowerCase().includes(qLower)) {
        return false;
      }
    }
    return true;
  });

  state.vaultPage = 1;
  renderVaultPage();
}

function revokeVaultPageUrls() {
  for (const url of state.pageThumbUrls) {
    URL.revokeObjectURL(url);
  }
  state.pageThumbUrls = [];
}

function renderVaultPage() {
  revokeVaultPageUrls();
  const grid = $('assetGrid');
  grid.innerHTML = '';

  const total = state.filteredEntries.length;
  $('filteredExportCount').textContent = String(total);
  $('btnExportFilteredZip').disabled = total === 0;

  if (state.vaultEntries.length === 0) {
    $('vaultSummaryText').textContent =
      'Chưa có tài nguyên nào. Kéo thả file ZIP hoặc chọn thư mục res/ ở trên.';
    $('lblPageInfo').textContent = '0 / 0';
    $('btnPrevPage').disabled = true;
    $('btnNextPage').disabled = true;
    return;
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  state.vaultPage = Math.min(Math.max(1, state.vaultPage), totalPages);
  const start = (state.vaultPage - 1) * PAGE_SIZE;
  const pageItems = state.filteredEntries.slice(start, start + PAGE_SIZE);

  $('vaultSummaryText').textContent = `Hiển thị ${pageItems.length} / ${total} file khớp (tổng kho: ${state.vaultEntries.length})`;
  $('lblPageInfo').textContent = `${state.vaultPage} / ${totalPages}`;
  $('btnPrevPage').disabled = state.vaultPage <= 1;
  $('btnNextPage').disabled = state.vaultPage >= totalPages;

  const scale = Number.parseInt($('fltScale').value, 10) || 2;
  const frag = document.createDocumentFragment();

  for (const entry of pageItems) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'asset-card';
    if (state.selectedEntry === entry) card.classList.add('is-selected');
    card.title = entry.path;

    const thumb = document.createElement('div');
    thumb.className = 'asset-thumb checker-bg';
    if (entry.isPng) {
      const url = URL.createObjectURL(new Blob([entry.data], { type: 'image/png' }));
      state.pageThumbUrls.push(url);
      const img = document.createElement('img');
      img.src = url;
      img.alt = entry.name;
      img.loading = 'lazy';
      img.onload = () => {
        if (scale > 1) {
          img.style.width = `${Math.min(img.naturalWidth * scale, 92)}px`;
        }
      };
      thumb.appendChild(img);
    } else {
      const tag = document.createElement('span');
      tag.className = 'bin-tag';
      tag.textContent = 'BIN';
      thumb.appendChild(tag);
    }

    const nameEl = document.createElement('div');
    nameEl.className = 'asset-name';
    nameEl.textContent = entry.name;

    const subEl = document.createElement('div');
    subEl.className = 'asset-sub';
    subEl.textContent = `${entry.zoom} · ${formatBytes(entry.size)}`;

    card.append(thumb, nameEl, subEl);
    card.onclick = () => {
      state.selectedEntry = entry;
      document.querySelectorAll('.asset-card.is-selected').forEach((c) => c.classList.remove('is-selected'));
      card.classList.add('is-selected');
      renderInspector(entry);
    };
    frag.appendChild(card);
  }
  grid.appendChild(frag);
}

function renderInspector(entry) {
  if (state.inspectorUrl) {
    URL.revokeObjectURL(state.inspectorUrl);
    state.inspectorUrl = null;
  }
  if (!entry) {
    $('inspectorEmpty').classList.remove('is-hidden');
    $('inspectorBody').classList.add('is-hidden');
    return;
  }
  $('inspectorEmpty').classList.add('is-hidden');
  $('inspectorBody').classList.remove('is-hidden');

  $('inspPath').textContent = entry.path;
  $('inspMeta').textContent = `${entry.zoom} / ${entry.category}`;
  $('inspSize').textContent = formatBytes(entry.size);
  $('inspDim').textContent = '—';

  const box = $('inspectorPreviewBox');
  box.innerHTML = '';
  const hexEl = $('inspHex');

  if (entry.isPng) {
    hexEl.classList.add('is-hidden');
    const url = URL.createObjectURL(new Blob([entry.data], { type: 'image/png' }));
    state.inspectorUrl = url;
    const img = document.createElement('img');
    img.src = url;
    img.alt = entry.name;
    const scale = Number.parseInt($('fltScale').value, 10) || 2;
    img.onload = () => {
      $('inspDim').textContent = `${img.naturalWidth} × ${img.naturalHeight} px`;
      img.style.width = `${img.naturalWidth * scale}px`;
      img.style.height = `${img.naturalHeight * scale}px`;
    };
    box.appendChild(img);
  } else {
    box.textContent = 'Tệp dữ liệu nhị phân (không phải PNG)';
    hexEl.classList.remove('is-hidden');
    hexEl.textContent = formatHex(entry.data, 256);
  }
}

async function exportEntriesAsZip(entries, filename) {
  if (entries.length === 0) return;
  const zipBytes = await buildZip(
    entries.map((e) => ({ path: e.path, data: e.data })),
    { compress: true }
  );
  triggerDownloadBlob(new Blob([zipBytes], { type: 'application/zip' }), filename);
}

// --- Event Wiring ---
function bindEvents() {
  $('btnThemeToggle').onclick = toggleTheme;

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });

  $('btnRunnerActions').onclick = () => setRunnerMode('actions');
  $('btnRunnerBridge').onclick = () => setRunnerMode('bridge');

  $('ghRepo').oninput = () => {
    updateActionsLink();
    saveSettings();
  };

  $('btnToggleToken').onclick = () => {
    const inp = $('ghToken');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    $('btnToggleToken').textContent = show ? 'Ẩn' : 'Hiện';
  };

  $('btnClearToken').onclick = () => {
    $('ghToken').value = '';
    localStorage.removeItem(STORAGE_KEY_TOKEN);
  };

  $('btnTogglePass').onclick = () => {
    const inp = $('txtPass');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    $('btnTogglePass').textContent = show ? 'Ẩn' : 'Hiện';
  };

  $('cboMode').onchange = () => {
    updateAccountFieldState();
    saveSettings();
  };

  $('cboVersionPreset').onchange = () => {
    const val = $('cboVersionPreset').value;
    if (val !== 'custom') {
      $('txtVersion').value = val;
    }
    saveSettings();
  };

  $('txtVersion').oninput = () => {
    const val = $('txtVersion').value.trim();
    $('cboVersionPreset').value = DEFAULT_VERSIONS.includes(val) ? val : 'custom';
    saveSettings();
  };

  document
    .querySelectorAll('#tab-pull input, #tab-pull select, #tab-pull textarea')
    .forEach((el) => {
      el.addEventListener('change', saveSettings);
    });

  $('btnTestBridge').onclick = testBridgeConnection;

  $('btnCopyBridgeCmd').onclick = async () => {
    try {
      await navigator.clipboard.writeText('node bridge/nro-bridge.mjs');
      $('btnCopyBridgeCmd').textContent = 'Đã copy';
      setTimeout(() => ($('btnCopyBridgeCmd').textContent = 'Copy'), 1500);
    } catch {
      // ignore
    }
  };

  $('btnDownloadBridge').onclick = async () => {
    try {
      const res = await fetch('./bridge/nro-bridge.mjs');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      triggerDownloadBlob(new Blob([text], { type: 'text/javascript' }), 'nro-bridge.mjs');
    } catch (err) {
      alert(`Không tải được bridge: ${err.message}`);
    }
  };

  $('btnStart').onclick = async () => {
    if (state.running) return;
    const options = buildOptions();
    if (!options) return;
    saveSettings();
    if (state.runner === 'actions') {
      await runViaGitHubActions(options);
    } else {
      await runViaBridge(options);
    }
  };

  $('btnStop').onclick = stopCurrentRun;
  $('btnClearLog').onclick = () => {
    $('logConsole').textContent = '';
  };

  $('btnOpenInVault').onclick = loadPulledFilesIntoVault;
  $('btnDownloadPulledZip').onclick = async () => {
    const entries = Array.from(state.pulledFiles.values()).sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0
    );
    $('btnDownloadPulledZip').disabled = true;
    try {
      await exportEntriesAsZip(entries, 'nro-res.zip');
    } finally {
      $('btnDownloadPulledZip').disabled = false;
    }
  };

  // Vault dropzone & inputs
  const dropZone = $('zipDropZone');
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('is-dragover');
  });
  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('is-dragover');
  });
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropZone.classList.remove('is-dragover');
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length === 0) return;
    if (files.length === 1 && files[0].name.toLowerCase().endsWith('.zip')) {
      const buf = await files[0].arrayBuffer();
      await loadZipIntoVault(buf, files[0].name);
    } else {
      await loadDirectoryIntoVault(files);
    }
  });

  $('inpZipFile').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    await loadZipIntoVault(buf, file.name);
    e.target.value = '';
  };

  $('inpDirFiles').onchange = async (e) => {
    await loadDirectoryIntoVault(e.target.files);
    e.target.value = '';
  };

  $('btnClearVault').onclick = () => setVaultEntries([], 'xoá trống');

  $('fltZoom').onchange = applyVaultFilters;
  $('fltCategory').onchange = applyVaultFilters;
  $('fltSearch').oninput = applyVaultFilters;
  $('fltScale').onchange = () => {
    renderVaultPage();
    if (state.selectedEntry) renderInspector(state.selectedEntry);
  };

  $('btnPrevPage').onclick = () => {
    if (state.vaultPage > 1) {
      state.vaultPage--;
      renderVaultPage();
    }
  };
  $('btnNextPage').onclick = () => {
    state.vaultPage++;
    renderVaultPage();
  };

  $('btnExportFilteredZip').onclick = async () => {
    $('btnExportFilteredZip').disabled = true;
    const origText = $('btnExportFilteredZip').innerHTML;
    $('btnExportFilteredZip').textContent = 'Đang nén ZIP...';
    try {
      await exportEntriesAsZip(state.filteredEntries, 'nro-res-filtered.zip');
    } finally {
      $('btnExportFilteredZip').innerHTML = origText;
      $('btnExportFilteredZip').disabled = state.filteredEntries.length === 0;
    }
  };

  $('btnDownloadSingle').onclick = () => {
    if (!state.selectedEntry) return;
    const mime = state.selectedEntry.isPng ? 'image/png' : 'application/octet-stream';
    triggerDownloadBlob(new Blob([state.selectedEntry.data], { type: mime }), state.selectedEntry.name);
  };
}

// --- Boot ---
initTheme();
loadSettings();
bindEvents();
testBridgeConnection();

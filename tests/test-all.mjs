import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startBridgeServer } from '../bridge/nro-bridge.mjs';
import { runCli } from '../cli/nro-res.mjs';
import { startLocalAppServer } from '../cli/serve.mjs';
import {
  NroPuller,
  NroReader,
  NroSession,
  NroWriter,
  StorePaths,
  cleanFileName,
  generateImgByNameList,
  normalizeOptions,
  versionNumber,
} from '../shared/nro-protocol.js';
import { buildZip, readZip } from '../shared/zip.js';
import { SAMPLE_PNG, startMockNroServer } from './mock-nro-server.mjs';

function testProtocolPrimitives() {
  const w = new NroWriter()
    .byte(255)
    .bool(true)
    .short(-123)
    .int(0x12345678)
    .utf('Ngọc Rồng Online \0 ✓');
  const r = new NroReader(w.data());
  assert.equal(r.byte(), 255);
  assert.equal(r.bool(), true);
  assert.equal(r.short(), -123);
  assert.equal(r.int(), 0x12345678);
  assert.equal(r.utf(), 'Ngọc Rồng Online \0 ✓');
  assert.equal(r.left, 0);

  assert.equal(versionNumber('Pc platform xxx|2.4.7'), 247);
  assert.equal(versionNumber('2.7.9'), 279);
  assert.equal(cleanFileName('ui/logo:1?'), 'ui ; logo_1_');
  assert.equal(cleanFileName('CON.png'), '_CON.png');
  assert.equal(cleanFileName('COM1'), '_COM1');
  assert.equal(StorePaths.mobFrame(12), 'Monster/frameHT_NEWBOSS_12');
  assert.equal(StorePaths.mobImage(2, 12, 1), 'Monster/x2/Image/ImageMonster_12_1.png');

  const names = generateImgByNameList(['z_custom', 'mount_0'], true);
  assert.ok(names.includes('mount_0_0'));
  assert.ok(names.includes('Skills_60_4_8'));
  assert.ok(names.includes('z_custom'));
  // Ensure ordinal sorting
  for (let i = 1; i < names.length; i++) {
    assert.ok(names[i - 1] < names[i], `Ordinal sort check failed at ${i}`);
  }
  console.log('✓ Protocol primitives & path cleaning passed');
}

function testFragmentedSessionStream() {
  let onDataCb;
  let onCloseCb;
  const writes = [];
  const transport = {
    write(u8) {
      writes.push(Buffer.from(u8));
    },
    close() {},
    onData(cb) {
      onDataCb = cb;
    },
    onClose(cb) {
      onCloseCb = cb;
    },
    onError() {},
  };

  const session = new NroSession(transport);
  const rawKey = Uint8Array.from([0x5a, 0x33, 0x19, 0xfe]);
  // Build CMD -27 key packet (unencrypted)
  const keyBody = new Uint8Array(1 + rawKey.length);
  keyBody[0] = rawKey.length;
  for (let i = 0; i < rawKey.length; i++) {
    keyBody[1 + i] = i === 0 ? rawKey[0] : rawKey[i] ^ rawKey[i - 1];
  }
  const keyFrame = Buffer.concat([
    Buffer.from([(-27) & 0xff, (keyBody.length >> 8) & 0xff, keyBody.length & 0xff]),
    Buffer.from(keyBody),
  ]);

  // Build encrypted Big CMD -67 packet immediately following keyFrame in same stream
  let encIdx = 0;
  const enc = (b) => {
    const out = (b ^ rawKey[encIdx]) & 0xff;
    encIdx = (encIdx + 1) % rawKey.length;
    return out;
  };
  const iconPayload = new NroWriter().int(42).int(SAMPLE_PNG.length).raw(SAMPLE_PNG).data();
  const len = iconPayload.length;
  const bigFrame = Buffer.allocUnsafe(4 + len);
  bigFrame[0] = enc((-67) & 0xff);
  bigFrame[1] = enc(((len & 0xff) - 128) & 0xff);
  bigFrame[2] = enc((((len >> 8) & 0xff) - 128) & 0xff);
  bigFrame[3] = enc((((len >> 16) & 0xff) - 128) & 0xff);
  for (let i = 0; i < len; i++) {
    bigFrame[4 + i] = enc(iconPayload[i]);
  }

  // Feed 1 byte at a time across both packets!
  const combined = Buffer.concat([keyFrame, bigFrame]);
  for (let i = 0; i < combined.length; i++) {
    onDataCb(combined.subarray(i, i + 1));
  }

  const m1 = session.takeNow();
  assert.equal(m1.command, -27);
  assert.equal(session.hasKey, true);

  const m2 = session.takeNow();
  assert.equal(m2.command, -67);
  const r2 = m2.reader();
  assert.equal(r2.int(), 42);
  assert.deepEqual(r2.bytes(r2.int()), SAMPLE_PNG);
  if (onCloseCb) onCloseCb();
  console.log('✓ Streaming 1-byte fragmented + Big packet XOR decoding passed');
}

async function testZipRoundTrip() {
  const entries = [
    { path: 'x1/icon/1.png', data: SAMPLE_PNG },
    {
      path: 'Monster/x1/Data/DataMonster_2_0',
      data: new TextEncoder().encode('repeat-repeat-repeat-monster-data-1234567890'.repeat(10)),
    },
    { path: 'x1/ImgSources/ui ; logo_✓.png', data: SAMPLE_PNG },
  ];
  const zipBytes = await buildZip(entries, { compress: true });
  const parsed = await readZip(zipBytes);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].path, 'x1/icon/1.png');
  assert.deepEqual(parsed[0].data, SAMPLE_PNG);
  assert.equal(parsed[1].method, 8); // DataMonster compressed via Deflate
  assert.deepEqual(parsed[1].data, entries[1].data);
  assert.equal(parsed[2].path, 'x1/ImgSources/ui ; logo_✓.png');
  console.log('✓ ZIP build & parse round-trip (Store + Deflate + UTF-8) passed');
}

async function testCliPullAgainstMockServer() {
  const { server, port } = await startMockNroServer({
    requireAccount: true,
    validUser: 'nrouser',
    validPass: 'nropass',
    dropAfterFirstIcon: true, // Also exercises auto-reconnect + resume!
  });

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nro-cli-test-'));
  const outDir = path.join(tmpDir, 'res');
  const zipFile = path.join(tmpDir, 'out.zip');
  const summaryFile = path.join(tmpDir, 'summary.md');

  try {
    const code = await runCli(
      [
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--mode',
        'account',
        '--user',
        'nrouser',
        '--pass',
        'nropass',
        '--zooms',
        '1,2',
        '--types',
        'ImgSources,ImgByName,Icon,BgItem,Effect,Mob',
        '--ranges',
        'icon:0-4,bgItem:1-2,effect:5-5,mob:2-2',
        '--img-names',
        'mount_0_0,Skills_1_1_1,custom_hero',
        '--advanced',
        'version=Pc platform xxx|2.4.7,sessions=1,reconnect=1,reconnectwait=1,window=8,timeout=600',
        '--out',
        outDir,
        '--zip',
        zipFile,
        '--summary',
        summaryFile,
      ],
      { ...process.env }
    );
    assert.equal(code, 0);

    // Verify expected files on disk
    const icon1 = await fs.readFile(path.join(outDir, 'x1/icon/1.png'));
    assert.deepEqual(new Uint8Array(icon1), SAMPLE_PNG);
    const icon4 = await fs.readFile(path.join(outDir, 'x2/icon/4.png'));
    assert.deepEqual(new Uint8Array(icon4), SAMPLE_PNG);
    const imgSrc = await fs.readFile(path.join(outDir, 'x1/ImgSources/ui ; logo_test.png'));
    assert.deepEqual(new Uint8Array(imgSrc), SAMPLE_PNG);
    const customHero = await fs.readFile(path.join(outDir, 'x1/ImgByName/custom_hero_0.png'));
    assert.deepEqual(new Uint8Array(customHero), SAMPLE_PNG);
    const bg2 = await fs.readFile(path.join(outDir, 'x1/bgItem/2.png'));
    assert.deepEqual(new Uint8Array(bg2), SAMPLE_PNG);
    const eff5 = await fs.readFile(path.join(outDir, 'x1/effect/5.png'));
    assert.deepEqual(new Uint8Array(eff5), SAMPLE_PNG);
    const mobFrame = await fs.readFile(path.join(outDir, 'Monster/frameHT_NEWBOSS_2'));
    assert.deepEqual(new Uint8Array(mobFrame), new Uint8Array([99, 88, 77]));
    const mobData = await fs.readFile(path.join(outDir, 'Monster/x2/Data/DataMonster_2_0'));
    assert.deepEqual(new Uint8Array(mobData), new Uint8Array([10, 20, 30, 40]));
    const mobImg = await fs.readFile(path.join(outDir, 'Monster/x2/Image/ImageMonster_2_0.png'));
    assert.deepEqual(new Uint8Array(mobImg), SAMPLE_PNG);

    // Verify missing ID 3 was NOT created
    await assert.rejects(fs.access(path.join(outDir, 'x1/icon/3.png')));

    // Verify ZIP output
    const zipBuf = await fs.readFile(zipFile);
    const zipEntries = await readZip(zipBuf);
    assert.ok(zipEntries.some((e) => e.path === 'x1/icon/0.png'));
    assert.ok(zipEntries.some((e) => e.path === 'Monster/x1/Image/ImageMonster_2_0.png'));

    const summary = await fs.readFile(summaryFile, 'utf8');
    assert.ok(summary.includes('Kết quả Kéo Res NRO'));
    console.log('✓ CLI end-to-end pull + reconnect + ZIP packaging passed');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    server.close();
  }
}

/**
 * Minimal Node RFC 6455 WebSocket client to test the WS-to-TCP Bridge end-to-end.
 */
function connectRawWsClient(port, origin = 'https://qwertrang9-max.github.io') {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const secKey = crypto.randomBytes(16).toString('base64');
    let upgraded = false;
    let buf = Buffer.alloc(0);
    const textListeners = [];
    const binListeners = [];
    const closeListeners = [];

    const sendFrame = (opcode, payload) => {
      const mask = crypto.randomBytes(4);
      const data = Buffer.from(payload);
      let head;
      if (data.length < 126) {
        head = Buffer.allocUnsafe(2);
        head[0] = 0x80 | opcode;
        head[1] = 0x80 | data.length;
      } else {
        head = Buffer.allocUnsafe(4);
        head[0] = 0x80 | opcode;
        head[1] = 0x80 | 126;
        head.writeUInt16BE(data.length, 2);
      }
      const masked = Buffer.allocUnsafe(data.length);
      for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
      socket.write(Buffer.concat([head, mask, masked]));
    };

    const clientObj = {
      sendText: (t) => sendFrame(0x1, Buffer.from(t, 'utf8')),
      sendBinary: (u8) => sendFrame(0x2, u8),
      close: () => socket.destroy(),
      onText: (cb) => textListeners.push(cb),
      onBinary: (cb) => binListeners.push(cb),
      onClose: (cb) => closeListeners.push(cb),
    };

    socket.on('connect', () => {
      socket.write(
        [
          'GET / HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Origin: ${origin}`,
          `Sec-WebSocket-Key: ${secKey}`,
          'Sec-WebSocket-Version: 13',
          '\r\n',
        ].join('\r\n')
      );
    });

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const headStr = buf.subarray(0, idx).toString('utf8');
        if (!headStr.startsWith('HTTP/1.1 101')) {
          reject(new Error(`WebSocket upgrade failed: ${headStr}`));
          socket.destroy();
          return;
        }
        upgraded = true;
        buf = buf.subarray(idx + 4);
        resolve(clientObj);
      }
      while (upgraded && buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x1) textListeners.forEach((cb) => cb(payload.toString('utf8')));
        else if (opcode === 0x2) binListeners.forEach((cb) => cb(new Uint8Array(payload)));
        else if (opcode === 0x8) {
          closeListeners.forEach((cb) => cb());
          socket.destroy();
        }
      }
    });
    socket.on('error', reject);
    socket.on('close', () => closeListeners.forEach((cb) => cb()));
  });
}

async function testBridgeEndToEnd() {
  const { server: nroServer, port: nroPort } = await startMockNroServer({ requireAccount: false });
  const bridgeServer = await startBridgeServer({ port: 0, quiet: true });
  const bridgePort = bridgeServer.address().port;

  try {
    // Reject disallowed third-party origin
    await assert.rejects(connectRawWsClient(bridgePort, 'https://evil-site.example.com'));

    const createBridgeTransport = (host, port, timeout) =>
      new Promise((resolve, reject) => {
        connectRawWsClient(bridgePort, 'https://qwertrang9-max.github.io')
          .then((ws) => {
            const dataH = [];
            const closeH = [];
            const errH = [];
            ws.onText((txt) => {
              const m = JSON.parse(txt);
              if (m.type === 'connected') {
                resolve({
                  write: (u8) => ws.sendBinary(u8),
                  close: () => ws.close(),
                  onData: (cb) => dataH.push(cb),
                  onClose: (cb) => closeH.push(cb),
                  onError: (cb) => errH.push(cb),
                });
              } else if (m.type === 'error') {
                reject(new Error(m.message));
              } else if (m.type === 'closed') {
                closeH.forEach((cb) => cb());
              }
            });
            ws.onBinary((u8) => dataH.forEach((cb) => cb(u8)));
            ws.onClose(() => closeH.forEach((cb) => cb()));
            ws.sendText(JSON.stringify({ type: 'connect', host, port, timeout }));
          })
          .catch(reject);
      });

    const saved = new Map();
    const puller = new NroPuller({
      options: normalizeOptions({
        host: '127.0.0.1',
        port: nroPort,
        zooms: [true, false, false, false],
        imgSources: true,
        imgByName: false,
        icon: true,
        bgItem: false,
        effect: false,
        mob: false,
        iconFrom: 0,
        iconTo: 2,
        timeout: 400,
      }),
      zoom: 1,
      part: 0,
      parts: 1,
      createTransport: createBridgeTransport,
      onSave: async ({ path: p, data }) => saved.set(p, data),
    });

    await puller.run();
    assert.equal(saved.size, 5); // 2 ImgSources + 3 Icons (0,1,2)
    assert.deepEqual(saved.get('x1/icon/2.png'), SAMPLE_PNG);
    console.log('✓ WebSocket-to-TCP Bridge E2E pull + Origin check passed');
  } finally {
    bridgeServer.closeAllConnections?.();
    bridgeServer.close();
    nroServer.close();
  }
}

async function testLocalAppServer() {
  const appServer = await startLocalAppServer({ port: 0, quiet: true });
  const port = appServer.address().port;
  const opts = { headers: { Connection: 'close' } };
  try {
    const resHome = await fetch(`http://127.0.0.1:${port}/`, opts);
    assert.equal(resHome.status, 200);
    const html = await resHome.text();
    assert.ok(html.includes('NRO Res Tool'));

    const resProto = await fetch(`http://127.0.0.1:${port}/shared/nro-protocol.js`, opts);
    assert.equal(resProto.status, 200);

    const resTraversal = await fetch(`http://127.0.0.1:${port}/../etc/passwd`, opts);
    assert.equal(resTraversal.status, 404);

    const resSecret = await fetch(`http://127.0.0.1:${port}/package.json`, opts);
    assert.equal(resSecret.status, 404);

    console.log('✓ Local App Server static allowlist & traversal protection passed');
  } finally {
    appServer.closeAllConnections?.();
    appServer.close();
  }
}

async function main() {
  testProtocolPrimitives();
  testFragmentedSessionStream();
  await testZipRoundTrip();
  await testCliPullAgainstMockServer();
  await testBridgeEndToEnd();
  await testLocalAppServer();
  console.log('\nAll tests passed!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * Zero-dependency WebSocket-to-TCP Bridge for NRO Res Tool Web UI.
 * Lets the browser Web UI (e.g. on GitHub Pages or localhost) connect to
 * local (127.0.0.1), LAN, or public NRO TCP servers via ws://127.0.0.1:14446.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function isAllowedOrigin(origin, allowAll = false) {
  if (allowAll || !origin) return true;
  if (origin === 'null') return true;
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') return true;
    if (host.endsWith('.github.io')) return true;
    return false;
  } catch {
    return false;
  }
}

function encodeWsFrame(opcode, payloadBuf) {
  const payload = payloadBuf ? Buffer.from(payloadBuf) : Buffer.alloc(0);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachWsFrameParser(socket, { onText, onBinary, onClose }) {
  let buf = Buffer.alloc(0);
  let fragOpcode = null;
  let fragChunks = [];

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const bigLen = buf.readBigUInt64BE(2);
        if (bigLen > 67108864n) {
          socket.destroy();
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;

      let maskKey = null;
      if (masked) {
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(buf.subarray(offset, offset + len));
      buf = buf.subarray(offset + len);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        try {
          socket.write(encodeWsFrame(0x8, payload.subarray(0, 2)));
        } catch {
          // ignore
        }
        socket.end();
        onClose();
        return;
      }
      if (opcode === 0x9) {
        try {
          socket.write(encodeWsFrame(0xa, payload));
        } catch {
          // ignore
        }
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x0) {
        if (fragOpcode === null) continue;
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const doneOp = fragOpcode;
          fragOpcode = null;
          fragChunks = [];
          if (doneOp === 0x1) onText(full.toString('utf8'));
          else if (doneOp === 0x2) onBinary(full);
        }
        continue;
      }

      if (!fin) {
        fragOpcode = opcode;
        fragChunks = [payload];
        continue;
      }

      if (opcode === 0x1) onText(payload.toString('utf8'));
      else if (opcode === 0x2) onBinary(payload);
    }
  });
}

export function attachBridgeUpgrade(httpServer, { allowAllOrigins = false, quiet = false } = {}) {
  httpServer.on('upgrade', (req, wsSocket) => {
    const upgradeHeader = (req.headers.upgrade || '').toLowerCase();
    const key = req.headers['sec-websocket-key'];
    const origin = req.headers.origin;

    if (upgradeHeader !== 'websocket' || !key) {
      wsSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      wsSocket.destroy();
      return;
    }

    if (!isAllowedOrigin(origin, allowAllOrigins)) {
      wsSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      wsSocket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + WS_MAGIC)
      .digest('base64');

    wsSocket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n')
    );
    wsSocket.setNoDelay(true);

    let tcpSocket = null;
    let wsClosed = false;

    const sendJson = (obj) => {
      if (wsClosed || wsSocket.destroyed) return;
      try {
        wsSocket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
      } catch {
        // ignore
      }
    };

    const cleanup = () => {
      wsClosed = true;
      if (tcpSocket) {
        try {
          tcpSocket.destroy();
        } catch {
          // ignore
        }
        tcpSocket = null;
      }
    };

    wsSocket.on('close', cleanup);
    wsSocket.on('error', cleanup);

    attachWsFrameParser(wsSocket, {
      onText(text) {
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (msg.type === 'ping') {
          sendJson({ type: 'pong' });
          return;
        }
        if (msg.type === 'close') {
          if (tcpSocket) {
            tcpSocket.destroy();
            tcpSocket = null;
          }
          return;
        }
        if (msg.type === 'connect') {
          if (tcpSocket) {
            tcpSocket.destroy();
            tcpSocket = null;
          }
          const host = String(msg.host || '').trim();
          const port = Number.parseInt(msg.port, 10);
          const timeout = Math.max(1000, Number.parseInt(msg.timeout || 15000, 10));
          if (!host || !Number.isFinite(port) || port < 1 || port > 65535) {
            sendJson({ type: 'error', message: 'Host hoặc Port không hợp lệ' });
            return;
          }
          if (!quiet) {
            console.log(`[Bridge] -> Kết nối TCP ${host}:${port}`);
          }
          const sock = new net.Socket();
          sock.setNoDelay(true);
          tcpSocket = sock;
          let settled = false;

          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              sock.destroy();
              sendJson({
                type: 'error',
                message: `Kết nối ${host}:${port} quá thời gian (${timeout}ms)`,
              });
            }
          }, timeout);

          sock.once('connect', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            sock.setTimeout(60000);
            sendJson({ type: 'connected', host, port });
          });

          sock.on('data', (chunk) => {
            if (wsClosed || wsSocket.destroyed) return;
            try {
              wsSocket.write(encodeWsFrame(0x2, chunk));
            } catch {
              sock.destroy();
            }
          });

          sock.on('timeout', () => {
            sendJson({ type: 'error', message: 'TCP socket timeout' });
            sock.destroy();
          });

          sock.on('error', (err) => {
            clearTimeout(timer);
            if (!settled) {
              settled = true;
              sendJson({
                type: 'error',
                message: `Kết nối ${host}:${port} lỗi: ${err.message}`,
              });
            } else {
              sendJson({ type: 'error', message: err.message });
            }
          });

          sock.on('close', () => {
            clearTimeout(timer);
            if (tcpSocket === sock) {
              tcpSocket = null;
            }
            sendJson({ type: 'closed' });
          });

          sock.connect(port, host);
        }
      },
      onBinary(buf) {
        if (tcpSocket && !tcpSocket.destroyed) {
          tcpSocket.write(buf);
        }
      },
      onClose: cleanup,
    });
  });
}

export function startBridgeServer({ port = 14446, allowAllOrigins = false, quiet = false } = {}) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(
      JSON.stringify({
        name: 'NRO Res Tool WS-TCP Bridge',
        status: 'ok',
        ws: `ws://127.0.0.1:${port}`,
      })
    );
  });

  attachBridgeUpgrade(server, { allowAllOrigins, quiet });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      if (!quiet) {
        console.log(
          `[NroBridge] Đang chạy tại ws://127.0.0.1:${addr.port} (chỉ lắng nghe localhost)`
        );
      }
      resolve(server);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number.parseInt(process.env.NRO_BRIDGE_PORT || '14446', 10) || 14446;
  const allowAllOrigins = process.argv.includes('--allow-all-origins');
  startBridgeServer({ port, allowAllOrigins }).catch((err) => {
    console.error('Không khởi động được bridge:', err.message);
    process.exit(1);
  });
}

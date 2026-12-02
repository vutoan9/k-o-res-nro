import crypto from 'node:crypto';
import net from 'node:net';
import {
  MAX_PACKET_SIZE,
  NroMessage,
  NroReader,
  NroWriter,
  isBigCommand,
  toSByte,
  versionNumber,
} from '../shared/nro-protocol.js';

// Minimal valid 1x1 transparent PNG
export const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

/**
 * Mock NRO Game Server implementing TeaMobi / NroResTool protocol for testing.
 */
export function startMockNroServer({
  requireAccount = false,
  validUser = 'tester',
  validPass = 'secret123',
  dropAfterFirstIcon = false,
} = {}) {
  let droppedOnce = false;
  const activeSockets = new Set();

  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
    socket.setNoDelay(true);
    let key = null;
    let hasKey = false;
    let readIdx = 0;
    let writeIdx = 0;
    let versionInt = 247;
    let loggedIn = !requireAccount;

    let buf = Buffer.alloc(0);

    const decode = (b) => {
      const res = (b ^ key[readIdx]) & 0xff;
      readIdx = (readIdx + 1) % key.length;
      return res;
    };

    const encode = (b) => {
      const res = (b ^ key[writeIdx]) & 0xff;
      writeIdx = (writeIdx + 1) % key.length;
      return res;
    };

    const sendMsg = (cmd, payload) => {
      const data = payload ? Buffer.from(payload) : Buffer.alloc(0);
      const signedCmd = toSByte(cmd);
      const big = hasKey && isBigCommand(signedCmd);
      const header = Buffer.allocUnsafe(big ? 4 : 3);
      header[0] = hasKey ? encode(signedCmd & 0xff) : signedCmd & 0xff;

      if (big) {
        const len = data.length;
        const b0 = ((len & 0xff) - 128) & 0xff;
        const b1 = (((len >> 8) & 0xff) - 128) & 0xff;
        const b2 = (((len >> 16) & 0xff) - 128) & 0xff;
        header[1] = encode(b0);
        header[2] = encode(b1);
        header[3] = encode(b2);
      } else {
        const b0 = (data.length >> 8) & 0xff;
        const b1 = data.length & 0xff;
        header[1] = hasKey ? encode(b0) : b0;
        header[2] = hasKey ? encode(b1) : b1;
      }

      const body = Buffer.allocUnsafe(data.length);
      for (let i = 0; i < data.length; i++) {
        body[i] = hasKey ? encode(data[i]) : data[i];
      }
      socket.write(Buffer.concat([header, body]));
    };

    const handleMsg = (msg) => {
      if (msg.command === -27) {
        const rawKey = crypto.randomBytes(12);
        const packet = Buffer.allocUnsafe(1 + rawKey.length);
        packet[0] = rawKey.length;
        for (let i = 0; i < rawKey.length; i++) {
          packet[1 + i] = i === 0 ? rawKey[0] : rawKey[i] ^ rawKey[i - 1];
        }
        sendMsg(-27, packet);
        key = rawKey;
        hasKey = true;
        readIdx = 0;
        writeIdx = 0;
        return;
      }

      if (msg.command === -29) {
        const r = msg.reader();
        const sub = r.byte();
        if (sub === 2) {
          r.byte();
          r.byte(); // zoom
          r.bool();
          r.int();
          r.int();
          r.bool();
          r.bool();
          const ver = r.utf();
          versionInt = versionNumber(ver);
        } else if (sub === 0) {
          const user = r.utf();
          const pass = r.utf();
          const ver = r.utf();
          versionInt = versionNumber(ver);
          if (user === validUser && pass === validPass) {
            loggedIn = true;
            sendMsg(-29, new NroWriter().byte(1).data());
          } else {
            sendMsg(-26, new NroWriter().utf('Sai tài khoản hoặc mật khẩu').data());
          }
        }
        return;
      }

      if (msg.command === -38) {
        return;
      }

      if (!loggedIn) return;

      if (msg.command === -74) {
        const r = msg.reader();
        const sub = r.byte();
        if (sub === 2) {
          sendMsg(
            -74,
            new NroWriter()
              .byte(2)
              .utf('ui/logo_test')
              .int(SAMPLE_PNG.length)
              .raw(SAMPLE_PNG)
              .data()
          );
          sendMsg(
            -74,
            new NroWriter()
              .byte(2)
              .utf('panel_bg')
              .int(SAMPLE_PNG.length)
              .raw(SAMPLE_PNG)
              .data()
          );
          sendMsg(-74, new NroWriter().byte(3).data());
        }
        return;
      }

      if (msg.command === 66) {
        const name = msg.reader().utf();
        if (name === 'mount_0_0' || name === 'Skills_1_1_1' || name === 'custom_hero') {
          sendMsg(
            66,
            new NroWriter()
              .utf(name)
              .byte(0)
              .int(SAMPLE_PNG.length)
              .raw(SAMPLE_PNG)
              .data()
          );
        }
        return;
      }

      if (msg.command === -67) {
        const id = msg.reader().int();
        if (dropAfterFirstIcon && !droppedOnce && id === 1) {
          droppedOnce = true;
          socket.destroy();
          return;
        }
        if (id >= 0 && id <= 4 && id !== 3) {
          sendMsg(
            -67,
            new NroWriter().int(id).int(SAMPLE_PNG.length).raw(SAMPLE_PNG).data()
          );
        }
        return;
      }

      if (msg.command === -32) {
        const id = msg.reader().ushort();
        if (id >= 1 && id <= 2) {
          sendMsg(
            -32,
            new NroWriter().short(id).int(SAMPLE_PNG.length).raw(SAMPLE_PNG).data()
          );
        }
        return;
      }

      if (msg.command === -66) {
        const id = msg.reader().ushort();
        if (id === 5) {
          const w = new NroWriter().short(id).int(3).raw(new Uint8Array([1, 2, 3]));
          if (versionInt >= 218) w.byte(0);
          w.int(SAMPLE_PNG.length).raw(SAMPLE_PNG);
          sendMsg(-66, w.data());
        }
        return;
      }

      if (msg.command === 11) {
        const r = msg.reader();
        const id = versionInt >= 244 ? r.ushort() : r.byte();
        if (id === 2) {
          const mobData = new Uint8Array([10, 20, 30, 40]);
          const frameData = new Uint8Array([99, 88, 77]);
          const w = new NroWriter();
          if (versionInt >= 244) w.short(id);
          else w.byte(id);
          w.byte(0)
            .int(mobData.length)
            .raw(mobData)
            .int(SAMPLE_PNG.length)
            .raw(SAMPLE_PNG)
            .byte(1)
            .raw(frameData);
          sendMsg(11, w.data());
        }
      }
    };

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 3) {
        const peekCmd = hasKey ? (buf[0] ^ key[readIdx]) & 0xff : buf[0];
        const peekLenHi = hasKey ? (buf[1] ^ key[(readIdx + 1) % key.length]) & 0xff : buf[1];
        const peekLenLo = hasKey ? (buf[2] ^ key[(readIdx + 2) % key.length]) & 0xff : buf[2];
        const len = (peekLenHi << 8) | peekLenLo;
        if (len < 0 || len > MAX_PACKET_SIZE) {
          socket.destroy();
          return;
        }
        if (buf.length < 3 + len) return;

        // Commit readIndex
        if (hasKey) {
          decode(buf[0]);
          decode(buf[1]);
          decode(buf[2]);
        }
        const payload = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) {
          payload[i] = hasKey ? decode(buf[3 + i]) : buf[3 + i];
        }
        const cmd = toSByte(peekCmd);
        buf = buf.subarray(3 + len);
        handleMsg(new NroMessage(cmd, payload));
      }
    });
  });

  const origClose = server.close.bind(server);
  server.close = (cb) => {
    for (const s of activeSockets) {
      s.destroy();
    }
    activeSockets.clear();
    return origClose(cb);
  };

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

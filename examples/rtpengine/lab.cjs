// Carrier-free protocol peers. Fixed-suite SRTP code is test-only, never an application SDK.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const dgram = require("node:dgram");
const os = require("node:os");
const { once } = require("node:events");
const { Config } = require("/app/dist/configurations");
const { UdpProxy } = require("/app/dist/proxies/UdpProxy");
const { MemoryStore, RegistrationStore } = require("/app/dist/store");
const { SipMessage } = require("/app/dist/sip");
const { RtpengineClient } = require("/app/dist/media/RtpengineClient");
const { RtpengineMedia } = require("/app/dist/media/RtpengineMedia");
const ip = Object.values(os.networkInterfaces())
  .flat()
  .find((i) => i.family === "IPv4" && !i.internal).address;
const quiet = { info() {}, debug() {}, warn() {}, error() {} };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const sockets = [];
let stage = "startup";
let packetFailure;
async function udp() {
  const socket = dgram.createSocket("udp4");
  socket.bind(0, "0.0.0.0");
  await once(socket, "listening");
  sockets.push(socket);
  return socket;
}
function derive(master, label, length) {
  const iv = Buffer.alloc(16);
  master.subarray(16).copy(iv);
  iv[7] ^= label;
  return crypto
    .createCipheriv("aes-128-ctr", master.subarray(0, 16), iv)
    .update(Buffer.alloc(length));
}
function keys(master) {
  return {
    enc: derive(master, 0, 16),
    auth: derive(master, 1, 20),
    salt: derive(master, 2, 14),
  };
}
function crypt(packet, master, decrypt = false) {
  const k = keys(master),
    data = decrypt ? packet.subarray(0, -10) : packet;
  if (decrypt)
    assert.ok(
      crypto.timingSafeEqual(
        packet.subarray(-10),
        crypto
          .createHmac("sha1", k.auth)
          .update(Buffer.concat([data, Buffer.alloc(4)]))
          .digest()
          .subarray(0, 10),
      ),
      "SRTP packet authentication",
    );
  const iv = Buffer.alloc(16);
  k.salt.copy(iv);
  for (let n = 0; n < 4; n++) iv[4 + n] ^= data[8 + n];
  iv[12] ^= data[2];
  iv[13] ^= data[3];
  const payload = crypto
    .createCipheriv("aes-128-ctr", k.enc, iv)
    .update(data.subarray(12));
  const result = Buffer.concat([data.subarray(0, 12), payload]);
  return decrypt
    ? result
    : Buffer.concat([
        result,
        crypto
          .createHmac("sha1", k.auth)
          .update(Buffer.concat([result, Buffer.alloc(4)]))
          .digest()
          .subarray(0, 10),
      ]);
}
function vector() {
  const m = Buffer.from(
    "E1F97A0D3E018BE0D64FA32C06DE41390EC675AD498AFEEBB6960B3AABE6",
    "hex",
  );
  assert.equal(
    derive(m, 0, 16).toString("hex"),
    "c61e7a93744f39ee10734afe3ff7a087",
  );
  assert.equal(
    derive(m, 1, 20).toString("hex"),
    "cebe321f6ff7716b6fd4ab49af256a156d38baa4",
  );
}
function sdp(port, master, tag = 1) {
  return `v=0\r\no=- 1 1 IN IP4 ${ip}\r\ns=isolated-test\r\nc=IN IP4 ${ip}\r\nt=0 0\r\nm=audio ${port} RTP/SAVP 0\r\na=rtpmap:0 PCMU/8000\r\na=crypto:${tag} AES_CM_128_HMAC_SHA1_80 inline:${master.toString("base64")}\r\n`;
}
function endpoint(body) {
  const port = Number(body.match(/^m=audio (\d+)/m)[1]),
    host = body.match(/^c=IN IP4 ([^\r\n]+)/m)[1];
  const match = body.match(
    /a=crypto:(\d+) AES_CM_128_HMAC_SHA1_80 inline:([A-Za-z0-9+/=]+)/,
  );
  assert.ok(match, "negotiated SRTP suite");
  assert.ok(port >= 20000 && port <= 20039);
  return {
    port,
    host,
    key: Buffer.from(match[2], "base64"),
    tag: Number(match[1]),
  };
}
function request(method, domain, branch, body = "", toTag) {
  return new SipMessage(
    [
      `${method} sip:201@${domain} SIP/2.0`,
      `Via: SIP/2.0/UDP ${ip};branch=${branch};rport`,
      "Max-Forwards: 70",
      `From: <sip:phone@${domain}>;tag=phone`,
      `To: <sip:201@${domain}>${toTag ? ";tag=" + toTag : ""}`,
      "Call-ID: deliberately-identical-call-id",
      `CSeq: ${method === "BYE" ? 2 : 1} ${method}`,
      ...(body ? ["Content-Type: application/sdp"] : []),
      `Content-Length: ${Buffer.byteLength(body)}`,
      "",
      body,
    ].join("\r\n"),
  );
}
function reply(req, body = "", tag = "pbx") {
  const message = new SipMessage(req.createResponse(200, "OK"));
  message.setHeader(
    "To",
    req.getFirstHeader("To").includes(";tag=")
      ? req.getFirstHeader("To")
      : req.getFirstHeader("To") + ";tag=" + tag,
  );
  message.setHeader("Contact", `<sip:201@${ip}>`);
  if (body) {
    message.body = body;
    message.setHeader("Content-Type", "application/sdp");
  }
  return message;
}
async function transact(socket, message) {
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", handler);
      reject(new Error("SIP peer timeout"));
    }, 8000);
    function handler(bytes) {
      const received = new SipMessage(bytes);
      if (
        (received.getStatusCode() ?? 0) < 200 ||
        received.getCSeqMethod() !== message.getMethod()
      )
        return;
      clearTimeout(timer);
      socket.off("message", handler);
      resolve(received);
    }
    socket.on("message", handler);
  });
  socket.send(message.toBuffer(), 5060, ip);
  return promise;
}
function rtp(seq, ssrc, marker) {
  const header = Buffer.alloc(12);
  header[0] = 0x80;
  header[1] = 0;
  header.writeUInt16BE(seq, 2);
  header.writeUInt32BE(seq * 160, 4);
  header.writeUInt32BE(ssrc, 8);
  return Buffer.concat([header, Buffer.alloc(160, marker)]);
}
async function waitUntil(check) {
  for (let i = 0; i < 100; i++) {
    if (packetFailure) throw packetFailure;
    if (check()) return;
    await delay(30);
  }
  throw new Error("RTP forwarding did not complete");
}
async function main() {
  stage = "SRTP test vector";
  vector();
  stage = "engine initialization";
  process.env.PROXY_IP = ip;
  process.env.SIP_UDP_PORT = "5060";
  process.env.RTPENGINE_EXTERNAL_REQUIRE_SRTP = "1";
  process.env.RTPENGINE_INTERNAL_REQUIRE_SRTP = "1";
  process.env.RTPENGINE_MAX_SESSIONS = "2";
  const cfg = new Config(),
    control = new RtpengineClient(cfg.RTPENGINE),
    commands = [];
  const checked = {
    request: async (m) => {
      commands.push({ command: m.command, id: m["call-id"] });
      return control.request(m);
    },
    close: () => control.close(),
  };
  const media = new RtpengineMedia(checked, cfg.RTPENGINE, quiet);
  let proxy;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await control.request({ command: "ping" });
        break;
      } catch (error) {
        if (attempt === 9) throw error;
        await delay(200);
      }
    }
    await media.initialize();
    stage = "negotiation";
    const records = new MemoryStore(),
      calls = [];
    for (let n = 0; n < 2; n++) {
      const phone = await udp(),
        pbx = await udp(),
        a = await udp(),
        b = await udp(),
        aKey = crypto.randomBytes(30),
        bKey = crypto.randomBytes(30),
        domain = `pbx${n}.test`;
      const state = {
        phone,
        pbx,
        a,
        b,
        aKey,
        bKey,
        domain,
        fromA: [],
        fromB: [],
      };
      calls.push(state);
      records.addRecord(domain, { ip, udpPort: pbx.address().port });
      pbx.on("message", (bytes, peer) => {
        const msg = new SipMessage(bytes);
        if (msg.getMethod() === "ACK") return;
        let body = "";
        if (msg.getMethod() === "INVITE") {
          state.towardsB = endpoint(msg.body);
          body = sdp(b.address().port, bKey, state.towardsB.tag);
        }
        pbx.send(
          reply(msg, body, `pbx${n}`).toBuffer(),
          peer.port,
          peer.address,
        );
      });
    }
    proxy = new UdpProxy(records, cfg, quiet, new RegistrationStore(), {
      media,
    });
    proxy.start();
    await delay(50);
    for (const [n, call] of calls.entries()) {
      const accepted = await transact(
        call.phone,
        request(
          "INVITE",
          call.domain,
          "z9hG4bK-invite" + n,
          sdp(call.a.address().port, call.aKey),
        ),
      );
      assert.equal(accepted.getStatusCode(), 200);
      call.towardsA = endpoint(accepted.body);
      call.a.on("message", (packet) => {
        try {
          const clear = crypt(packet, call.towardsA.key, true);
          call.fromB.push(clear[12]);
        } catch {
          packetFailure = new Error(
            "Unauthenticated media arrived at " + stage,
          );
        }
      });
      call.b.on("message", (packet) => {
        try {
          const clear = crypt(packet, call.towardsB.key, true);
          call.fromA.push(clear[12]);
        } catch {
          packetFailure = new Error(
            "Unauthenticated media arrived at " + stage,
          );
        }
      });
    }
    stage = "isolation";
    const ids = new Set(
      commands
        .filter(
          (x) => x.command === "offer" && !String(x.id).includes("-probe-"),
        )
        .map((x) => x.id),
    );
    assert.equal(ids.size, 2, "tenant-scoped call IDs");
    const ports = calls.flatMap((c) => [c.towardsA.port, c.towardsB.port]);
    assert.equal(
      new Set(ports).size,
      4,
      "live sessions use distinct media sockets",
    );
    stage = "SRTP forwarding";
    for (let seq = 1; seq <= 8; seq++) {
      for (const [n, c] of calls.entries()) {
        c.a.send(
          crypt(rtp(seq, 100 + n, 10 + n), c.aKey),
          c.towardsA.port,
          c.towardsA.host,
        );
        c.b.send(
          crypt(rtp(seq, 200 + n, 20 + n), c.bKey),
          c.towardsB.port,
          c.towardsB.host,
        );
      }
      await delay(30);
    }
    await waitUntil(() =>
      calls.every((c) => c.fromA.length >= 4 && c.fromB.length >= 4),
    );
    calls.forEach((c, n) => {
      assert.ok(c.fromA.every((x) => x === 10 + n));
      assert.ok(c.fromB.every((x) => x === 20 + n));
    });
    stage = "invalid SRTP";
    const before = calls[0].fromA.length;
    calls[0].a.send(
      crypt(rtp(50, 100, 99), crypto.randomBytes(30)),
      calls[0].towardsA.port,
      calls[0].towardsA.host,
    );
    await delay(200);
    if (packetFailure) throw packetFailure;
    assert.equal(
      calls[0].fromA.length,
      before,
      "invalid SRTP authentication is dropped",
    );
    stage = "hangup";
    for (const [n, c] of calls.entries()) {
      const bye = await transact(
        c.phone,
        request("BYE", c.domain, "z9hG4bK-bye" + n, "", `pbx${n}`),
      );
      assert.equal(bye.getStatusCode(), 200);
    }
    for (const id of ids)
      await assert.rejects(
        control.request({ command: "query", "call-id": id }),
      );
    stage = "unavailable engine";
    control.close();
    const failed = await transact(
      calls[0].phone,
      request(
        "INVITE",
        calls[0].domain,
        "z9hG4bK-unavailable",
        sdp(calls[0].a.address().port, calls[0].aKey),
      ),
    );
    assert.equal(failed.getStatusCode(), 503);
    console.log(
      JSON.stringify({
        status: "passed",
        sharedPool: true,
        isolatedPbxScopes: 2,
        realUdpSip: true,
        authenticatedSrtpBothDirections: true,
        invalidSrtpDropped: true,
        hangupReleasesPorts: true,
        engineFailureClosed: true,
        realAsterisk: false,
        nativePhones: false,
      }),
    );
  } finally {
    proxy?.disposeTransactions();
    media.close();
    sockets.forEach((s) => s.close());
  }
}
const timer = setTimeout(() => {
  console.error("RTPengine lab deadline exceeded");
  process.exit(1);
}, 45000);
main()
  .then(() => {
    clearTimeout(timer);
    process.exit(0);
  })
  .catch(() => {
    console.error(
      "RTPengine integration lab failed at " +
        stage +
        "; SDP/key diagnostics withheld",
    );
    process.exit(1);
  });

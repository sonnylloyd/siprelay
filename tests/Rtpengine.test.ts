import { afterEach, describe, it, expect, vi } from "vitest";
import dgram from "node:dgram";
import { once } from "node:events";
import { Config } from "../src/configurations";
import {
  readRtpengineConfiguration,
  type RtpengineConfiguration,
} from "../src/media/configuration";
import { encode, decode } from "../src/media/bencode";
import { RtpengineClient } from "../src/media/RtpengineClient";
import { RtpengineMedia } from "../src/media/RtpengineMedia";
import {
  MediaError,
  type NgMessage,
  type MediaContext,
} from "../src/media/types";
import { SipMessage } from "../src/sip";
import { TransactionLayer } from "../src/sip/transactions/TransactionLayer";
import { sipRequest, sipResponse, flushAsync } from "./fixtures/sip";
import { createTestLogger } from "./utils";

const SDP =
  "v=0\r\no=- 1 1 IN IP4 198.51.100.1\r\ns=test\r\nc=IN IP4 198.51.100.1\r\nt=0 0\r\nm=audio 40000 RTP/AVP 0\r\n";
const REWRITTEN = SDP.replace(/198.51.100.1/g, "203.0.113.9").replace(
  "40000",
  "20000",
);
const context: MediaContext = {
  scope: "pbx.test",
  source: "external",
  sourceFlow: "phone",
  destinationFlow: "pbx",
  sourceAddress: "198.51.100.1",
  destinationAddress: "10.0.0.2",
};
const config: RtpengineConfiguration = {
  host: "127.0.0.1",
  port: 2223,
  timeoutMs: 100,
  retries: 1,
  maxPending: 2,
  maxSessions: 2,
  sessionTtlSeconds: 60,
  namespace: "test",
  renegotiation: "rollback",
  ice: "remove",
  externalRequireSrtp: false,
  recrypt: true,
  internalRequireSrtp: false,
  externalInterface: "external",
  internalInterface: "internal",
  externalTemplate: "",
  internalTemplate: "",
};
const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).forEach((fn) => fn());
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function fixture() {
  const request = vi.fn(async (message: NgMessage): Promise<NgMessage> => ({
    result: message.command === "ping" ? "pong" : "ok",
    ...(message.sdp ? { sdp: REWRITTEN } : {}),
  }));
  const media = new RtpengineMedia(
    { request, close: vi.fn() },
    config,
    createTestLogger(),
  );
  cleanup.push(() => media.close());
  return { media, request };
}
function response(request: SipMessage, status = 200, sdp = SDP) {
  const result = sipResponse(
    request,
    status,
    status === 200 ? "OK" : "Session Progress",
  );
  if (sdp) {
    result.body = sdp;
    result.setHeader("Content-Type", "application/sdp");
  }
  return result;
}
function dialogRequest(method: string, cseq = 2, body = SDP, reverse = false) {
  const result = sipRequest({
    method,
    cseq,
    body,
    branch: "z9hG4bK-" + method + cseq,
  });
  result.setHeader(
    "From",
    `<sip:a@pbx.test>;tag=${reverse ? "callee" : "caller"}`,
  );
  result.setHeader(
    "To",
    `<sip:b@pbx.test>;tag=${reverse ? "caller" : "callee"}`,
  );
  return result;
}
async function establish(f: ReturnType<typeof fixture>) {
  const invite = sipRequest({ body: SDP });
  await f.media.request(invite, context);
  await f.media.response(response(invite), invite, context);
  return invite;
}

describe("opt-in media configuration and NG codec", () => {
  it("does not require or parse engine settings by default", () => {
    vi.stubEnv("MEDIA_MODE", "");
    vi.stubEnv("RTPENGINE_PORT", "invalid");
    const value = new Config();
    expect(value.MEDIA_MODE).toBe("passthrough");
    expect(value.RTPENGINE).toBeUndefined();
  });
  it("requires explicit engine host and validates bounds when enabled", () => {
    vi.stubEnv("MEDIA_MODE", "rtpengine");
    vi.stubEnv("RTPENGINE_HOST", "");
    expect(() => new Config()).toThrow("RTPENGINE_HOST");
    vi.stubEnv("RTPENGINE_HOST", "engine");
    expect(new Config().RTPENGINE).toMatchObject({
      host: "engine",
      port: 2223,
    });
    vi.stubEnv("RTPENGINE_RETRIES", "20");
    expect(() => new Config()).toThrow("RTPENGINE_RETRIES");
  });
  it("rejects invalid modes and templates", () => {
    vi.stubEnv("MEDIA_MODE", "rtpproxy");
    expect(() => new Config()).toThrow("MEDIA_MODE");
    vi.stubEnv("MEDIA_MODE", "rtpengine");
    vi.stubEnv("RTPENGINE_HOST", "engine");
    vi.stubEnv("RTPENGINE_EXTERNAL_TEMPLATE", "unsafe\n");
    expect(() => readRtpengineConfiguration("rtpengine")).toThrow();
  });
  it("round trips UTF8, nested values and prototype-looking keys safely", () => {
    const message = JSON.parse(
      '{"command":"offer","sdp":"é","nested":[1,{"__proto__":"safe"}]}',
    );
    const result = decode(encode(message));
    expect(result).toEqual(message);
    expect(Object.getPrototypeOf(result)).toBeNull();
  });
  it.each([
    "d1:ai01ee",
    "d1:a1:x1:a1:ye",
    "d1:al1:xe",
    "d1:a999:x",
    "d1:a1:xee",
    "li1ee",
  ])("rejects malformed or non-dictionary envelope %s", (packet) =>
    expect(() => decode(Buffer.from(packet))).toThrow(),
  );
});

describe("real UDP NG control boundary", () => {
  async function engine(
    handler: (
      packet: Buffer,
      peer: dgram.RemoteInfo,
      socket: dgram.Socket,
    ) => void,
  ) {
    const socket = dgram.createSocket("udp4");
    socket.on("message", (p, r) => handler(p, r, socket));
    socket.bind(0, "127.0.0.1");
    await once(socket, "listening");
    cleanup.push(() => socket.close());
    const client = new RtpengineClient({
      ...config,
      port: socket.address().port,
    });
    cleanup.push(() => client.close());
    return client;
  }
  it("matches cookies, ignores unsolicited replies, and retries with the identical cookie", async () => {
    const packets: Buffer[] = [];
    const client = await engine((packet, peer, socket) => {
      packets.push(packet);
      const split = packet.indexOf(32);
      expect(decode(packet.subarray(split + 1)).command).toBe("ping");
      socket.send(
        Buffer.from("00000000000000000000000000000000 d6:result4:ponge"),
        peer.port,
        peer.address,
      );
      if (packets.length === 2)
        socket.send(
          Buffer.concat([
            packet.subarray(0, split + 1),
            encode({ result: "pong" }),
          ]),
          peer.port,
          peer.address,
        );
    });
    await expect(client.request({ command: "ping" })).resolves.toMatchObject({
      result: "pong",
    });
    expect(packets).toHaveLength(2);
    expect(packets[0]).toEqual(packets[1]);
  });
  it("bounds pending requests and rejects all waiters on shutdown", async () => {
    const client = await engine(() => {});
    const first = client.request({ command: "ping" }),
      second = client.request({ command: "ping" });
    const checks = Promise.all([
      expect(first).rejects.toBeInstanceOf(MediaError),
      expect(second).rejects.toBeInstanceOf(MediaError),
    ]);
    await expect(client.request({ command: "ping" })).rejects.toBeInstanceOf(
      MediaError,
    );
    client.close();
    await checks;
  });
  it("does not expose daemon errors containing keys or SDP", async () => {
    const client = await engine((packet, peer, socket) => {
      const split = packet.indexOf(32);
      socket.send(
        Buffer.concat([
          packet.subarray(0, split + 1),
          encode({ result: "error", "error-reason": "secret-sdp-key" }),
        ]),
        peer.port,
        peer.address,
      );
    });
    await expect(client.request({ command: "offer" })).rejects.toThrow(
      "Media processing failed",
    );
  });
});

describe("generic RTPengine media lifecycle", () => {
  it("checks rollback support before enabling SIP listeners and deletes its probe", async () => {
    const f = fixture();
    await f.media.initialize();
    expect(f.request.mock.calls.map(([m]) => m.command)).toEqual([
      "ping",
      "offer",
      "answer",
      "offer",
      "rollback",
      "delete",
    ]);
  });
  it("rewrites offer, early answer, final answer and deduplicates final retransmissions", async () => {
    const f = fixture(),
      invite = sipRequest({ body: SDP });
    await f.media.request(invite, context);
    expect(invite.body).toBe(REWRITTEN);
    await f.media.response(response(invite, 183), invite, context);
    const final = response(invite);
    await f.media.response(final, invite, context);
    const count = f.request.mock.calls.length;
    await f.media.response(response(invite), invite, context);
    expect(f.request).toHaveBeenCalledTimes(count);
    expect(final.body).toBe(REWRITTEN);
    expect(f.request.mock.calls[0]![0]).toMatchObject({
      command: "offer",
      direction: ["external", "internal"],
      flags: ["SIP source address", "strict source", "recrypt", "track state"],
      "received-from": ["IP4", "198.51.100.1"],
    });
  });
  it("uses separate destination templates for phones and PBXs", async () => {
    const f = fixture();
    f.media.close();
    const media = new RtpengineMedia(
      { request: f.request, close: () => {} },
      {
        ...config,
        externalTemplate: "secure-phone",
        internalTemplate: "secure-pbx",
      },
      createTestLogger(),
    );
    cleanup.push(() => media.close());
    const invite = sipRequest({ body: SDP });
    await media.request(invite, context);
    await media.response(response(invite), invite, context);
    expect(f.request.mock.calls[0]![0].template).toBe("secure-pbx");
    expect(f.request.mock.calls[1]![0].template).toBe("secure-phone");
  });
  it("keeps identical SIP call IDs isolated by trusted PBX scope", async () => {
    const f = fixture();
    await f.media.request(sipRequest({ body: SDP }), context);
    await f.media.request(sipRequest({ body: SDP }), {
      ...context,
      scope: "other.test",
    });
    expect(f.request.mock.calls[0]![0]["call-id"]).not.toBe(
      f.request.mock.calls[1]![0]["call-id"],
    );
    await expect(
      f.media.request(sipRequest({ body: SDP }), {
        ...context,
        scope: "third.test",
      }),
    ).rejects.toBeInstanceOf(MediaError);
  });
  it("handles a final late offer with its SDP answer in ACK", async () => {
    const f = fixture(),
      invite = sipRequest();
    await f.media.request(invite, context);
    await f.media.response(response(invite), invite, context);
    const ack = dialogRequest("ACK", 1);
    await f.media.request(ack, context);
    expect(f.request.mock.calls.map(([m]) => m.command)).toEqual([
      "offer",
      "answer",
    ]);
    expect(f.request.mock.calls[1]![0]).toMatchObject({
      "from-tag": "callee",
      "to-tag": "caller",
    });
  });
  it("matches reliable early late offers to PRACK RAck", async () => {
    const f = fixture(),
      invite = sipRequest();
    await f.media.request(invite, context);
    const early = response(invite, 183);
    early.setHeader("RSeq", "9");
    early.setHeader("Require", "100rel");
    await f.media.response(early, invite, context);
    const prack = dialogRequest("PRACK");
    prack.setHeader("RAck", "9 1 INVITE");
    await f.media.request(prack, context);
    expect(f.request.mock.calls.at(-1)![0]).toMatchObject({
      command: "answer",
      "from-tag": "callee",
    });
  });
  it("rolls back rejected hold offers without deleting the established call", async () => {
    const f = fixture();
    await establish(f);
    const hold = dialogRequest("INVITE", 2, SDP + "a=inactive\r\n");
    await f.media.request(hold, context);
    await f.media.response(response(hold, 488, ""), hold, context);
    expect(f.request.mock.calls.at(-1)![0]).toMatchObject({
      command: "rollback",
      "from-tag": "caller",
      "to-tag": "callee",
    });
    expect(f.request.mock.calls.some(([m]) => m.command === "delete")).toBe(
      false,
    );
  });
  it("allows reverse-direction renegotiation and rejects concurrent offers", async () => {
    const f = fixture();
    await establish(f);
    const update = dialogRequest("UPDATE", 2, SDP, true);
    await f.media.request(update, {
      ...context,
      source: "internal",
      sourceFlow: "pbx",
      destinationFlow: "phone",
      sourceAddress: "10.0.0.2",
      destinationAddress: "198.51.100.1",
    });
    expect(f.request.mock.calls.at(-1)![0]).toMatchObject({
      command: "offer",
      "from-tag": "callee",
      "to-tag": "caller",
    });
    await expect(
      f.media.request(dialogRequest("INVITE", 3), context),
    ).rejects.toMatchObject({ status: 491 });
  });
  it("cleans up failed initial authentication, BYE and transport failures", async () => {
    const f = fixture(),
      invite = sipRequest({ body: SDP });
    await f.media.request(invite, context);
    await f.media.response(response(invite, 401, ""), invite, context);
    expect(f.request.mock.calls.at(-1)![0].command).toBe("delete");
    await establish(f);
    await f.media.request(dialogRequest("BYE", 2, ""), context);
    expect(f.request.mock.calls.at(-1)![0]).toMatchObject({
      command: "delete",
      "to-tag": "callee",
    });
  });
  it("rejects multipart or encoded media instead of leaking original SDP", async () => {
    const f = fixture(),
      invite = sipRequest({ body: SDP });
    invite.setHeader("Content-Type", "multipart/mixed;boundary=x");
    await expect(f.media.request(invite, context)).rejects.toMatchObject({
      status: 415,
    });
    expect(f.request).not.toHaveBeenCalled();
  });
  it("supports explicit legacy-engine mode without advertising safe renegotiation", async () => {
    const f = fixture();
    f.media.close();
    const media = new RtpengineMedia(
      { request: f.request, close: () => {} },
      { ...config, renegotiation: "reject" },
      createTestLogger(),
    );
    cleanup.push(() => media.close());
    await media.initialize();
    expect(f.request.mock.calls.map(([m]) => m.command)).toEqual(["ping"]);
    const invite = sipRequest({ body: SDP });
    await media.request(invite, context);
    await media.response(response(invite), invite, context);
    await expect(
      media.request(dialogRequest("INVITE", 2), context),
    ).rejects.toMatchObject({ status: 488 });
    expect(
      f.request.mock.calls.filter(([m]) => m.command === "offer"),
    ).toHaveLength(1);
  });
  it("isolates forked late offers and answers each participant with the correct tags", async () => {
    const f = fixture(),
      invite = sipRequest();
    await f.media.request(invite, context);
    await f.media.response(response(invite), invite, context);
    const second = response(invite);
    second.setHeader("To", "<sip:b@pbx.test>;tag=second");
    await f.media.response(second, invite, context);
    await f.media.request(dialogRequest("ACK", 1), context);
    const ack = dialogRequest("ACK", 1);
    ack.setHeader("To", "<sip:b@pbx.test>;tag=second");
    await f.media.request(ack, context);
    expect(
      f.request.mock.calls
        .filter(([m]) => m.command === "answer")
        .map(([m]) => m["from-tag"]),
    ).toEqual(["callee", "second"]);
  });
  it("does not let a different phone flow reuse an existing call identity", async () => {
    const f = fixture();
    await establish(f);
    await expect(
      f.media.request(dialogRequest("INVITE", 2), {
        ...context,
        sourceFlow: "another-phone",
      }),
    ).rejects.toMatchObject({ status: 481 });
  });
  it("preserves a non-SDP MESSAGE body when media control is enabled", async () => {
    const f = fixture(),
      message = sipRequest({ method: "MESSAGE", body: "hello" });
    message.setHeader("Content-Type", "text/plain");
    await f.media.request(message, context);
    expect(message.body).toBe("hello");
    expect(f.request).not.toHaveBeenCalled();
  });
  it("forwards BYE even if control cleanup fails and frees local session capacity", async () => {
    const f = fixture();
    await establish(f);
    f.request.mockRejectedValueOnce(new MediaError());
    await f.media.request(dialogRequest("BYE", 2, ""), context);
    await expect(
      f.media.request(sipRequest({ body: SDP }), context),
    ).resolves.toBeUndefined();
  });
  it("can reject plaintext offers and plaintext rewritten answers per media side", async () => {
    const f = fixture();
    f.media.close();
    const media = new RtpengineMedia(
      { request: f.request, close: () => {} },
      { ...config, externalRequireSrtp: true },
      createTestLogger(),
    );
    cleanup.push(() => media.close());
    await expect(
      media.request(sipRequest({ body: SDP }), context),
    ).rejects.toMatchObject({ status: 488 });
    expect(f.request).not.toHaveBeenCalled();
    const invite = sipRequest({ body: SDP.replace("RTP/AVP", "RTP/SAVP") });
    await media.request(invite, context);
    await expect(
      media.response(response(invite), invite, context),
    ).rejects.toMatchObject({ status: 488 });
  });
  it("expires abandoned sessions and releases their pool capacity", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.media.request(sipRequest({ body: SDP }), context);
    await vi.advanceTimersByTimeAsync(65000);
    expect(f.request.mock.calls.at(-1)![0].command).toBe("delete");
  });
});

it("does not clean up another flow’s pending media after rejecting its colliding identity", async () => {
  const f = fixture(),
    invite = sipRequest({ body: SDP });
  await f.media.request(invite, context);
  const other = { ...context, sourceFlow: "attacker" };
  await expect(
    f.media.request(sipRequest({ body: SDP }), other),
  ).rejects.toMatchObject({ status: 481 });
  await f.media.failed(invite, other);
  expect(f.request.mock.calls.some(([m]) => m.command === "delete")).toBe(
    false,
  );
});

it("does not renegotiate a late offer already answered by PRACK when the final response repeats its SDP", async () => {
  const f = fixture(),
    invite = sipRequest();
  await f.media.request(invite, context);
  const early = response(invite, 183);
  early.setHeader("RSeq", "9");
  early.setHeader("Require", "100rel");
  await f.media.response(early, invite, context);
  const prack = dialogRequest("PRACK");
  prack.setHeader("RAck", "9 1 INVITE");
  await f.media.request(prack, context);
  await f.media.response(response(invite), invite, context);
  expect(f.request.mock.calls.map(([m]) => m.command)).toEqual([
    "offer",
    "answer",
  ]);
});

describe("media integration with SIP transaction ownership", () => {
  function transaction(media: ReturnType<typeof hooks>) {
    const layer = new TransactionLayer({ media, t1: 10, t2: 40, t4: 50 });
    cleanup.push(() => layer.dispose());
    return layer;
  }
  function hooks() {
    return {
      request: vi.fn(async (m: SipMessage) => {
        if (m.body) m.body = REWRITTEN;
      }),
      response: vi.fn(async (m: SipMessage) => {
        if (m.body) m.body = REWRITTEN;
      }),
      failed: vi.fn(async () => {}),
    };
  }
  it("rewrites before first transmission, preserves rewritten retransmissions and rejects spoofed responses", async () => {
    const media = hooks(),
      layer = transaction(media),
      invite = sipRequest({ body: SDP }),
      sent = vi.fn(),
      returned = vi.fn();
    layer.receiveRequest(invite, "phone", false, returned);
    const key = layer.serverKey(invite, "phone");
    layer.forward(invite, key, "pbx", false, sent, context);
    expect(sent).not.toHaveBeenCalled();
    await flushAsync();
    expect(new SipMessage(sent.mock.calls[0]![0]).body).toBe(REWRITTEN);
    const reply = response(invite);
    layer.receiveResponse(reply, "attacker");
    await flushAsync();
    expect(media.response).not.toHaveBeenCalled();
    layer.receiveResponse(reply, "pbx");
    await flushAsync();
    expect(new SipMessage(returned.mock.calls.at(-1)![0]).body).toBe(REWRITTEN);
  });
  it("does not deliver an INVITE cancelled while engine allocation is pending", async () => {
    const media = hooks();
    let complete!: () => void;
    media.request.mockImplementation(
      () => new Promise<void>((resolve) => (complete = resolve)),
    );
    const layer = transaction(media),
      invite = sipRequest({ body: SDP }),
      sent = vi.fn(),
      returned = vi.fn();
    layer.receiveRequest(invite, "phone", true, returned);
    layer.forward(
      invite,
      layer.serverKey(invite, "phone"),
      "pbx",
      true,
      sent,
      context,
    );
    const cancel = sipRequest({ method: "CANCEL" });
    layer.receiveRequest(cancel, "phone", true, returned);
    complete();
    await flushAsync();
    expect(sent).not.toHaveBeenCalled();
    expect(media.failed).toHaveBeenCalled();
    expect(
      returned.mock.calls.map(([p]) => new SipMessage(p).getStatusCode()),
    ).toContain(487);
  });
  it("fails closed when the engine cannot allocate the offer", async () => {
    const media = hooks();
    media.request.mockRejectedValue(new MediaError());
    const layer = transaction(media),
      invite = sipRequest({ body: SDP }),
      sent = vi.fn(),
      returned = vi.fn();
    layer.receiveRequest(invite, "phone", true, returned);
    layer.forward(
      invite,
      layer.serverKey(invite, "phone"),
      "pbx",
      true,
      sent,
      context,
    );
    await flushAsync();
    expect(sent).not.toHaveBeenCalled();
    expect(new SipMessage(returned.mock.calls[0]![0]).getStatusCode()).toBe(
      503,
    );
  });
  it("never forwards an unrewritten accepted SDP when answer processing fails", async () => {
    const media = hooks();
    media.response.mockRejectedValue(new MediaError());
    const layer = transaction(media),
      invite = sipRequest({ body: SDP }),
      sent = vi.fn(),
      returned = vi.fn();
    layer.receiveRequest(invite, "phone", true, returned);
    layer.forward(
      invite,
      layer.serverKey(invite, "phone"),
      "pbx",
      true,
      sent,
      context,
    );
    await flushAsync();
    layer.receiveResponse(response(invite), "pbx");
    await flushAsync();
    expect(new SipMessage(returned.mock.calls.at(-1)![0]).getStatusCode()).toBe(
      502,
    );
    expect(sent.mock.calls.map(([p]) => new SipMessage(p).getMethod())).toEqual(
      ["INVITE", "ACK", "BYE"],
    );
  });
});

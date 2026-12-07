import { EventEmitter } from "node:events";
import { afterEach, it, expect, vi } from "vitest";
import { MemoryStore, RegistrationStore } from "../src/store";
import { TcpProxy } from "../src/proxies/TcpProxy";
import { TlsProxy } from "../src/proxies/TlsProxy";
import { UdpProxy } from "../src/proxies/UdpProxy";
import { RtpengineMedia } from "../src/media/RtpengineMedia";
import { readRtpengineConfiguration } from "../src/media/configuration";
import { type NgMessage } from "../src/media/types";
import { FakeTlsServer, FakeTlsSocket } from "./fixtures/transports";
import { createTestConfig, createTestLogger } from "./utils";
import { sipRequest, sipResponse, flushAsync } from "./fixtures/sip";
import { SipMessage } from "../src/sip";

const SDP =
  "v=0\r\no=- 1 1 IN IP4 198.51.100.10\r\ns=test\r\nc=IN IP4 198.51.100.10\r\nt=0 0\r\nm=audio 40000 RTP/AVP 0\r\n";
const CLEAN = SDP.replace(/198.51.100.10/g, "203.0.113.9");
const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).forEach((f) => f());
  vi.unstubAllEnvs();
});
class FakeUdp extends EventEmitter {
  bind(_port: number, callback: () => void) {
    callback();
  }
  send = vi.fn((_packet: Buffer, _port: number, _host: string) => {});
}
it.each(["UDP", "TCP", "TLS"] as const)(
  "anchors both SDP directions on %s after transport validation",
  async (transport) => {
    vi.stubEnv("RTPENGINE_HOST", "engine");
    const config = readRtpengineConfiguration("rtpengine")!;
    const request = vi.fn(async (_packet: NgMessage): Promise<NgMessage> => ({
      result: "ok",
      sdp: CLEAN,
    }));
    const media = new RtpengineMedia(
      { request, close: () => {} },
      config,
      createTestLogger(),
    );
    cleanup.push(() => media.close());
    const records = new MemoryStore();
    records.addRecord("pbx.internal", {
      ip: "10.0.0.2",
      udpPort: 5060,
      tcpPort: 5060,
      tlsPort: 5061,
    });
    const registrations = new RegistrationStore(),
      phone = new FakeTlsSocket(),
      pbx = new FakeTlsSocket();
    const socket = new FakeUdp();
    let server!: FakeTlsServer;
    const options = {
      media,
      tlsOptions: {},
      tlsConnect: () => {
        queueMicrotask(() =>
          pbx.emit(transport === "TLS" ? "secureConnect" : "connect"),
        );
        return pbx.asSocket();
      },
      serverFactory: (
        _options: object,
        listener: ConstructorParameters<typeof FakeTlsServer>[0],
      ) => {
        server = new FakeTlsServer(listener);
        return server.asServer();
      },
    };
    const cfg = createTestConfig({
      SIP_REGISTRATION_MODE: "path",
      SIP_TCP_PORT: 15060,
    });
    const proxy =
      transport === "UDP"
        ? new UdpProxy(records, cfg, createTestLogger(), registrations, {
            socket,
            media,
          })
        : transport === "TCP"
          ? new TcpProxy(
              records,
              cfg,
              createTestLogger(),
              registrations,
              options,
            )
          : new TlsProxy(
              records,
              cfg,
              createTestLogger(),
              registrations,
              options,
            );
    cleanup.push(() => {
      proxy.disposeTransactions();
      phone.destroy();
      pbx.destroy();
    });
    proxy.start();
    const invite = sipRequest({ body: SDP });
    if (transport === "UDP")
      socket.emit("message", invite.toBuffer(), {
        address: phone.remoteAddress,
        port: phone.remotePort,
      });
    else {
      server.accept(phone);
      phone.data(invite.toBuffer());
    }
    for (let i = 0; i < 3; i++) await flushAsync();
    const forwarded = new SipMessage(
      transport === "UDP" ? socket.send.mock.calls[0]![0] : pbx.rawWrites[0]!,
    );
    expect(forwarded.body).toBe(CLEAN);
    expect(forwarded.isValid()).toBe(true);
    const answer = sipResponse(forwarded);
    answer.body = SDP;
    answer.setHeader("Content-Type", "application/sdp");
    if (transport === "UDP")
      socket.emit("message", answer.toBuffer(), {
        address: "10.0.0.2",
        port: 5060,
      });
    else pbx.data(answer.toBuffer());
    for (let i = 0; i < 3; i++) await flushAsync();
    const delivered = new SipMessage(
      transport === "UDP"
        ? socket.send.mock.calls.at(-1)![0]
        : phone.rawWrites.at(-1)!,
    );
    expect(delivered.body).toBe(CLEAN);
    expect(delivered.isValid()).toBe(true);
    expect(request.mock.calls.map(([m]) => m.command)).toEqual([
      "offer",
      "answer",
    ]);
    expect(request.mock.calls[1]![0]["received-from"]).toEqual([
      "IP4",
      "10.0.0.2",
    ]);
  },
);

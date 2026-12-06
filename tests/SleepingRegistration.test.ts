import { afterEach, describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RegistrationService, SipMessage } from "../src/sip";
import { RegistrationStore, type RegistrationBinding } from "../src/store";
import { SqlitePushStorage } from "../src/store/persistence/SqlitePushStorage";
import { PushCoordinator } from "../src/push/PushCoordinator";
import { FakeTlsSocket } from "./fixtures/transports";
import { sipRequest, flushAsync } from "./fixtures/sip";
import { createTestLogger } from "./utils";
const WEEK = 604800000;
afterEach(() => vi.restoreAllMocks());
describe("bounded sleeping registrations", () => {
  it("keeps a disconnected stream dormant without extending its accepted lease", () => {
    let now = 1700000000000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const store = new RegistrationStore(),
      socket = new FakeTlsSocket();
    const binding: RegistrationBinding = {
      domain: "pbx.example",
      user: "201",
      id: "contact",
      clientAddress: "192.0.2.1",
      clientPort: 5061,
      transport: "TLS",
      socket: socket.asSocket(),
      expiresAt: now + WEEK,
      push: { provider: "fcm", app: "test", token: "test-device-token" },
    };
    store.upsert(binding);
    store.markDisconnected(socket.asSocket());
    expect(store.get("pbx.example", "201")).toMatchObject({
      dormant: true,
      clientAddress: "",
      clientPort: 0,
      expiresAt: now + WEEK,
    });
    expect(binding.socket).toBeUndefined();
    now += WEEK - 1;
    expect(store.get("pbx.example", "201")).toBeDefined();
    now++;
    expect(store.get("pbx.example", "201")).toBeUndefined();
  });
  it("restores a long accepted lease after restart and wakes only after a fresh registration", async () => {
    let now = 1700000000000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const dir = mkdtempSync(join(tmpdir(), "siprelay-sleep-")),
      path = join(dir, "push.sqlite");
    let first: RegistrationStore | undefined,
      second: RegistrationStore | undefined,
      coordinator: PushCoordinator | undefined;
    try {
      first = new RegistrationStore(new SqlitePushStorage(path));
      await first.initialize();
      const token = first.createFlowToken({
        domain: "pbx.example",
        user: "201",
        flow: "old-stream",
      });
      const binding: RegistrationBinding = {
        domain: "pbx.example",
        user: "201",
        id: "stable-contact",
        clientAddress: "192.0.2.1",
        clientPort: 5061,
        transport: "TLS",
        flowToken: token,
        expiresAt: now + WEEK,
        push: { provider: "fcm", app: "test", token: "test-device-token" },
      };
      first.upsert(binding);
      await first.flush();
      await first.close();
      first = undefined;
      now += 6 * 86400000;
      second = new RegistrationStore(new SqlitePushStorage(path));
      await second.initialize();
      const restored = second.getByFlowToken(token)!;
      expect(restored.dormant).toBe(true);
      expect(restored.socket).toBeUndefined();
      const sender = {
          supports: () => true,
          send: vi.fn().mockResolvedValue(undefined),
        },
        ready = vi.fn(),
        fail = vi.fn();
      coordinator = new PushCoordinator(second, sender, createTestLogger());
      coordinator.enqueue(
        sipRequest({ callId: "after-restart" }),
        "pbx",
        restored,
        { ready, fail },
      );
      expect(sender.send).toHaveBeenCalledOnce();
      expect(ready).not.toHaveBeenCalled();
      const fresh = {
        ...binding,
        dormant: false,
        clientAddress: "192.0.2.77",
        clientPort: 5099,
        socket: new FakeTlsSocket().asSocket(),
        expiresAt: now + 600000,
      };
      second.upsert(fresh);
      await flushAsync();
      expect(ready).toHaveBeenCalledWith(fresh);
      expect(fail).not.toHaveBeenCalled();
      expect(second.get("pbx.example", "201")!.expiresAt).toBe(now + 600000);
    } finally {
      coordinator?.dispose();
      await first?.close();
      await second?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("successful unregister cancels only that Contact’s held calls and prevents later revival", async () => {
    const store = new RegistrationStore(),
      coordinator = new PushCoordinator(
        store,
        { supports: () => true, send: async () => {} },
        createTestLogger(),
      );
    const binding: RegistrationBinding = {
      domain: "pbx.example",
      user: "201",
      id: "first",
      clientAddress: "192.0.2.1",
      clientPort: 5060,
      transport: "UDP",
      expiresAt: Date.now() + WEEK,
      push: { provider: "fcm", app: "test", token: "first-token" },
    };
    store.upsert(binding);
    store.upsert({
      ...binding,
      id: "second",
      push: { ...binding.push!, token: "second-token" },
    });
    const ready = vi.fn(),
      fail = vi.fn();
    coordinator.enqueue(sipRequest(), "pbx", binding, { ready, fail });
    store.remove("pbx.example", "201", "second");
    expect(fail).not.toHaveBeenCalled();
    store.remove("pbx.example", "201", "first");
    expect(fail).toHaveBeenCalledWith(480, "Temporarily Unavailable");
    store.upsert(binding);
    await flushAsync();
    expect(ready).not.toHaveBeenCalled();
    coordinator.dispose();
  });
  it("notifies explicit removals after the binding is gone and permits unsubscribing", () => {
    const store = new RegistrationStore();
    store.upsert({
      domain: "pbx.example",
      user: "201",
      id: "contact",
      clientAddress: "x",
      clientPort: 1,
      expiresAt: Date.now() + WEEK,
    });
    const removed = vi.fn((b: RegistrationBinding) =>
      expect(store.get(b.domain, b.user)).toBeUndefined(),
    );
    const unsubscribe = store.onRemoved(removed);
    store.remove("pbx.example", "201");
    expect(removed).toHaveBeenCalledOnce();
    unsubscribe();
    store.remove("pbx.example", "201");
    expect(removed).toHaveBeenCalledOnce();
  });
  it("honours global Expires: 0 when the successful response omits Contact", () => {
    const store = new RegistrationStore(),
      service = new RegistrationService(
        store,
        createTestLogger(),
        30000,
        "path",
      ),
      contact = "<sip:201@phone;transport=tcp>";
    store.upsert({
      domain: "pbx.internal",
      user: "201",
      id: "sip:201@phone;transport=tcp",
      clientAddress: "x",
      clientPort: 1,
      expiresAt: Date.now() + WEEK,
    });
    const unregister = sipRequest({
      method: "REGISTER",
      user: "201",
      callId: "global-unregister",
    });
    unregister.setHeader("Contact", contact);
    unregister.setHeader("Expires", "0");
    service.trackRequest(
      unregister,
      { address: "x", port: 1 },
      "z9hG4bK-unregister",
    );
    const response = new SipMessage(unregister.createResponse(200, "OK"));
    response.setHeader("Via", "SIP/2.0/TCP relay;branch=z9hG4bK-unregister");
    response.removeHeader("Contact");
    response.removeHeader("Expires");
    service.handleResponse(response);
    expect(store.get("pbx.internal", "201")).toBeUndefined();
  });
});

import dgram from "node:dgram";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { encode, decode } from "./bencode";
import { MediaControl, MediaError, NgMessage } from "./types";
import { RtpengineConfiguration } from "./configuration";

interface Pending {
  resolve(value: NgMessage): void;
  reject(error: MediaError): void;
  packet: Buffer;
  attempts: number;
  timer?: NodeJS.Timeout;
}
/** Connected UDP pins replies to the configured engine; cookies correlate bounded retries. */
export class RtpengineClient implements MediaControl {
  private readonly socket: dgram.Socket;
  private connection?: Promise<void>;
  private readonly pending = new Map<string, Pending>();
  private closed = false;
  constructor(private readonly config: RtpengineConfiguration) {
    this.socket = dgram.createSocket(isIP(config.host) === 6 ? "udp6" : "udp4");
    this.socket.on("message", (bytes) => this.receive(bytes));
    this.socket.on("error", () => {
      for (const cookie of this.pending.keys()) this.finish(cookie, undefined);
    });
    this.socket.unref();
  }
  async request(message: NgMessage): Promise<NgMessage> {
    if (this.closed || this.pending.size >= this.config.maxPending)
      throw new MediaError();
    // Count DNS/connect waiters against the same bound as sent requests.
    const cookie = randomBytes(16).toString("hex");
    const packet = Buffer.concat([Buffer.from(`${cookie} `), encode(message)]);
    if (packet.length > 60000) throw new MediaError(488, "Not Acceptable Here");
    return new Promise<NgMessage>((resolve, reject) => {
      const pending: Pending = { resolve, reject, packet, attempts: 0 };
      this.pending.set(cookie, pending);
      pending.timer = setTimeout(
        () => this.finish(cookie, undefined),
        this.config.timeoutMs * (this.config.retries + 1),
      );
      // Keep the command alive for callers even when no SIP sockets are open (startup probe).
      void this.connect()
        .then(() => {
          if (this.pending.has(cookie)) {
            clearTimeout(pending.timer);
            this.send(cookie, pending);
          }
        })
        .catch(() => this.finish(cookie, undefined));
    });
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const cookie of this.pending.keys()) this.finish(cookie, undefined);
    try {
      this.socket.close();
    } catch {
      /* Never bound. */
    }
  }
  private connect(): Promise<void> {
    if (!this.connection)
      this.connection = new Promise<void>((resolve, reject) => {
        const failed = () => {
          this.socket.off("connect", connected);
          this.connection = undefined;
          reject(new MediaError());
        };
        const connected = () => {
          this.socket.off("error", failed);
          resolve();
        };
        this.socket.once("error", failed);
        this.socket.once("connect", connected);
        this.socket.connect(this.config.port, this.config.host);
      });
    return this.connection;
  }
  private send(cookie: string, pending: Pending): void {
    if (this.closed) {
      this.finish(cookie, undefined);
      return;
    }
    pending.attempts++;
    pending.timer = setTimeout(() => {
      if (pending.attempts <= this.config.retries) this.send(cookie, pending);
      else this.finish(cookie, undefined);
    }, this.config.timeoutMs);
    this.socket.send(pending.packet, (error) => {
      if (error) this.finish(cookie, undefined);
    });
  }
  private receive(bytes: Buffer): void {
    const space = bytes.indexOf(32);
    if (space !== 32) return;
    const cookie = bytes.subarray(0, space).toString();
    if (!this.pending.has(cookie)) return;
    try {
      this.finish(cookie, decode(bytes.subarray(space + 1)));
    } catch {
      this.finish(cookie, undefined);
    }
  }
  private finish(cookie: string, result: NgMessage | undefined): void {
    const pending = this.pending.get(cookie);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(cookie);
    if (result && (result.result === "ok" || result.result === "pong"))
      pending.resolve(result);
    else pending.reject(new MediaError()); // Never expose SDP, keys or daemon error text.
  }
}

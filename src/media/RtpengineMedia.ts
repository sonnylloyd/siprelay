import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { SipMessage } from "../sip/SipMessage";
import { Logger } from "../logging/Logger";
import { RtpengineConfiguration } from "./configuration";
import {
  MediaContext,
  MediaControl,
  MediaError,
  MediaHandler,
  NgMessage,
} from "./types";

type Side = MediaContext["source"];
interface Offer {
  id: string;
  from: string;
  to?: string;
  late: boolean;
  sdpHash?: string;
  rseq?: string;
  answered: Set<string>;
  expires: number;
}
interface Leg {
  confirmed: boolean;
}
interface Session {
  id: string;
  origin: string;
  owners: Map<string, string>;
  expires: number;
  legs: Map<string, Leg>;
  offers: Map<string, Offer>;
  cache: Map<string, string>;
  cacheBytes: number;
}
interface Queue {
  tail: Promise<unknown>;
  size: number;
}

/** Optional, transport-independent SDP lifecycle. SIP transactions still own delivery/cancellation. */
export class RtpengineMedia implements MediaHandler {
  private readonly sessions = new Map<string, Session>();
  private readonly queues = new Map<string, Queue>();
  private readonly sweep: NodeJS.Timeout;
  private closed = false;
  private ready = false;
  private initialized = false;
  private checking = false;
  constructor(
    private readonly control: MediaControl,
    private readonly config: RtpengineConfiguration,
    private readonly logger: Logger,
  ) {
    this.sweep = setInterval(() => {
      this.expire();
      void this.checkHealth();
    }, 5000);
    this.sweep.unref();
  }

  /** Probe the required rollback extension without trusting a daemon's version string. */
  async initialize(): Promise<void> {
    await this.control.request({ command: "ping" });
    if (this.config.renegotiation === "reject") {
      this.ready = true;
      this.initialized = true;
      return;
    }
    const id = `${this.config.namespace}-probe-${randomBytes(16).toString("hex")}`;
    try {
      // Reserve a small transient probe, then release it before accepting calls. No RTP is sent.
      const sdp =
        "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=probe\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 9 RTP/AVP 0\r\n";
      await this.control.request({
        command: "offer",
        "call-id": id,
        "from-tag": "probe-a",
        sdp,
        flags: ["track state"],
      });
      await this.control.request({
        command: "answer",
        "call-id": id,
        "from-tag": "probe-a",
        "to-tag": "probe-b",
        sdp,
      });
      await this.control.request({
        command: "offer",
        "call-id": id,
        "from-tag": "probe-a",
        "to-tag": "probe-b",
        sdp,
        flags: ["track state"],
      });
      await this.control.request({
        command: "rollback",
        "call-id": id,
        "from-tag": "probe-a",
        "to-tag": "probe-b",
      });
      this.ready = true;
      this.initialized = true;
    } finally {
      await this.control.request({
        command: "delete",
        "call-id": id,
        "from-tag": "probe-a",
        "delete-delay": 0,
      });
    }
  }

  request(message: SipMessage, context: MediaContext): Promise<void> {
    if (
      !["INVITE", "UPDATE", "PRACK", "ACK", "BYE"].includes(
        message.getMethod() ?? "",
      )
    ) {
      // Do not let an unhandled body quietly advertise a direct media path.
      if (
        message.body &&
        message
          .getFirstHeader("Content-Type")
          ?.split(";")[0]
          .trim()
          .toLowerCase() === "application/sdp"
      )
        return Promise.reject(new MediaError(415, "Unsupported Media Type"));
      return Promise.resolve();
    }
    return this.run(message, context, async (key) => {
      const method = message.getMethod()!;
      this.checkTags(message);
      let session = this.sessions.get(key);
      const existingOwner = session?.owners.get(message.getFromTag()!);
      if (existingOwner !== undefined && existingOwner !== context.sourceFlow)
        throw new MediaError(481, "Call/Transaction Does Not Exist");
      if (method === "BYE") {
        if (
          session &&
          message.getToTag() &&
          session.legs.has(
            this.legKey(message.getFromTag()!, message.getToTag()!),
          )
        ) {
          try {
            await this.deleteLeg(
              key,
              session,
              message.getFromTag()!,
              message.getToTag(),
            );
          } catch {
            this.logger.warn(
              "Media hangup cleanup failed; daemon timeouts remain active",
            );
          }
        }
        return;
      }
      const sdp = this.readSdp(message);
      if (!session) {
        if (method !== "INVITE" || message.isInDialog()) {
          if (sdp || method === "INVITE")
            throw new MediaError(481, "Call/Transaction Does Not Exist");
          return;
        }
        if (!message.getFromTag()) throw new MediaError(400, "Bad Request");
        if (this.sessions.size >= this.config.maxSessions)
          throw new MediaError();
        session = {
          id: key,
          origin: message.getFromTag()!,
          owners: new Map([[message.getFromTag()!, context.sourceFlow]]),
          expires: Date.now() + this.config.sessionTtlSeconds * 1000,
          legs: new Map(),
          offers: new Map(),
          cache: new Map(),
          cacheBytes: 0,
        };
        this.sessions.set(key, session);
      }
      const owner = session.owners.get(message.getFromTag()!);
      if (owner !== undefined && owner !== context.sourceFlow)
        throw new MediaError(481, "Call/Transaction Does Not Exist");
      if (!message.isInDialog() && session.origin !== message.getFromTag())
        throw new MediaError(482, "Loop Detected");
      if (
        !message.isInDialog() &&
        [...session.legs.values()].some((leg) => leg.confirmed)
      )
        throw new MediaError(482, "Loop Detected");
      if (
        message.isInDialog() &&
        !session.legs.has(
          this.legKey(message.getFromTag()!, message.getToTag()!),
        )
      ) {
        throw new MediaError(481, "Call/Transaction Does Not Exist");
      }
      if (method === "ACK" || method === "PRACK") {
        const late = [...session.offers.values()].find(
          (offer) =>
            offer.late &&
            offer.from === message.getToTag() &&
            offer.to === message.getFromTag() &&
            (method === "ACK"
              ? offer.rseq === undefined &&
                offer.id.startsWith(`${message.getCSeqNumber()}:INVITE:`)
              : message.getFirstHeader("RAck") ===
                `${offer.rseq} ${offer.id.split(":")[0]} INVITE`),
        );
        if (late && sdp) {
          await this.rewrite(
            session,
            message,
            context,
            "answer",
            late.from,
            late.to!,
          );
          late.answered.add(late.to!);
          return;
        }
        if (method === "ACK") {
          if (sdp) throw new MediaError(488, "Not Acceptable Here");
          return;
        }
      }
      if (
        this.config.renegotiation === "reject" &&
        message.isInDialog() &&
        (method === "INVITE" || sdp)
      )
        throw new MediaError(488, "Not Acceptable Here");
      if (!sdp) return;
      const id = this.offerId(message);
      const existing = session.offers.get(id);
      if (!existing) {
        const pending = [...session.offers.values()].some(
          (offer) =>
            offer.answered.size === 0 &&
            (!offer.to ||
              !message.getToTag() ||
              this.legKey(offer.from, offer.to) ===
                this.legKey(message.getFromTag()!, message.getToTag()!)),
        );
        if (pending) throw new MediaError(491, "Request Pending");
        if (session.offers.size >= 64) {
          const completed = [...session.offers.values()].find(
            (offer) => offer.answered.size > 0,
          );
          if (!completed) throw new MediaError();
          session.offers.delete(completed.id);
        }
        session.offers.set(id, {
          id,
          from: message.getFromTag()!,
          to: message.getToTag(),
          late: false,
          answered: new Set(),
          expires: Date.now() + 180000,
        });
      }
      await this.rewrite(
        session,
        message,
        context,
        "offer",
        message.getFromTag()!,
        message.getToTag(),
      );
    });
  }

  response(
    message: SipMessage,
    request: SipMessage,
    context: MediaContext,
  ): Promise<void> {
    return this.run(request, context, async (key) => {
      const session = this.sessions.get(key);
      if (!session) return;
      this.checkTags(message);
      const status = message.getStatusCode()!;
      const method = request.getMethod();
      if (!["INVITE", "UPDATE", "PRACK"].includes(method ?? "")) return;
      const id = this.offerId(request);
      if (status >= 300) {
        await this.rejectOffer(key, session, request);
        return;
      }
      const sdp = this.readSdp(message);
      const from = message.getFromTag()!,
        to = message.getToTag();
      if (!to || status <= 100) {
        if (sdp) throw new MediaError(488, "Not Acceptable Here");
        return;
      }
      const leg = this.legKey(from, to);
      const previous = session.legs.get(leg);
      if (!previous && session.legs.size >= 32) throw new MediaError();
      if (sdp) {
        const reversed: MediaContext = {
          ...context,
          source: this.other(context.source),
          sourceAddress: context.destinationAddress,
          destinationAddress: context.sourceAddress,
          sourceFlow: context.destinationFlow,
          destinationFlow: context.sourceFlow,
        };
        const offer = session.offers.get(id);
        if (offer && !offer.late) {
          await this.rewrite(
            session,
            message,
            reversed,
            "answer",
            offer.from,
            to,
          );
          offer.answered.add(to);
        } else {
          // Late offer in a reliable provisional response or final INVITE response.
          if (method !== "INVITE")
            throw new MediaError(488, "Not Acceptable Here");
          const rseq = message.getFirstHeader("RSeq");
          if (
            status < 200 &&
            (!rseq ||
              !/^\d+$/.test(rseq) ||
              !message
                .getHeader("Require")
                .some((v) =>
                  v.split(",").some((x) => x.trim().toLowerCase() === "100rel"),
                ))
          ) {
            throw new MediaError(488, "Not Acceptable Here");
          }
          const lateId = `${id}:late:${to}`;
          if (!session.offers.has(lateId) && session.offers.size >= 64)
            throw new MediaError();
          const previousLate = session.offers.get(lateId);
          const sdpHash = createHash("sha256")
            .update(message.body)
            .digest("hex");
          if (
            previousLate &&
            previousLate.answered.size > 0 &&
            previousLate.sdpHash !== sdpHash
          )
            throw new MediaError(488, "Not Acceptable Here");
          await this.rewrite(session, message, reversed, "offer", to, from);
          session.offers.set(lateId, {
            id: lateId,
            from: to,
            to: from,
            late: true,
            sdpHash,
            rseq: status < 200 ? rseq : undefined,
            answered: previousLate?.answered ?? new Set(),
            expires: Date.now() + 180000,
          });
        }
      }
      session.owners.set(to, context.destinationFlow);
      session.legs.set(leg, {
        confirmed:
          previous?.confirmed === true ||
          (method === "INVITE" && status >= 200),
      });
      // Retain a bounded history so retransmitted final responses remain answers, not late offers.
    });
  }

  aborted(
    request: SipMessage,
    response: SipMessage,
    context: MediaContext,
  ): Promise<void> {
    return this.run(request, context, async (key) => {
      const session = this.sessions.get(key);
      if (!session) return;
      const to = response.getToTag();
      if (to && [...session.legs.values()].some((leg) => leg.confirmed))
        await this.deleteLeg(key, session, request.getFromTag()!, to);
      else await this.deleteLeg(key, session, session.origin);
    });
  }

  failed(request: SipMessage, context: MediaContext): Promise<void> {
    if (!["INVITE", "UPDATE", "PRACK"].includes(request.getMethod() ?? ""))
      return Promise.resolve();
    return this.run(request, context, async (key) => {
      const session = this.sessions.get(key);
      if (
        session &&
        session.owners.get(request.getFromTag()!) === context.sourceFlow
      )
        await this.rejectOffer(key, session, request);
    });
  }

  get healthy(): boolean {
    return this.ready && !this.closed;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.sweep);
    this.control.close();
  }

  private async rewrite(
    session: Session,
    message: SipMessage,
    context: MediaContext,
    command: "offer" | "answer",
    from: string,
    to?: string,
  ): Promise<void> {
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          message.getFirstHeader("CSeq"),
          command,
          from,
          to,
          message.body,
        ]),
      )
      .digest("hex");
    const cached = session.cache.get(fingerprint);
    if (cached !== undefined) {
      message.body = cached;
      return;
    }
    this.checkEncryption(message.body, context.source);
    const source = context.sourceAddress.replace(/^::ffff:/, "");
    if (!isIP(source)) throw new MediaError();
    const target = this.other(context.source);
    const template =
      target === "external"
        ? this.config.externalTemplate
        : this.config.internalTemplate;
    const protocol = target === "external" ? this.config.externalProtocol : this.config.internalProtocol;
    const parameters: NgMessage = {
      ...(protocol ? { "transport protocol": protocol } : {}),
      command,
      "call-id": session.id,
      "from-tag": from,
      ...(to ? { "to-tag": to } : {}),
      sdp: message.body,
      // Never use an unauthenticated SDP connection address as a packet destination.
      flags: [
        "SIP source address",
        "strict source",
        ...(this.config.recrypt ? ["recrypt"] : []),
        ...(command === "offer" && this.config.renegotiation === "rollback"
          ? ["track state"]
          : []),
      ],
      ICE: this.config.ice,
      "received-from": [isIP(source) === 6 ? "IP6" : "IP4", source],
      ...(command === "offer"
        ? {
            direction: [this.interface(context.source), this.interface(target)],
          }
        : {}),
      ...(template ? { template } : {}),
    };
    const result = await this.control.request(parameters);
    if (
      typeof result.sdp !== "string" ||
      !/^v=0\r?\n/.test(result.sdp) ||
      Buffer.byteLength(result.sdp) > 60000
    )
      throw new MediaError();
    this.checkEncryption(result.sdp, target);
    message.body = result.sdp;
    session.cache.set(fingerprint, result.sdp);
    session.cacheBytes += Buffer.byteLength(result.sdp);
    while (session.cache.size > 32 || session.cacheBytes > 131072) {
      const oldest = session.cache.keys().next().value!;
      session.cacheBytes -= Buffer.byteLength(session.cache.get(oldest)!);
      session.cache.delete(oldest);
    }
  }

  private checkEncryption(sdp: string, side: Side): void {
    if (
      !(side === "external"
        ? this.config.externalRequireSrtp
        : this.config.internalRequireSrtp)
    )
      return;
    // Actual key negotiation/authentication belongs to RTPengine; reject clear or explicitly unauthenticated profiles.
    const media = sdp.split(/\r?\n/).filter((line) => line.startsWith("m="));
    if (
      media.some((line) => {
        const fields = line.split(/\s+/);
        return (
          fields[1] !== "0" &&
          ![
            "RTP/SAVP",
            "RTP/SAVPF",
            "UDP/TLS/RTP/SAVP",
            "UDP/TLS/RTP/SAVPF",
          ].includes(fields[2])
        );
      }) ||
      /(?:UNENCRYPTED_SRTP|UNENCRYPTED_SRTCP|UNAUTHENTICATED_SRTP)/i.test(sdp)
    )
      throw new MediaError(488, "Not Acceptable Here");
  }

  private checkTags(message: SipMessage): void {
    if (
      (message.getFromTag()?.length ?? 0) > 256 ||
      (message.getToTag()?.length ?? 0) > 256
    )
      throw new MediaError(400, "Bad Request");
  }

  private readSdp(message: SipMessage): boolean {
    if (!message.body) return false;
    if (
      message.getHeader("Content-Type").length !== 1 ||
      message
        .getFirstHeader("Content-Type")
        ?.split(";")[0]
        .trim()
        .toLowerCase() !== "application/sdp" ||
      message
        .getHeader("Content-Encoding")
        .some((v) => v.toLowerCase() !== "identity") ||
      !/^v=0\r?\n/.test(message.body)
    ) {
      throw new MediaError(415, "Unsupported Media Type");
    }
    return true;
  }

  private async rejectOffer(
    key: string,
    session: Session,
    request: SipMessage,
  ): Promise<void> {
    const offer = session.offers.get(this.offerId(request));
    if (request.isInDialog()) {
      if (offer) {
        await this.control.request({
          command: "rollback",
          "call-id": session.id,
          "from-tag": offer.from,
          "to-tag": offer.to!,
        });
        session.offers.delete(offer.id);
        session.cache.clear();
        session.cacheBytes = 0;
      }
    } else {
      // A failed initial transaction owns all early branches, never another established dialog.
      if (![...session.legs.values()].some((leg) => leg.confirmed))
        await this.deleteLeg(key, session, session.origin);
    }
  }

  private async deleteLeg(
    key: string,
    session: Session,
    from: string,
    to?: string,
  ): Promise<void> {
    try {
      await this.control.request({
        command: "delete",
        "call-id": session.id,
        "from-tag": from,
        ...(to ? { "to-tag": to } : {}),
        "delete-delay": 0,
      });
    } finally {
      if (to) {
        session.legs.delete(this.legKey(from, to));
        for (const [id, offer] of session.offers)
          if (
            offer.to &&
            this.legKey(offer.from, offer.to) === this.legKey(from, to)
          )
            session.offers.delete(id);
      }
      if (!to || session.legs.size === 0) this.sessions.delete(key);
    }
  }

  private run(
    message: SipMessage,
    context: MediaContext,
    operation: (key: string) => Promise<void>,
  ): Promise<void> {
    if (this.closed) return Promise.reject(new MediaError());
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          this.config.namespace,
          context.scope.toLowerCase(),
          message.getCallId(),
        ]),
      )
      .digest("hex");
    let queue = this.queues.get(key);
    if (!queue) {
      if (this.queues.size >= this.config.maxSessions)
        return Promise.reject(new MediaError());
      queue = { tail: Promise.resolve(), size: 0 };
      this.queues.set(key, queue);
    }
    if (queue.size >= 64) return Promise.reject(new MediaError());
    queue.size++;
    const owner = queue;
    const result = queue.tail.catch(() => {}).then(() => operation(key));
    owner.tail = result;
    void result
      .finally(() => {
        if (--owner.size === 0 && this.queues.get(key) === owner)
          this.queues.delete(key);
      })
      .catch(() => {});
    return result;
  }

  private async checkHealth(): Promise<void> {
    if (!this.initialized || this.closed || this.checking) return;
    this.checking = true;
    try {
      await this.control.request({ command: "ping" });
      this.ready = true;
    } catch {
      this.ready = false;
    } finally {
      this.checking = false;
    }
  }

  private expire(): void {
    for (const [key, session] of this.sessions) {
      const pendingExpired = [...session.offers.values()].some(
        (offer) => offer.answered.size === 0 && offer.expires <= Date.now(),
      );
      if (
        (!pendingExpired && session.expires > Date.now()) ||
        this.queues.has(key)
      )
        continue;
      this.sessions.delete(key);
      void this.control
        .request({
          command: "delete",
          "call-id": session.id,
          "from-tag": session.origin,
          "delete-delay": 0,
        })
        .catch(() => this.logger.warn("Expired media session cleanup failed"));
    }
  }
  private offerId(message: SipMessage): string {
    return `${message.getCSeqNumber()}:${message.getMethod()}:${message.getFromTag()}:${message.getToTag() ?? ""}`;
  }
  private legKey(from: string, to: string): string {
    return JSON.stringify([from, to].sort());
  }
  private other(side: Side): Side {
    return side === "external" ? "internal" : "external";
  }
  private interface(side: Side): string {
    return side === "external"
      ? this.config.externalInterface
      : this.config.internalInterface;
  }
}

import { SipMessage } from "../sip/SipMessage";

export interface MediaContext {
  /** Trusted routing scope, never taken from an arbitrary SIP header. */
  scope: string;
  source: "external" | "internal";
  sourceFlow: string;
  destinationFlow: string;
  sourceAddress: string;
  destinationAddress: string;
}
export interface MediaHandler {
  request(message: SipMessage, context: MediaContext): Promise<void>;
  response(
    message: SipMessage,
    request: SipMessage,
    context: MediaContext,
  ): Promise<void>;
  aborted?(
    request: SipMessage,
    response: SipMessage,
    context: MediaContext,
  ): Promise<void>;
  failed(request: SipMessage, context: MediaContext): Promise<void>;
}
export class MediaError extends Error {
  constructor(
    public readonly status = 503,
    public readonly reason = "Service Unavailable",
  ) {
    super("Media processing failed");
  }
}
export type NgValue = string | number | NgValue[] | { [key: string]: NgValue };
export interface NgMessage {
  [key: string]: NgValue;
}
export interface MediaControl {
  request(message: NgMessage): Promise<NgMessage>;
  close(): void;
}

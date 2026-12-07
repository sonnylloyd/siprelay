export interface RtpengineConfiguration {
  externalProtocol?: "RTP/AVP" | "RTP/SAVP";
  internalProtocol?: "RTP/AVP" | "RTP/SAVP";
  host: string;
  port: number;
  timeoutMs: number;
  retries: number;
  maxPending: number;
  maxSessions: number;
  sessionTtlSeconds: number;
  namespace: string;
  renegotiation: "rollback" | "reject";
  ice: "remove" | "force";
  externalRequireSrtp: boolean;
  recrypt: boolean;
  internalRequireSrtp: boolean;
  externalInterface: string;
  internalInterface: string;
  externalTemplate: string;
  internalTemplate: string;
}
export function readMediaMode(): "passthrough" | "rtpengine" {
  const mode = process.env.MEDIA_MODE || "passthrough";
  if (mode !== "passthrough" && mode !== "rtpengine")
    throw new Error("MEDIA_MODE must be passthrough or rtpengine");
  return mode;
}
function integer(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value =
    process.env[name] === undefined ? fallback : Number(process.env[name]);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`${name} must be an integer in ${min}..${max}`);
  return value;
}
function name(key: string, fallback: string, required = false): string {
  const value = process.env[key] ?? fallback;
  if (
    (required && !value) ||
    (value && !/^[A-Za-z0-9_.:-]{1,128}$/.test(value))
  )
    throw new Error(`Invalid ${key}`);
  return value;
}
function boolean(name: string, fallback = "0"): boolean {
  const value = process.env[name] ?? fallback;
  if (value !== "0" && value !== "1") throw new Error(`${name} must be 0 or 1`);
  return value === "1";
}
export function readRtpengineConfiguration(
  mode: string,
): RtpengineConfiguration | undefined {
  if (mode !== "rtpengine") return;
  const host = process.env.RTPENGINE_HOST ?? "";
  if (!host || host.length > 253 || !/^[A-Za-z0-9_.:-]+$/.test(host))
    throw new Error("RTPENGINE_HOST is required when media mode is rtpengine");
  const renegotiation = process.env.RTPENGINE_RENEGOTIATION ?? "rollback";
  if (renegotiation !== "rollback" && renegotiation !== "reject")
    throw new Error("RTPENGINE_RENEGOTIATION must be rollback or reject");
  const ice = process.env.RTPENGINE_ICE_MODE ?? "remove";
  if (ice !== "remove" && ice !== "force")
    throw new Error("RTPENGINE_ICE_MODE must be remove or force");
  return {
    renegotiation,
    ice,
    recrypt: boolean("RTPENGINE_RECRYPT", "1"),
    host,
    port: integer("RTPENGINE_PORT", 2223, 1, 65535),
    timeoutMs: integer("RTPENGINE_TIMEOUT_MS", 1000, 100, 10000),
    retries: integer("RTPENGINE_RETRIES", 1, 0, 3),
    maxPending: integer("RTPENGINE_MAX_PENDING", 128, 1, 4096),
    maxSessions: integer("RTPENGINE_MAX_SESSIONS", 1000, 1, 100000),
    sessionTtlSeconds: integer(
      "RTPENGINE_SESSION_TTL_SECONDS",
      86400,
      60,
      604800,
    ),
    namespace: name("RTPENGINE_NAMESPACE", "siprelay", true),
    externalRequireSrtp: boolean("RTPENGINE_EXTERNAL_REQUIRE_SRTP"),
    internalRequireSrtp: boolean("RTPENGINE_INTERNAL_REQUIRE_SRTP"),
    externalInterface: name("RTPENGINE_EXTERNAL_INTERFACE", "external", true),
    internalInterface: name("RTPENGINE_INTERNAL_INTERFACE", "internal", true),
    externalTemplate: name("RTPENGINE_EXTERNAL_TEMPLATE", ""),
    internalTemplate: name("RTPENGINE_INTERNAL_TEMPLATE", ""),
  };
}

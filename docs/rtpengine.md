# Optional RTPengine integration

SIPRelay defaults to `MEDIA_MODE=passthrough`. It opens no RTPengine control socket, performs no media startup checks and leaves SDP unchanged in this mode. RTPengine is a separately deployed service, not a new mandatory dependency. No customer-platform API, identity provider or vendor-specific database is involved.

## Enable against an existing engine

```dotenv
MEDIA_MODE=rtpengine
RTPENGINE_HOST=rtpengine-control
RTPENGINE_PORT=2223
RTPENGINE_NAMESPACE=my-relay
RTPENGINE_EXTERNAL_INTERFACE=external
RTPENGINE_INTERNAL_INTERFACE=internal
RTPENGINE_EXTERNAL_REQUIRE_SRTP=1
RTPENGINE_INTERNAL_REQUIRE_SRTP=1
```

The host must resolve to one intended engine. The NG UDP control endpoint is **private and privileged**: it is not an authenticated public API. Restrict access to the relay. The external/internal names must exist in the engine configuration. They identify the phone-facing and discovered-PBX-facing media networks, not a customer's account name.

Use authenticated SIP over TLS and upstream certificate validation for deployment, especially with SDES keys carried inside SDP. SRTP requirements are independently configurable; their generic defaults are `0` to support existing plain-RTP deployments that explicitly opt into media proxying. Enable both for an encrypted deployment. They reject active plaintext media profiles and explicitly unauthenticated/unencrypted SDES options before forwarding. RTPengine performs actual cryptographic negotiation and packet authentication; SIPRelay does not implement production SRTP cryptography.

The engine terminates media encryption on each side. This is hop-by-hop protection, not end-to-end encryption that hides audio from RTPengine/Asterisk. Keep keys and raw SDP out of logs. Apply media-network egress controls as well as ingress rules; source pinning does not replace firewall policy.

SRTP forwarding defaults to `RTPENGINE_RECRYPT=1`. This forces RTPengine to authenticate, decrypt and re-encrypt packets even when both legs use identical keys. Without it the engine can optimize to encrypted packet passthrough, which also forwards invalid packets without checking their authentication tags. Keep it enabled for the protected deployment. Disabling it is an explicit CPU/security trade-off; SRTP endpoints must still reject invalid packets themselves.

## Configuration

Only `MEDIA_MODE` is parsed for media configuration while passthrough is selected. Invalid or incomplete engine settings are rejected at startup when enabled.

| Setting                           | Default       | Purpose                                                                                     |
| --------------------------------- | ------------- | ------------------------------------------------------------------------------------------- |
| `MEDIA_MODE`                      | `passthrough` | `passthrough` or `rtpengine`                                                                |
| `RTPENGINE_HOST`                  | none          | Required DNS hostname or IP; no discovery through SIP input                                 |
| `RTPENGINE_PORT`                  | `2223`        | Connected NG UDP control port                                                               |
| `RTPENGINE_TIMEOUT_MS`            | `1000`        | Timeout per send attempt, 100–10000 ms                                                      |
| `RTPENGINE_RETRIES`               | `1`           | 0–3 retransmissions using the same command cookie                                           |
| `RTPENGINE_MAX_PENDING`           | `128`         | Bound on outstanding control requests, including connection waiters                         |
| `RTPENGINE_MAX_SESSIONS`          | `1000`        | Bound on tracked relay media sessions                                                       |
| `RTPENGINE_SESSION_TTL_SECONDS`   | `86400`       | Hard maximum tracked lifetime; align engine `final-timeout`                                 |
| `RTPENGINE_NAMESPACE`             | `siprelay`    | Stable deployment namespace for engine session identifiers                                  |
| `RTPENGINE_EXTERNAL_INTERFACE`    | `external`    | Phone-facing engine interface                                                               |
| `RTPENGINE_INTERNAL_INTERFACE`    | `internal`    | Discovered-PBX-facing engine interface                                                      |
| `RTPENGINE_EXTERNAL_TEMPLATE`     | empty         | Optional destination-side engine signaling template                                         |
| `RTPENGINE_INTERNAL_TEMPLATE`     | empty         | Optional destination-side engine signaling template                                         |
| `RTPENGINE_EXTERNAL_REQUIRE_SRTP` | `0`           | Require encrypted/authenticated profiles on the phone-facing side                           |
| `RTPENGINE_INTERNAL_REQUIRE_SRTP` | `0`           | Require encrypted/authenticated profiles on the PBX-facing side                             |
| `RTPENGINE_RECRYPT`               | `1`           | Force SRTP validation/decryption/re-encryption; `0` permits engine passthrough optimization |
| `RTPENGINE_ICE_MODE`              | `remove`      | `remove` strips ICE negotiation; `force` anchors ICE through the engine                     |
| `RTPENGINE_RENEGOTIATION`         | `rollback`    | Safe renegotiation using engine checkpoints, or `reject` for older engines                  |

Templates are trusted operator configuration in RTPengine, never values accepted from a phone. They can select destination-side DTLS/SDES and transport policies. Interface direction, source address and scoped session identity are determined by validated relay routing. Require-SRTP checks apply both to received SDP and to rewritten outgoing SDP, preventing an incompatible template from silently exposing a plaintext leg.

`ICE_MODE=remove` is intended for conventional SIP/RTP or SIP/SRTP endpoints. It prevents retained ICE candidates from selecting a direct media path. For an ICE/WebRTC deployment, select `force` and validate the actual endpoint, DTLS profile, candidates, egress restrictions and any TURN requirements. This work does not supply a TURN server or native phone SDK.

## Engine compatibility and startup

The NG protocol must support bencoded dictionaries over UDP. Default `rollback` mode additionally requires the **track-state/rollback** extension. Startup performs ping plus a small offer/answer/re-offer/rollback probe, and deletes the temporary session before starting SIP listeners. It sends no audio but temporarily needs media capacity. A daemon that cannot perform the probe fails startup rather than claiming safe renegotiation.

The example image pins upstream commit `9cdfac1a752a99e1652fc4228ae886c97666f67e` and verifies its source archive SHA-256. This is an upstream development revision reporting 27.0.0.0, chosen to exercise checkpoint/rollback support; do not assume older release tags implement that extension. Review and validate your chosen maintained release before production deployment.

For an older NG-compatible engine, explicitly select `RTPENGINE_RENEGOTIATION=reject`. Startup then needs ping only. Initial calls and late-offer answers work, but in-dialog media offers, including hold/resume re-INVITEs, are rejected with 488. Bodyless UPDATEs can still pass. This compatibility mode avoids changing an established media session without a safe rollback mechanism.

## Signaling and lifecycle

The optional handler is shared by UDP, TCP and TLS transports. Requests pass existing routing, dialog and transaction checks before media processing. Responses must match the expected peer, branch and tags before they can affect RTPengine.

- SDP offers/answers are rewritten before transmission; serialization recalculates Content-Length.
- Initial INVITE, SDP UPDATE/PRACK, early media, late offers answered in ACK or matching PRACK, and subsequent offers are handled explicitly.
- A bounded cache avoids allocating media repeatedly for retransmitted responses.
- Engine session IDs are hashes of a configured namespace, trusted routing domain and SIP Call-ID. Identical Call-IDs in different PBX domains do not share sessions.
- Dialog tags distinguish participants. Initial media participants are pinned to validated phone flows; PBX identities remain stable across transport reconnections.
- Failed renegotiation in rollback mode restores the prior engine checkpoint. BYE deletes the appropriate dialog; initial failure, routing/transport failure and abandoned negotiation cleanup release allocations.
- An INVITE canceled during asynchronous allocation is never forwarded after allocation finishes. Calls waiting for mobile push do not allocate media until transaction forwarding actually begins.
- An unavailable engine fails new media setup closed. Unrewritten SDP is never used as an automatic fallback. Hangup signaling can still proceed if media cleanup fails; daemon timeouts remain the final cleanup safeguard.

Multipart/encoded SDP is rejected rather than forwarded unmodified. This is not a transcoding policy, SIPREC integration, video acceptance certification or complete SBC implementation. Explicit limits include 32 dialog branches, 64 negotiation records, 32 cached rewrites/128 KiB per session, 256-character tags and bounded queues. Tune session limits and engine capacity to the host.

## Docker Compose

The ordinary `docker-compose.yml` does not start RTPengine and retains passthrough by default. The explicit override adds it:

```sh
export RTPENGINE_PUBLIC_ADDRESS=YOUR_PUBLIC_MEDIA_IP
export DOCKER_SOCK_GID=$(stat -c '%g' /var/run/docker.sock)
docker compose -f docker-compose.yml -f examples/rtpengine/compose.yaml up --build -d
```

Requires Docker Compose 2.33.1+ for `gw_priority`. The initial source build can take several minutes. The example runs userspace forwarding as a non-root user, without a kernel module, extra capabilities or privileged mode. The filesystem is read-only with temporary runtime files under `/tmp`.

Media ports default to UDP 20000–20999; change `RTPENGINE_PORT_MIN/MAX` consistently. They are a shared pool, not a per-PBX allocation. The control listener binds only the separate internal control-network address, with no published control port. PBX containers should join only their intended media/signaling networks, not the control network. The existing Docker watcher socket remains a separate privileged deployment consideration.

Supply TLS certificates and the appropriate SIP listener/upstream configuration separately. The override is a media deployment example, not a completed secure phone service. Point `RTPENGINE_PUBLIC_ADDRESS` at an address actually routed to the media host. Asterisk should advertise a reachable private media address, retain `direct_media=no` and use compatible SRTP settings. Remove per-PBX public RTP mappings only after verifying that every external call leg is anchored.

If a carrier connects directly to Asterisk, SIPRelay cannot rewrite that carrier leg. Route its signaling through a supported relay path, or retain a separate working carrier-media path. This change does not implement new carrier routing in the PBX.

`GET /api/health` remains liveness. `GET /api/ready` combines storage readiness and cached media-control reachability when enabled. It is not a test of actual audio quality. Control health is checked periodically, and new media operations independently fail on control errors.

## Kubernetes and recovery

The configuration uses engine addresses and named interfaces rather than Docker container IDs. A Kubernetes deployment must provide UDP exposure, reachable advertised media IPs, control NetworkPolicies and call ownership/affinity. A Service distributing successive control commands across independent engines is not safe.

This implementation maintains call/media metadata in memory. Restarting SIPRelay does not restore active dialogs or promise uninterrupted existing calls. Engine restart also loses media state unless separately engineered. Drain calls for planned updates; configure engine idle, offer and hard lifetime timeouts for orphan cleanup. Persisted mobile registrations are a separate feature and do not restore active media sessions.

## Verification

```sh
npm run typecheck
npm test
python3 scripts/check-rtpengine.py
```

The lab builds the relay and pinned engine, creates an internal Docker network with no published ports, and removes its containers/network afterwards. It uses simulated SIP/media peers representing two PBX scopes. It verifies actual UDP SIP forwarding through SIPRelay, a shared engine port pool, authenticated SRTP in both directions, rejection of an invalid SRTP packet, session cleanup and fail-closed engine failure. It uses throwaway keys and makes no carrier or push-provider requests.

Use `--skip-build --engine-image IMAGE --relay-image IMAGE` for existing images. Lab SRTP code is fixed-suite test code checked against RFC test vectors; never copy it into a phone application.

The lab does not certify real Asterisk interoperation, physical phone behavior, carrier routing, DTLS-SRTP, ICE/TURN, WAN loss or production capacity. Those require end-to-end acceptance against the selected deployment and SDK.

Protocol reference: [RTPengine NG control protocol](https://rtpengine.readthedocs.io/en/latest/ng_control_protocol.html).

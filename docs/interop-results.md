# Local Asterisk interoperability results

Run on 27 October 2026 against the dedicated `siprelay-izpbx-lab` project. Only lab containers,
custom lab extensions and local calls were used. No production server, external trunk or PSTN
call was accessed. FreePBX's administrator setup was completed by the user; inbound routes
and trunks are unnecessary for the scripted two-extension dialplan.

## Environment

- izPBX image `izdock/izpbx-asterisk:20.16.22`, actual engine **Asterisk 20.21.0**.
- Image digest `izdock/izpbx-asterisk@sha256:ffdc8ffe114a6a3845a6a2b2988a57653d719872f60a7f97db71d856b5b90b1a`.
- Database `mariadb:10.11.19`, digest `mariadb@sha256:d769e37960821dfdcf096954f6e7ac89f747e116c1bba98e48edd265dfc7deae`.
- Tested relay image ID `sha256:59360cd71f2493239fa4b4fa0e461604dafef4ba69fd7cf8c84a639799b8b156`.
- Native Linux Docker bridge, relay `172.30.231.10`, test clients on the host, PBX on the same
  isolated bridge. Relay ports 15060 UDP/TCP and 15061 TLS; PBX ports 5060 UDP/TCP and 5061 TLS.
- Independent Node wire-level probes, `SIP_REGISTRATION_MODE=path`, two random-credential
  PJSIP endpoints with opaque `phone.invalid` Contacts, AoR `support_path=yes` and endpoint
  `rewrite_contact=no`. PBX authenticates with the MD5 Digest algorithm offered by this lab.
- TLS uses a temporary private lab CA, DNS certificate names `siprelay.test` / `pbx.test`,
  relay IP SAN and upstream `sip-proxy-tls-server-name=pbx.test`. Certificate verification
  stays enabled. The CA private key is never copied into the containers.

## Live matrix

| Scenario | UDP | TCP | Verified TLS |
| --- | --- | --- | --- |
| Docker label discovery and transport route | Pass | Pass | Pass |
| Challenged REGISTER and registrar Path echo | Pass | Pass | Pass |
| Registration refresh and Contact query | Pass | Pass | Pass |
| Duplicate REGISTER final-response replay | Pass | Pass | Pass |
| INVITE / 180 / 200 / ACK / caller BYE | Pass | Pass | Pass |
| Reverse call / callee BYE | Pass | Pass | Pass |
| Busy / 486 / failure ACK | Pass | Pass | Pass |
| CANCEL / local 200 / final 487 | Pass | Pass | Pass |
| Multiple Contacts and selective unregister | Pass | Pass | Pass |
| Repeated 2xx forwarded while ACK is withheld | Pass | Pass | Pass |
| Failure final retransmitted while ACK is withheld | Pass | N/A (reliable transport) | N/A (reliable transport) |
| Final unregister and client cleanup | Pass | Pass | Pass |
| Forged answer from another phone flow rejected | Pass | Pass | Pass |
| Stolen-dialog BYE from another phone flow rejected | Pass | Pass | Pass |

TLS negative checks also pass:

- A client expecting a different relay certificate name rejects the handshake.
- A client without the private lab CA rejects the relay trust chain.
- Deliberately setting the expected upstream PBX name to `wrong.test` makes SIPRelay reject
  the PBX certificate and return **503**, rather than forward the registration. The valid
  `pbx.test` setting is restored after the negative test.

## Defect found and repaired

Asterisk retained both its registration Path route and the dialog Record-Route, sending two
identical Route entries on BYE. SIPRelay's previous single-Route restriction silently rejected
that request: the caller's BYE received 200, but the phone on the other leg never received BYE.

The relay now recognizes repeated identical local routing URIs, validates the same flow token
and consumes those local entries together. A second route with a different token, tenant or
next hop is still rejected by the ingress routing policy. Tests cover separate Route headers,
a combined comma list and differing token/tenant rejection. Both call teardown directions now
pass against real Asterisk. This does not add general multi-proxy or strict routing support.

## Lab startup finding

During restoration of the valid TLS profile, one izPBX startup failed to bring up Asterisk
and the image's watchdog stopped that PBX container. Starting the existing lab PBX again
recovered it; the complete UDP/TCP/TLS matrix then passed, including the withheld-ACK cases.
Provisioning now bounds each Docker command and overall readiness wait rather than hanging
on a stopped/unready PBX. This transient startup failure is not attributed to SIPRelay and
is not considered resolved by one successful retry: repeat startup/restart/soak validation
before relying on this exact lab image/configuration operationally. Volumes and administrator
setup were preserved throughout.

## Reproduction and automated checks

See [the lab instructions](../examples/izpbx-lab/README.md). The scripts verify the Compose
project, keep credentials private and use dedicated custom includes rather than overwriting
FreePBX-generated endpoint files. API/boot/handshake/SIP waits are bounded. Registration cleanup
runs even on a failed probe. The probes do not import SIPRelay's own parser.

The accompanying regression run passes **455 tests in 28 files**; production/test type checks,
application/container builds and Compose/shell/JavaScript syntax checks pass. Coverage thresholds
remain unchanged: **99.05% statements, 94.82% branches, 100% functions, 99.69% lines**.

## Limits

These are specific real signalling scenarios, not SIP conformance certification. They do not
validate RTP/audio quality, ICE/NAT traversal over external networks, trunks/PSTN, long-running
load/soak, the complete RFC 4475 corpus, SIPp, comprehensive packet loss/reordering, early NOTIFY,
full SIP Outbound or full RFC 8599 negotiation. Real APNs/FCM and locked/background mobile
behavior need the actual app, credentials and devices. No such mobile delivery was claimed.

## Subsequent two-PBX check

The [two-PBX routing report](multi-pbx-results.md) adds overlapping extension numbers,
concurrent matching-Call-ID calls, foreign credentials/flow-token rejection and Docker
stop/start discovery checks across `pbx.test` and `pbx-b.test`. UDP/TCP/verified-TLS checks
pass, as does continued service on PBX A while B is stopped. These lab-only additions did
not require changes to SIPRelay's production implementation.

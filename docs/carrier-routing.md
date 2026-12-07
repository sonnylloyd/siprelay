# Optional carrier routing

Carrier routing is generic and disabled unless `CARRIER_ROUTES_FILE` names an operator-managed JSON file. It makes no platform API calls and contains no DIDWW-specific code. Mount this file read-only; tenant requests must not edit it. Route-file changes require a restart and should be deployed after draining calls.

The first profile supports static, IP-authorized **TLS SIP** peers and one assigned carrier per PBX. Registration, UDP/TCP carrier signaling, arbitrary SIP forwarding, REFER and SIP proxy chains are not supported. Outbound caller IDs must match an explicit grant. Both inbound and outbound target users are telephone numbers, six to fifteen digits with an optional leading `+`; preserve the chosen format in the PBX routes. Trust uses exact source IPs (not DNS names or CIDRs), including every permitted carrier POP explicitly.

Run the carrier edge in a **separate container/network namespace from the phone relay**, with its own stable private IP and DNS certificate name. Asterisk uses the carrier relay's private IP to identify its single carrier endpoint; sharing that IP with phone traffic would misclassify extension requests. The external carrier-facing listener defaults to port 5081. Carrier mode starts only the dedicated carrier listener; the regular phone UDP/TCP/TLS listeners are disabled for that process. Attach only the necessary SIP/media network, protect the PBX side with network/firewall policy and publish only the carrier listener. Do not attach PBXs to RTPengine's control network.

Configuration:

```dotenv
CARRIER_ROUTES_FILE=/run/siprelay/carriers.json
CARRIER_TLS_PORT=5081
# Default: RTP/SAVP. Explicitly opt into unencrypted carrier RTP only when needed.
CARRIER_EXTERNAL_MEDIA_PROFILE=RTP/AVP
MEDIA_MODE=rtpengine
RTPENGINE_HOST=YOUR_PRIVATE_CONTROL_ENDPOINT
SIP_TLS_REJECT_UNAUTHORIZED=1
PROXY_IP=YOUR_CARRIER_EDGE_DNS_NAME
SIP_UDP_ENABLED=0
SIP_TCP_ENABLED=0
```

A separate-service Compose example is supplied in `examples/carrier/compose.yaml`, to combine with `docker-compose.yml` and `examples/rtpengine/compose.yaml`. It requires explicit route-file, certificate-directory and DNS settings; it does not create grants or configure a carrier. It uses the same Docker discovery labels as the phone relay. Give the carrier container a stable private address in your operator deployment and put that actual address into each PBX deployment; this example alone does not assign stable IPAM.

Supply the normal readable TLS certificate/key and CA settings. The CA bundle must trust both the private PBX certificate issuer and the carrier certificate chain. Outgoing TLS validates each PBX or carrier certificate against its configured DNS server name. Incoming carrier trust is the configured source address plus the transport/network boundary; this profile does not require mutual TLS client certificates. Outbound endpoint addresses are explicit IP literals and their TLS server names are independently verified; no packet can choose a destination address.

Example route file (documentation addresses only):

```json
{
  "peers": [
    {
      "id": "example-carrier",
      "address": "198.51.100.10",
      "port": 5061,
      "serverName": "sip.carrier.example",
      "uriHost": "sip.carrier.example",
      "inboundSources": ["198.51.100.10", "198.51.100.11"]
    }
  ],
  "grants": [
    {
      "domain": "customer-a.pbx.example",
      "carrier": "example-carrier",
      "numbers": ["441234560001"],
      "callerIds": ["441234560001"]
    }
  ]
}
```

## Optional incoming-number labels

Containers can advertise incoming numbers alongside the existing SIP discovery labels:

```yaml
services:
  pbx:
    labels:
      sip-proxy-host: customer-a.pbx.example
      sip-proxy-port-tls: '5061'
      sip-proxy-tls-server-name: customer-a.pbx.example
      sip-proxy-inbound-carrier: example-carrier
      sip-proxy-inbound-numbers: '441234560001,441234560002'
```

The carrier ID must match an operator-configured `peers[].id`. These labels do not enable a carrier listener or trust a new carrier. `CARRIER_ROUTES_FILE`, verified TLS and RTPengine configuration are still required. For inbound-only label deployments, the JSON configuration can have `"grants": []`; outbound calls still need an explicit operator grant and caller IDs.

Selection is per PBX domain:

- Both incoming labels **absent**: use that PBX's configured `grants[].numbers`, preserving existing deployments.
- Both labels **present and valid**: use the discovered numbers instead of that PBX's configured incoming numbers. Other PBXs without labels retain their own fallback.
- Either label present but empty, missing its partner, malformed, duplicated internally, lacking a TLS route, or naming an unknown carrier: reject the affected incoming route. Do not silently use the old configuration for that PBX.

Numbers are comma-separated, whitespace-trimmed and use the same six-to-fifteen-digit format, with an optional leading `+`. Matching preserves `+` exactly. A number claimed by multiple containers or by a labelled PBX and another PBX's configuration fallback is rejected for that carrier; discovery order never chooses the winner. An invalid partial assignment advertising the same number also blocks that number. Duplicate PBX domains are blocked for inbound routing while more than one container owns the domain, including a mixture of labelled and unlabelled containers.

The watcher reads labels on its initial snapshot, start/restart events and explicit reconciliation. Stop/removal events remove only that container's claims, so a late stop event cannot delete its replacement's claims. Conflicting numbers become routable after the competing claim is removed and a valid target remains. Number-only changes are refreshed even if the SIP IP/port did not change. A failed Docker listing retains the last snapshot; it does not trigger a fallback to configuration.

Docker labels require container recreation to change. Drain calls before planned replacement. These labels are operator-owned deployment metadata generated from your provisioning source of truth; customers must not directly control Docker labels. Removing both labels intentionally restores the configured fallback, so keep any fallback numbers accurate. Labels grant **incoming routing only**; the existing JSON grants continue to control outbound carrier selection and caller IDs.

The routing layer consumes the generic `InboundNumberSource` interface. Docker populates its shared registry; a future Kubernetes or configuration adapter can supply assignments without changing SIP routing.

PBX domains must already exist in the relay's record store/discovery and have distinct namespace addresses. Initial Request-URIs accept only number users and optional `transport=tls`/`user=phone` parameters; URI header queries, `maddr` next hops and transport downgrades are rejected. Incoming Request-URIs must use `PROXY_IP` as their host and an assigned DID as their user. Outgoing Request-URIs must target the assigned peer's `uriHost` and use an authorized From caller ID. PBX source identity is the trusted discovered container IP; protect discovery and the private network. Untrusted identity claims are stripped rather than forwarded to the carrier. Optional outbound Digest authentication stays between Asterisk and its assigned carrier over verified TLS; the relay never stores a trunk password. Incoming Authorization headers are stripped. Calls and dialog controls are pinned to their observed TLS flows and tags; reconnecting a socket does not migrate an active dialog. Established routes have a bounded lifetime (24 hours), pending routes 180 seconds, and completed BYE routes 32 seconds.

The carrier media handler uses a separate namespace/policy from phone media. Its PBX leg is always SDES-SRTP; its carrier leg is explicitly RTP/AVP or RTP/SAVP. Both use the existing RTPengine interfaces, lifecycle, strict source handling, transaction validation and capacity limits. All peers on one carrier edge share the selected carrier media profile; use separate instances for different profiles. RTP/AVP is unencrypted on the carrier leg, even though SIP uses TLS. A carrier with separate signaling/media hosts still needs an explicitly reviewed media-source policy; the current SIP-source anchoring must not simply be disabled to make a live carrier work.

The two-PBX simulated carrier lab is in the sibling PBX repository:

```sh
python3 scripts/check-private-media.py --carrier
```

It creates an isolated fake TLS/RTP carrier and separate carrier relay, tests real Asterisk Apply and both calling directions, and leaves DIDWW and live services untouched. It is local protocol acceptance, not carrier certification or production deployment automation. Carrier grants are operator-managed in this phase; ordering/provisioning synchronization with a dashboard is future work.

## Validate Docker number discovery

With dependencies installed and a local Node Docker image available:

```sh
npm run build
node scripts/check-number-labels.cjs
```

The default fixture image is `node:22-alpine`; `SIPRELAY_LABEL_TEST_IMAGE` can select another locally available image with Node. The script does not pull an image. It creates an internal disposable network and simple containers with real Docker labels, then exercises the actual watcher and incoming router. It checks label override, configuration fallback, conflict rejection, stop-event recovery and container replacement, and removes its resources. It filters Docker snapshots/events to its own unique lab label. No host ports, SIP carrier calls or existing-service changes are involved. This discovery check is separate from the two-PBX media acceptance lab above.

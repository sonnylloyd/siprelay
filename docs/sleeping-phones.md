# Sleeping phones: registration-led operation

SIPRelay remains a generic SIP proxy. No vendor dashboard API is required. A phone authenticates with its registrar through SIPRelay; only an accepted REGISTER creates or refreshes its push binding. Push parameters follow the SIP URI vocabulary from [RFC 8599](https://www.rfc-editor.org/rfc/rfc8599.html); this implementation is a bounded registration strategy, not a claim of complete RFC 8599 compliance.

## Lifecycle

1. The phone registers through SIPRelay with `Supported: path` and Contact URI parameters `pn-provider`, `pn-param`, `pn-prid`. Use the provider/app mapping described in the existing deployment configuration.
2. Request a long but finite registration, for example `Expires: 604800` (seven days). The registrar decides the accepted lifetime. Read the matching Contact's `expires` value from the successful response; never assume the requested duration was granted.
3. A closed TCP/TLS connection makes its accepted bindings dormant. It does not unregister the phone or extend their lifetime. A call to the valid Path flow can trigger a push.
4. On a call push, reconnect and send a fresh authenticated REGISTER with the same Contact URI and push parameters. SIPRelay waits for registrar acceptance before releasing the held INVITE to the new connection.
5. Refresh while the OS permits execution, including foreground launch. Handle challenges, retries and accepted shorter lifetimes. No maintenance VoIP pushes or guaranteed background refresh are assumed.
6. At accepted expiry the binding is unusable. A phone that has not refreshed for longer than its lease is not guaranteed reachable. Indefinite sleeping reachability requires a separate registrar/routing design.

Explicit successful unregister removes the binding and fails its held call; later push completion or registration does not resurrect that call. CANCEL remains controlled by SIPRelay's transaction layer, including cancellation during wake-up. A canceled call must not ring later.

## Registrar configuration (Asterisk example)

On the endpoint use `rewrite_contact=no`. On its AOR:

```ini
max_contacts=1
remove_existing=yes
support_path=yes
maximum_expiration=604800
default_expiration=604800
qualify_frequency=0
```

Disabling qualification avoids treating an intentionally sleeping phone as unavailable. This example permits one Contact per endpoint; it does not implement multi-device credentials or fanout. Existing desk phones can retain their normal configuration. Confirm that Asterisk stores the Contact and Path, and routes calls through the relay.

SIPRelay currently forwards using the same supported transport towards the registrar: validate TCP or TLS end to end. Do not assume a TLS phone can use a UDP-only PBX. Use TLS for a production native deployment after configuring certificates and validating the actual SDK and transport path. SIP signaling does not establish or secure RTP; NAT/media/SRTP require separate validation.

## Persistence and recovery

Memory-only storage loses sleeping bindings on restart. Configure durable SQLite or MySQL storage using [push storage](push-storage.md), including its signing-key and backup guidance. Preserve both binding records and the signing key, and retain the externally reachable relay address used in Path. Restored entries are dormant: sockets and IP/port flows are not restored. The original accepted expiration is retained. Asynchronous persistence has a crash window; test recovery for the chosen backend. Persistence is not automatic active-call failover or multi-node coordination.

A SIPRelay restart recovery test does not prove Asterisk restart recovery. Ensure registrar Contact/Path persistence or arrange authenticated re-registration after registrar loss. Never manufacture fresh registrar acceptance from a saved relay record.

## Phone implementation handover

- Keep the Contact URI stable across reconnects. The current binding identity is that URI; `+sip.instance` alone does not replace it. Percent-encode push URI values correctly.
- Wait for the successful fresh REGISTER before treating a woken connection as ready. A push is a wake hint, not an accepted SIP call; follow SIP INVITE/CANCEL and call state.
- On token rotation, explicitly unregister the old Contact and register the replacement; otherwise the old URI can remain until expiry. On logout attempt `Expires: 0` while credentials are usable and remove local tokens/credentials. Backend account revocation must separately disable SIP credentials: revoking an HTTP session alone does not revoke SIP.
- Store credentials in OS secure storage. Never embed provider signing credentials. APNs/FCM credentials stay on the relay server.
- iOS implementation must follow [Apple's PushKit/CallKit requirements](https://developer.apple.com/documentation/pushkit/responding-to-voip-notifications-from-pushkit). Android needs its native incoming-call and background-execution integration. Real devices must validate lock screen, suspended/terminated process, network changes, push delay, token changes, cancellation and audio. OS force-stop and delivery restrictions must be tested explicitly.
- Desktop can normally maintain its SIP connection and refresh timers; do not assume mobile background execution behaves the same way.

The [isolated lab](../examples/sleeping-phone-lab/README.md) tests real registrar signaling with a simulated phone and push sender. It does not test Apple/Google delivery, native UI, microphone/audio or RTP.

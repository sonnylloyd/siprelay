# Carrier-free sleeping phone lab

From the SIPRelay repository, with Python 3 and Docker:

```sh
python3 scripts/check-sleeping-phones.py
```

This builds SIPRelay and an Asterisk image, then creates a temporary **internal** Docker network. No host SIP/HTTP ports, real trunks or push-provider credentials are used. Containers and temporary configuration are removed on completion or failure. A fake phone authenticates with real Asterisk, requests a seven-day registration, disconnects, survives a relay process restart, reconnects on a simulated call push and unregisters. Its busy response ends the test call; no media is exercised.

For existing images:

```sh
python3 scripts/check-sleeping-phones.py --skip-build --asterisk-image your-asterisk-image --relay-image siprelay:sleep-lab
```

The Asterisk image must provide the Asterisk binary and modules. The lab replaces its entrypoint. `--asterisk-config /absolute/test/config` accepts test-only `pjsip.conf` and `extensions.conf`: endpoint 201, matching TCP transport and `Local/201@from-internal` must exist. Supply its throwaway secret through `LAB_SIP_PASSWORD`; never use live credentials or carrier configuration. The default configuration generates a random secret.

`phone-lab.cjs` is a protocol test double, not a native application or production server. The lab proves signaling and relay storage recovery only. See [sleeping phones](../../docs/sleeping-phones.md) for lifetime limits and native-device acceptance work.

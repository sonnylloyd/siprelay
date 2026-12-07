import { InboundNumberSource } from './InboundNumberRegistry';
import { readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { IRecordStore, IPValue } from '../store';
import { SipMessage } from '../sip/SipMessage';
import { parseSipUri } from '../sip/SipUri';

export interface CarrierPeer {
  id: string;
  address: string;
  port: number;
  serverName: string;
  uriHost: string;
  inboundSources: string[];
}
export interface CarrierGrant {
  domain: string;
  carrier: string;
  numbers: string[];
  callerIds: string[];
}
export interface CarrierConfiguration {
  peers: CarrierPeer[];
  grants: CarrierGrant[];
}
export interface CarrierRoute {
  scope: string;
  domain: string;
  source: 'external' | 'internal';
  target: IPValue;
}
const host = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const number = /^\+?[1-9][0-9]{5,14}$/;
const normalIp = (ip: string) => ip.replace(/^::ffff:/, '');

/** Operator-owned carrier trust. Validated discovery may supply incoming number ownership. */
export function parseCarrierConfiguration(
  value: unknown,
): CarrierConfiguration {
  if (!value || typeof value !== 'object')
    throw new Error('Invalid carrier routing configuration');
  const c = value as CarrierConfiguration;
  if (
    !Array.isArray(c.peers) ||
    !c.peers.length ||
    c.peers.length > 100 ||
    !Array.isArray(c.grants) ||
    c.grants.length > 10000
  )
    throw new Error('Invalid carrier routing limits');
  const ids = new Set<string>(),
    sources = new Set<string>(),
    domains = new Set<string>(),
    dids = new Set<string>();
  for (const p of c.peers) {
    if (
      !p ||
      typeof p.id !== 'string' ||
      !/^[a-z0-9_-]{1,64}$/.test(p.id) ||
      ids.has(p.id) ||
      !isIP(p.address) ||
      !Number.isInteger(p.port) ||
      p.port < 1 ||
      p.port > 65535 ||
      typeof p.serverName !== 'string' ||
      !host.test(p.serverName) ||
      isIP(p.serverName) ||
      typeof p.uriHost !== 'string' ||
      !host.test(p.uriHost) ||
      !Array.isArray(p.inboundSources) ||
      !p.inboundSources.length ||
      p.inboundSources.length > 1000
    )
      throw new Error('Invalid carrier peer');
    ids.add(p.id);
    for (const ip of p.inboundSources) {
      if (typeof ip !== 'string' || !isIP(ip) || sources.has(normalIp(ip)))
        throw new Error('Invalid or overlapping carrier source');
      sources.add(normalIp(ip));
    }
  }
  for (const g of c.grants) {
    if (
      !g ||
      typeof g.domain !== 'string' ||
      !host.test(g.domain) ||
      domains.has(g.domain) ||
      !ids.has(g.carrier) ||
      !Array.isArray(g.numbers) ||
      !g.numbers.length ||
      g.numbers.length > 10000 ||
      !Array.isArray(g.callerIds) ||
      !g.callerIds.length ||
      g.callerIds.length > 10000
    )
      throw new Error('Invalid carrier PBX grant');
    domains.add(g.domain);
    for (const n of g.numbers) {
      const key = g.carrier + ':' + n;
      if (typeof n !== 'string' || !number.test(n) || dids.has(key))
        throw new Error('Invalid or duplicate carrier DID');
      dids.add(key);
    }
    if (g.callerIds.some((n) => typeof n !== 'string' || !number.test(n)))
      throw new Error('Invalid carrier caller ID');
  }
  return c;
}
export function readCarrierConfiguration(): CarrierConfiguration | undefined {
  const file = process.env.CARRIER_ROUTES_FILE;
  if (!file) return;
  if (statSync(file).size > 1048576)
    throw new Error('Carrier route file exceeds 1 MiB');
  return parseCarrierConfiguration(JSON.parse(readFileSync(file, 'utf8')));
}
export class CarrierRouting {
  constructor(
    private readonly configuration: CarrierConfiguration,
    private readonly records: IRecordStore,
    private readonly inboundNumbers?: InboundNumberSource,
  ) {}
  resolve(
    message: SipMessage,
    address: string,
    proxyHost: string,
  ): CarrierRoute | undefined {
    const uri = message.startLine.split(/\s+/)[1] ?? '';
    // Do not pass URI-supplied next hops, header queries or transport downgrades to a carrier.
    if (
      !/^sips?:\+?[1-9][0-9]{5,14}@[a-z0-9.-]+(?::[0-9]{1,5})?(?:;(?:transport=tls|user=phone))*$/i.test(
        uri,
      )
    )
      return;
    const ip = normalIp(address);
    const peers = this.configuration.peers.filter((p) =>
      p.inboundSources.some((source) => normalIp(source) === ip),
    );
    const pbxs = Object.entries(this.records.getAllRecords()).filter(
      ([, p]) => normalIp(p.ip) === ip,
    );
    // PBXs must have distinct namespace addresses, and must never share an address with a carrier.
    if ((peers.length && pbxs.length) || pbxs.length > 1) return;
    const user = message.getTargetUser();
    if (!user || !number.test(user)) return;
    if (
      peers.length === 1 &&
      message.getTargetHost() === proxyHost.toLowerCase()
    ) {
      const domain = this.inboundDomain(peers[0].id, user);
      const target = domain ? this.records.getRecord(domain) : undefined;
      if (domain && target?.tlsPort)
        return {
          scope: `carrier:${peers[0].id}:${domain}`,
          domain,
          source: 'external',
          target,
        };
    }
    if (pbxs.length === 1) {
      const grant = this.configuration.grants.find(
        (g) => g.domain === pbxs[0][0],
      );
      const peer =
        grant && this.configuration.peers.find((p) => p.id === grant.carrier);
      const caller = parseSipUri(message.getFirstHeader('From') ?? '')?.user;
      // Caller-supplied asserted identities are removed by the transport before leaving the trust boundary.
      if (
        grant &&
        peer &&
        message.getTargetHost() === peer.uriHost &&
        caller &&
        grant.callerIds.includes(caller)
      )
        return {
          scope: `carrier:${peer.id}:${grant.domain}`,
          domain: grant.domain,
          source: 'internal',
          target: {
            ip: peer.address,
            tlsPort: peer.port,
            tlsServerName: peer.serverName,
          },
        };
    }
  }
  private inboundDomain(carrier: string, number: string): string | undefined {
    const discovered = this.inboundNumbers?.getAssignments() ?? [];
    const labelledDomains = new Set(
      discovered.map((assignment) => assignment.domain),
    );
    const claims = discovered.filter((assignment) => {
      const knownCarrier = this.configuration.peers.some(
        (peer) => peer.id === assignment.carrier,
      );
      // A partial/unknown carrier label cannot silently hand its advertised DID to a different PBX.
      return (
        (assignment.carrier === carrier || !knownCarrier) &&
        assignment.numbers.includes(number)
      );
    });
    const fallback = this.configuration.grants.filter(
      (grant) =>
        !labelledDomains.has(grant.domain) &&
        grant.carrier === carrier &&
        grant.numbers.includes(number),
    );
    // Include individual container claims, even if two containers publish the same domain.
    if (claims.length + fallback.length !== 1) return;
    const domain = claims.length
      ? claims[0].valid && claims[0].carrier === carrier
        ? claims[0].domain
        : undefined
      : fallback[0].domain;
    return domain && !this.inboundNumbers?.isDomainAmbiguous?.(domain)
      ? domain
      : undefined;
  }
}

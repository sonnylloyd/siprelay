import { ProxyInitializer } from '../src/bootstrap/ProxyInitializer';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CarrierRouting,
  parseCarrierConfiguration,
} from '../src/carrier/CarrierRouting';
import { MemoryStore, RegistrationStore } from '../src/store';
import { SipMessage } from '../src/sip';
import { TlsProxy } from '../src/proxies/TlsProxy';
import { FakeTlsServer, FakeTlsSocket } from './fixtures/transports';
import { createTestConfig, createTestLogger } from './utils';
import { sipRequest, flushAsync } from './fixtures/sip';
const configuration = () => ({
  peers: [
    {
      id: 'example',
      address: '198.51.100.10',
      port: 5061,
      serverName: 'carrier.example',
      uriHost: 'carrier.example',
      inboundSources: ['198.51.100.10'],
    },
  ],
  grants: [
    {
      domain: 'a.internal',
      carrier: 'example',
      numbers: ['441234560001'],
      callerIds: ['441234560001'],
    },
    {
      domain: 'b.internal',
      carrier: 'example',
      numbers: ['441234560002'],
      callerIds: ['441234560002'],
    },
  ],
});
function fixture() {
  const records = new MemoryStore();
  records.addRecord('a.internal', {
    ip: '10.0.0.2',
    tlsPort: 5061,
    tlsServerName: 'a.internal',
  });
  records.addRecord('b.internal', {
    ip: '10.0.0.3',
    tlsPort: 5061,
    tlsServerName: 'b.internal',
  });
  return {
    records,
    routing: new CarrierRouting(
      parseCarrierConfiguration(configuration()),
      records,
    ),
  };
}
function invite(
  user = '441234560001',
  host = 'relay.example',
  caller = '441234560001',
) {
  const message = sipRequest({
    method: 'INVITE',
    target: `${user}@${host}`,
    user,
    domain: host,
    transport: 'TLS',
  });
  message.setHeader('From', `<sip:${caller}@a.internal>;tag=caller`);
  return message;
}
const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).forEach((f) => f());
  vi.unstubAllEnvs();
});
it('selects the number owner from carrier source trust, ignoring spoofed tenant headers', () => {
  const { routing } = fixture();
  const request = invite('441234560002');
  request.setHeader('X-Tenant', 'a.internal');
  expect(
    routing.resolve(request, '198.51.100.10', 'relay.example'),
  ).toMatchObject({
    domain: 'b.internal',
    source: 'external',
    target: { ip: '10.0.0.3' },
  });
});
it.each([
  [
    'untrusted source',
    '203.0.113.9',
    '441234560001',
    'relay.example',
    '441234560001',
  ],
  [
    'unknown DID',
    '198.51.100.10',
    '441234569999',
    'relay.example',
    '441234560001',
  ],
  [
    'wrong ingress host',
    '198.51.100.10',
    '441234560001',
    'a.internal',
    '441234560001',
  ],
  [
    'open relay host',
    '10.0.0.2',
    '441234560099',
    'attacker.example',
    '441234560001',
  ],
  [
    'another PBX caller ID',
    '10.0.0.2',
    '441234560099',
    'carrier.example',
    '441234560002',
  ],
  ['non-number target', '10.0.0.2', 'admin', 'carrier.example', '441234560001'],
])('rejects %s', (_name, source, user, host, caller) => {
  expect(
    fixture().routing.resolve(
      invite(user, host, caller),
      source,
      'relay.example',
    ),
  ).toBeUndefined();
});
it('allows only the assigned carrier for an identified PBX', () => {
  expect(
    fixture().routing.resolve(
      invite('441234560099', 'carrier.example'),
      '::ffff:10.0.0.2',
      'relay.example',
    ),
  ).toMatchObject({
    domain: 'a.internal',
    source: 'internal',
    target: { ip: '198.51.100.10', tlsServerName: 'carrier.example' },
  });
});
it.each([
  'duplicate DID',
  'duplicate source',
  'invalid peer',
  'missing grant carrier',
])('rejects invalid operator configuration: %s', (kind) => {
  const config = configuration();
  if (kind === 'duplicate DID')
    config.grants[1].numbers = config.grants[0].numbers;
  if (kind === 'duplicate source')
    config.peers.push({ ...config.peers[0], id: 'other' });
  if (kind === 'invalid peer') config.peers[0].address = 'unresolved.example';
  if (kind === 'missing grant carrier') config.grants[0].carrier = 'missing';
  expect(() => parseCarrierConfiguration(config)).toThrow();
});
it('rejects ambiguous PBX namespace addresses', () => {
  const { routing, records } = fixture();
  records.addRecord('c.internal', { ip: '10.0.0.2', tlsPort: 5061 });
  expect(
    routing.resolve(
      invite('441234560099', 'carrier.example'),
      '10.0.0.2',
      'relay.example',
    ),
  ).toBeUndefined();
});
it('pins carrier dialog controls and responses to the actual sockets', async () => {
  const { records, routing } = fixture();
  const carrier = new FakeTlsSocket(),
    pbx = new FakeTlsSocket(),
    attacker = new FakeTlsSocket();
  carrier.remoteAddress = '198.51.100.10';
  pbx.remoteAddress = '10.0.0.2';
  attacker.remoteAddress = '198.51.100.10';
  let server!: FakeTlsServer;
  const proxy = new TlsProxy(
    records,
    createTestConfig({ PROXY_IP: 'relay.example' }),
    createTestLogger(),
    new RegistrationStore(),
    {
      carrierRouting: routing,
      tlsOptions: {},
      tlsConnect: () => {
        queueMicrotask(() => pbx.emit('secureConnect'));
        return pbx.asSocket();
      },
      serverFactory: (_opts, listener) => {
        server = new FakeTlsServer(listener);
        return server.asServer();
      },
    },
  );
  cleanup.push(() => {
    proxy.disposeTransactions();
    carrier.destroy();
    pbx.destroy();
    attacker.destroy();
  });
  server.accept(carrier);
  server.accept(attacker);
  const req = invite();
  req.setHeader('Authorization', 'Digest username="untrusted"');
  carrier.data(req.toBuffer());
  await flushAsync();
  expect(pbx.writes.length).toBe(1);
  const forwarded = new SipMessage(pbx.writes[0]);
  expect(forwarded.getFirstHeader('Authorization')).toBeUndefined();
  const response = new SipMessage(forwarded.createResponse(200, 'OK'));
  response.setHeader('To', forwarded.getFirstHeader('To')! + ';tag=answer');
  attacker.data(response.toBuffer());
  await flushAsync();
  expect(carrier.writes.some((w) => w.startsWith('SIP/2.0 200'))).toBe(false);
  pbx.data(response.toBuffer());
  await flushAsync();
  expect(carrier.writes.some((w) => w.startsWith('SIP/2.0 200'))).toBe(true);
  const bye = req.clone();
  bye.startLine = 'BYE sip:201@a.internal SIP/2.0';
  bye.setHeader('CSeq', '2 BYE');
  bye.setHeader('Via', 'SIP/2.0/TLS example;branch=z9hG4bK-bye');
  bye.setHeader('To', response.getFirstHeader('To')!);
  attacker.data(bye.toBuffer());
  await flushAsync();
  expect(attacker.writes.some((w) => w.startsWith('SIP/2.0 481'))).toBe(true);
  const before = pbx.writes.length;
  carrier.data(bye.toBuffer());
  await flushAsync();
  expect(pbx.writes.length).toBe(before + 1);
});

it('starts only the dedicated carrier listener when a carrier file is enabled', () => {
  const phone = { start: vi.fn() },
    carrier = { start: vi.fn() },
    tls = vi.fn(() => phone),
    tcp = vi.fn(() => phone);
  const config = createTestConfig({
    CARRIER_ROUTES: parseCarrierConfiguration(configuration()),
  });
  new ProxyInitializer(
    phone,
    tls,
    config,
    createTestLogger(),
    tcp,
    () => carrier,
  ).start();
  expect(carrier.start).toHaveBeenCalledOnce();
  expect(phone.start).not.toHaveBeenCalled();
  expect(tls).not.toHaveBeenCalled();
  expect(tcp).not.toHaveBeenCalled();
});

it('forwards outbound digest only to the assigned carrier and removes this hop Route', async () => {
  const { records, routing } = fixture();
  const pbx = new FakeTlsSocket(),
    carrier = new FakeTlsSocket();
  pbx.remoteAddress = '10.0.0.2';
  carrier.remoteAddress = '198.51.100.10';
  let server!: FakeTlsServer;
  const proxy = new TlsProxy(
    records,
    createTestConfig({ PROXY_IP: 'relay.example' }),
    createTestLogger(),
    new RegistrationStore(),
    {
      carrierRouting: routing,
      tlsOptions: {},
      tlsConnect: () => {
        queueMicrotask(() => carrier.emit('secureConnect'));
        return carrier.asSocket();
      },
      serverFactory: (_options, listener) => {
        server = new FakeTlsServer(listener);
        return server.asServer();
      },
    },
  );
  cleanup.push(() => {
    proxy.disposeTransactions();
    pbx.destroy();
    carrier.destroy();
  });
  server.accept(pbx);
  const request = invite('441234560099', 'carrier.example');
  request.setHeader(
    'Authorization',
    'Digest username="test-only", response="placeholder"',
  );
  request.setHeader('P-Asserted-Identity', '<sip:441234560002@a.internal>');
  request.setHeader('Route', '<sip:relay.example:5081;transport=tls;lr>');
  pbx.data(request.toBuffer());
  await flushAsync();
  const forwarded = new SipMessage(carrier.writes[0]);
  expect(forwarded.getFirstHeader('Authorization')).toBe(
    request.getFirstHeader('Authorization'),
  );
  expect(forwarded.getHeader('Route')).toEqual([]);
  expect(forwarded.getHeader('P-Asserted-Identity')).toEqual([]);
});

it.each([
  ';maddr=attacker.example',
  '?Route=sip:attacker.example',
  ';transport=udp',
])('rejects URI-supplied routing directives: %s', (suffix) => {
  const request = invite('441234560099', 'carrier.example');
  request.startLine =
    'INVITE sip:441234560099@carrier.example' + suffix + ' SIP/2.0';
  expect(
    fixture().routing.resolve(request, '10.0.0.2', 'relay.example'),
  ).toBeUndefined();
});

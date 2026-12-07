import Docker, { ContainerInfo, ContainerInspectInfo } from 'dockerode';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import {
  CarrierRouting,
  parseCarrierConfiguration,
} from '../src/carrier/CarrierRouting';
import { InboundNumberRegistry } from '../src/carrier/InboundNumberRegistry';
import { DockerWatcher } from '../src/watchers/DockerWatcher';
import { MemoryStore } from '../src/store';
import { Labels } from '../src/constants';
import { createTestLogger } from './utils';
import { sipRequest, flushAsync } from './fixtures/sip';
const first = '441234560001',
  second = '441234560002',
  extra = '441234560003';
function container(
  id: string,
  domain: string,
  ip: string,
  numbers?: string,
  carrier?: string,
): ContainerInfo {
  return {
    Id: id,
    State: 'running',
    Labels: {
      [Labels.SIP_PROXY_HOST]: domain,
      [Labels.SIP_PROXY_PORT_TLS]: '5061',
      ...(numbers !== undefined
        ? { [Labels.SIP_PROXY_INBOUND_NUMBERS]: numbers }
        : {}),
      ...(carrier !== undefined
        ? { [Labels.SIP_PROXY_INBOUND_CARRIER]: carrier }
        : {}),
    },
    NetworkSettings: { Networks: { sip: { IPAddress: ip } } },
  } as unknown as ContainerInfo;
}
const a = (numbers?: string, carrier?: string) =>
  container('a', 'a.internal', '10.0.0.2', numbers, carrier);
const b = (numbers?: string, carrier?: string) =>
  container('b', 'b.internal', '10.0.0.3', numbers, carrier);
function fixture(initial: ContainerInfo[], emptyGrants = false) {
  const records = new MemoryStore(),
    inbound = new InboundNumberRegistry(),
    stream = new EventEmitter();
  const inspect = vi.fn<() => Promise<ContainerInspectInfo>>();
  const docker = {
    listContainers: vi.fn().mockResolvedValue(initial),
    getEvents: vi.fn().mockResolvedValue(stream),
    getContainer: vi.fn(() => ({ inspect })),
  };
  const logger = createTestLogger(),
    watcher = new DockerWatcher(
      records,
      logger,
      docker as unknown as Docker,
      inbound,
    );
  const configuration = parseCarrierConfiguration({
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
    grants: emptyGrants
      ? []
      : [
          {
            domain: 'a.internal',
            carrier: 'example',
            numbers: [first],
            callerIds: [first],
          },
          {
            domain: 'b.internal',
            carrier: 'example',
            numbers: [second],
            callerIds: [second],
          },
        ],
  });
  const router = new CarrierRouting(configuration, records, inbound);
  const incoming = (number: string) =>
    router.resolve(
      sipRequest({
        target: number + '@relay.example',
        user: number,
        domain: 'relay.example',
        transport: 'TLS',
      }),
      '198.51.100.10',
      'relay.example',
    );
  const emit = (action: string, id: string) =>
    stream.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          Type: 'container',
          Action: action,
          Actor: { ID: id },
        }) + '\n',
      ),
    );
  return {
    records,
    inbound,
    docker,
    watcher,
    logger,
    incoming,
    router,
    inspect,
    emit,
  };
}
it('preserves configuration fallback when number labels are absent', async () => {
  const f = fixture([a(), b()]);
  await f.watcher.update();
  expect(f.incoming(first)?.domain).toBe('a.internal');
  expect(f.incoming(second)?.domain).toBe('b.internal');
});
it('uses labels for that PBX while preserving another PBX configuration fallback', async () => {
  const f = fixture([a('  ' + extra + ' , +441234560004 ', 'example'), b()]);
  await f.watcher.update();
  expect(f.incoming(extra)?.target.ip).toBe('10.0.0.2');
  expect(f.incoming('+441234560004')?.domain).toBe('a.internal');
  expect(f.incoming(first)).toBeUndefined();
  expect(f.incoming(second)?.domain).toBe('b.internal');
});
it('supports label-only inbound routing with an empty operator grants array', async () => {
  const f = fixture([a(first, 'example')], true);
  await f.watcher.update();
  expect(f.incoming(first)?.domain).toBe('a.internal');
  const request = sipRequest({ target: extra + '@carrier.example' });
  request.setHeader('From', '<sip:' + first + '@a.internal>;tag=caller');
  expect(
    f.router.resolve(request, '10.0.0.2', 'relay.example'),
  ).toBeUndefined();
});
it.each([
  [first, undefined],
  [undefined, 'example'],
  ['', 'example'],
  [first, ''],
  [first, 'unknown'],
  [first + ',', 'example'],
  [first + ',' + first, 'example'],
  ['not-a-number', 'example'],
])(
  'blocks malformed/partial labels without config fallback (%s, %s)',
  async (numbers, carrier) => {
    const f = fixture([a(numbers, carrier)]);
    await f.watcher.update();
    expect(f.incoming(first)).toBeUndefined();
  },
);
it('rejects duplicate numbers across containers and recovers when the conflicting container stops', async () => {
  const f = fixture([a(first, 'example'), b(first + ',' + second, 'example')]);
  await f.watcher.watch();
  expect(f.incoming(first)).toBeUndefined();
  expect(f.incoming(second)?.domain).toBe('b.internal');
  f.emit('stop', 'b');
  await flushAsync();
  expect(f.incoming(first)?.domain).toBe('a.internal');
  expect(f.incoming(second)).toBeUndefined();
});
it('rejects conflicts between discovered numbers and another PBX fallback assignment', async () => {
  const f = fixture([a(second, 'example'), b()]);
  await f.watcher.update();
  expect(f.incoming(second)).toBeUndefined();
});
it('does not hand a number advertised by an invalid partial label to a fallback owner', async () => {
  const f = fixture([a(second), b()]);
  await f.watcher.update();
  expect(f.incoming(second)).toBeUndefined();
});
it('refreshes number changes even when the SIP endpoint address has not changed', async () => {
  const f = fixture([a(first, 'example')]);
  const add = vi.spyOn(f.records, 'addRecord');
  await f.watcher.update();
  f.docker.listContainers.mockResolvedValueOnce([a(extra, 'example')]);
  await f.watcher.update();
  expect(add).toHaveBeenCalledTimes(1);
  expect(f.incoming(first)).toBeUndefined();
  expect(f.incoming(extra)?.domain).toBe('a.internal');
});
it('returns to configuration fallback only when both labels are removed', async () => {
  const f = fixture([a(extra, 'example')]);
  await f.watcher.update();
  f.docker.listContainers.mockResolvedValueOnce([a()]);
  await f.watcher.update();
  expect(f.incoming(extra)).toBeUndefined();
  expect(f.incoming(first)?.domain).toBe('a.internal');
});
it('removes stale assignments on reconciliation and retains the snapshot if Docker listing fails', async () => {
  const f = fixture([a(extra, 'example')]);
  await f.watcher.update();
  f.docker.listContainers.mockRejectedValueOnce(new Error('offline'));
  await f.watcher.update();
  expect(f.incoming(extra)?.domain).toBe('a.internal');
  expect(f.incoming(first)).toBeUndefined();
  f.docker.listContainers.mockResolvedValueOnce([]);
  await f.watcher.update();
  expect(f.inbound.getAssignments()).toEqual([]);
  expect(f.incoming(extra)).toBeUndefined();
});
it('removes orphan label assignments even when the container never had a valid SIP port', async () => {
  const broken = a(first, 'example');
  broken.Labels[Labels.SIP_PROXY_PORT_TLS] = 'bad';
  const f = fixture([broken]);
  await f.watcher.update();
  expect(f.incoming(first)).toBeUndefined();
  f.docker.listContainers.mockResolvedValueOnce([]);
  await f.watcher.update();
  expect(f.inbound.getAssignments()).toEqual([]);
});
it('handles replacement addresses and late stop events without deleting new number ownership', async () => {
  const f = fixture([a(first, 'example')]);
  await f.watcher.watch();
  const next = container(
    'replacement',
    'a.internal',
    '10.0.0.9',
    first,
    'example',
  );
  f.inspect.mockResolvedValueOnce({
    Config: { Labels: next.Labels },
    State: { Running: true },
    NetworkSettings: next.NetworkSettings,
  } as ContainerInspectInfo);
  f.emit('start', 'replacement');
  await flushAsync();
  expect(f.incoming(first)).toBeUndefined();
  f.emit('stop', 'a');
  await flushAsync();
  expect(f.incoming(first)?.target.ip).toBe('10.0.0.9');
});
it('blocks a duplicate domain even when one of its containers has no number labels', async () => {
  const f = fixture([
    a(),
    container('replacement', 'a.internal', '10.0.0.9', first, 'example'),
  ]);
  await f.watcher.watch();
  expect(f.incoming(first)).toBeUndefined();
  f.emit('stop', 'a');
  await flushAsync();
  expect(f.incoming(first)?.target.ip).toBe('10.0.0.9');
});
it('does not grant an outbound caller ID from an incoming-number label', async () => {
  const f = fixture([a(extra, 'example')]);
  await f.watcher.update();
  const request = sipRequest({ target: second + '@carrier.example' });
  request.setHeader('From', '<sip:' + extra + '@a.internal>;tag=caller');
  expect(
    f.router.resolve(request, '10.0.0.2', 'relay.example'),
  ).toBeUndefined();
  request.setHeader('From', '<sip:' + first + '@a.internal>;tag=caller');
  expect(f.router.resolve(request, '10.0.0.2', 'relay.example')?.source).toBe(
    'internal',
  );
});

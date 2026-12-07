// Isolated, real Docker discovery/lifecycle check. No published ports or carrier calls.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const Docker = require('dockerode');
const { DockerWatcher } = require('../dist/watchers/DockerWatcher');
const { MemoryStore } = require('../dist/store/memoryStore');
const {
  CarrierRouting,
  parseCarrierConfiguration,
} = require('../dist/carrier/CarrierRouting');
const {
  InboundNumberRegistry,
} = require('../dist/carrier/InboundNumberRegistry');
const { SipMessage } = require('../dist/sip/SipMessage');
const { Labels } = require('../dist/constants/labels');
const docker = new Docker(),
  marker = 'siprelay-number-label-test=' + randomUUID();
const networkName = 'siprelay-label-lab-' + randomUUID().slice(0, 8);
const containers = [];
let stream,
  network,
  interrupted = false;
process.once('SIGINT', () => {
  interrupted = true;
});
process.once('SIGTERM', () => {
  interrupted = true;
});
const quiet = { info() {}, debug() {}, warn() {}, error() {} };
const first = '441234560001',
  second = '441234560002',
  third = '441234560003';
async function waitFor(predicate) {
  const deadline = Date.now() + 15000;
  while (!predicate()) {
    if (interrupted || Date.now() > deadline)
      throw Error('Discovery event did not complete');
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}
async function create(domain, number) {
  const labels = {
    [Labels.SIP_PROXY_HOST]: domain,
    [Labels.SIP_PROXY_PORT_TLS]: '5061',
    [marker.split('=')[0]]: marker.split('=')[1],
  };
  if (number !== undefined)
    Object.assign(labels, {
      [Labels.SIP_PROXY_INBOUND_CARRIER]: 'example',
      [Labels.SIP_PROXY_INBOUND_NUMBERS]: number,
    });
  const container = await docker.createContainer({
    Image: process.env.SIPRELAY_LABEL_TEST_IMAGE || 'node:22-alpine',
    Cmd: ['node', '-e', 'setInterval(()=>{},1000)'],
    User: '65534:65534',
    Labels: labels,
    HostConfig: {
      NetworkMode: networkName,
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
    },
  });
  containers.push(container);
  await container.start();
  const info = await container.inspect();
  assert.equal(Object.keys(info.HostConfig.PortBindings ?? {}).length, 0);
  return {
    container,
    ip: info.NetworkSettings.Networks[networkName].IPAddress,
  };
}
async function main() {
  let cleanupFailed = false;
  try {
    await docker
      .getImage(process.env.SIPRELAY_LABEL_TEST_IMAGE || 'node:22-alpine')
      .inspect();
    network = await docker.createNetwork({ Name: networkName, Internal: true });
    const a = await create('a.label-lab.invalid', third);
    await create('b.label-lab.invalid');
    // Filter both snapshots and events to this lab; existing services are never included.
    const filtered = {
      listContainers: (options) =>
        docker.listContainers({
          ...options,
          filters: {
            ...options.filters,
            label: [...options.filters.label, marker],
          },
        }),
      getContainer: (id) => docker.getContainer(id),
      getEvents: async (options) => {
        stream = await docker.getEvents({
          ...options,
          filters: {
            ...options.filters,
            label: [...options.filters.label, marker],
          },
        });
        return stream;
      },
    };
    const records = new MemoryStore(),
      source = new InboundNumberRegistry();
    const watcher = new DockerWatcher(records, quiet, filtered, source);
    const config = parseCarrierConfiguration({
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
          domain: 'a.label-lab.invalid',
          carrier: 'example',
          numbers: [first],
          callerIds: [first],
        },
        {
          domain: 'b.label-lab.invalid',
          carrier: 'example',
          numbers: [second],
          callerIds: [second],
        },
      ],
    });
    const router = new CarrierRouting(config, records, source);
    const incoming = (number) =>
      router.resolve(
        new SipMessage(
          [
            `INVITE sip:${number}@edge.label-lab.invalid SIP/2.0`,
            'Via: SIP/2.0/TLS carrier.example;branch=z9hG4bK-label-check',
            'Max-Forwards: 70',
            'From: <sip:441234569999@carrier.example>;tag=caller',
            `To: <sip:${number}@edge.label-lab.invalid>`,
            'Call-ID: label-check',
            'CSeq: 1 INVITE',
            'Content-Length: 0',
            '',
            '',
          ].join('\r\n'),
        ),
        '198.51.100.10',
        'edge.label-lab.invalid',
      );
    await watcher.watch();
    assert.equal(incoming(third)?.target.ip, a.ip);
    assert.equal(incoming(first), undefined);
    assert.equal(incoming(second)?.domain, 'b.label-lab.invalid');
    const conflict = await create('conflict.label-lab.invalid', third);
    await waitFor(() => source.getAssignments().length === 2);
    assert.equal(incoming(third), undefined);
    await conflict.container.stop({ t: 1 });
    await waitFor(() => source.getAssignments().length === 1);
    assert.equal(incoming(third)?.target.ip, a.ip);
    await a.container.stop({ t: 1 });
    await waitFor(() => !records.getRecord('a.label-lab.invalid'));
    assert.equal(incoming(third), undefined);
    const replacement = await create('a.label-lab.invalid');
    await waitFor(() => Boolean(records.getRecord('a.label-lab.invalid')));
    assert.equal(incoming(first)?.target.ip, replacement.ip);
    assert.equal(incoming(third), undefined);
  } finally {
    stream?.destroy();
    for (const container of containers.reverse())
      await container.remove({ force: true }).catch(() => {
        cleanupFailed = true;
      });
    if (network)
      await network.remove().catch(() => {
        cleanupFailed = true;
      });
  }
  if (cleanupFailed) throw Error('Disposable Docker resource cleanup failed');
  console.log(
    JSON.stringify({
      status: 'passed',
      realDockerDiscovery: true,
      labelOverride: true,
      configurationFallback: true,
      duplicateRejected: true,
      stopRecovery: true,
      replacementFallback: true,
      publicPorts: false,
      carrierCalls: false,
    }),
  );
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

// A protocol test double, not a mobile application. No Apple/Google requests are made.
const net = require('node:net');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { RegistrationStore, MemoryStore } = require('/app/dist/store');
const { SqlitePushStorage } = require('/app/dist/store/persistence/SqlitePushStorage');
const { TcpProxy } = require('/app/dist/proxies/TcpProxy');
const { PushCoordinator } = require('/app/dist/push/PushCoordinator');
const { SipMessage, SipFrameDecoder } = require('/app/dist/sip');
const DOMAIN = 'sleep.test',
  CONTACT =
    '<sip:201@phone.invalid;transport=tcp;pn-provider=fcm;pn-param=lab;pn-prid=lab-device-token>',
  WEEK = 604800;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const logger = { info() {}, debug() {}, warn() {}, error() {} };
async function relay() {
  const registrations = new RegistrationStore(
    new SqlitePushStorage('/tmp/sleeping-phones.sqlite'),
    logger,
  );
  await registrations.initialize();
  const records = new MemoryStore();
  records.addRecord(DOMAIN, { ip: process.env.LAB_PBX_IP, tcpPort: 5060 });
  const coordinator = new PushCoordinator(
    registrations,
    {
      supports: (d) => d.provider === 'fcm' && d.app === 'lab',
      send: async (_destination, callId) => {
        process.send({ event: 'push', callId });
      },
    },
    logger,
  );
  const config = {
    PROXY_IP: 'relay',
    SIP_REGISTRATION_MODE: 'path',
    SIP_TCP_PORT: 5060,
    SIP_TLS_REJECT_UNAUTHORIZED: true,
  };
  const proxy = new TcpProxy(records, config, logger, registrations, {
    pushCoordinator: coordinator,
    serverFactory: (_options, listener) => {
      const server = net.createServer(listener);
      server.on('listening', () => process.send({ event: 'ready' }));
      return server;
    },
  });
  proxy.start();
  process.on('message', async (message) => {
    if (message.command === 'state') {
      const binding = registrations.get(DOMAIN, '201');
      process.send({
        event: 'state',
        exists: !!binding,
        dormant: !!binding?.dormant,
        hasSocket: !!binding?.socket,
        remainingSeconds: binding ? Math.floor((binding.expiresAt - Date.now()) / 1000) : 0,
      });
    }
    if (message.command === 'stop') {
      coordinator.dispose();
      await registrations.close();
      process.exit(0);
    }
  });
}
class Phone {
  constructor(socket) {
    this.socket = socket;
    this.packets = [];
    this.waiters = [];
    const decoder = new SipFrameDecoder();
    socket.on('data', (chunk) => {
      for (const packet of decoder.feedBuffers(chunk)) {
        const message = new SipMessage(packet);
        this.packets.push(message);
        this.waiters.splice(0).forEach((fn) => fn());
      }
    });
    socket.on('error', () => {});
  }
  static async open() {
    const socket = net.connect({ host: '127.0.0.1', port: 5060 });
    await once(socket, 'connect');
    return new Phone(socket);
  }
  async wait(predicate, timeout = 8000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const found = this.packets.find(predicate);
      if (found) return found;
      await Promise.race([new Promise((resolve) => this.waiters.push(resolve)), delay(50)]);
    }
    throw new Error('Timed out waiting for SIP response');
  }
  send(message) {
    this.socket.write(message.toBuffer());
  }
  async register(expires = WEEK) {
    const callId = crypto.randomUUID();
    let cseq = 1;
    const make = (authorization) =>
      new SipMessage(
        [
          `REGISTER sip:${DOMAIN} SIP/2.0`,
          `Via: SIP/2.0/TCP phone.invalid;branch=z9hG4bK-${crypto.randomBytes(12).toString('hex')};rport`,
          'Max-Forwards: 70',
          `From: <sip:201@${DOMAIN}>;tag=phone`,
          `To: <sip:201@${DOMAIN}>`,
          `Call-ID: ${callId}`,
          `CSeq: ${cseq} REGISTER`,
          `Contact: ${CONTACT}`,
          'Supported: path',
          `Expires: ${expires}`,
          ...(authorization ? ['Authorization: ' + authorization] : []),
          'Content-Length: 0',
          '',
          '',
        ].join('\r\n'),
      );
    this.send(make());
    const challenge = await this.wait((m) => m.getCallId() === callId && m.getStatusCode() === 401);
    const header = challenge.getFirstHeader('WWW-Authenticate'),
      parameters = {};
    for (const match of header.matchAll(/([a-z0-9_-]+)=(?:"([^"]*)"|([^,\s]+))/gi))
      parameters[match[1].toLowerCase()] = match[2] ?? match[3];
    const algorithm = parameters.algorithm ?? 'MD5',
      name = { MD5: 'md5', 'SHA-256': 'sha256', 'SHA-512-256': 'sha512-256' }[
        algorithm.toUpperCase()
      ];
    if (!name) throw new Error('Unsupported lab digest algorithm');
    const h = (value) => crypto.createHash(name).update(value).digest('hex'),
      uri = 'sip:' + DOMAIN,
      cnonce = crypto.randomBytes(12).toString('hex'),
      nc = '00000001',
      qop = parameters.qop
        ?.split(',')
        .map((x) => x.trim())
        .includes('auth')
        ? 'auth'
        : undefined;
    const ha1 = h(`201:${parameters.realm}:${process.env.LAB_SIP_PASSWORD}`),
      ha2 = h('REGISTER:' + uri),
      response = qop
        ? h(`${ha1}:${parameters.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
        : h(`${ha1}:${parameters.nonce}:${ha2}`);
    const authorization =
      `Digest username="201", realm="${parameters.realm}", nonce="${parameters.nonce}", uri="${uri}", response="${response}", algorithm=${algorithm}` +
      (qop ? `, qop=auth, nc=${nc}, cnonce="${cnonce}"` : '') +
      (parameters.opaque ? `, opaque="${parameters.opaque}"` : '');
    cseq++;
    this.send(make(authorization));
    const accepted = await this.wait((m) => m.getCallId() === callId && m.getStatusCode() === 200);
    return accepted;
  }
  close() {
    this.socket.destroy();
  }
}
async function main() {
  let daemon, phone, ready;
  const events = [];
  let wake;
  const start = async () => {
    daemon = fork(__filename, ['relay'], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    daemon.on('message', (message) => {
      events.push(message);
      if (message.event === 'push' && wake)
        void wake().catch((error) => {
          console.error(error.message);
          process.exitCode = 1;
        });
    });
    await until(
      () =>
        events.splice(
          events.findIndex((e) => e.event === 'ready'),
          1,
        )[0],
      () => events.some((e) => e.event === 'ready'),
    );
  };
  const state = async () => {
    daemon.send({ command: 'state' });
    return until(
      () =>
        events.splice(
          events.findIndex((e) => e.event === 'state'),
          1,
        )[0],
      () => events.some((e) => e.event === 'state'),
    );
  };
  try {
    await start();
    phone = await Phone.open();
    const accepted = await phone.register();
    const acceptedSeconds = Number(accepted.getFirstHeader('Contact').match(/;expires=(\d+)/)?.[1]);
    assert.ok(acceptedSeconds > 604700 && acceptedSeconds <= WEEK);
    await delay(100);
    phone.close();
    await delay(100);
    const dormant = await state();
    assert.equal(dormant.exists, true);
    assert.equal(dormant.dormant, true);
    assert.equal(dormant.hasSocket, false);
    assert.ok(dormant.remainingSeconds > 604700);
    daemon.send({ command: 'stop' });
    await once(daemon, 'exit');
    events.length = 0;
    await start();
    const restored = await state();
    assert.equal(restored.exists, true);
    assert.equal(restored.dormant, true);
    assert.ok(restored.remainingSeconds > 604700);
    let finished;
    const callFinished = new Promise((resolve) => (finished = resolve));
    wake = async () => {
      wake = undefined;
      phone = await Phone.open();
      await phone.register();
      const invite = await phone.wait((m) => m.getMethod() === 'INVITE');
      assert.ok(
        phone.packets.findIndex((m) => m.getStatusCode() === 200) < phone.packets.indexOf(invite),
      );
      phone.send(new SipMessage(invite.createResponse(486, 'Busy Here')));
      finished();
    };
    console.log(JSON.stringify({ event: 'ready-for-call' }));
    await Promise.race([
      callFinished,
      delay(25000).then(() => {
        throw new Error('Sleeping phone was not woken');
      }),
    ]);
    await phone.register(0);
    await delay(100);
    assert.equal((await state()).exists, false);
    console.log(
      JSON.stringify({
        status: 'passed',
        requestedRegistrationSeconds: WEEK,
        acceptedRegistrationSeconds: acceptedSeconds,
        dormantAfterDisconnect: true,
        restoredAfterRestart: true,
        authenticatedWakeBeforeInvite: true,
        unregistered: true,
        pushRequests: events.filter((e) => e.event === 'push').length,
        mediaTested: false,
        realPushProvidersTested: false,
      }),
    );
  } finally {
    phone?.close();
    if (daemon && !daemon.killed) {
      daemon.send({ command: 'stop' });
      await Promise.race([once(daemon, 'exit'), delay(3000)]);
      daemon.kill();
    }
  }
}
async function until(take, ready) {
  for (let n = 0; n < 160; n++) {
    if (ready()) return take();
    await delay(50);
  }
  throw new Error('Lab relay did not become ready');
}
const deadline = setTimeout(() => {
  console.error('Sleeping phone lab deadline exceeded');
  process.exit(1);
}, 55000);
(process.argv[2] === 'relay' ? relay() : main())
  .then(() => {
    if (process.argv[2] !== 'relay') {
      clearTimeout(deadline);
      process.exit(0);
    }
  })
  .catch((error) => {
    console.error(error.message);
    process.exit(1);
  });

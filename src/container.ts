import { RtpengineMedia } from './media/RtpengineMedia';
import { RtpengineClient } from './media/RtpengineClient';
import { TcpProxy } from './proxies/TcpProxy';
import { createContainer, asClass, asFunction, InjectionMode } from 'awilix';
import { Config } from './configurations';
import { IRecordStore, MemoryStore, RegistrationStore } from './store';
import { DockerWatcher, ServiceWatcher } from './watchers';
import { ConsoleLogger, Logger } from './logging';
import { UdpProxy } from './proxies/UdpProxy';
import { TlsProxy } from './proxies/TlsProxy';
import { ApiServer } from './http';
import { ProxyInitializer } from './bootstrap/ProxyInitializer';
import { PushService } from './push/PushService';
import { PushCoordinator } from './push/PushCoordinator';
import { createPushStorage } from './store/persistence/createPushStorage';

interface ApplicationDependencies {
  media: RtpengineMedia | undefined;
  logger: Logger;
  config: Config;
  records: IRecordStore;
  registrationStore: RegistrationStore;
  serviceWatcher: ServiceWatcher;
  pushService: PushService;
  pushCoordinator: PushCoordinator;
  udpProxy: UdpProxy;
  tlsProxy: TlsProxy;
  tcpProxy: TcpProxy;
  apiServer: ApiServer;
  proxyInitializer: ProxyInitializer;
}

// The composition root owns implementation choices; services receive their dependencies.
const container = createContainer<ApplicationDependencies>({ injectionMode: InjectionMode.PROXY });

container.register({
  media: asFunction(({ config, logger }: ApplicationDependencies) => config.RTPENGINE
    ? new RtpengineMedia(new RtpengineClient(config.RTPENGINE), config.RTPENGINE, logger) : undefined).singleton(),
  logger: asClass(ConsoleLogger).singleton(),
  config: asClass(Config).singleton(),
  records: asClass(MemoryStore).singleton(),
  registrationStore: asFunction(({ config, logger }: ApplicationDependencies) => new RegistrationStore(createPushStorage(config), logger)).singleton(),
  serviceWatcher: asFunction(({ records, logger }: ApplicationDependencies) =>
    new DockerWatcher(records, logger)).singleton(),
  pushService: asFunction(({ config }: ApplicationDependencies) => new PushService(config)).singleton(),
  pushCoordinator: asFunction(({ registrationStore, pushService, logger }: ApplicationDependencies) =>
    new PushCoordinator(registrationStore, pushService, logger)).singleton(),
  udpProxy: asFunction(({ records, config, logger, registrationStore, pushCoordinator, media }: ApplicationDependencies) =>
    new UdpProxy(records, config, logger, registrationStore, { pushCoordinator, media })).singleton(),
  tcpProxy: asFunction(({ records, config, logger, registrationStore, pushCoordinator, media }: ApplicationDependencies) =>
    new TcpProxy(records, config, logger, registrationStore, { pushCoordinator, media })).singleton(),
  tlsProxy: asFunction(({ records, config, logger, registrationStore, pushCoordinator, media }: ApplicationDependencies) =>
    new TlsProxy(records, config, logger, registrationStore, { pushCoordinator, media })).singleton(),
  apiServer: asFunction(({ config, logger, records, registrationStore, media }: ApplicationDependencies) =>
    new ApiServer(config, logger, records, () => registrationStore.storageHealthy && (!media || media.healthy))).singleton(),
  proxyInitializer: asFunction(({ udpProxy, config, logger }: ApplicationDependencies) =>
    // Keep TLS lazy: loading certificates is only valid when TLS is enabled.
    new ProxyInitializer(udpProxy, () => container.resolve('tlsProxy'), config, logger, () => container.resolve('tcpProxy'))).singleton(),
});

export { container };

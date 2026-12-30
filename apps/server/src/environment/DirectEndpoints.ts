import type { ServerDirectEndpoint } from "@t3tools/contracts/server";
import {
  buildTailscaleHttpsBaseUrl,
  probeTailscaleHttpsEndpoint,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  formatHostForUrl,
  isBenchmarkingAddressHost,
  isTailnetHost,
  isWildcardHost,
} from "@t3tools/shared/hostClassification";

import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as PrivateNetworkListener from "./PrivateNetworkListener.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";
import { isLinuxVirtualMachine } from "./ServerEnvironmentMachine.ts";
import {
  isLoopbackHost,
  isPrivateNetworkAddress,
  isVirtualInterface,
  WINDOWS_HOST_ADAPTER_MAC,
} from "../startupAccess.ts";

type NetworkInterfacesMap = ReturnType<typeof NodeOS.networkInterfaces>;

// Together these keep the startup check, which `resolve` waits for, below the config discovery
// timeout; a slow Tailscale drops only the tailnet entries, and a slow Serve only its https URL.
const TAILSCALE_STATUS_TIMEOUT = Duration.millis(2_500);
const TAILSCALE_SERVE_PROBE_TIMEOUT = Duration.seconds(2);
const TAILNET_RECHECK = Duration.minutes(1);
// Tailscale can take a minute to issue a first Serve certificate.
const TAILNET_RETRY = Schedule.exponential("2 seconds").pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, TAILNET_RECHECK))),
);

interface TailnetState {
  /** This machine's MagicDNS name while Tailscale runs. */
  readonly magicDnsName: string | null;
  /** The Tailscale Serve https URL, once it answers as this server. */
  readonly servedUrl: string | null;
  /** Serve terminates HTTPS on this server's own port, so plain http tailnet addresses fail. */
  readonly httpsOwnsPort: boolean;
  readonly tailnetIpv4Addresses: ReadonlyArray<string>;
}

export class DirectEndpoints extends Context.Service<
  DirectEndpoints,
  {
    /** The endpoints as of the latest Tailscale check, without waiting. */
    readonly resolveAvailable: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    /** The endpoints once the startup Tailscale check has finished. */
    readonly resolve: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    /** Emits each time T3 Connect or a Tailscale check has changed this server's addresses. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
  }
>()("t3/environment/DirectEndpoints") {}

// Credentials travel over HTTP; public IPs leak them and hostnames can resolve differently per client.
// Wildcard binds stay IPv4: the private-network listener check accepts only IPv4 peers.
const isAdvertisableAddress = (address: string): boolean =>
  NodeNet.isIPv4(address) && !address.startsWith("127.") && isPrivateNetworkAddress(address);

// macOS utun names need Tailscale's IPv6 range to identify them; WARP shares its IPv4 range.
const isTailscaleInterface = (
  name: string,
  entries: ReadonlyArray<NodeOS.NetworkInterfaceInfo>,
): boolean =>
  /^tailscale/i.test(name) ||
  entries.some((entry) => entry.family === "IPv6" && isTailnetHost(entry.address));

export function resolveBoundEndpoints(input: {
  readonly platform: NodeJS.Platform;
  readonly host: string | undefined;
  readonly port: number;
  readonly interfaces: NetworkInterfacesMap;
  /** A cloud VM's private network is its provider's, which no client shares. */
  readonly onCloudVm?: boolean;
  readonly isolatedBridges?: ReadonlySet<string>;
  /** Listed over http when it ends in `.ts.net` and the server listens on the tailnet. */
  readonly magicDnsName?: string | null;
}): ReadonlyArray<ServerDirectEndpoint> {
  if (isLoopbackHost(input.host)) return [];
  const tailscaleAddresses = new Set(
    Object.entries(input.interfaces).flatMap(([name, entries = []]) =>
      isTailscaleInterface(name, entries) ? entries.map((entry) => entry.address) : [],
    ),
  );
  const addresses = isWildcardHost(input.host)
    ? Object.entries(input.interfaces)
        .flatMap(([name, entries]) =>
          isVirtualInterface(name, input.platform) || input.isolatedBridges?.has(name)
            ? []
            : (entries ?? []),
        )
        .filter(
          (entry) =>
            !entry.internal &&
            entry.family === "IPv4" &&
            isAdvertisableAddress(entry.address) &&
            // VPN and proxy clients number their tunnels here, so it is never a LAN.
            !isBenchmarkingAddressHost(entry.address) &&
            !(input.platform === "win32" && WINDOWS_HOST_ADAPTER_MAC.test(entry.mac)),
        )
        .map((entry) => entry.address)
    : [input.host!].filter(
        (address) =>
          isAdvertisableAddress(address) || (NodeNet.isIPv6(address) && isTailnetHost(address)),
      );
  const endpoints = [...new Set(addresses)]
    .filter((address) => !input.onCloudVm || tailscaleAddresses.has(address))
    .map((address): ServerDirectEndpoint => ({
      kind: tailscaleAddresses.has(address) ? "tailnet" : "lan",
      httpBaseUrl: `http://${formatHostForUrl(address)}:${input.port}/`,
    }));
  return withMagicDnsEndpoint(endpoints, input.magicDnsName ?? null, input.port);
}

// Peers send link credentials over plain http only to a Tailscale `.ts.net` name, never to a
// 100.64.0.0/10 address, which other networks share, or a custom (Headscale) domain.
function withMagicDnsEndpoint(
  endpoints: ReadonlyArray<ServerDirectEndpoint>,
  magicDnsName: string | null,
  port: number,
): ReadonlyArray<ServerDirectEndpoint> {
  return magicDnsName &&
    isTailnetHost(magicDnsName) &&
    endpoints.some((endpoint) => endpoint.kind === "tailnet")
    ? [...endpoints, { kind: "tailnet", httpBaseUrl: `http://${magicDnsName}:${port}/` }]
    : endpoints;
}

const SYSFS_NET = "/sys/class/net";

/**
 * Linux bridges with no port leading to a NIC, such as a container network
 * under any name. A host bridge like `br0` enslaves the NIC, directly or
 * through a bond or VLAN, and stays listed.
 */
const readIsolatedLinuxBridges = Effect.fn("DirectEndpoints.readIsolatedLinuxBridges")(function* (
  names: ReadonlyArray<string>,
  root = SYSFS_NET,
) {
  const fs = yield* FileSystem.FileSystem;
  const exists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));
  const list = (path: string) =>
    fs.readDirectory(path).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const reachesHardware: (name: string, depth: number) => Effect.Effect<boolean> =
    Effect.fnUntraced(function* (name: string, depth: number) {
      if (yield* exists(`${root}/${name}/device`)) return true;
      if (depth === 0) return false;
      const lowers = (yield* list(`${root}/${name}`)).flatMap((entry) =>
        entry.startsWith("lower_") ? [entry.slice("lower_".length)] : [],
      );
      for (const lower of lowers) {
        if (yield* reachesHardware(lower, depth - 1)) return true;
      }
      return false;
    });
  const isolated = new Set<string>();
  for (const name of names) {
    if (!(yield* exists(`${root}/${name}/bridge`))) continue;
    let uplinked = false;
    for (const port of yield* list(`${root}/${name}/brif`)) {
      if (yield* reachesHardware(port, 3)) {
        uplinked = true;
        break;
      }
    }
    if (!uplinked) isolated.add(name);
  }
  return isolated;
});

/**
 * Most clouds serve instance metadata here. A raw socket skips HTTP proxies
 * that would answer for any machine, and only an HTTP reply counts: a VPN
 * tunnel such as Tailscale's can accept the connect with nothing behind it.
 */
const CLOUD_METADATA_ADDRESS = "169.254.169.254";
const CLOUD_METADATA_TIMEOUT_MS = 300;

/** @public */
export const probeCloudMetadata = (host = CLOUD_METADATA_ADDRESS, port = 80) =>
  Effect.callback<boolean>((resume) => {
    const socket = NodeNet.connect({ host, port, timeout: CLOUD_METADATA_TIMEOUT_MS });
    let received = "";
    let settled = false;
    const settle = (found: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.succeed(found));
    };
    socket.once("connect", () => {
      socket.write(`GET / HTTP/1.0\r\nHost: ${host}\r\n\r\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1", 0, 5);
      if (received.length >= 5) settle(received.startsWith("HTTP/"));
    });
    socket.once("close", () => settle(false));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
    return Effect.sync(() => socket.destroy());
  });

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const platform = yield* HostProcess.Platform;
  const fileSystem = yield* FileSystem.FileSystem;
  const networkInterfaces = yield* HostProcess.NetworkInterfaces;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const listener = yield* PrivateNetworkListener.PrivateNetworkListener;
  const endpointRuntime = yield* ManagedEndpointRuntime.CloudManagedEndpointRuntime;
  // Only a listener nobody asked for checks once whether it runs in a cloud. Not every provider
  // serves metadata, so one that T3 Connect opens stays off the LAN of any virtual machine; `--lan`
  // opens it at home.
  const isVirtualMachine =
    config.loopbackByDefault && platform === "linux"
      ? isLinuxVirtualMachine().pipe(Effect.provideService(FileSystem.FileSystem, fileSystem))
      : Effect.succeed(false);
  const onCloudVm =
    config.privateNetworkOnly || config.loopbackByDefault
      ? yield* Effect.cached(
          isVirtualMachine.pipe(
            Effect.flatMap((virtual) => (virtual ? Effect.succeed(true) : probeCloudMetadata())),
          ),
        )
      : Effect.succeed(false);
  // Starts now so the first client does not wait for its timeout.
  if (config.privateNetworkOnly) yield* Effect.forkDetach(onCloudVm);

  const tailnet = yield* Ref.make<TailnetState>({
    magicDnsName: null,
    servedUrl: null,
    httpsOwnsPort: false,
    tailnetIpv4Addresses: [],
  });

  let boundCaptureSeq = 0;
  let latestBoundCapture: {
    readonly seq: number;
    readonly interfaces: NetworkInterfacesMap;
    readonly isolatedBridges: ReadonlySet<string> | undefined;
  } | null = null;
  const resolveBound = Effect.fn("DirectEndpoints.resolveBound")(function* (
    host: string | undefined,
    magicDnsName: string | null,
  ) {
    const isCloudVm = isLoopbackHost(host) ? false : yield* onCloudVm;
    const captureSeq = ++boundCaptureSeq;
    const interfaces = networkInterfaces();
    const isolatedBridges =
      platform === "linux" && isWildcardHost(host)
        ? yield* readIsolatedLinuxBridges(Object.keys(interfaces)).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          )
        : undefined;
    // Order by interface capture time so a slower bridge check cannot regress a newer sample.
    const capture =
      latestBoundCapture !== null && captureSeq < latestBoundCapture.seq
        ? latestBoundCapture
        : (latestBoundCapture = { seq: captureSeq, interfaces, isolatedBridges });
    return resolveBoundEndpoints({
      platform,
      host,
      port: config.port,
      interfaces: capture.interfaces,
      onCloudVm: isCloudVm,
      ...(capture.isolatedBridges === undefined
        ? {}
        : { isolatedBridges: capture.isolatedBridges }),
      magicDnsName,
    });
  });

  // The tunnel already publishes this whole server behind the same sign-in, so a device on a
  // shared network may skip it. Each read follows the machine's current addresses.
  let tunnelWanted = false;
  const changes = yield* PubSub.sliding<void>(1);
  const connectLock = yield* Semaphore.make(1);
  const resolveConnectOnly = Effect.fn("DirectEndpoints.resolveConnectOnly")(function* (
    magicDnsName: string | null,
  ) {
    const endpoints = tunnelWanted ? yield* resolveBound("0.0.0.0", null) : [];
    const listening = yield* listener.listen(
      endpoints.map((endpoint) => new URL(endpoint.httpBaseUrl).hostname),
    );
    return withMagicDnsEndpoint(
      endpoints.filter((endpoint) => listening.has(new URL(endpoint.httpBaseUrl).hostname)),
      magicDnsName,
      config.port,
    );
  }, connectLock.withPermits(1));
  if (config.loopbackByDefault) {
    yield* endpointRuntime.tunnelWanted.pipe(
      Stream.runForEach((wanted) => {
        const changed = tunnelWanted !== wanted;
        tunnelWanted = wanted;
        return resolveConnectOnly(null).pipe(
          Effect.andThen(changed ? PubSub.publish(changes, undefined) : Effect.void),
        );
      }),
      Effect.forkScoped,
    );
  }

  const resolveAvailable = Effect.fn("DirectEndpoints.resolveAvailable")(function* () {
    const { magicDnsName, servedUrl, httpsOwnsPort, tailnetIpv4Addresses } =
      yield* Ref.get(tailnet);
    const bound = yield* config.loopbackByDefault
      ? resolveConnectOnly(magicDnsName)
      : resolveBound(config.host, magicDnsName);
    // Serve answers plain HTTP on its HTTPS port with a 400, so those addresses cannot connect.
    const usable = httpsOwnsPort
      ? bound.filter(
          (endpoint) =>
            endpoint.kind !== "tailnet" &&
            !tailnetIpv4Addresses.includes(new URL(endpoint.httpBaseUrl).hostname),
        )
      : bound;
    // First, so a peer link signs in over https rather than the http MagicDNS name.
    return servedUrl === null
      ? usable
      : [{ kind: "tailnet" as const, httpBaseUrl: servedUrl }, ...usable];
  });

  /** Rereads Tailscale; true once it reports everything this server expects of it. */
  const checkTailnet = Effect.gen(function* () {
    // Reads addresses without opening listeners; only `resolveConnectOnly` opens them.
    const candidates = !config.loopbackByDefault
      ? yield* resolveBound(config.host, null)
      : tunnelWanted
        ? yield* resolveBound("0.0.0.0", null)
        : [];
    const listensOnTailnet = candidates.some((endpoint) => endpoint.kind === "tailnet");
    if (!listensOnTailnet && !config.tailscaleServeEnabled) return true;
    const status = yield* readTailscaleStatus.pipe(
      Effect.timeoutOption(TAILSCALE_STATUS_TIMEOUT),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    // A slow or failing CLI says nothing new, so keep what the last check found.
    if (status === null) return false;
    const magicDnsName = status.running === false ? null : status.magicDnsName;
    let servedUrl: string | null = null;
    let httpsOwnsPort = false;
    if (magicDnsName !== null && config.tailscaleServeEnabled) {
      const httpBaseUrl = buildTailscaleHttpsBaseUrl({
        magicDnsName,
        servePort: config.tailscaleServePort,
      });
      // Serve setup can fail without stopping startup; advertise only after it answers as this server.
      const probe = yield* probeTailscaleHttpsEndpoint({
        baseUrl: httpBaseUrl,
        environmentId,
        timeout: TAILSCALE_SERVE_PROBE_TIMEOUT,
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      if (probe === "matched") servedUrl = httpBaseUrl;
      httpsOwnsPort = probe !== "unreachable" && config.tailscaleServePort === config.port;
    }
    const tailnetIpv4Addresses = status.tailnetIpv4Addresses;
    const current = yield* Ref.get(tailnet);
    if (
      current.magicDnsName !== magicDnsName ||
      current.servedUrl !== servedUrl ||
      current.httpsOwnsPort !== httpsOwnsPort ||
      current.tailnetIpv4Addresses.join(",") !== tailnetIpv4Addresses.join(",")
    ) {
      yield* Ref.set(tailnet, {
        magicDnsName,
        servedUrl,
        httpsOwnsPort,
        tailnetIpv4Addresses,
      });
      yield* PubSub.publish(changes, undefined);
    }
    return (
      (!listensOnTailnet || magicDnsName !== null) &&
      (!config.tailscaleServeEnabled || servedUrl !== null)
    );
  });

  // Only this loop reads Tailscale, so clients never wait on it after startup and learn what
  // changes through `subscribeChanges`. It retries until Tailscale reports everything, then rechecks.
  const startupCheck = yield* Deferred.make<void>();
  yield* checkTailnet.pipe(
    Effect.ensuring(Deferred.succeed(startupCheck, undefined)),
    Effect.repeat({ schedule: TAILNET_RETRY, until: (settled) => settled }),
    Effect.andThen(Effect.sleep(TAILNET_RECHECK)),
    Effect.forever,
    Effect.forkScoped,
  );

  return DirectEndpoints.of({
    resolveAvailable,
    resolve: Effect.fn("DirectEndpoints.resolve")(function* () {
      yield* Deferred.await(startupCheck);
      return yield* resolveAvailable();
    }),
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
  });
});

export const layer = Layer.effect(DirectEndpoints, make);

/**
 * Starts one full discovery in the caller's scope for a config subscription.
 * `initial` feeds the first snapshot: the settled result, else whichever of it
 * and a fresh bound scan ends first. `updates` delivers the full result later,
 * then a new list each time the addresses change.
 */
export const startDiscovery = Effect.fn("DirectEndpoints.startDiscovery")(function* (
  service: DirectEndpoints["Service"],
) {
  const changes = yield* service.subscribeChanges;
  const discovery = yield* Effect.forkScoped(
    service.resolve().pipe(Effect.catchCause(() => service.resolveAvailable())),
    { startImmediately: true },
  );
  return {
    initial: Effect.suspend(() => {
      const settled = discovery.pollUnsafe();
      if (settled?._tag === "Success") return Effect.succeed(settled.value);
      return Effect.race(Fiber.join(discovery), service.resolveAvailable());
    }),
    updates: Stream.concat(
      Stream.fromEffect(Fiber.join(discovery)),
      changes.pipe(Stream.mapEffect(() => service.resolveAvailable())),
    ),
  };
});

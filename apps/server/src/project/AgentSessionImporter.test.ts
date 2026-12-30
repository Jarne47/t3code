import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { AgentSessionSource } from "@t3tools/contracts/agentSessions";
import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import {
  ContextHandoffId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { historyResponseItems, selectHistory } from "@t3tools/provider-core/server/handoffBudget";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import { CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION } from "../../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as AgentSessionImporter from "./AgentSessionImporter.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const projectId = ProjectId.make("agent-session-import-project");
const timestamp = "2026-09-01T10:00:00.000Z";
const now = DateTime.makeUnsafe(timestamp);
const stores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const persistence = Layer.mergeAll(
  stores,
  EventSink.layer.pipe(Layer.provide(stores)),
  ProviderSessionRuntime.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
  IdAllocator.layer,
  ProjectionMaintenance.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
).pipe(Layer.provideMerge(NodeCrypto.layerSecureRandom));

function candidate(
  modelSelection: typeof CODEX_MODEL_SELECTION,
  providerSessionId: string,
  provider: AgentSessionSource = "codex",
) {
  const providerInstanceId = modelSelection.instanceId;
  return {
    _tag: "Importable" as const,
    source: {
      provider,
      providerInstanceId,
      providerSessionId,
      filePath: `/tmp/${providerInstanceId}/${providerSessionId}.jsonl`,
      size: 100,
      mtimeMs: 2,
      device: 3,
      inode: 4,
      birthtimeMs: 1,
    },
    thread: {
      source: provider,
      providerInstanceId,
      providerSessionId,
      title: "Imported thread",
      model: modelSelection.model,
      contextTokens: null as number | null,
      createdAt: timestamp,
      updatedAt: timestamp,
      omittedMessageCount: 0,
      messages: [
        { role: "user" as const, text: "Fix it", createdAt: timestamp },
        { role: "assistant" as const, text: "Fixed", createdAt: timestamp },
      ],
    },
    worktree: null as { path: string; branch: string | null } | null,
  } satisfies AgentSessionScanner.AgentSessionRecentThread;
}

const PI_MODEL_SELECTION = { instanceId: ProviderInstanceId.make("pi"), model: "default" };

// Pi threads are owned by their session file path, not the session UUID.
const nativeId = ({ source }: ReturnType<typeof candidate>) =>
  source.provider === "pi" ? source.filePath : source.providerSessionId;

function importId(source: ReturnType<typeof candidate>) {
  return ThreadId.make(
    `import:${source.source.providerInstanceId}:${source.source.providerSessionId}`,
  );
}

const seedOwner = Effect.fn(function* (
  source: ReturnType<typeof candidate>,
  lifecycle: "active" | "archived" | "deleted" = "active",
  threadId = ThreadId.make(
    `owner:${source.source.providerInstanceId}:${source.source.providerSessionId}`,
  ),
  overrides: {
    readonly thread?: Partial<OrchestrationV2AppThread>;
    readonly providerThread?: Partial<OrchestrationV2ProviderThread>;
  } = {},
) {
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { providerInstanceId, provider } = source.source;
  const nativeThreadId = nativeId(source);
  const driver = ProviderDriverKind.make(provider);
  const providerThread: OrchestrationV2ProviderThread = {
    id: ids.derive.providerThread({ driver, nativeThreadId }),
    driver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: nativeThreadId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    ...overrides.providerThread,
  };
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Native thread",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: source.thread.model },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: lifecycle === "archived" ? now : null,
    deletedAt: lifecycle === "deleted" ? now : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    ...overrides.thread,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make(`${threadId}:created`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
      {
        id: EventId.make(`${threadId}:provider`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: providerThread,
      },
    ],
  });
  return threadId;
});

const makeSnapshotRuntime = (
  input: ProviderAdapter.ProviderAdapterOpenSessionInput,
  readThreadSnapshot: ProviderAdapter.ProviderAdapterSessionRuntime["readThreadSnapshot"],
  canReadThreadSnapshot = true,
): ProviderAdapter.ProviderAdapterSessionRuntime => ({
  instanceId: CODEX_MODEL_SELECTION.instanceId,
  driver: ProviderDriverKind.make("codex"),
  providerSessionId: input.providerSessionId,
  providerSession: {
    id: input.providerSessionId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
    status: "ready",
    cwd: input.runtimePolicy.cwd ?? "/workspace/project",
    model: CODEX_MODEL_SELECTION.model,
    capabilities: {
      ...CodexProviderCapabilities,
      threads: { ...CodexProviderCapabilities.threads, canReadThreadSnapshot },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  },
  events: Stream.empty,
  ensureThread: () => Effect.die("unused in AgentSessionImporter tests"),
  resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
  startTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  steerTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  interruptTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  respondToRuntimeRequest: () => Effect.die("unused in AgentSessionImporter tests"),
  readThreadSnapshot,
  rollbackThread: () => Effect.die("unused in AgentSessionImporter tests"),
  forkThread: () => Effect.die("unused in AgentSessionImporter tests"),
});

const makeSnapshotAdapter = (
  openSession: ProviderAdapter.ProviderAdapter["Service"]["openSession"],
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId: CODEX_MODEL_SELECTION.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession,
});

const makeImporter = Effect.fn(function* (
  candidates: ReadonlyArray<AgentSessionScanner.AgentSessionRecentThread>,
  beforeTransaction: Effect.Effect<void> = Effect.void,
  getAdapter?: ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape["get"],
  threadCommands?: ThreadCommandExecutor.ThreadCommandExecutor["Service"],
  settings: Layer.Layer<
    ServerSettings.ServerSettingsService,
    ServerSettingsError
  > = ServerSettings.layerTest(),
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const published: Array<ApplicationStoredEvent> = [];
  const detached: Array<ThreadId> = [];
  const layerDatabase = Layer.succeed(SqlClient.SqlClient, sql);
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest("/workspace/project", {
    prefix: "t3-agent-importer-",
  }).pipe(Layer.provide(layerNode));
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDatabase));
  const layerSeedProject = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      yield* store.apply({
        type: "project.created",
        eventId: EventId.make(`seed:project:${projectId}`),
        sequence: 1,
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: timestamp,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      });
    }),
  ).pipe(Layer.provide(layerProjectStore));
  const baseSinkLayer = Layer.fresh(EventSink.layerFromStores).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDatabase,
        layerProjectStore,
        CommandReceiptStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
        ThreadViewers.layer,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        Layer.succeed(EventStore.EventStoreV2, {
          ...events,
          publishCommitted: (batch) =>
            events.publishCommitted(batch).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  published.push(...batch);
                }),
              ),
            ),
        }),
      ),
    ),
  );
  const sinkLayer = Layer.effect(
    EventSink.EventSinkV2,
    Effect.map(EventSink.EventSinkV2, (sink) => ({
      ...sink,
      write: (input) => beforeTransaction.pipe(Effect.andThen(sink.write(input))),
    })),
  ).pipe(Layer.provide(baseSinkLayer));
  const layerProjectService = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjectStore,
        layerSeedProject,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        baseSinkLayer,
        Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(baseSinkLayer)),
        layerConfig,
        settings,
        ProjectEnrichmentService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: () => Effect.succeed(null),
              }),
              ProjectFaviconResolver.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    layerWorkspacePaths,
                    T3ProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
                    NodeServices.layer,
                  ),
                ),
              ),
            ),
          ),
        ),
      ).pipe(
        Layer.provideMerge(layerDatabase),
        Layer.provideMerge(layerWorkspacePaths),
        Layer.provideMerge(layerNode),
      ),
    ),
  );
  const layerAdapterRegistry =
    getAdapter === undefined
      ? ProviderAdapterRegistry.layerFromAdapters([])
      : Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: getAdapter,
            list: () => Effect.succeed([]),
          }),
        );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "agent-session-importer" },
    layerAdapterRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerProviderSessions = Layer.effect(
    ProviderSessionManager.ProviderSessionManagerV2,
    Effect.map(ProviderSessionManager.ProviderSessionManagerV2, (sessions) => ({
      ...sessions,
      detach: (input) =>
        Effect.sync(() => detached.push(input.threadId)).pipe(
          Effect.andThen(sessions.detach(input)),
        ),
    })),
  ).pipe(Layer.provide(layerOrchestrator));
  const layerScanner = Layer.effect(
    AgentSessionScanner.AgentSessionScanner,
    Effect.map(AgentSessionScanner.AgentSessionScanner, (scanner) => ({
      ...scanner,
      recentThreads: () => Stream.fromIterable(candidates),
    })),
  ).pipe(
    Layer.provide(AgentSessionScanner.layer),
    Layer.provide(
      Layer.mergeAll(
        layerProjectStore,
        settings,
        layerConfig,
        layerNode,
        Layer.succeed(
          ProviderSessionRuntime.ProviderSessionRuntimeRepository,
          yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository,
        ),
      ),
    ),
  );
  const context = yield* Layer.build(
    // The orchestrator harness builds this layer too, over its own empty scanner.
    Layer.fresh(AgentSessionImporter.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerOrchestrator,
          layerProviderSessions,
          layerProjectService,
          layerAdapterRegistry,
          sinkLayer,
          settings,
          Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
          Layer.succeed(
            ProjectionMaintenance.ProjectionMaintenanceV2,
            yield* ProjectionMaintenance.ProjectionMaintenanceV2,
          ),
          Layer.succeed(
            ProviderSessionRuntime.ProviderSessionRuntimeRepository,
            yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository,
          ),
          layerProjectStore,
          Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
          layerScanner,
          Layer.succeed(
            ThreadCommandExecutor.ThreadCommandExecutor,
            threadCommands ?? (yield* ThreadCommandExecutor.make),
          ),
        ),
      ),
    ),
  );
  const importer = Context.get(context, AgentSessionImporter.AgentSessionImporter);
  return {
    run: importer.importRecentAgentThreads({ projectId }),
    importRecent: (options: { readonly importedOnly?: boolean; readonly discoverNew?: boolean }) =>
      importer.importRecentAgentThreads({ projectId }, options),
    refreshThread: importer.refreshThread,
    importNativeHistory: importer.importNativeHistory,
    published,
    detached,
  };
});

const runtimeOf = Effect.fn(function* (threadId: ThreadId) {
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  return (yield* runtimes.list()).find((runtime) => runtime.threadId === threadId);
});

it.effect(
  "ignores owned sessions, including archived and deleted threads, but imports other instances and unowned sessions",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const active = candidate(CODEX_MODEL_SELECTION, "active");
      const archived = candidate(
        CLAUDE_MODEL_SELECTION,
        "020e7f00-dce6-406b-8ec6-ed90498945d6",
        "claudeAgent",
      );
      const deleted = candidate(CODEX_MODEL_SELECTION, "deleted");
      const ownedPi = candidate(PI_MODEL_SELECTION, "owned-pi", "pi");
      const owners = [
        yield* seedOwner(active),
        yield* seedOwner(archived, "archived"),
        yield* seedOwner(deleted, "deleted"),
        yield* seedOwner(ownedPi),
      ];
      const before = yield* Effect.forEach(owners, (id) =>
        projections.getThreadRecords(id, ["providerThreads"]),
      );
      const otherInstance = candidate(
        { ...CLAUDE_MODEL_SELECTION, instanceId: ProviderInstanceId.make("claude-other") },
        archived.source.providerSessionId,
        "claudeAgent",
      );
      const unowned = candidate(CODEX_MODEL_SELECTION, "unowned");
      unowned.thread.omittedMessageCount = 1;
      unowned.worktree = { path: "/workspace/project/.claude/worktrees/feat ", branch: "feat" };
      const unownedPi = candidate(PI_MODEL_SELECTION, "unowned-pi", "pi");
      const importer = yield* makeImporter([
        active,
        archived,
        deleted,
        ownedPi,
        otherInstance,
        unowned,
        unownedPi,
      ]);

      expect(yield* importer.run).toEqual({ importedCount: 3, skippedCount: 0 });
      for (const source of [active, archived, deleted, ownedPi]) {
        const threadId = importId(source);
        expect(yield* Effect.option(projections.getThread(threadId))).toEqual(Option.none());
        expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual([]);
        expect(yield* runtimeOf(threadId)).toBeUndefined();
      }
      expect(
        yield* Effect.forEach(owners, (id) =>
          projections.getThreadRecords(id, ["providerThreads"]),
        ),
      ).toEqual(before);
      expect(
        new Set(
          importer.published.flatMap((stored) =>
            "event" in stored ? [stored.event.threadId] : [],
          ),
        ),
      ).toEqual(new Set([importId(otherInstance), importId(unowned), importId(unownedPi)]));
      for (const source of [otherInstance, unowned, unownedPi]) {
        const threadId = importId(source);
        const records = yield* projections.getThreadRecords(threadId, [
          "messages",
          "turnItems",
          "providerThreads",
        ]);
        expect(records.messages.map((message) => message.text)).toEqual(["Fix it", "Fixed"]);
        const notices = records.turnItems.filter((item) => item.type === "system_notice");
        if (source === unowned) {
          expect(records.turnItems[0]).toBe(notices[0]);
          expect(notices).toMatchObject([
            {
              ordinal: 1,
              runId: null,
              message: expect.stringContaining("1 earlier message was not imported"),
            },
          ]);
        } else {
          expect(notices).toEqual([]);
        }
        expect(records.thread.historyOrigin).toBe("v1_import");
        expect(records.thread.worktreePath).toBe(source.worktree?.path ?? null);
        expect(records.thread.branch).toBe(source.worktree?.branch ?? null);
        expect(records.thread.activeProviderThreadId).toBe(records.providerThreads[0]?.id);
        expect(records.providerThreads[0]?.nativeThreadRef?.nativeId).toBe(nativeId(source));
        expect(yield* runtimeOf(threadId)).toMatchObject({
          providerInstanceId: source.source.providerInstanceId,
          resumeCursor:
            source.source.provider === "claudeAgent"
              ? { threadId, resume: source.source.providerSessionId }
              : { threadId: nativeId(source) },
          runtimePayload: {
            cwd: source.worktree?.path ?? "/workspace/project",
            importedTranscripts: [source.source],
          },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "retries failed commits and runtime persistence without replaying committed history",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const source = candidate(CODEX_MODEL_SELECTION, "retry");
      const threadId = importId(source);
      const importer = yield* makeImporter([source]);
      yield* sql`CREATE TEMP TRIGGER fail_import BEFORE INSERT ON orchestration_events WHEN NEW.event_type = 'message.updated' BEGIN SELECT RAISE(ABORT, 'test publication failure'); END`;
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual([]);
      expect(yield* Effect.option(projections.getThread(threadId))).toEqual(Option.none());
      expect(yield* runtimes.list()).toEqual([]);
      expect(importer.published).toEqual([]);
      yield* sql`DROP TRIGGER fail_import`;

      yield* sql`CREATE TEMP TRIGGER fail_runtime BEFORE INSERT ON provider_session_runtime BEGIN SELECT RAISE(ABORT, 'test runtime failure'); END`;
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      const committed = yield* events.read({ threadId }).pipe(Stream.runCollect);
      expect(committed).toHaveLength(6);
      expect(importer.published).toHaveLength(6);
      expect(yield* runtimes.list()).toEqual([]);
      yield* sql`DROP TRIGGER fail_runtime`;

      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual(committed);
      expect(importer.published).toHaveLength(6);
      expect(
        (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
          (message) => message.text,
        ),
      ).toEqual(["Fix it", "Fixed"]);
      expect(yield* runtimeOf(threadId)).toMatchObject({
        providerInstanceId: source.source.providerInstanceId,
        resumeCursor: { threadId: source.source.providerSessionId },
        runtimePayload: { importedTranscripts: [source.source] },
      });
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("counts only new threads when re-importing cached and recovered transcripts", () =>
  Effect.gen(function* () {
    const events = yield* EventStore.EventStoreV2;
    const cached = candidate(
      CLAUDE_MODEL_SELECTION,
      "020e7f00-dce6-406b-8ec6-ed90498945d6",
      "claudeAgent",
    );
    const recovered = candidate(CODEX_MODEL_SELECTION, "recovered");
    const initial = yield* makeImporter([cached, recovered]);
    expect(yield* initial.run).toEqual({ importedCount: 2, skippedCount: 0 });
    const before = yield* events.read({ threadId: importId(recovered) }).pipe(Stream.runCollect);
    // The file changed on disk but still holds the imported messages.
    recovered.source.size += 100;
    recovered.source.mtimeMs += 1;
    const duplicate = { ...recovered.source, filePath: "/tmp/duplicate.jsonl" };
    const fresh = candidate(CODEX_MODEL_SELECTION, "fresh");
    const repeated = yield* makeImporter([
      { _tag: "AlreadyImported", source: cached.source },
      recovered,
      { _tag: "Duplicate", source: duplicate },
      fresh,
      { _tag: "Skipped", reason: "limit" },
    ]);

    expect(yield* repeated.run).toEqual({ importedCount: 1, skippedCount: 1 });
    expect(yield* events.read({ threadId: importId(recovered) }).pipe(Stream.runCollect)).toEqual(
      before,
    );
    expect(
      new Set(
        repeated.published.flatMap((stored) => ("event" in stored ? [stored.event.threadId] : [])),
      ),
    ).toEqual(new Set([importId(fresh)]));
    expect(yield* runtimeOf(importId(recovered))).toMatchObject({
      runtimePayload: { importedTranscripts: [recovered.source, duplicate] },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("appends native history continued after a partial import retry", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const original = candidate(CODEX_MODEL_SELECTION, "partial-retry");
    const threadId = importId(original);
    const importer = yield* makeImporter([original]);
    yield* sql`CREATE TEMP TRIGGER fail_runtime BEFORE INSERT ON provider_session_runtime BEGIN SELECT RAISE(ABORT, 'test runtime failure'); END`;
    expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
    yield* sql`DROP TRIGGER fail_runtime`;
    expect(yield* runtimes.list()).toEqual([]);
    const continued = candidate(CODEX_MODEL_SELECTION, original.source.providerSessionId);
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue outside T3", createdAt: timestamp },
      { role: "assistant", text: "Native continuation", createdAt: timestamp },
    );
    // The fork refreshes imported threads: the continuation is appended, then recorded.
    expect(yield* (yield* makeImporter([continued])).run).toEqual({
      importedCount: 1,
      skippedCount: 0,
    });
    expect(yield* runtimes.list()).toHaveLength(1);
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue outside T3", "Native continuation"]);
    expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
      runtimePayload: { importedTranscripts: [continued.source] },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import brings a continued transcript into an import thread with no runs", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const first = candidate(
      CLAUDE_MODEL_SELECTION,
      "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      "claudeAgent",
    );
    first.thread.contextTokens = 100_000;
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const imported = yield* projections.getThreadRecords(threadId, ["runs", "providerThreads"]);
    expect(imported.runs).toEqual([]);
    expect(imported.providerThreads[0]?.contextUsage?.usedTokens).toBe(100_000);

    const continued = candidate(
      CLAUDE_MODEL_SELECTION,
      first.source.providerSessionId,
      "claudeAgent",
    );
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.contextTokens = 300_000;
    continued.thread.messages.push(
      { role: "user", text: "Continue in the terminal", createdAt: timestamp },
      { role: "assistant", text: "Continued in the terminal", createdAt: timestamp },
    );

    expect(yield* (yield* makeImporter([continued])).run).toMatchObject({ skippedCount: 0 });
    // The window a client opens the thread with.
    const { projection: reimported } = yield* projections.getThreadSnapshotWindow(threadId, {
      rowLimit: 10,
    });
    expect(reimported.messages.map((message) => message.text)).toEqual([
      "Fix it",
      "Fixed",
      "Continue in the terminal",
      "Continued in the terminal",
    ]);
    expect(reimported.providerThreads[0]?.contextUsage?.usedTokens).toBe(300_000);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import brings back a deleted import thread with its continued transcript", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const first = candidate(
      CLAUDE_MODEL_SELECTION,
      "8b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
      "claudeAgent",
    );
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:deleted`),
          type: "thread.deleted",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    });
    const continued = candidate(
      CLAUDE_MODEL_SELECTION,
      first.source.providerSessionId,
      "claudeAgent",
    );
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue in the terminal", createdAt: timestamp },
      { role: "assistant", text: "Continued in the terminal", createdAt: timestamp },
    );

    yield* (yield* makeImporter([continued])).run;
    const reimported = yield* projections.getThreadRecords(threadId, ["messages"]);
    expect({
      deletedAt: reimported.thread.deletedAt,
      messages: reimported.messages.map((message) => message.text),
    }).toEqual({
      deletedAt: null,
      messages: ["Fix it", "Fixed", "Continue in the terminal", "Continued in the terminal"],
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import brings back an import thread deleted with its previous project", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const source = candidate(
      CLAUDE_MODEL_SELECTION,
      "9c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f",
      "claudeAgent",
    );
    const threadId = importId(source);
    yield* (yield* makeImporter([source])).run;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:deleted`),
          type: "thread.deleted",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...thread,
            projectId: ProjectId.make("deleted-project"),
            deletedAt: now,
            updatedAt: now,
          },
        },
      ],
    });

    const result = yield* (yield* makeImporter([source])).run;
    const reimported = yield* projections.getThreadRecords(threadId, ["messages"]);
    expect({
      result,
      projectId: reimported.thread.projectId,
      deletedAt: reimported.thread.deletedAt,
      messages: reimported.messages.map((message) => message.text),
    }).toEqual({
      result: { importedCount: 1, skippedCount: 0 },
      projectId,
      deletedAt: null,
      messages: ["Fix it", "Fixed"],
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import leaves an import thread that has runs at its stored messages", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const first = candidate(CODEX_MODEL_SELECTION, "continued-in-t3");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:run`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RunId.make(`${threadId}:run`),
            threadId,
            ordinal: 1,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`${threadId}:prompt`),
            rootNodeId: null,
            activeAttemptId: null,
            status: "queued",
            requestedAt: now,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    const continued = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue outside T3", createdAt: timestamp },
      { role: "assistant", text: "Native continuation", createdAt: timestamp },
    );

    expect(yield* (yield* makeImporter([continued])).run).toMatchObject({ skippedCount: 1 });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed"]);

    // A turn run here, then a transcript window that no longer reaches back to "Fixed".
    const turn = [
      { role: "user" as const, text: "Continue here", createdAt: timestamp },
      { role: "assistant" as const, text: "Continued here", createdAt: timestamp },
    ];
    yield* sink.write({
      events: turn.flatMap((message, index) =>
        ImportedHistory.importedMessageEvents({
          prefix: "turn",
          threadId,
          index: index + 2,
          message,
        }),
      ),
    });
    const windowed = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    windowed.source.size = 300;
    windowed.source.mtimeMs = 4;
    windowed.thread.messages.splice(1, 1, ...turn);

    expect(yield* (yield* makeImporter([windowed])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue here", "Continued here"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "copies native session history into the imported thread once, retrying a failed read",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const source = candidate(CODEX_MODEL_SELECTION, "native-history");
      const threadId = yield* seedOwner(source);
      const resolved: Array<ProviderInstanceId> = [];
      const opened: Array<ProviderAdapter.ProviderAdapterOpenSessionInput> = [];
      let closed = false;
      let failRead = true;
      const replayed = (role: "user" | "assistant", text: string) => ({
        createdBy: role === "user" ? ("user" as const) : ("agent" as const),
        creationSource: "provider" as const,
        id: MessageId.make(`replayed:${text}`),
        threadId,
        runId: null,
        nodeId: null,
        role,
        text,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      });
      const adapter = makeSnapshotAdapter((input) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            opened.push(input);
            return makeSnapshotRuntime(input, ({ providerThread }) =>
              failRead
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: providerThread.driver,
                      providerThreadId: providerThread.id,
                    }),
                  )
                : Effect.succeed({
                    providerThread,
                    providerTurns: [],
                    runtimeRequests: [],
                    reasoningMessageIds: [MessageId.make("replayed:Check the build log")],
                    messages: [
                      replayed("user", "Fix the build"),
                      replayed("assistant", "Check the build log"),
                      replayed("assistant", "Fixed it"),
                      replayed("assistant", " "),
                    ],
                  }),
            );
          }),
          () =>
            Effect.sync(() => {
              closed = true;
            }),
        ),
      );
      const importer = yield* makeImporter([], Effect.void, (instanceId) =>
        Effect.sync(() => {
          resolved.push(instanceId);
          return adapter;
        }),
      );

      const importHistory = importer.importNativeHistory({
        threadId,
        workspaceRoot: "/workspace/project",
      });

      expect((yield* Effect.flip(importHistory))._tag).toBe(
        "ProviderAdapterReadThreadSnapshotError",
      );
      expect(closed).toBe(true);
      expect(
        (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
      ).toBeUndefined();

      failRead = false;
      expect(yield* importHistory).toBe(3);
      expect(resolved).toEqual([
        CODEX_MODEL_SELECTION.instanceId,
        CODEX_MODEL_SELECTION.instanceId,
      ]);
      expect(opened[1]).toMatchObject({
        threadId,
        initialNativeThreadId: source.source.providerSessionId,
        requireExistingSession: true,
        runtimePolicy: { cwd: "/workspace/project" },
      });
      // Forks keep run-less history only for this origin.
      expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
        "v1_import",
      );
      expect(yield* importHistory).toBe(0);
      expect(opened).toHaveLength(2);
      const page = yield* projections.getTimelinePage(threadId, { view: "activity", limit: 10 });
      expect(
        page.items.map(({ item }) => [
          item.type,
          item.runId,
          "text" in item ? item.text : undefined,
        ]),
      ).toEqual([
        ["user_message", null, "Fix the build"],
        ["reasoning", null, "Check the build log"],
        ["assistant_message", null, "Fixed it"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("only marks empty native history as imported when the agent can replay it", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "resume-only"));
    let canReplay = false;
    const adapter = makeSnapshotAdapter((input) =>
      Effect.succeed(
        makeSnapshotRuntime(
          input,
          ({ providerThread }) =>
            Effect.succeed({
              providerThread,
              providerTurns: [],
              runtimeRequests: [],
              messages: [],
            }),
          canReplay,
        ),
      ),
    );
    const importer = yield* makeImporter([], Effect.void, () => Effect.succeed(adapter));
    const importHistory = importer.importNativeHistory({
      threadId,
      workspaceRoot: "/workspace/project",
    });

    expect((yield* Effect.flip(importHistory))._tag).toBe("NativeHistoryUnsupportedError");
    expect(
      (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
    ).toBeUndefined();

    canReplay = true;
    expect(yield* importHistory).toBe(0);
    expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
      "v1_import",
    );
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("releases the ACP import lock when a native session never answers", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
    const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "native-history-hang"));
    const opened = yield* Deferred.make<void>();
    let closed = false;
    // An agent that only resumes sessions and never answers its first session/resume.
    const adapter = makeSnapshotAdapter((input) =>
      Effect.suspend(() => {
        if (!closed) {
          return Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed = true;
            }),
          ).pipe(Effect.andThen(Deferred.succeed(opened, undefined)), Effect.andThen(Effect.never));
        }
        return Effect.succeed(
          makeSnapshotRuntime(input, ({ providerThread }) =>
            Effect.succeed({
              providerThread,
              providerTurns: [],
              runtimeRequests: [],
              messages: [
                {
                  createdBy: "user",
                  creationSource: "provider",
                  id: MessageId.make("replayed:hang"),
                  threadId,
                  runId: null,
                  nodeId: null,
                  role: "user",
                  text: "Fix the build",
                  attachments: [],
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
            }),
          ),
        );
      }),
    );
    const importer = yield* makeImporter([], Effect.void, () => Effect.succeed(adapter));
    const importHistory = coordinator.withSessionMutation(
      importer.importNativeHistory({ threadId, workspaceRoot: "/workspace/project" }),
    );

    const importing = yield* importHistory.pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(opened);
    // Any other ACP import or delete waits for the same lock.
    const next = yield* coordinator
      .withSessionMutation(Effect.succeed("next"))
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("2 minutes");

    expect((yield* Fiber.join(importing))._tag).toBe("TimeoutError");
    expect(closed).toBe(true);
    expect(yield* Fiber.join(next)).toBe("next");
    expect(
      (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
    ).toBeUndefined();
    expect(yield* importHistory).toBe(1);
    expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
      "v1_import",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(persistence, AcpRegistryRuntimeCoordinator.layer)),
  ),
);

/**
 * Runs a thread command that read the thread before the history load ended and
 * writes once the importer is about to commit, as an unserialized write would.
 */
const importDuringCommand = Effect.fn(function* (
  name: string,
  command: (thread: OrchestrationV2AppThread) => ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, name));
  const lock = yield* ThreadCommandExecutor.make;
  const loaded = yield* Deferred.make<void>();
  const importerCommitting = yield* Deferred.make<void>();
  const commandWritten = yield* Deferred.make<void>();
  const committing = Deferred.succeed(importerCommitting, undefined);
  const adapter = makeSnapshotAdapter((input) =>
    Effect.succeed(
      makeSnapshotRuntime(input, ({ providerThread }) =>
        Deferred.await(loaded).pipe(
          Effect.as({
            providerThread,
            providerTurns: [],
            runtimeRequests: [],
            messages: [
              {
                createdBy: "user" as const,
                creationSource: "provider" as const,
                id: MessageId.make(`replayed:${name}`),
                threadId,
                runId: null,
                nodeId: null,
                role: "user" as const,
                text: "Fix the build",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            ],
          }),
        ),
      ),
    ),
  );
  const importer = yield* makeImporter(
    [],
    committing.pipe(Effect.andThen(Deferred.await(commandWritten))),
    () => Effect.succeed(adapter),
    {
      ...lock,
      withLock: (key, effect) => committing.pipe(Effect.andThen(lock.withLock(key, effect))),
    },
  );
  const commanding = yield* Effect.forkScoped(
    lock.withLock(
      threadId,
      Effect.gen(function* () {
        const { thread } = yield* projections.getThreadRecords(threadId, []);
        yield* Deferred.succeed(loaded, undefined);
        yield* Deferred.await(importerCommitting);
        yield* sink.write({ events: command(thread) });
        yield* Deferred.succeed(commandWritten, undefined);
      }),
    ),
  );
  const imported = yield* importer.importNativeHistory({
    threadId,
    workspaceRoot: "/workspace/project",
  });
  yield* Fiber.join(commanding);
  const records = yield* projections.getThreadRecords(threadId, ["runs"]);
  const page = yield* projections.getTimelinePage(threadId, { view: "messages", limit: 10 });
  return { imported, thread: records.thread, runs: records.runs, items: page.items };
});

it.effect("skips the native history when a run starts while it loads", () =>
  Effect.gen(function* () {
    const result = yield* importDuringCommand("run-during-load", (thread) => [
      {
        id: EventId.make(`${thread.id}:run`),
        type: "run.updated",
        threadId: thread.id,
        occurredAt: now,
        payload: {
          id: RunId.make(`${thread.id}:run`),
          threadId: thread.id,
          ordinal: 1,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`${thread.id}:prompt`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ]);
    expect(result.imported).toBe(0);
    expect(result.runs).toHaveLength(1);
    expect(result.thread.historyOrigin).toBeUndefined();
    expect(result.items).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("skips the native history when the thread is deleted while it loads", () =>
  Effect.gen(function* () {
    const result = yield* importDuringCommand("deleted-during-load", (thread) => [
      {
        id: EventId.make(`${thread.id}:deleted`),
        type: "thread.deleted",
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, deletedAt: now, updatedAt: now },
      },
    ]);
    expect(result.imported).toBe(0);
    expect(result.thread.deletedAt).toEqual(now);
    expect(result.thread.historyOrigin).toBeUndefined();
    expect(result.items).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("imports under a policy ceiling in the project's default, kept under the ceiling", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const source = candidate(CODEX_MODEL_SELECTION, "ceiling");
    const threadId = importId(source);
    const importer = yield* makeImporter(
      [source],
      Effect.void,
      undefined,
      undefined,
      ServerSettings.layerTest(
        { defaultRuntimeMode: "full-access" },
        {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { maxRuntimeMode: "auto-accept-edits" },
        },
      ),
    );
    expect(yield* importer.run).toEqual({ importedCount: 1, skippedCount: 0 });
    expect((yield* projections.getThread(threadId)).runtimeMode).toBe("auto-accept-edits");
    expect((yield* runtimeOf(threadId))?.runtimeMode).toBe("auto-accept-edits");
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

const encodeTranscriptRecord = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const sharedNativeId = "01a0aa9c-d1e2-7c92-b569-fe56e5e8f83f";
const sharedAt = (minute: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.parse("2026-09-01T10:00:00Z") + minute * 60_000));
const sharedTurn = (id: string, minute: number, text: string, complete = true) => [
  {
    type: "event_msg",
    timestamp: sharedAt(minute),
    payload: { type: "task_started", turn_id: id },
  },
  {
    type: "event_msg",
    timestamp: sharedAt(minute),
    payload: { type: "user_message", message: text },
  },
  {
    type: "response_item",
    timestamp: sharedAt(minute + 1),
    payload: {
      type: "message",
      role: "assistant",
      id: `answer-${id}`,
      content: [{ type: "output_text", text: "Done" }],
    },
  },
  ...(complete
    ? [
        {
          type: "event_msg",
          timestamp: sharedAt(minute + 1),
          payload: { type: "task_complete", turn_id: id },
        },
      ]
    : []),
];

const publishedEvents = (importer: { readonly published: ReadonlyArray<ApplicationStoredEvent> }) =>
  importer.published.flatMap((stored) => ("event" in stored ? [stored.event] : []));

const writeRun = Effect.fn(function* (
  thread: Pick<OrchestrationV2AppThread, "id" | "providerInstanceId" | "modelSelection">,
  status: OrchestrationV2Run["status"],
) {
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  yield* sink.write({
    events: [
      {
        id: yield* ids.allocate.event({ threadId: thread.id }),
        type: "run.updated",
        threadId: thread.id,
        occurredAt: now,
        payload: {
          id: RunId.make(`${thread.id}:run`),
          threadId: thread.id,
          ordinal: 1,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`${thread.id}:prompt`),
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: now,
          startedAt: now,
          completedAt: status === "completed" ? now : null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ],
  });
});

const writeThread = Effect.fn(function* (
  threadId: ThreadId,
  change: Partial<OrchestrationV2AppThread>,
) {
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const { thread } = yield* projections.getThreadRecords(threadId, []);
  yield* sink.write({
    events: [
      {
        id: yield* ids.allocate.event({ threadId }),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: now,
        payload: { ...thread, ...change },
      },
    ],
  });
});

const runtimeRow = (
  source: ReturnType<typeof candidate>,
  threadId: ThreadId,
  overrides: Partial<ProviderSessionRuntime.ProviderSessionRuntime> = {},
): ProviderSessionRuntime.ProviderSessionRuntime => ({
  threadId,
  providerName: source.source.provider,
  providerInstanceId: source.source.providerInstanceId,
  adapterKey: source.source.provider,
  runtimeMode: "full-access",
  status: "stopped",
  lastSeenAt: timestamp,
  resumeCursor: null,
  runtimePayload: { cwd: "/workspace/project" },
  ...overrides,
});

it.effect.each([false, true])(
  "imports messages once and preserves the native binding (discovery=%s)",
  (discoverNew) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const source = candidate(CODEX_MODEL_SELECTION, "native-codex-thread");
      const threadId = importId(source);
      const importer = yield* makeImporter([source]);
      const linked = candidate(CODEX_MODEL_SELECTION, "previous-session");
      if (discoverNew) {
        // Discovery only follows projects that already hold external history.
        expect(yield* importer.importRecent({ discoverNew })).toEqual({
          importedCount: 0,
          skippedCount: 0,
        });
        const linkedThreadId = yield* seedOwner(linked);
        yield* runtimes.upsert(runtimeRow(linked, linkedThreadId));
        yield* runtimes.recordImportedTranscript({
          threadId: linkedThreadId,
          source: linked.source,
        });
      }

      expect(yield* importer.importRecent({ discoverNew })).toEqual({
        importedCount: 1,
        skippedCount: 0,
      });
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(publishedEvents(importer).map((event) => event.type)).toEqual([
        "thread.created",
        "message.updated",
        "turn-item.updated",
        "message.updated",
        "turn-item.updated",
        "provider-thread.updated",
      ]);
      const imported = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
      const providerThread = imported.providerThreads[0]!;
      expect(imported.thread).toMatchObject({
        activeProviderThreadId: providerThread.id,
        historyOrigin: "v1_import",
        settledOverride: discoverNew ? null : "settled",
        settledAt: discoverNew ? null : now,
      });
      expect(providerThread).toMatchObject({
        appThreadId: threadId,
        nativeThreadRef: {
          driver: "codex",
          nativeId: source.source.providerSessionId,
          strength: "strong",
        },
      });
      expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
        resumeCursor: { threadId: source.source.providerSessionId },
        runtimePayload: { importedTranscripts: [source.source] },
      });

      const original = { ...source.source };
      source.source.size += 100;
      source.thread.messages.push({
        role: "assistant",
        text: "External follow-up",
        createdAt: "2026-09-01T10:02:00.000Z",
      });
      yield* writeRun(imported.thread, "running");
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      yield* writeRun(imported.thread, "completed");
      yield* writeThread(threadId, {
        activeProviderThreadId: ProviderThreadId.make("switched-native-session"),
      });
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
        runtimePayload: { importedTranscripts: [original] },
      });
      yield* writeThread(threadId, { activeProviderThreadId: providerThread.id });
      expect(yield* importer.importRecent({ importedOnly: true })).toEqual({
        importedCount: 1,
        skippedCount: 0,
      });
      expect(publishedEvents(importer).slice(6)).toMatchObject([
        { type: "message.updated", payload: { text: "External follow-up" } },
        { type: "turn-item.updated", payload: { ordinal: 3 } },
      ]);
      yield* importer.run;
      expect(publishedEvents(importer)).toHaveLength(8);

      yield* writeThread(threadId, { title: "<recommended_plugins>" });
      yield* importer.run;
      expect(
        publishedEvents(importer)
          .slice(8)
          .map((event) => event.type),
      ).toEqual(["thread.metadata-updated"]);
      expect((yield* projections.getThread(threadId)).title).toBe("Imported thread");
      yield* writeThread(threadId, { title: "My chosen title" });
      yield* importer.run;
      expect((yield* projections.getThread(threadId)).title).toBe("My chosen title");

      // Another thread owning the native session keeps its new messages out of this one,
      // whether the owner is a legacy runtime cursor or a V2 native binding.
      source.thread.messages.push({
        role: "assistant",
        text: "Reply in the owning thread",
        createdAt: "2026-09-01T10:03:00.000Z",
      });
      const legacyOwner = ThreadId.make("native-t3-thread");
      yield* runtimes.upsert(
        runtimeRow(source, legacyOwner, {
          resumeCursor: { threadId: source.source.providerSessionId },
        }),
      );
      const ignoresOwnedSession = Effect.gen(function* () {
        for (const run of [importer.run, importer.importRecent({ discoverNew: true })]) {
          expect(yield* run).toEqual({ importedCount: 0, skippedCount: 0 });
        }
        expect(publishedEvents(importer)).toHaveLength(9);
      });
      yield* ignoresOwnedSession;
      yield* runtimes.upsert(runtimeRow(source, legacyOwner));
      yield* seedOwner(source);
      yield* ignoresOwnedSession;
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect.each(["codex", "claudeAgent"] as const)(
  "refreshes migrated %s history without restoring a retired native binding",
  (provider) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const sql = yield* SqlClient.SqlClient;
      const modelSelection = provider === "codex" ? CODEX_MODEL_SELECTION : CLAUDE_MODEL_SELECTION;
      const cursor = (nativeId: string) =>
        provider === "codex" ? { threadId: nativeId } : { resume: nativeId };
      // A thread migrated from V1 holds its messages and a runtime row, but no provider thread.
      const seedMigrated = Effect.fn(function* (nativeId: string) {
        const source = candidate(modelSelection, nativeId, provider);
        const threadId = importId(source);
        const thread: OrchestrationV2AppThread = {
          createdBy: "system",
          creationSource: "server",
          id: threadId,
          projectId,
          title: "Migrated thread",
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          historyOrigin: "v1_import",
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          deletedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
        };
        yield* sink.write({
          events: [
            {
              id: EventId.make(`${threadId}:created`),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: thread,
            },
            ...ImportedHistory.importedMessageEvents({
              prefix: "legacy",
              threadId,
              index: 0,
              message: source.thread.messages[0]!,
            }),
          ],
        });
        // `upsert` keeps an existing row, so replace it to change the binding.
        const row = (overrides: Partial<ProviderSessionRuntime.ProviderSessionRuntime> = {}) =>
          sql`DELETE FROM provider_session_runtime WHERE thread_id = ${threadId}`.pipe(
            Effect.andThen(
              runtimes.upsert(
                runtimeRow(source, threadId, { resumeCursor: cursor(nativeId), ...overrides }),
              ),
            ),
          );
        yield* row();
        return { source, thread, threadId, row };
      });
      const skipped = { importedCount: 0, skippedCount: 1 };

      const continued = yield* seedMigrated("01a0aa9c-d1e2-7c92-b569-fe56e5e8f840");
      yield* writeRun(continued.thread, "completed");
      const continuedImporter = yield* makeImporter([continued.source]);
      expect(yield* continuedImporter.importRecent({ importedOnly: true })).toEqual(skipped);
      expect(continuedImporter.published).toEqual([]);

      const migrated = yield* seedMigrated("01a0aa9c-d1e2-7c92-b569-fe56e5e8f83f");
      const { threadId } = migrated;
      const importer = yield* makeImporter([migrated.source]);
      const refresh = importer.importRecent({ importedOnly: true });
      for (const changed of [
        { resumeCursor: cursor("different-native-session") },
        { providerInstanceId: ProviderInstanceId.make("another-instance") },
        { status: "running" as const },
      ]) {
        yield* migrated.row(changed);
        expect(yield* refresh).toEqual(skipped);
      }
      expect(importer.published).toEqual([]);

      yield* migrated.row();
      expect(yield* refresh).toEqual({ importedCount: 1, skippedCount: 0 });
      expect(publishedEvents(importer)).toMatchObject([
        { type: "message.updated", threadId, payload: { text: "Fixed" } },
        { type: "turn-item.updated", payload: { ordinal: 2 } },
      ]);
      expect(yield* refresh).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(importer.published).toHaveLength(2);
      expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
        runtimePayload: { importedTranscripts: [migrated.source.source] },
      });
      if (provider === "codex") {
        yield* importer.refreshThread(threadId, { forReply: true });
        expect(
          (yield* projections.getThreadRecords(threadId, ["providerThreads"])).providerThreads,
        ).toMatchObject([
          {
            nativeThreadRef: {
              driver: "codex",
              nativeId: migrated.source.source.providerSessionId,
            },
            nativeMetadata: { sharedHistory: true },
          },
        ]);
        // T3's own turn has not settled yet, so the reply goes ahead instead of failing as busy.
        yield* writeRun(migrated.thread, "running");
        yield* importer.refreshThread(threadId, { forReply: true });
      }
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect.each(["native-t3-chat", "import:codex:retired-original-session"])(
  "refreshes the active native session in %s through a T3 → Codex → T3 round trip",
  (appId) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const base = yield* fs.makeTempDirectoryScoped();
      const home = `${base}/codex`;
      const directory = `${home}/sessions/2026/09/01`;
      const file = `${directory}/rollout-2026-09-01T10-00-00-${sharedNativeId}.jsonl`;
      yield* fs.makeDirectory(directory, { recursive: true });
      const threadId = ThreadId.make(appId);
      const handoffMessage = {
        role: "user" as const,
        text: "Earlier request",
        kind: "user_message" as const,
        status: "completed" as const,
        threadId,
        runId: null,
        itemId: TurnItemId.make("earlier-item"),
        providerThreadId: null,
      };
      const historical = selectHistory({
        messages: [handoffMessage],
        coverage: "Prior T3 history",
        budget: 100_000,
      });
      const records: unknown[] = [
        {
          type: "session_meta",
          payload: { id: sharedNativeId, cwd: "/a/worktree/outside/the/project-root" },
        },
        {
          type: "response_item",
          timestamp: sharedAt(0),
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "# AGENTS.md instructions and environment setup" },
            ],
            internal_chat_message_metadata_passthrough: { turn_id: "injected-history" },
          },
        },
        ...historyResponseItems(historical.messages, historical.context).map((item) => ({
          type: "response_item",
          timestamp: sharedAt(0),
          payload: {
            ...item,
            internal_chat_message_metadata_passthrough: { turn_id: "injected-history" },
          },
        })),
        ...sharedTurn("t3-turn-1", 0, "From T3"),
      ];
      const persist = Effect.suspend(() =>
        fs.writeFileString(
          file,
          records.map((record) => encodeTranscriptRecord(record)).join("\n") + "\n",
        ),
      );
      yield* persist;

      yield* seedOwner(candidate(CODEX_MODEL_SELECTION, sharedNativeId), "active", threadId, {
        thread: {
          title: "Earlier request",
          ...(appId.startsWith("import:") ? { historyOrigin: "v1_import" as const } : {}),
        },
        providerThread: { providerSessionId: ProviderSessionId.make("session") },
      });
      const { thread, providerThreads } = yield* projections.getThreadRecords(threadId, [
        "providerThreads",
      ]);
      const provider = providerThreads[0]!;
      const driver = provider.driver;
      let ownTurnCount = 0;
      const recordOwnTurn = Effect.fn(function* (nativeTurnId: string) {
        ownTurnCount += 1;
        yield* sink.write({
          events: [
            {
              id: yield* ids.allocate.event({ threadId }),
              type: "provider-turn.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make(nativeTurnId),
                providerThreadId: provider.id,
                nodeId: NodeId.make(`node:${nativeTurnId}`),
                runAttemptId: null,
                nativeTurnRef: { driver, nativeId: nativeTurnId, strength: "strong" },
                ordinal: ownTurnCount,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
          ],
        });
      });
      yield* recordOwnTurn("t3-turn-1");
      yield* sink.write({
        events: [
          ...ImportedHistory.importedMessageEvents({
            prefix: "own",
            threadId,
            index: 0,
            message: { role: "user", text: "From T3", createdAt: sharedAt(0) },
          }),
          // A late local status update must not hide earlier external messages.
          ...ImportedHistory.importedMessageEvents({
            prefix: "own",
            threadId,
            index: 1,
            message: { role: "assistant", text: "Done", createdAt: sharedAt(1) },
          }).map((event) =>
            event.type === "message.updated"
              ? {
                  ...event,
                  payload: { ...event.payload, updatedAt: DateTime.makeUnsafe(sharedAt(9)) },
                }
              : event,
          ),
          {
            id: EventId.make(`${threadId}:handoff`),
            type: "context-handoff.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: ContextHandoffId.make(`${threadId}:handoff`),
              threadId,
              targetRunId: RunId.make(`${threadId}:run`),
              fromProviderThreadIds: [],
              toProviderThreadId: provider.id,
              coveredRunOrdinals: { from: 1, to: 1 },
              strategy: "full_thread_summary",
              status: "ready",
              summaryMessageId: null,
              summaryText: "",
              history: {
                messages: [handoffMessage],
                coverage: "Prior T3 history",
                omittedItems: 0,
              },
              delivery: {
                status: "injected",
                nativeThreadId: sharedNativeId,
                itemIds: [handoffMessage.itemId],
              },
              createdByProviderInstanceId: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      const openImporter = makeImporter(
        [],
        Effect.void,
        undefined,
        undefined,
        ServerSettings.layerTest({
          providerInstances: {
            [CODEX_MODEL_SELECTION.instanceId]: { driver, config: { homePath: home } },
          },
        }),
      );
      const importer = yield* openImporter;
      const { detached } = importer;
      const messages = () =>
        publishedEvents(importer).flatMap((event) =>
          event.type === "message.updated" ? [event.payload.text] : [],
        );

      yield* importer.refreshThread(threadId);
      expect(messages()).toEqual([]);
      expect(detached).toEqual([]);
      records.push(...sharedTurn("codex-turn-2", 2, "From Codex"));
      yield* persist;
      yield* importer.refreshThread(threadId);
      expect(messages()).toEqual(["From Codex", "Done"]);
      expect(detached).toEqual([threadId]);
      yield* importer.refreshThread(threadId, { forReply: true });
      expect(messages()).toEqual(["From Codex", "Done"]);
      expect(detached).toHaveLength(1);

      records.push(...sharedTurn("t3-turn-3", 4, "Back in T3"));
      yield* recordOwnTurn("t3-turn-3");
      yield* persist;
      yield* importer.refreshThread(threadId);
      expect(messages()).toEqual(["From Codex", "Done"]);
      expect(
        (yield* projections.getThreadRecords(threadId, ["providerThreads"])).providerThreads,
      ).toMatchObject([
        {
          id: provider.id,
          nativeThreadRef: { nativeId: sharedNativeId },
          nativeMetadata: { sharedHistory: true },
        },
      ]);

      records.push(
        ...sharedTurn("codex-turn-before-busy", 6, "Completed before busy"),
        ...sharedTurn("codex-turn-4", 8, "Still running", false),
      );
      yield* persist;
      yield* importer.refreshThread(threadId);
      expect(messages()).toEqual(["From Codex", "Done", "Completed before busy", "Done"]);
      const busy = yield* importer.refreshThread(threadId, { forReply: true }).pipe(Effect.flip);
      expect(busy.reason).toBe("busy");
      expect(messages()).toHaveLength(4);
      yield* writeRun(thread, "running");
      yield* importer.refreshThread(threadId, { forReply: true });
      expect(detached).toHaveLength(1);
      yield* writeRun(thread, "completed");
      records.push({
        type: "event_msg",
        timestamp: sharedAt(10),
        payload: { type: "task_complete", turn_id: "codex-turn-4" },
      });
      yield* persist;
      yield* importer.refreshThread(threadId, { forReply: true });
      expect(messages()).toEqual([
        "From Codex",
        "Done",
        "Completed before busy",
        "Done",
        "Still running",
        "Done",
      ]);
      expect(detached).toHaveLength(2);
      yield* fs.remove(file);
      const missing = yield* importer.refreshThread(threadId, { forReply: true }).pipe(Effect.flip);
      expect(missing.reason).toBe("unavailable");
      yield* persist;

      // T3 stopped this turn, but its app-server exited before writing
      // turn_aborted. The open rollout turn is T3's own, so replies continue.
      records.push(...sharedTurn("t3-turn-5", 12, "Stopped in T3", false));
      yield* recordOwnTurn("t3-turn-5");
      yield* persist;
      yield* importer.refreshThread(threadId, { forReply: true });
      expect(messages()).toHaveLength(6);

      // A fresh service has no fingerprint cache: native IDs still prevent duplicates.
      const restarted = yield* openImporter;
      yield* restarted.refreshThread(threadId);
      expect(restarted.published).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(persistence, NodeServices.layer))),
);

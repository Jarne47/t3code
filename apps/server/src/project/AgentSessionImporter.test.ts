import { expect, it } from "@effect/vitest";
import {
  type AgentSessionSource,
  type ServerSettingsError,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type ApplicationStoredEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { historyResponseItems, selectHistory } from "@t3tools/provider-core/server/handoffBudget";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
} from "../orchestration-v2/testkit/fixtures/shared.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as AgentSessionImporter from "./AgentSessionImporter.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";

const projectId = ProjectId.make("agent-session-import-project");
const providerInstanceId = ProviderInstanceId.make("codex");
const providerSessionId = "native-codex-thread";
const threadId = ThreadId.make(`import:${providerInstanceId}:${providerSessionId}`);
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

it.effect.each([false, true])(
  "imports messages once and preserves the native binding (discovery=%s)",
  (discoverNew) => {
    const writes: Array<ReadonlyArray<OrchestrationV2DomainEvent>> = [];
    const upserts: Array<unknown> = [];
    const recorded: Array<unknown> = [];
    let imported = false;
    let busy = false;
    let switched = false;
    let hasLinkedHistory = discoverNew;
    let locallyOwned = false;
    let projectedOwner: ThreadId | null = null;
    let currentTitle = "Imported thread";
    const messages: AgentSessionScanner.AgentSessionThreadMessage[] = [
      { role: "user", text: "Fix it", createdAt: "2026-09-01T10:00:00.000Z" },
      { role: "assistant", text: "Fixed", createdAt: "2026-09-01T10:01:00.000Z" },
    ];
    const scanner = AgentSessionScanner.AgentSessionScanner.of({
      scan: Effect.die("unused"),
      readCodexThread: () => Effect.die("unused"),
      recentThreads: () =>
        Stream.succeed({
          _tag: "Importable",
          worktree: null,
          source: {
            provider: "codex",
            providerInstanceId,
            providerSessionId,
            filePath: "/tmp/native-codex-thread.jsonl",
            size: 100,
            mtimeMs: 2,
            device: 3,
            inode: 4,
            birthtimeMs: 1,
          },
          thread: {
            source: "codex",
            providerInstanceId,
            providerSessionId,
            title: "Imported thread",
            model: "gpt-5.4",
            createdAt: "2026-09-01T10:00:00.000Z",
            updatedAt: "2026-09-01T10:01:00.000Z",
            messages,
            omittedMessageCount: 0,
          },
        }),
    });
    const testLayer = AgentSessionImporter.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getNativeThreadBindings: () =>
              Effect.succeed(
                projectedOwner === null
                  ? []
                  : [{ threadId: projectedOwner, providerInstanceId, nativeId: providerSessionId }],
              ),
          }),
          Layer.succeed(AgentSessionScanner.AgentSessionScanner, scanner),
          ServerSettings.layerTest(),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({ id: projectId, workspaceRoot: "/workspace/project" } as never),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: (threadId) =>
              // The linked thread owns its transcripts through its project.
              threadId === "native-t3-thread"
                ? Effect.succeed({ thread: { projectId, deletedAt: null } } as never)
                : imported
                  ? Effect.succeed({
                      thread: {
                        ...writes.flat().find((event) => event.type === "thread.created")!.payload,
                        title: currentTitle,
                      },
                      messages: writes
                        .flat()
                        .filter((event) => event.type === "message.updated")
                        .map((event) => event.payload),
                      turnItems: writes
                        .flat()
                        .filter((event) => event.type === "turn-item.updated")
                        .map((event) => event.payload),
                      providerTurns: [],
                      contextHandoffs: [],
                      runs: busy ? [{ status: "running" }] : [],
                      providerThreads: switched
                        ? []
                        : writes
                            .flat()
                            .filter((event) => event.type === "provider-thread.updated")
                            .map((event) => event.payload),
                    } as never)
                  : Effect.fail(
                      new Orchestrator.OrchestratorProjectionError({
                        threadId,
                        cause: new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }),
                      }),
                    ),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            write: (input) =>
              Effect.sync(() => {
                writes.push(input.events);
                for (const event of input.events) {
                  if (event.type === "thread.metadata-updated") currentTitle = event.payload.title;
                }
                imported = true;
                return input.events as never;
              }),
          }),
          Layer.mock(ProviderSessionRuntime.ProviderSessionRuntimeRepository)({
            list: () =>
              Effect.succeed(
                hasLinkedHistory
                  ? [
                      {
                        threadId: ThreadId.make("native-t3-thread"),
                        providerName: "codex",
                        providerInstanceId,
                        resumeCursor: locallyOwned ? { threadId: providerSessionId } : null,
                        runtimePayload: {
                          cwd: "/workspace/project",
                          importedTranscripts: [
                            {
                              provider: "codex",
                              providerInstanceId,
                              providerSessionId: "previous-session",
                              filePath: "/tmp/previous-session.jsonl",
                              size: 10,
                              mtimeMs: 2,
                              device: 3,
                              inode: 4,
                              birthtimeMs: 1,
                            },
                          ],
                        },
                      } as never,
                    ]
                  : [],
              ),
            // Like the repository's onConflict "ignore": the first row for a thread wins.
            upsert: (input) =>
              Effect.sync(() => {
                if (!upserts.some((row) => (row as typeof input).threadId === input.threadId)) {
                  upserts.push(input);
                }
              }),
            recordImportedTranscript: (input) => Effect.sync(() => void recorded.push(input)),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            detach: () => Effect.void,
          }),
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          ThreadCommandExecutor.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const importer = yield* AgentSessionImporter.AgentSessionImporter;
      expect(yield* importer.importRecentAgentThreads({ projectId }, { discoverNew })).toEqual({
        importedCount: 1,
        skippedCount: 0,
      });
      // Nothing new in the transcript, so the rescan imports nothing.
      expect(yield* importer.importRecentAgentThreads({ projectId })).toEqual({
        importedCount: 0,
        skippedCount: 0,
      });

      expect(writes).toHaveLength(1);
      expect(writes[0]?.map((event) => event.type)).toEqual([
        "thread.created",
        "message.updated",
        "turn-item.updated",
        "message.updated",
        "turn-item.updated",
        "provider-thread.updated",
      ]);
      const created = writes[0]?.find((event) => event.type === "thread.created");
      const providerThread = writes[0]?.find((event) => event.type === "provider-thread.updated");
      expect(created?.payload).toMatchObject({
        id: threadId,
        activeProviderThreadId: providerThread?.payload.id,
        historyOrigin: "v1_import",
        settledOverride: discoverNew ? null : "settled",
        settledAt: discoverNew ? null : DateTime.makeUnsafe("2026-09-01T10:01:00.000Z"),
      });
      expect(providerThread?.payload).toMatchObject({
        appThreadId: threadId,
        nativeThreadRef: {
          driver: "codex",
          nativeId: providerSessionId,
          strength: "strong",
        },
      });
      expect(
        writes[0]
          ?.filter((event) => event.type === "message.updated")
          .map((event) => event.payload.text),
      ).toEqual(["Fix it", "Fixed"]);
      expect(upserts).toEqual([
        expect.objectContaining({
          threadId,
          providerInstanceId,
          resumeCursor: { threadId: providerSessionId },
        }),
      ]);
      expect(recorded).toHaveLength(2);
      messages.push({
        role: "assistant",
        text: "External follow-up",
        createdAt: "2026-09-01T10:02:00.000Z",
      });
      busy = true;
      expect(yield* importer.importRecentAgentThreads({ projectId })).toEqual({
        importedCount: 0,
        skippedCount: 1,
      });
      busy = false;
      switched = true;
      expect(yield* importer.importRecentAgentThreads({ projectId })).toEqual({
        importedCount: 0,
        skippedCount: 1,
      });
      expect(recorded).toHaveLength(2);
      switched = false;
      expect(
        yield* importer.importRecentAgentThreads({ projectId }, { importedOnly: true }),
      ).toEqual({ importedCount: 1, skippedCount: 0 });
      expect(writes).toHaveLength(2);
      expect(writes[1]?.map((event) => event.type)).toEqual([
        "message.updated",
        "turn-item.updated",
      ]);
      expect(writes[1]?.find((event) => event.type === "message.updated")?.payload.text).toBe(
        "External follow-up",
      );
      expect(writes[1]?.find((event) => event.type === "turn-item.updated")?.payload.ordinal).toBe(
        3,
      );
      yield* importer.importRecentAgentThreads({ projectId });
      expect(writes).toHaveLength(2);
      expect(upserts).toHaveLength(1);
      currentTitle = "<recommended_plugins>";
      yield* importer.importRecentAgentThreads({ projectId });
      expect(writes).toHaveLength(3);
      expect(writes[2]?.map((event) => event.type)).toEqual(["thread.metadata-updated"]);
      expect(currentTitle).toBe("Imported thread");
      currentTitle = "My chosen title";
      yield* importer.importRecentAgentThreads({ projectId });
      expect(writes).toHaveLength(3);
      expect(currentTitle).toBe("My chosen title");
      hasLinkedHistory = true;
      locallyOwned = true;
      expect(
        yield* importer.importRecentAgentThreads({ projectId }, { discoverNew: true }),
      ).toEqual({
        importedCount: 0,
        skippedCount: 0,
      });
      expect(writes).toHaveLength(3);
      // Normal V2 threads have no legacy runtime cursor. Their durable native
      // binding must prevent both explicit imports and background duplicates.
      locallyOwned = false;
      projectedOwner = ThreadId.make("native-v2-thread");
      expect(yield* importer.importRecentAgentThreads({ projectId })).toEqual({
        importedCount: 0,
        skippedCount: 0,
      });
      expect(
        yield* importer.importRecentAgentThreads({ projectId }, { discoverNew: true }),
      ).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(writes).toHaveLength(3);
      hasLinkedHistory = false;
      expect(yield* importer.importRecentAgentThreads({ projectId })).toEqual({
        importedCount: 0,
        skippedCount: 0,
      });
      expect(writes).toHaveLength(3);
      expect(
        yield* importer.importRecentAgentThreads({ projectId }, { discoverNew: true }),
      ).toEqual({
        importedCount: 0,
        skippedCount: 0,
      });
      expect(writes).toHaveLength(3);
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect.each(["codex", "claudeAgent"] as const)(
  "refreshes migrated %s history without restoring a retired native binding",
  (source) => {
    const instanceId = ProviderInstanceId.make(source);
    const nativeId = "01a0aa9c-d1e2-7c92-b569-fe56e5e8f83f";
    const importedId = ThreadId.make(`import:${instanceId}:${nativeId}`);
    const writes: Array<ReadonlyArray<OrchestrationV2DomainEvent>> = [];
    const recorded: Array<unknown> = [];
    let hasRun = false;
    let runStatus: "completed" | "running" = "completed";
    let runtimeStatus: "running" | "stopped" = "stopped";
    let resumeId = nativeId;
    let runtimeInstanceId = instanceId;
    const original = {
      id: `${importedId}:000000`,
      role: "user",
      text: "Original request",
      createdAt: DateTime.makeUnsafe("2026-09-01T10:00:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-09-01T10:00:00.000Z"),
    };
    const originalItem = { ordinal: 1 };
    const runtime = () => ({
      threadId: importedId,
      providerName: source,
      providerInstanceId: runtimeInstanceId,
      adapterKey: source,
      runtimeMode: "full-access" as const,
      status: runtimeStatus,
      lastSeenAt: "2026-09-01T10:00:00.000Z",
      resumeCursor: source === "codex" ? { threadId: resumeId } : { resume: resumeId },
      runtimePayload: { cwd: "/workspace/project" },
    });
    const testLayer = AgentSessionImporter.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
          ServerSettings.layerTest(),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getNativeThreadBindings: () => Effect.succeed([]),
          }),
          Layer.mock(AgentSessionScanner.AgentSessionScanner)({
            recentThreads: () =>
              Stream.succeed({
                _tag: "Importable",
                worktree: null,
                source: {
                  provider: source,
                  providerInstanceId: instanceId,
                  providerSessionId: nativeId,
                  filePath: "/tmp/migrated-history.jsonl",
                  size: 100,
                  mtimeMs: 2,
                  device: 3,
                  inode: 4,
                  birthtimeMs: 1,
                },
                thread: {
                  source,
                  providerInstanceId: instanceId,
                  providerSessionId: nativeId,
                  title: "Migrated thread",
                  model: null,
                  createdAt: "2026-09-01T10:00:00.000Z",
                  updatedAt: "2026-09-02T10:00:00.000Z",
                  omittedMessageCount: 0,
                  messages: [
                    { role: "user", text: original.text, createdAt: "2026-09-01T10:00:00.000Z" },
                    {
                      role: "assistant",
                      text: "Recovered reply",
                      createdAt: "2026-09-02T10:00:00.000Z",
                    },
                  ],
                },
              }),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({ id: projectId, workspaceRoot: "/workspace/project" } as never),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadShell: () =>
              Effect.succeed({
                projectId,
                activeRunId: null,
                activeProviderThreadId: null,
              } as never),
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: importedId,
                  projectId,
                  title: "Migrated thread",
                  historyOrigin: "v1_import",
                  activeProviderThreadId: null,
                  deletedAt: null,
                  createdAt: original.createdAt,
                },
                messages: [
                  original,
                  ...writes
                    .flat()
                    .filter((event) => event.type === "message.updated")
                    .map((event) => event.payload),
                ],
                turnItems: [
                  originalItem,
                  ...writes
                    .flat()
                    .filter((event) => event.type === "turn-item.updated")
                    .map((event) => event.payload),
                ],
                providerTurns: [],
                contextHandoffs: [],
                runs: hasRun ? [{ status: runStatus }] : [],
                providerThreads: [],
              } as never),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            write: (input) =>
              Effect.sync(() => {
                writes.push(input.events);
                return [];
              }),
          }),
          Layer.mock(ProviderSessionRuntime.ProviderSessionRuntimeRepository)({
            list: () => Effect.succeed([runtime()]),
            getByThreadId: () => Effect.succeedSome(runtime()),
            upsert: () => Effect.void,
            recordImportedTranscript: (input) => Effect.sync(() => void recorded.push(input)),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            detach: () => Effect.void,
          }),
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          ThreadCommandExecutor.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const importer = yield* AgentSessionImporter.AgentSessionImporter;
      const refresh = () =>
        importer.importRecentAgentThreads({ projectId }, { importedOnly: true });
      resumeId = "different-native-session";
      expect(yield* refresh()).toEqual({ importedCount: 0, skippedCount: 1 });
      resumeId = nativeId;
      runtimeInstanceId = ProviderInstanceId.make("another-instance");
      expect(yield* refresh()).toEqual({ importedCount: 0, skippedCount: 1 });
      runtimeInstanceId = instanceId;
      runtimeStatus = "running";
      expect(yield* refresh()).toEqual({ importedCount: 0, skippedCount: 1 });
      runtimeStatus = "stopped";
      hasRun = true;
      expect(yield* refresh()).toEqual({ importedCount: 0, skippedCount: 1 });
      hasRun = false;
      expect(writes).toHaveLength(0);
      expect(recorded).toHaveLength(0);

      expect(yield* refresh()).toEqual({ importedCount: 1, skippedCount: 0 });
      expect(writes).toHaveLength(1);
      expect(writes[0]?.map((event) => event.type)).toEqual([
        "message.updated",
        "turn-item.updated",
      ]);
      expect(writes[0]?.find((event) => event.type === "message.updated")?.payload).toMatchObject({
        text: "Recovered reply",
        threadId: importedId,
      });
      expect(writes[0]?.find((event) => event.type === "turn-item.updated")?.payload.ordinal).toBe(
        2,
      );
      // Unchanged since the last refresh, so nothing more is imported.
      expect(yield* refresh()).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(writes).toHaveLength(1);
      expect(recorded).toHaveLength(2);
      if (source === "codex") {
        yield* importer.refreshThread(importedId, { forReply: true });
        const binding = writes.flat().find((event) => event.type === "provider-thread.updated");
        expect(binding?.payload).toMatchObject({
          nativeThreadRef: { driver: "codex", nativeId },
          nativeMetadata: { sharedHistory: true },
        });
        // T3's own turn has not settled yet, so the reply goes ahead instead of failing as busy.
        hasRun = true;
        runStatus = "running";
        yield* importer.refreshThread(importedId, { forReply: true });
      }
    }).pipe(Effect.provide(testLayer));
  },
);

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
) {
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { providerInstanceId, providerSessionId, provider } = source.source;
  const nativeThreadId = nativeId(source);
  const threadId = ThreadId.make(`owner:${providerInstanceId}:${providerSessionId}`);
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

const makeImporter = Effect.fn(function* (
  candidates: ReadonlyArray<AgentSessionScanner.AgentSessionRecentThread>,
  beforeTransaction: Effect.Effect<void> = Effect.void,
  getAdapter?: ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape["get"],
  threadCommands?: ThreadCommandExecutor.ThreadCommandExecutor["Service"],
  settings: Layer.Layer<
    ServerSettings.ServerSettingsService,
    ServerSettingsError
  > = ServerSettings.layerTest(),
  realScan?: {
    readonly workspaceRoot: string;
    readonly scanner: AgentSessionScanner.AgentSessionScanner["Service"];
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const published: Array<ApplicationStoredEvent> = [];
  const withTransaction: typeof sql.withTransaction = (effect) =>
    beforeTransaction.pipe(Effect.andThen(sql.withTransaction(effect)));
  const importSql = new Proxy(sql, {
    get: (target, key, receiver) =>
      key === "withTransaction" ? withTransaction : Reflect.get(target, key, receiver),
  });
  const sinkLayer = Layer.fresh(EventSink.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(SqlClient.SqlClient, importSql),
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
  const context = yield* Layer.build(
    AgentSessionImporter.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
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
          realScan === undefined
            ? Layer.mock(AgentSessionScanner.AgentSessionScanner)({
                recentThreads: () => Stream.fromIterable(candidates),
              })
            : Layer.succeed(AgentSessionScanner.AgentSessionScanner, realScan.scanner),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                id: projectId,
                workspaceRoot: realScan?.workspaceRoot ?? "/workspace/project",
              } as never),
          }),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            detach: () => Effect.void,
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: (threadId, fields) =>
              projections
                .getThreadRecords(threadId, fields)
                .pipe(
                  Effect.mapError(
                    (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
                  ),
                ),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)(
            getAdapter === undefined ? {} : { get: getAdapter },
          ),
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
    importNativeHistory: importer.importNativeHistory,
    published,
  };
});

it.effect(
  "ignores owned sessions, including archived and deleted threads, but imports other instances and unowned sessions",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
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
      unowned.worktree = { path: "/workspace/project/.claude/worktrees/feat", branch: "feat" };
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
        expect(yield* runtimes.getByThreadId({ threadId })).toEqual(Option.none());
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
        expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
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
      expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
        providerInstanceId: source.source.providerInstanceId,
        resumeCursor: { threadId: source.source.providerSessionId },
        runtimePayload: { importedTranscripts: [source.source] },
      });
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("counts only new threads when re-importing cached and recovered transcripts", () =>
  Effect.gen(function* () {
    const events = yield* EventStore.EventStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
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
      { _tag: "Skipped" },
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
    expect(
      Option.getOrThrow(yield* runtimes.getByThreadId({ threadId: importId(recovered) })),
    ).toMatchObject({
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
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    expect((yield* projections.getThreadRecords(threadId, ["runs"])).runs).toEqual([]);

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

    expect(yield* (yield* makeImporter([continued])).run).toMatchObject({ skippedCount: 0 });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue in the terminal", "Continued in the terminal"]);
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
      const opened: Array<ProviderAdapter.ProviderAdapterV2OpenSessionInput> = [];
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
      const adapter = {
        openSession: (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              opened.push(input);
              return {
                readThreadSnapshot: ({ providerThread }) =>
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
              } as Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "readThreadSnapshot">;
            }),
            () =>
              Effect.sync(() => {
                closed = true;
              }),
          ),
      } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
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

it.effect("releases the ACP import lock when a native session never answers", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
    const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "native-history-hang"));
    const opened = yield* Deferred.make<void>();
    let closed = false;
    // An agent that only resumes sessions and never answers its first session/resume.
    const adapter = {
      openSession: () =>
        Effect.suspend(() => {
          if (!closed) {
            return Effect.addFinalizer(() =>
              Effect.sync(() => {
                closed = true;
              }),
            ).pipe(
              Effect.andThen(Deferred.succeed(opened, undefined)),
              Effect.andThen(Effect.never),
            );
          }
          return Effect.succeed({
            readThreadSnapshot: ({ providerThread }) =>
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
          } as Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "readThreadSnapshot">);
        }),
    } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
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
  const adapter = {
    openSession: () =>
      Effect.succeed({
        readThreadSnapshot: ({ providerThread }) =>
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
      } as Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "readThreadSnapshot">),
  } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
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

it.effect("imports under a policy ceiling in the project's default, kept under the ceiling", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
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
    expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId })).runtimeMode).toBe(
      "auto-accept-edits",
    );
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

const encodeTranscriptRecord = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const sharedNativeId = "01a0aa9c-d1e2-7c92-b569-fe56e5e8f83f";
const sharedInstanceId = ProviderInstanceId.make("codex");
const sharedProjectId = ProjectId.make("shared-conversation-project");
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

it.effect.each(["native-t3-chat", "import:codex:retired-original-session"])(
  "refreshes the active native session in %s through a T3 → Codex → T3 round trip",
  (appId) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped();
      const home = `${base}/codex`;
      const directory = `${home}/sessions/2026/09/01`;
      const file = `${directory}/rollout-2026-09-01T10-00-00-${sharedNativeId}.jsonl`;
      yield* fs.makeDirectory(directory, { recursive: true });
      const handoffMessage = {
        role: "user" as const,
        text: "Earlier request",
        kind: "user_message",
        status: "completed",
        threadId: ThreadId.make(appId),
        runId: null,
        itemId: TurnItemId.make("earlier-item"),
        providerThreadId: null,
      };
      const historical = selectHistory({
        messages: [handoffMessage],
        coverage: "Prior T3 history",
        budget: 100_000,
      });
      const contextHandoffs = [
        {
          delivery: {
            status: "injected",
            nativeThreadId: sharedNativeId,
            itemIds: [handoffMessage.itemId],
          },
          history: { messages: [handoffMessage], coverage: "Prior T3 history", omittedItems: 0 },
        },
      ];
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
      const persist = () =>
        fs.writeFileString(
          file,
          records.map((record) => encodeTranscriptRecord(record)).join("\n") + "\n",
        );
      yield* persist();
      const threadId = ThreadId.make(appId);
      let activeRunId: string | null = null;
      const thread = {
        title: "Earlier request",
        id: threadId,
        projectId: sharedProjectId,
        activeProviderThreadId: "provider-thread",
        deletedAt: null,
        historyOrigin: appId.startsWith("import:") ? "v1_import" : "native",
        createdAt: DateTime.makeUnsafe(sharedAt(0)),
        updatedAt: DateTime.makeUnsafe(sharedAt(9)),
      };
      const provider = {
        id: "provider-thread",
        providerInstanceId: sharedInstanceId,
        providerSessionId: "session",
        nativeThreadRef: { driver: "codex", nativeId: sharedNativeId, strength: "strong" },
        pendingBackgroundTasks: [],
        updatedAt: DateTime.makeUnsafe(sharedAt(0)),
        nativeMetadata: { sharedHistory: false },
      };
      const ownMessages = [
        {
          role: "user",
          text: "From T3",
          createdAt: DateTime.makeUnsafe(sharedAt(0)),
          updatedAt: DateTime.makeUnsafe(sharedAt(0)),
        },
        // A late local status update must not hide earlier external messages.
        {
          role: "assistant",
          text: "Done",
          createdAt: DateTime.makeUnsafe(sharedAt(1)),
          updatedAt: DateTime.makeUnsafe(sharedAt(9)),
        },
      ];
      const ownTurns = [{ nativeTurnRef: { driver: "codex", nativeId: "t3-turn-1" } }];
      const events: OrchestrationV2DomainEvent[] = [];
      const detached: string[] = [];
      const store = Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () => Effect.succeedSome({ id: sharedProjectId, workspaceRoot: "/project" } as never),
      });
      const runtimes = Layer.mock(ProviderSessionRuntime.ProviderSessionRuntimeRepository)({
        getByThreadId: () => Effect.succeedNone,
        list: () => Effect.succeed([]),
        upsert: () => Effect.void,
        recordImportedTranscript: () => Effect.void,
      });
      const scanner = AgentSessionScanner.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            store,
            runtimes,
            ServerSettings.layerTest({
              providerInstances: {
                [sharedInstanceId]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { homePath: home },
                },
              },
            }),
            ServerConfig.layerTest(base, { prefix: "t3-shared-sync-config-" }),
          ),
        ),
      );
      const dependencies = Layer.mergeAll(
        ServerSettings.layerTest(),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getNativeThreadBindings: () => Effect.succeed([]),
        }),
        scanner,
        store,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        ThreadCommandExecutor.layer,
        runtimes,
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          detach: (input) =>
            Effect.sync(() => {
              detached.push(input.threadId);
            }),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadShell: () => Effect.succeed({ ...thread, activeRunId } as never),
          getThreadRecords: () =>
            Effect.succeed({
              thread,
              providerThreads: [provider],
              providerTurns: ownTurns,
              contextHandoffs,
              runs: activeRunId === null ? [] : [{ status: "running" }],
              messages: [
                ...ownMessages,
                ...events.flatMap((event) =>
                  event.type === "message.updated" ? [event.payload] : [],
                ),
              ],
              turnItems: events.flatMap((event) =>
                event.type === "turn-item.updated" ? [event.payload] : [],
              ),
            } as never),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          write: (input) =>
            Effect.sync(() => {
              events.push(...input.events);
              for (const event of input.events) {
                if (event.type === "provider-thread.updated") {
                  expect(event.payload.nativeThreadRef?.nativeId).toBe(sharedNativeId);
                  provider.nativeMetadata.sharedHistory =
                    event.payload.nativeMetadata?.sharedHistory === true;
                }
              }
              return [];
            }),
        }),
      );
      const run = Effect.gen(function* () {
        const importer = yield* AgentSessionImporter.AgentSessionImporter;
        const messages = () =>
          events.flatMap((event) => (event.type === "message.updated" ? [event.payload.text] : []));
        yield* importer.refreshThread(threadId);
        expect(messages()).toEqual([]);
        expect(detached).toEqual([]);
        records.push(...sharedTurn("codex-turn-2", 2, "From Codex"));
        yield* persist();
        yield* importer.refreshThread(threadId);
        expect(messages()).toEqual(["From Codex", "Done"]);
        expect(detached).toEqual([threadId]);
        yield* importer.refreshThread(threadId, { forReply: true });
        expect(messages()).toEqual(["From Codex", "Done"]);
        expect(detached).toHaveLength(1);

        records.push(...sharedTurn("t3-turn-3", 4, "Back in T3"));
        ownTurns.push({ nativeTurnRef: { driver: "codex", nativeId: "t3-turn-3" } });
        yield* persist();
        yield* importer.refreshThread(threadId);
        expect(messages()).toEqual(["From Codex", "Done"]);
        expect(provider.nativeThreadRef.nativeId).toBe(sharedNativeId);
        expect(provider.nativeMetadata.sharedHistory).toBe(true);

        records.push(
          ...sharedTurn("codex-turn-before-busy", 6, "Completed before busy"),
          ...sharedTurn("codex-turn-4", 8, "Still running", false),
        );
        yield* persist();
        yield* importer.refreshThread(threadId);
        expect(messages()).toEqual(["From Codex", "Done", "Completed before busy", "Done"]);
        const busy = yield* importer.refreshThread(threadId, { forReply: true }).pipe(Effect.flip);
        expect(busy.reason).toBe("busy");
        expect(messages()).toHaveLength(4);
        activeRunId = "a-t3-run";
        yield* importer.refreshThread(threadId, { forReply: true });
        expect(detached).toHaveLength(1);
        activeRunId = null;
        records.push({
          type: "event_msg",
          timestamp: sharedAt(10),
          payload: { type: "task_complete", turn_id: "codex-turn-4" },
        });
        yield* persist();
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
        const missing = yield* importer
          .refreshThread(threadId, { forReply: true })
          .pipe(Effect.flip);
        expect(missing.reason).toBe("unavailable");
        yield* persist();

        // T3 stopped this turn, but its app-server exited before writing
        // turn_aborted. The open rollout turn is T3's own, so replies continue.
        records.push(...sharedTurn("t3-turn-5", 12, "Stopped in T3", false));
        ownTurns.push({ nativeTurnRef: { driver: "codex", nativeId: "t3-turn-5" } });
        yield* persist();
        yield* importer.refreshThread(threadId, { forReply: true });
        expect(messages()).toHaveLength(6);
      }).pipe(Effect.provide(AgentSessionImporter.layer.pipe(Layer.provide(dependencies))));
      yield* run;
      // A fresh service has no fingerprint cache: native IDs still prevent duplicates.
      const count = events.length;
      yield* Effect.gen(function* () {
        const importer = yield* AgentSessionImporter.AgentSessionImporter;
        yield* importer.refreshThread(threadId);
      }).pipe(Effect.provide(AgentSessionImporter.layer.pipe(Layer.provide(dependencies))));
      expect(events).toHaveLength(count);
    }).pipe(Effect.provide(NodeServices.layer)),
);

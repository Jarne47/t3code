import {
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  AgentSessionScanError,
  AgentSessionSource,
  type AgentSessionImportSource as ImportSource,
  type AgentSessionImportInput,
  type AgentSessionImportResult,
} from "@t3tools/contracts/agentSessions";
import { EventId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL, DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  isRuntimeModeAbove,
} from "@t3tools/contracts/providerPolicy";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { historyResponseItems, selectHistory } from "@t3tools/provider-core/server/handoffBudget";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

const IMPORT_EVENT_PREFIX = "agent-session-import:v2";
// Keeps each IN (?) query below SQLite's 32,766 bound-parameter limit.
const THREAD_METADATA_BATCH_SIZE = 10_000;
const CLAUDE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const decodeImportedResumeCursor = Schema.decodeUnknownOption(
  Schema.Struct({
    threadId: Schema.optional(Schema.String),
    resume: Schema.optional(Schema.String),
  }),
);

type ImportOutcome =
  | "imported"
  | "existing"
  | "thread-busy"
  | "thread-diverged"
  | "thread-deleting"
  | "thread-missing"
  | "failed";
type ImportSkipReason =
  | AgentSessionScanner.AgentSessionSkipReason
  | Exclude<ImportOutcome, "imported" | "existing">;

class AgentSessionUnresumableSessionError extends Schema.TaggedError<AgentSessionUnresumableSessionError>()(
  "AgentSessionUnresumableSessionError",
  {
    source: AgentSessionSource,
    providerSessionId: Schema.String,
  },
) {
  override get message(): string {
    return `Session '${this.providerSessionId}' from '${this.source}' cannot be resumed.`;
  }
}

class AgentSessionThreadProjectConflictError extends Schema.TaggedError<AgentSessionThreadProjectConflictError>()(
  "AgentSessionThreadProjectConflictError",
  {
    threadId: ThreadId,
    expectedProjectId: ProjectId,
    actualProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' belongs to project '${this.actualProjectId}', not '${this.expectedProjectId}'.`;
  }
}

class AgentSessionThreadModifiedError extends Schema.TaggedError<AgentSessionThreadModifiedError>()(
  "AgentSessionThreadModifiedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' already contains non-imported activity.`;
  }
}

export class AgentSessionThreadRefreshError extends Schema.TaggedError<AgentSessionThreadRefreshError>()(
  "AgentSessionThreadRefreshError",
  {
    threadId: ThreadId,
    reason: Schema.Literals(["busy", "diverged", "unavailable"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "busy":
        return "This Codex conversation is still running. Wait for it to finish before replying here.";
      case "diverged":
        return "This conversation has a different native session. Its separate histories must be reconciled before sharing it with Codex.";
      case "unavailable":
        return "Could not refresh the linked conversation. Check that its source transcript is available and try again.";
    }
  }
}

const isThreadRefreshError = Schema.is(AgentSessionThreadRefreshError);

const SETTLED_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

/** Whether T3's own turn or background work still owns the thread, so syncing must wait. */
function hasUnsettledOwnWork(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "status">>,
  provider: Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks"> | undefined,
): boolean {
  return (
    runs.some((run) => !SETTLED_RUN_STATUSES.has(run.status)) ||
    (provider?.pendingBackgroundTasks?.length ?? 0) > 0
  );
}
/** Matched by content: turns run here shift positions against a capped transcript window. */
function holdsTranscript(
  stored: ReadonlyArray<{ readonly role: string; readonly text: string }>,
  transcript: ReadonlyArray<{ readonly role: string; readonly text: string }>,
): boolean {
  const unmatched = new Map<string, number>();
  for (const { role, text } of stored) {
    const key = `${role}:${text}`;
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
  return transcript.every(({ role, text }) => {
    const key = `${role}:${text}`;
    const left = unmatched.get(key) ?? 0;
    unmatched.set(key, left - 1);
    return left > 0;
  });
}
class NativeHistoryUnsupportedError extends Schema.TaggedError<NativeHistoryUnsupportedError>()(
  "NativeHistoryUnsupportedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `The agent of thread '${this.threadId}' cannot load its native session's history.`;
  }
}

// ACP imports read the history while holding the session-mutation lock, and an agent can
// leave session/resume or initialize unanswered. Longer than session/load's own deadline.
const NATIVE_HISTORY_READ_TIMEOUT = "2 minutes";

/**
 * Whether a thread bound to a native session still lacks its native history.
 * Once a turn has run, the native session also holds that turn's messages, so
 * its history can no longer be imported as run-less items.
 */
export function isNativeHistoryPending(input: {
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly hasRun: boolean;
}): boolean {
  return input.historyOrigin !== "v1_import" && !input.hasRun;
}

function dateTime(value: string): DateTime.Utc {
  return DateTime.makeUnsafe(value);
}

const messageEvents = (input: {
  readonly threadId: ThreadId;
  readonly index: number;
  readonly message: ImportedHistory.ImportedHistoryMessage & { readonly nativeItemId?: string };
}) =>
  ImportedHistory.importedMessageEvents({
    prefix: IMPORT_EVENT_PREFIX,
    ...input,
    // Shared Codex threads dedupe later rollout reads by native item id.
    nativeItemRef:
      input.message.nativeItemId === undefined
        ? null
        : {
            driver: ProviderDriverKind.make("codex"),
            nativeId: input.message.nativeItemId,
            strength: "strong",
          },
  });

const importedContextUsage = (thread: AgentSessionScanner.AgentSessionThread) =>
  thread.contextTokens === null ? null : { usedTokens: thread.contextTokens };

const providerThreadEvent = (
  threadId: ThreadId,
  payload: OrchestrationV2ProviderThread,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`${IMPORT_EVENT_PREFIX}:provider-thread:${payload.id}`),
  type: "provider-thread.updated",
  threadId,
  driver: payload.driver,
  providerInstanceId: payload.providerInstanceId,
  occurredAt: payload.updatedAt,
  payload,
});

function historyTruncatedEvent(input: {
  readonly threadId: ThreadId;
  readonly at: DateTime.Utc;
  readonly omittedMessageCount: number;
}): OrchestrationV2DomainEvent {
  const { threadId, at, omittedMessageCount } = input;
  return {
    id: EventId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: at,
    payload: {
      id: TurnItemId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "system_notice",
      message: `${omittedMessageCount} earlier ${omittedMessageCount === 1 ? "message was" : "messages were"} not imported. This thread keeps the first user message and the most recent history. The original session transcript is unchanged.`,
    },
  };
}

const make = Effect.gen(function* () {
  const scanner = yield* AgentSessionScanner.AgentSessionScanner;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const ceiling = settingsService.managedPolicy?.limits?.maxRuntimeMode;
  const refreshedSources = new Map<ThreadId, ImportSource>();
  const pendingNativeReload = new Set<ThreadId>();
  const syncRecentAgentThreads = Effect.fn("importRecentAgentThreadsV2")(function* (
    input: AgentSessionImportInput,
    options?: {
      readonly importedOnly?: boolean;
      readonly discoverNew?: boolean;
      readonly targetThreadId?: ThreadId;
      readonly resumeNativeSession?: boolean;
      readonly forceRead?: boolean;
      readonly allowActiveHistory?: boolean;
      readonly outcome?: AgentSessionScanner.AgentSessionRecentThread;
    },
  ) {
    const project = yield* projects.get(input.projectId).pipe(
      Effect.mapError((cause) => new AgentSessionScanError({ operation: "read-projects", cause })),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(new AgentSessionImportProjectNotFoundError({ projectId: input.projectId })),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (
      input.expectedWorkspaceRoot !== undefined &&
      normalizeProjectPathForComparison(project.workspaceRoot) !==
        normalizeProjectPathForComparison(input.expectedWorkspaceRoot)
    ) {
      return yield* new AgentSessionImportProjectChangedError({ projectId: input.projectId });
    }
    // Imports run in full access, except under a policy ceiling: then in the project's default,
    // which the policy keeps under it, so imported threads never sit above the ceiling.
    const runtimeMode =
      ceiling === undefined
        ? DEFAULT_RUNTIME_MODE
        : yield* settingsService.getSettings.pipe(
            Effect.mapError(
              (cause) => new AgentSessionScanError({ operation: "read-settings", cause }),
            ),
            Effect.map((settings) => {
              const mode = resolveProjectSettings(settings, input.projectId, project).settings
                .defaultRuntimeMode;
              return isRuntimeModeAbove(mode, ceiling) ? ceiling : mode;
            }),
          );
    const runtimeRows = yield* (
      options?.targetThreadId === undefined
        ? runtimes.list()
        : runtimes
            .getByThreadId({ threadId: options.targetThreadId })
            .pipe(Effect.map(Option.toArray))
    ).pipe(
      Effect.mapError((cause) => new AgentSessionScanError({ operation: "read-projects", cause })),
    );
    // The thread's project owns its transcripts: a linked worktree import records the worktree as cwd.
    // A deleted thread's transcripts are not imported any more, so the scan reads them again.
    const importedRows = runtimeRows.flatMap((runtime) => {
      const sources = AgentSessionScanner.decodeImportedTranscriptPayload(runtime.runtimePayload)
        .pipe(
          Option.flatMapNullishOr((payload) => payload.importedTranscripts),
          Option.getOrElse(() => []),
        )
        .filter(
          (source) =>
            options?.targetThreadId === undefined ||
            options.targetThreadId ===
              `import:${source.providerInstanceId}:${source.providerSessionId}`,
        );
      return sources.length === 0 ? [] : [{ threadId: runtime.threadId, sources }];
    });
    const completedSources: Array<(typeof importedRows)[number]["sources"][number]> = [];
    for (let offset = 0; offset < importedRows.length; offset += THREAD_METADATA_BATCH_SIZE) {
      const batch = importedRows.slice(offset, offset + THREAD_METADATA_BATCH_SIZE);
      const threads = yield* orchestrator
        .getThreadLinkMetadata(batch.map(({ threadId }) => threadId))
        .pipe(
          Effect.mapError(
            (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
          ),
        );
      for (const { threadId, sources } of batch) {
        if (threads[threadId]?.projectId === input.projectId) {
          for (const source of sources) completedSources.push(source);
        }
      }
    }
    // Background discovery follows projects already linked to external history.
    if (options?.discoverNew && completedSources.length === 0) {
      return { importedCount: 0, skippedCount: 0, reason: "unavailable" as const };
    }
    const locallyOwnedSessions = new Set(
      runtimeRows.flatMap((runtime) => {
        const cursor = decodeImportedResumeCursor(runtime.resumeCursor);
        if (Option.isNone(cursor)) return [];
        const nativeId =
          runtime.providerName === "codex" ? cursor.value.threadId : cursor.value.resume;
        const instanceId = runtime.providerInstanceId ?? runtime.providerName;
        if (nativeId === undefined || runtime.threadId === `import:${instanceId}:${nativeId}`)
          return [];
        return [`${instanceId}\0${nativeId}`];
      }),
    );
    if (options?.targetThreadId === undefined) {
      // V2 sessions persist their native identity in projections, not the
      // legacy runtime table. Check all bindings, including unloaded sessions.
      const bindings = yield* projections
        .getNativeThreadBindings()
        .pipe(
          Effect.mapError(
            (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
          ),
        );
      for (const binding of bindings) {
        if (binding.threadId !== `import:${binding.providerInstanceId}:${binding.nativeId}`) {
          locallyOwnedSessions.add(`${binding.providerInstanceId}\0${binding.nativeId}`);
        }
      }
    }
    const outcomes =
      options?.outcome === undefined
        ? scanner.recentThreads(project.workspaceRoot, completedSources, options)
        : Stream.succeed(options.outcome);
    const importedThreadIds = new Set<ThreadId>();
    let importedCount = 0;
    let skippedCount = 0;
    let reason: "busy" | "diverged" | "unavailable" = "unavailable";
    const skipped = new Map<ImportSkipReason, number>();
    const skip = (reason: ImportSkipReason) => {
      skippedCount += 1;
      skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    };

    yield* Stream.runForEach(outcomes, (outcome) =>
      Effect.gen(function* () {
        if (outcome._tag === "Skipped") {
          skip(outcome.reason);
          return;
        }
        const source = outcome.source;
        // A T3-owned native rollout must not become a second imported conversation.
        if (
          options?.targetThreadId === undefined &&
          locallyOwnedSessions.has(`${source.providerInstanceId}\0${source.providerSessionId}`)
        )
          return;
        const threadId =
          options?.outcome === undefined
            ? ThreadId.make(`import:${source.providerInstanceId}:${source.providerSessionId}`)
            : options.targetThreadId!;
        if (options?.targetThreadId !== undefined && threadId !== options.targetThreadId) {
          skippedCount += 1;
          return;
        }
        if (outcome._tag === "AlreadyImported") {
          importedThreadIds.add(threadId);
          return;
        }
        if (outcome._tag === "Duplicate") {
          if (importedThreadIds.has(threadId)) {
            yield* runtimes.recordImportedTranscript({ threadId, source }).pipe(Effect.ignore);
          }
          return;
        }

        const imported: ImportOutcome = yield* Effect.gen(function* () {
          const thread = outcome.thread;
          if (
            thread.source === "claudeAgent" &&
            !CLAUDE_SESSION_ID_PATTERN.test(thread.providerSessionId)
          ) {
            return yield* new AgentSessionUnresumableSessionError({
              source: thread.source,
              providerSessionId: thread.providerSessionId,
            });
          }
          const driver = ProviderDriverKind.make(thread.source);
          // Pi resumes by session file path; its session UUID only names the thread.
          const nativeThreadId =
            thread.source === "pi" ? source.filePath : thread.providerSessionId;
          const persistRuntime = runtimes.upsert({
            threadId,
            providerName: driver,
            providerInstanceId: thread.providerInstanceId,
            adapterKey: driver,
            runtimeMode,
            status: "stopped",
            lastSeenAt: thread.updatedAt,
            resumeCursor:
              thread.source === "claudeAgent"
                ? { threadId, resume: thread.providerSessionId }
                : { threadId: nativeThreadId },
            runtimePayload: { cwd: outcome.worktree?.path ?? project.workspaceRoot },
          });
          const existing = yield* Effect.option(
            orchestrator.getThreadRecords(threadId, [
              "messages",
              "turnItems",
              "runs",
              "providerThreads",
              "providerTurns",
              "contextHandoffs",
            ]),
          );
          // When T3 stops a turn whose app-server exits before writing
          // turn_aborted, the rollout keeps that turn open forever. T3's own run
          // state, checked below, decides whether a turn it started is busy.
          const ownsActiveTurn =
            Option.isSome(existing) &&
            existing.value.providerTurns.some(
              (turn) =>
                turn.nativeTurnRef?.driver === "codex" &&
                turn.nativeTurnRef.nativeId === thread.activeTurnId,
            );
          const sourceBusy = thread.activeTurnId !== undefined && !ownsActiveTurn;
          if (sourceBusy && options?.allowActiveHistory !== true) {
            reason = "busy";
            return "thread-busy" as const;
          }
          if (Option.isSome(existing)) {
            // A deleted thread is created again below, in the project that imports it now.
            if (
              existing.value.thread.deletedAt === null &&
              existing.value.thread.projectId !== input.projectId
            ) {
              return yield* new AgentSessionThreadProjectConflictError({
                threadId,
                expectedProjectId: input.projectId,
                actualProjectId: existing.value.thread.projectId,
              });
            }
            if (
              options?.outcome === undefined &&
              existing.value.thread.historyOrigin !== "v1_import"
            ) {
              return yield* new AgentSessionThreadModifiedError({ threadId });
            }
          }
          // A deleted thread is not refreshed; it falls through and is restored from its transcript.
          if (Option.isSome(existing) && existing.value.thread.deletedAt === null) {
            const snapshot = existing.value;
            const activeProvider = snapshot.providerThreads.find(
              (provider) => provider.id === snapshot.thread.activeProviderThreadId,
            );
            let unresumedLegacyImport = false;
            // An untouched migration can recover the original binding when opened.
            // Once either native identity changed, never combine the two conversations.
            if (
              snapshot.thread.activeProviderThreadId === null &&
              snapshot.providerThreads.length === 0 &&
              snapshot.runs.length === 0
            ) {
              const runtime = yield* runtimes.getByThreadId({ threadId });
              if (
                Option.isSome(runtime) &&
                runtime.value.status === "stopped" &&
                runtime.value.providerName === thread.source &&
                (runtime.value.providerInstanceId ?? runtime.value.providerName) ===
                  thread.providerInstanceId
              ) {
                const cursor = decodeImportedResumeCursor(runtime.value.resumeCursor);
                unresumedLegacyImport =
                  Option.isSome(cursor) &&
                  (thread.source === "codex" ? cursor.value.threadId : cursor.value.resume) ===
                    thread.providerSessionId;
              }
            }
            const nativeSessionMatches =
              activeProvider?.nativeThreadRef?.nativeId === thread.providerSessionId &&
              activeProvider?.providerInstanceId === thread.providerInstanceId;
            // Do not import over an active turn or a thread that has switched its native session.
            const busy = hasUnsettledOwnWork(snapshot.runs, activeProvider);
            if (busy || (!nativeSessionMatches && !unresumedLegacyImport)) {
              // A re-import that finds nothing missing has nothing to report as skipped.
              if (
                options?.targetThreadId === undefined &&
                holdsTranscript(snapshot.messages, thread.messages)
              )
                return "existing" as const;
              reason = busy ? "busy" : "diverged";
              return busy ? ("thread-busy" as const) : ("thread-diverged" as const);
            }
            const latest = snapshot.messages.reduce(
              (at, message) => Math.max(at, DateTime.toEpochMillis(message.updatedAt)),
              DateTime.toEpochMillis(snapshot.thread.createdAt),
            );
            const counts = new Map<string, number>();
            const key = (message: { role: string; text: string; createdAt: string }) =>
              JSON.stringify([message.role, message.text, Date.parse(message.createdAt)]);
            for (const message of snapshot.messages) {
              const messageKey = key({
                ...message,
                createdAt: DateTime.formatIso(message.createdAt),
              });
              counts.set(messageKey, (counts.get(messageKey) ?? 0) + 1);
            }
            const nativeItems = new Set(
              snapshot.turnItems.flatMap((item) =>
                item.nativeItemRef?.driver === "codex" ? [item.nativeItemRef.nativeId] : [],
              ),
            );
            const localNativeTurns = new Set(
              snapshot.providerTurns.flatMap((turn) =>
                turn.nativeTurnRef?.driver === "codex" ? [turn.nativeTurnRef.nativeId] : [],
              ),
            );
            // Native rollouts also contain the history T3 injected during a
            // migration/provider switch. Those attributed copies are context,
            // not new replies from another client.
            const hasInjectedHistory = snapshot.contextHandoffs.some(
              (handoff) =>
                handoff.delivery?.status === "injected" &&
                handoff.delivery.nativeThreadId === thread.providerSessionId,
            );
            const injectedMessages = new Set(
              snapshot.contextHandoffs.flatMap((handoff) => {
                if (
                  handoff.delivery?.status !== "injected" ||
                  handoff.delivery.nativeThreadId !== thread.providerSessionId ||
                  handoff.history === undefined
                )
                  return [];
                const selectedIds = new Set(handoff.delivery.itemIds);
                const selected = handoff.history.messages.filter((message) =>
                  selectedIds.has(message.itemId),
                );
                const replay = selectHistory({
                  messages: selected,
                  coverage: handoff.history.coverage,
                  omittedItems:
                    handoff.history.omittedItems +
                    handoff.history.messages.length -
                    selected.length,
                  budget: Number.POSITIVE_INFINITY,
                });
                return historyResponseItems(replay.messages, replay.context).map((item) =>
                  JSON.stringify([
                    item.role,
                    item.content
                      .map((block) => block.text)
                      .join("\n")
                      .trim(),
                  ]),
                );
              }),
            );
            const additions = thread.messages.filter((message) => {
              if (sourceBusy && message.nativeTurnId === thread.activeTurnId) return false;
              // Before a native turn, Codex may record AGENTS/environment setup
              // around T3's injected history. It is not a submitted user turn.
              if (hasInjectedHistory && message.nativeContext === true) return false;
              if (injectedMessages.has(JSON.stringify([message.role, message.text.trim()])))
                return false;
              if (message.nativeItemId !== undefined && nativeItems.has(message.nativeItemId))
                return false;
              // T3 already owns all events from these turns, including steering
              // and generated instruction messages written to the native rollout.
              if (message.nativeTurnId !== undefined && localNativeTurns.has(message.nativeTurnId))
                return false;
              const messageKey = key(message);
              const count = counts.get(messageKey) ?? 0;
              if (count > 0) {
                counts.set(messageKey, count - 1);
                return false;
              }
              return (
                (options?.outcome !== undefined && message.nativeTurnId !== undefined) ||
                Date.parse(message.createdAt) >= latest
              );
            });
            const nextIndex = snapshot.turnItems.reduce(
              (ordinal, item) => Math.max(ordinal, item.ordinal),
              0,
            );
            const events = additions.flatMap((message, index) =>
              messageEvents({ threadId, index: nextIndex + index, message }),
            );
            // Repair old setup-derived imports without overwriting a title chosen in T3.
            if (
              thread.title !== snapshot.thread.title &&
              (/^<(recommended_plugins|environment_context|user_instructions)>$/.test(
                snapshot.thread.title.trim(),
              ) ||
                snapshot.thread.title.startsWith("# AGENTS.md instructions for "))
            ) {
              const updatedAt = dateTime(thread.updatedAt);
              events.push({
                id: EventId.make(
                  `${IMPORT_EVENT_PREFIX}:title:${threadId}:${source.mtimeMs}:${source.size}`,
                ),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: updatedAt,
                payload: { ...snapshot.thread, title: thread.title, updatedAt },
              });
            }
            if (
              options?.resumeNativeSession &&
              unresumedLegacyImport &&
              thread.source === "codex"
            ) {
              const providerThreadId = idAllocator.derive.providerThread({
                driver,
                providerInstanceId: thread.providerInstanceId,
                nativeThreadId: thread.providerSessionId,
              });
              const updatedAt = dateTime(thread.updatedAt);
              events.push({
                id: EventId.make(`${IMPORT_EVENT_PREFIX}:native-binding:${threadId}`),
                type: "provider-thread.updated",
                threadId,
                driver,
                providerInstanceId: thread.providerInstanceId,
                occurredAt: updatedAt,
                payload: {
                  id: providerThreadId,
                  driver,
                  providerInstanceId: thread.providerInstanceId,
                  providerSessionId: null,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver,
                    nativeId: thread.providerSessionId,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  nativeMetadata: { sharedHistory: true },
                  status: "not_loaded",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  createdAt: snapshot.thread.createdAt,
                  updatedAt,
                },
              });
            }
            const markShared =
              options?.outcome !== undefined &&
              activeProvider !== undefined &&
              activeProvider.nativeMetadata?.sharedHistory !== true;
            // Turns run here measure the context themselves.
            const contextChanged =
              snapshot.runs.length === 0 &&
              activeProvider !== undefined &&
              (activeProvider.contextUsage?.usedTokens ?? null) !== thread.contextTokens;
            if (activeProvider !== undefined && (markShared || contextChanged)) {
              const updatedAt = markShared ? snapshot.thread.updatedAt : dateTime(thread.updatedAt);
              events.push({
                id: EventId.make(
                  markShared
                    ? `${IMPORT_EVENT_PREFIX}:shared-history:${threadId}:${activeProvider.id}`
                    : `${IMPORT_EVENT_PREFIX}:context:${threadId}:${source.mtimeMs}:${source.size}`,
                ),
                type: "provider-thread.updated",
                threadId,
                occurredAt: updatedAt,
                payload: {
                  ...activeProvider,
                  updatedAt,
                  ...(contextChanged ? { contextUsage: importedContextUsage(thread) } : {}),
                  ...(markShared
                    ? { nativeMetadata: { ...activeProvider.nativeMetadata, sharedHistory: true } }
                    : {}),
                },
              });
            }
            // An idle app-server may still hold the context from its last turn. Its
            // next resume must reload the shared transcript after an external write.
            if (sourceBusy && additions.length > 0) pendingNativeReload.add(threadId);
            if (
              !sourceBusy &&
              (additions.length > 0 || pendingNativeReload.has(threadId)) &&
              activeProvider?.providerSessionId !== null &&
              activeProvider?.providerSessionId !== undefined &&
              thread.source === "codex"
            ) {
              yield* providerSessions.detach({
                providerSessionId: activeProvider.providerSessionId,
                threadId,
                detail: "External conversation history refreshed",
                requireUnload: true,
              });
            }
            if (events.length > 0) {
              yield* eventSink.write({
                events,
              });
            }
            // A busy rollout must be read again: caching its fingerprint would
            // let a subsequent reply bypass the active-turn check.
            if (!sourceBusy) {
              yield* persistRuntime;
              yield* runtimes.recordImportedTranscript({ threadId, source });
              refreshedSources.set(threadId, source);
              pendingNativeReload.delete(threadId);
            }
            // A targeted refresh reports success; a rescan counts only appended history.
            if (options?.targetThreadId !== undefined || additions.length > 0)
              return "imported" as const;
            importedThreadIds.add(threadId);
            return "existing" as const;
          }

          if (options?.targetThreadId !== undefined) return "thread-missing" as const;
          const model = thread.model ?? DEFAULT_MODEL_BY_PROVIDER[driver] ?? DEFAULT_MODEL;
          const providerThreadId = idAllocator.derive.providerThread({
            driver,
            providerInstanceId: thread.providerInstanceId,
            nativeThreadId,
          });
          const createdAt = dateTime(thread.createdAt);
          const updatedAt = dateTime(thread.updatedAt);
          const appThread: OrchestrationV2AppThread = {
            createdBy: "system",
            creationSource: "server",
            id: threadId,
            projectId: input.projectId,
            title: thread.title.trim() === "" ? "Untitled thread" : thread.title,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: { instanceId: thread.providerInstanceId, model },
            runtimeMode,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: outcome.worktree?.branch ?? null,
            worktreePath: outcome.worktree?.path ?? null,
            linkedPullRequest: null,
            branchPullRequest: null,
            activeProviderThreadId: providerThreadId,
            historyOrigin: "v1_import",
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
            },
            forkedFrom: null,
            createdAt,
            updatedAt,
            archivedAt: null,
            settledOverride: options?.discoverNew ? null : "settled",
            settledAt: options?.discoverNew ? null : updatedAt,
            unsettledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            lastVisitedAt: null,
            deletedAt: null,
          };
          const providerThread: OrchestrationV2ProviderThread = {
            id: providerThreadId,
            driver,
            providerInstanceId: thread.providerInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver,
              nativeId: nativeThreadId,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            contextUsage: importedContextUsage(thread),
            pendingBackgroundTasks: [],
            createdAt,
            updatedAt,
          };

          const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
            {
              id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
              type: "thread.created",
              threadId,
              providerInstanceId: thread.providerInstanceId,
              occurredAt: createdAt,
              payload: appThread,
            },
            ...(thread.omittedMessageCount > 0
              ? [
                  historyTruncatedEvent({
                    threadId,
                    at: createdAt,
                    omittedMessageCount: thread.omittedMessageCount,
                  }),
                ]
              : []),
            ...thread.messages.flatMap((message, index) =>
              messageEvents({ threadId, index, message }),
            ),
            providerThreadEvent(threadId, providerThread),
          ];
          // A deleted thread comes back as its transcript alone. Finish its purge, then create
          // it again in the tombstone: clients reload a thread whose replay holds a creation.
          // The whole import already holds this thread's command lock.
          if (Option.isSome(existing)) {
            yield* maintenance.purgeDeletedThread(threadId);
            // The purge leaves a thread that a live fork still shows or that queued teardown
            // still reads; its title marks one that ran. That teardown works by thread id,
            // so it must not find the thread restored.
            const kept = yield* orchestrator.getThreadRecords(threadId, []);
            if (
              kept.thread.deletedAt === null ||
              kept.thread.title !== ProjectionMaintenance.DELETED_THREAD_TITLE
            ) {
              return "thread-deleting" as const;
            }
          }
          const committed = yield* eventSink.write({
            unlessNativeThreadOwned: providerThread,
            // The tombstone keeps the first import's creation event, and its id with it.
            events: Option.isNone(existing)
              ? events
              : yield* Effect.forEach(events, (event) =>
                  Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({
                    ...event,
                    id,
                  })),
                ),
          });
          if (committed.length === 0) return "existing" as const;
          yield* persistRuntime;
          yield* runtimes.recordImportedTranscript({ threadId, source });
          return "imported" as const;
        }).pipe(
          (effect) => threadCommands.withLock(threadId, effect),
          Effect.catch((cause) =>
            Effect.logWarning("Could not import an agent session", {
              provider: outcome.thread.source,
              sessionId: outcome.thread.providerSessionId,
              cause,
            }).pipe(Effect.as("failed" as const)),
          ),
        );
        if (imported === "imported") {
          importedThreadIds.add(threadId);
          importedCount += 1;
        } else if (imported !== "existing") {
          skip(imported);
        }
      }),
    );
    if (skippedCount > 0) {
      yield* Effect.logWarning("Skipped agent sessions during import", {
        projectId: input.projectId,
        skipped: Object.fromEntries(skipped),
      });
    }

    const targetCurrent =
      options?.targetThreadId !== undefined && importedThreadIds.has(options.targetThreadId);
    return { importedCount, skippedCount, reason, targetCurrent };
  });

  const importRecentAgentThreads = (
    input: AgentSessionImportInput,
    options?: { readonly importedOnly?: boolean; readonly discoverNew?: boolean },
  ) =>
    syncRecentAgentThreads(input, options).pipe(
      Effect.map(({ importedCount, skippedCount }): AgentSessionImportResult => ({
        importedCount,
        skippedCount,
      })),
    );

  const refreshThread = Effect.fn("refreshImportedAgentThread")(
    function* (threadId: ThreadId, options?: { readonly forReply?: boolean }) {
      const shell = yield* orchestrator.getThreadShell(threadId);
      if (shell === null || shell.activeRunId !== null) return;
      const records = yield* orchestrator.getThreadRecords(threadId, ["providerThreads", "runs"]);
      const provider = records.providerThreads.find(
        (candidate) => candidate.id === shell.activeProviderThreadId,
      );
      // A reply queues or steers behind T3's own unsettled work; a later refresh brings in outside history.
      if (hasUnsettledOwnWork(records.runs, provider)) return;
      const nativeId =
        provider?.nativeThreadRef?.driver === "codex"
          ? (provider.nativeThreadRef.nativeId ?? undefined)
          : undefined;
      if (nativeId === undefined) {
        if (provider !== undefined || !threadId.startsWith("import:")) return;
        const runtime = yield* runtimes.getByThreadId({ threadId });
        if (Option.isNone(runtime) || runtime.value.providerName !== "codex") return;
      }
      const outcome =
        nativeId === undefined
          ? undefined
          : yield* scanner.readCodexThread(
              provider!.providerInstanceId,
              nativeId,
              refreshedSources.get(threadId),
            );
      // A T3-started thread without a readable rollout has no outside history to bring in.
      if (
        outcome?._tag === "Skipped" &&
        !threadId.startsWith("import:") &&
        provider?.nativeMetadata?.sharedHistory !== true
      ) {
        return;
      }
      const result = yield* syncRecentAgentThreads(
        { projectId: shell.projectId },
        {
          importedOnly: true,
          targetThreadId: threadId,
          resumeNativeSession: true,
          allowActiveHistory: options?.forReply !== true,
          forceRead: shell.activeProviderThreadId === null,
          ...(outcome === undefined ? {} : { outcome }),
        },
      );
      if (result.skippedCount > 0 || !result.targetCurrent) {
        const error = new AgentSessionThreadRefreshError({ threadId, reason: result.reason });
        if (options?.forReply) return yield* error;
        yield* Effect.logWarning(error.message, { threadId });
      }
    },
    (effect, threadId, _options?: { readonly forReply?: boolean }) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isThreadRefreshError(cause)
            ? cause
            : new AgentSessionThreadRefreshError({ threadId, reason: "unavailable", cause }),
        ),
      ),
  );

  /**
   * Loading a native session replays its history only into the adapter's own
   * snapshot, so copy that snapshot into the thread as run-less history. The
   * `v1_import` origin keeps it in forks and marks the import done, so a call
   * after a failed read repairs the thread and any later call does nothing.
   */
  const importNativeHistory = Effect.fn("importNativeHistoryV2")(function* (input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot: string;
  }) {
    const pendingThread = Effect.map(
      orchestrator.getThreadRecords(input.threadId, ["providerThreads", "runs"]),
      (records) =>
        records.thread.deletedAt === null &&
        isNativeHistoryPending({
          historyOrigin: records.thread.historyOrigin,
          hasRun: records.runs.length > 0,
        })
          ? records
          : null,
    );
    // Thread commands write whole thread rows, so hold their lock from the
    // re-read through the write to keep both this marker and their changes.
    const commit = (messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>) =>
      threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const current = yield* pendingThread;
          if (current === null) return 0;
          yield* eventSink.write({
            events: [
              ...messages.flatMap((message, index) =>
                messageEvents({ threadId: input.threadId, index, message }),
              ),
              {
                id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${input.threadId}:native-history`),
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: current.thread.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: { ...current.thread, historyOrigin: "v1_import" },
              },
            ],
          });
          return messages.length;
        }),
      );
    const records = yield* pendingThread;
    if (records === null) return 0;
    const { thread, providerThreads } = records;
    const providerThread = providerThreads.find(
      (candidate) => candidate.appThreadId === input.threadId && candidate.nativeThreadRef !== null,
    );
    const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
    if (providerThread === undefined || nativeThreadId == null) return 0;
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: providerThread.providerInstanceId,
      threadId: input.threadId,
    });
    // The registry admits this open against sign-in changes, like any other open.
    const adapter = yield* registry.get(thread.modelSelection.instanceId);
    const snapshot = yield* adapter
      .openSession({
        threadId: input.threadId,
        providerSessionId,
        modelSelection: thread.modelSelection,
        runtimePolicy: {
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: thread.worktreePath ?? input.workspaceRoot,
        },
        initialNativeThreadId: nativeThreadId,
        requireExistingSession: true,
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      })
      .pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (session) {
            // session/resume replays nothing, so its empty snapshot is not an empty conversation.
            if (!session.providerSession.capabilities.threads.canReadThreadSnapshot) {
              return yield* new NativeHistoryUnsupportedError({ threadId: input.threadId });
            }
            return yield* session.readThreadSnapshot({ providerThread });
          }),
        ),
        Effect.timeout(NATIVE_HISTORY_READ_TIMEOUT),
        Effect.scoped,
      );
    const reasoningIds = new Set(snapshot.reasoningMessageIds);
    const messages = snapshot.messages.flatMap((message) =>
      (message.role === "user" || message.role === "assistant") && message.text.trim() !== ""
        ? [
            {
              role: reasoningIds.has(message.id) ? ("reasoning" as const) : message.role,
              text: message.text,
              createdAt: DateTime.formatIso(message.createdAt),
            },
          ]
        : [],
    );
    // Loading the session can take a while, and the thread is usable meanwhile.
    return yield* commit(messages);
  });

  return { importRecentAgentThreads, refreshThread, importNativeHistory };
});

type AgentSessionImporterShape = Effect.Success<typeof make>;

export class AgentSessionImporter extends Context.Service<
  AgentSessionImporter,
  AgentSessionImporterShape
>()("t3/project/AgentSessionImporter") {}

export const layer = Layer.effect(AgentSessionImporter, make);

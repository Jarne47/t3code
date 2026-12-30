import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { SidebarActiveSortOrder } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { partitionThreadList } from "./threadList.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });
});

const thread = (
  id: string,
  overrides: Partial<{
    createdAt: string;
    updatedAt: string;
    latestUserMessageAt: string | null;
    activeOrderKey: string;
    group: ThreadGroup | null;
  }> = {},
) => ({
  ...shell(id, null),
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  latestUserMessageAt: null,
  ...overrides,
});
const ids = (rows: readonly EnvironmentThreadShell[]) => rows.map((row) => row.id);

function sortActiveSidebarThreads(
  threads: readonly EnvironmentThreadShell[],
  activeSortOrder: SidebarActiveSortOrder,
) {
  return partitionThreadList({ threads, activeSortOrder, now: "2026-09-30T00:00:00Z" })
    .activeThreads;
}

describe("active sidebar sorting", () => {
  it("sorts by user messages rather than background updates or saved manual positions", () => {
    const rows = [
      thread("old", {
        latestUserMessageAt: "2026-09-02T00:00:00Z",
        updatedAt: "2026-09-29T00:00:00Z",
        activeOrderKey: "a",
      }),
      thread("recent", { latestUserMessageAt: "2026-09-20T00:00:00Z", activeOrderKey: "z" }),
      thread("fallback", { updatedAt: "2026-09-10T00:00:00Z" }),
    ];
    expect(ids(sortActiveSidebarThreads(rows, "updated_at"))).toEqual([
      "recent",
      "fallback",
      "old",
    ]);
    expect(ids(rows)).toEqual(["old", "recent", "fallback"]);
    expect(rows[0]?.activeOrderKey).toBe("a");
  });

  it("treats the legacy project sort value as latest user message sorting", () => {
    const rows = [
      thread("older", { latestUserMessageAt: "2026-09-10T00:00:00Z" }),
      thread("newer", { latestUserMessageAt: "2026-09-25T00:00:00Z" }),
    ];
    expect(ids(sortActiveSidebarThreads(rows, "project"))).toEqual(["newer", "older"]);
  });

  it("restores the manual order after visiting an automatic view", () => {
    const rows = [
      thread("second", { activeOrderKey: "z" }),
      thread("first", { activeOrderKey: "a" }),
    ];
    sortActiveSidebarThreads(rows, "updated_at");
    expect(ids(sortActiveSidebarThreads(rows, "manual"))).toEqual(["first", "second"]);
  });

  it("sorts by creation independently of recent messages", () => {
    const rows = [
      thread("old", { latestUserMessageAt: "2026-09-29T00:00:00Z" }),
      thread("new", { createdAt: "2026-09-20T00:00:00Z" }),
    ];
    expect(ids(sortActiveSidebarThreads(rows, "created_at"))).toEqual(["new", "old"]);
  });

  it("gives equal timestamps a deterministic order", () => {
    const rows = [thread("b"), thread("a"), thread("c")];
    expect(ids(sortActiveSidebarThreads(rows, "updated_at"))).toEqual(["a", "b", "c"]);
    expect(ids(sortActiveSidebarThreads(rows.toReversed(), "updated_at"))).toEqual(["a", "b", "c"]);
  });

  it("keeps pin order and lets folder mode use send order over the saved date sort", () => {
    const pinnedAt = "2026-09-10T00:00:00Z";
    const threads = [
      { ...thread("second", { createdAt: pinnedAt }), pinnedAt, pinOrderKey: "z" },
      { ...thread("first"), pinnedAt, pinOrderKey: "a" },
      { ...thread("messaged"), latestUserAuthoredMessageAt: "2026-09-20T00:00:00Z" },
      thread("created", { createdAt: pinnedAt }),
    ];
    const input = { threads, activeSortOrder: "created_at", now: "2026-09-30T00:00:00Z" } as const;
    const flat = partitionThreadList(input);
    expect(ids(flat.pinnedThreads)).toEqual(["first", "second"]);
    expect(ids(flat.activeThreads)).toEqual(["created", "messaged"]);
    const folders = partitionThreadList({ ...input, sortActiveBySend: true });
    expect(ids(folders.activeThreads)).toEqual(["messaged", "created"]);
  });

  it("keeps upstream group order and manual moves while date sorting ungrouped threads", () => {
    const trip: ThreadGroup = { id: "trip", name: "Trip" };
    const wifi: ThreadGroup = { id: "wifi", name: "Wi-Fi" };
    const rows = [
      thread("new-member", { group: trip, createdAt: "2026-09-25T10:00:00Z" }),
      thread("older", { latestUserMessageAt: "2026-09-24T10:00:00Z" }),
      thread("first", { group: trip, activeOrderKey: "m" }),
      thread("moved", { group: trip, activeOrderKey: "b", createdAt: "2026-09-02T10:00:00Z" }),
      thread("wifi", { group: wifi, activeOrderKey: "a" }),
      thread("recent", {
        createdAt: "2026-09-26T10:00:00Z",
        latestUserMessageAt: "2026-09-26T10:00:00Z",
      }),
    ];
    for (const order of ["updated_at", "created_at", "project"] as const) {
      expect(ids(sortActiveSidebarThreads(rows, order))).toEqual([
        "wifi",
        "moved",
        "first",
        "new-member",
        "recent",
        "older",
      ]);
    }
  });
});

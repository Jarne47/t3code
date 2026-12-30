// oxlint-disable effecttsgo/node-builtin-import -- Native index processes and bounded reads from an open file descriptor.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { DesktopFileMatchSchema, DesktopFileReadSchema } from "@t3tools/contracts/ipc";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

const CANDIDATE_LIMIT = 64;
const RESULT_LIMIT = 12;

// The search term is data, never PowerShell source. Double apostrophes for Windows Search SQL.
const WINDOWS_SEARCH = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$name = $env:T3_FILE_QUERY.Replace("'", "''")
$db = New-Object System.Data.OleDb.OleDbConnection 'Provider=Search.CollatorDSO.1;Extended Properties="Application=Windows";'
$db.Open()
try {
  $cmd = $db.CreateCommand()
  $cmd.CommandText = "SELECT TOP ${CANDIDATE_LIMIT} System.ItemPathDisplay FROM SystemIndex WHERE System.ItemUrl LIKE 'file:%' AND System.FileName LIKE '%$name%' AND System.ItemType <> 'Directory' ORDER BY System.DateModified DESC"
  $reader = $cmd.ExecuteReader()
  while ($reader.Read()) { [Console]::Write($reader.GetString(0) + [char]0) }
} finally { $db.Dispose() }
`;

async function searchIndex(platform: NodeJS.Platform, query: string): Promise<string[]> {
  if (query.length < 2 || query.length > 255 || /[\p{Cc}]/u.test(query)) return [];
  if (platform !== "darwin" && platform !== "win32") return [];
  const mac = platform === "darwin";
  const escaped = query.replace(/([\\'*?])/gu, "\\$1");
  const windowsRoot = process.env.SystemRoot ?? process.env.WINDIR;
  const powershell = windowsRoot
    ? NodePath.join(windowsRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
  const child = NodeChildProcess.spawn(
    mac ? "/usr/bin/mdfind" : powershell,
    mac
      ? ["-0", `kMDItemFSName == '*${escaped}*'cd && kMDItemContentTypeTree != 'public.folder'`]
      : [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(WINDOWS_SEARCH, "utf16le").toString("base64"),
        ],
    {
      ...(!mac && { env: { ...process.env, T3_FILE_QUERY: query } }),
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 6000,
    },
  );
  const paths: string[] = [];
  await new Promise<void>((resolve, reject) => {
    let partial = "";
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 || paths.length >= CANDIDATE_LIMIT) resolve();
      else reject(new Error("File index unavailable"));
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      const parts = (partial + chunk).split("\0");
      partial = parts.pop() ?? "";
      for (const path of parts) {
        if (paths.length >= CANDIDATE_LIMIT) break;
        if (NodePath.isAbsolute(path)) paths.push(path);
      }
      if (paths.length >= CANDIDATE_LIMIT) child.kill();
    });
  });
  const needle = query.toLowerCase();
  const candidates = paths.filter(
    (path) => mac || NodePath.basename(path).toLowerCase().includes(needle),
  );
  const files = await Promise.all(
    candidates.map(async (path) =>
      (await NodeFSP.lstat(path).catch(() => null))?.isFile() ? path : null,
    ),
  );
  return files
    .filter((path) => path !== null)
    .sort(
      (a, b) =>
        NodePath.basename(a).toLowerCase().indexOf(needle) -
        NodePath.basename(b).toLowerCase().indexOf(needle),
    )
    .slice(0, RESULT_LIMIT);
}

async function readMatch(path: string): Promise<typeof DesktopFileReadSchema.Type> {
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return "unavailable";
    if (stat.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES) return "too-large";
    const data = new Uint8Array(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset);
      if (!bytesRead) return "unavailable";
      offset += bytesRead;
    }
    return data;
  } finally {
    await file.close();
  }
}

export function makeLocalFileMethods(
  popoutActivated: (name: string) => Effect.Effect<boolean>,
  search = searchIndex,
) {
  // The renderer can redeem a recent result, never supply an arbitrary path to read.
  const matches = new Map<string, string>();
  return {
    search: makeIpcMethod({
      channel: IpcChannels.SEARCH_LOCAL_FILES_CHANNEL,
      payload: Schema.String,
      result: Schema.NullOr(Schema.Array(DesktopFileMatchSchema)),
      handler: Effect.fn("desktop.ipc.localFiles.search")(function* (query) {
        const { platform } = yield* DesktopEnvironment.DesktopEnvironment;
        const paths = yield* Effect.promise(() => search(platform, query).catch(() => null));
        if (!paths) return null;
        return paths.map((path) => {
          const id = NodeCrypto.randomUUID();
          matches.set(id, path);
          if (matches.size > RESULT_LIMIT * 8) matches.delete(matches.keys().next().value!);
          return { id, name: NodePath.basename(path), directory: NodePath.dirname(path) };
        });
      }),
    }),
    read: makeIpcMethod({
      channel: IpcChannels.READ_LOCAL_FILE_MATCH_CHANNEL,
      payload: Schema.Struct({
        id: Schema.String,
        threadPopoutName: Schema.UndefinedOr(Schema.String),
      }),
      result: DesktopFileReadSchema,
      handler: Effect.fn("desktop.ipc.localFiles.read")(function* ({ id, threadPopoutName }) {
        const path = matches.get(id);
        if (
          !path ||
          (threadPopoutName !== undefined && !(yield* popoutActivated(threadPopoutName)))
        )
          return "unavailable" as const;
        return yield* Effect.promise(() => readMatch(path).catch(() => "unavailable" as const));
      }),
    }),
  };
}

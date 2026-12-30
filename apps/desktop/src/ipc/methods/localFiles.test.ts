import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DesktopFileMatchSchema } from "@t3tools/contracts/ipc";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { makeLocalFileMethods } from "./localFiles.ts";

it.effect("reads only indexed selections and checks size and availability again at selection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const file = path.join(directory, "invoice 1.pdf");
    yield* fs.writeFileString(file, "hello");
    const local = makeLocalFileMethods(async () => [file]);
    const matches = yield* local.search.handler("invoice").pipe(
      Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(DesktopFileMatchSchema))),
    );
    const match = matches[0]!;
    assert.strictEqual(match.name, "invoice 1.pdf");
    assert.strictEqual(yield* local.read.handler(file), "unavailable");
    assert.deepEqual(yield* local.read.handler(match.id), new TextEncoder().encode("hello"));
    yield* fs.truncate(file, PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1);
    assert.strictEqual(yield* local.read.handler(match.id), "too-large");
    yield* fs.remove(file);
    assert.strictEqual(yield* local.read.handler(match.id), "unavailable");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

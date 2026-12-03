/**
 * Installs the replay's virtual clock (clock.ts) before pi starts: `node --import` this file.
 * The clock starts paced; the replay extension calls `go()` when the replay begins.
 */

import { appendFileSync } from "node:fs";
import { busyIn, install, VirtualClock } from "./clock.ts";

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realSetImmediate = globalThis.setImmediate;
const realNow = performance.now.bind(performance);

install(
  new VirtualClock({
    setTimeout: (callback, ms) => realSetTimeout(callback, ms).unref(),
    clearTimeout: (handle) => realClearTimeout(handle as ReturnType<typeof setTimeout>),
    setImmediate: (callback) => realSetImmediate(callback),
    now: realNow,
    busy: () => busyIn(process.getActiveResourcesInfo()),
  }),
);

// With PI_REPLAY_STREAM set, every write pi makes to the terminal is logged with the virtual time
// it was made at, one `[ms, text]` JSON line each: the replay builds a recording from them.
const stream = process.env.PI_REPLAY_STREAM;
if (stream) {
  const write = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    appendFileSync(stream, `${JSON.stringify([performance.now(), text])}\n`);
    return write(chunk, ...rest);
  }) as typeof process.stdout.write;
}

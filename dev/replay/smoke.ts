/**
 * The replay loop end to end, on the synthetic fixture: pi in tmux, paused mid-thought, then
 * captured to ANSI and PNG; then the whole session to its end. Needs tmux, agg and ffmpeg.
 *
 * Run: bun run replay:smoke (bun run e2e runs it too)
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capturesOf, parseOptions, replay } from "./run.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "synthetic.jsonl");
/** Two `read` calls on PNGs: the image viewer's session. */
const IMAGES = join(import.meta.dir, "fixtures", "images.jsonl");
/** Three `todo` calls, so the panel has a step to run and one to finish. */
const TODOS = join(import.meta.dir, "fixtures", "todos.jsonl");
/** A session compacted once, then resumed: the summary block sits in its history. */
const COMPACT = join(import.meta.dir, "fixtures", "compact.jsonl");
/** One run long enough to push its prompt above the transcript at the height used here. */
const PIN = join(import.meta.dir, "fixtures", "prompt-pin.jsonl");
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const plain = (ansi: string) => Bun.stripANSI(ansi);

export async function replaySmoke(): Promise<void> {
  const out = mkdtempSync(join(tmpdir(), "pi-replay-smoke-"));
  try {
    const shot = join(out, "thinking.png");
    const ansi = join(out, "thinking.ans");
    const mid = await replay(
      parseOptions([FIXTURE, "--until", "message:1@40%", "--shot", shot, "--ansi", ansi, "--settle", "500"]),
    );
    const screen = plain(readFileSync(ansi, "utf8"));
    assert(screen.includes("The greeting test fails. Find out why and fix it."), `the prompt should show\n${screen}`);
    assert(screen.includes("The failing test is about the greeting"), `the thought should be streaming\n${screen}`);
    assert(!screen.includes("the fixture may be wrong instead"), `the thought should stop part way\n${screen}`);
    assert(!screen.includes("src/greet.ts ·"), `the read call should not have started\n${screen}`);
    assert(
      [...readFileSync(shot).subarray(0, 4)].every((byte, i) => byte === PNG_SIGNATURE[i]),
      "the shot should be a PNG",
    );
    assert(
      mid.events.some((event) => event.type === "paused"),
      "the replay should report its pause",
    );
    console.log("replay smoke: paused mid-thought; ANSI and PNG written");

    // A GIF is pi's own writes on the virtual clock: the thought streams across many frames, in order.
    const gif = join(out, "thinking.gif");
    await replay(parseOptions([FIXTURE, "--until", "message:1@40%", "--gif", gif]));
    const writes = readFileSync(gif.replace(/\.gif$/, ".cast"), "utf8")
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => JSON.parse(line) as [number, string, string]);
    const times = writes.map(([time]) => time);
    assert(
      times.every((time, i) => i === 0 || time >= times[i - 1]!),
      `the cast's times should only grow: ${times.join(" ")}`,
    );
    const streamed = writes.filter(([time, , text]) => time > 0 && text.includes("greeting")).length;
    assert(streamed >= 5, `the thought should stream across frames, saw ${streamed} writes of it`);
    assert(readFileSync(gif).subarray(0, 3).toString() === "GIF", "the GIF should be a GIF");
    console.log(`replay smoke: a GIF of pi's own writes, the thought in ${streamed} timed frames`);

    const endAnsi = join(out, "end.ans");
    const end = await replay(
      parseOptions([FIXTURE, "--speed", "4", "--height", "60", "--ansi", endAnsi, "--settle", "800"]),
    );
    const last = plain(readFileSync(endAnsi, "utf8"));
    assert(last.includes("All twelve packages build."), `the replay should reach the last message\n${last}`);
    assert(/Ran \d+ shell commands/.test(last), `the older build calls should fold into a group\n${last}`);
    const turns = end.events.filter((event) => event.type === "settled").length;
    assert(turns === 3, `all three turns should settle, saw ${turns}`);
    console.log("replay smoke: the whole session replayed; older calls folded");

    // pi draws images only on a terminal it believes shows them; tmux strips the image data,
    // but the rows, the click and the viewer are pi's own.
    const protocol = process.env.PI_IMAGE_PROTOCOL;
    process.env.PI_IMAGE_PROTOCOL = "kitty";
    try {
      const viewerAnsi = join(out, "viewer.ans");
      const closedAnsi = join(out, "viewer-closed.ans");
      const reopenedAnsi = join(out, "viewer-reopened.ans");
      const clickedAnsi = join(out, "viewer-clicked.ans");
      // At 100x40 the last image fills rows 15 to 32 of the final screen. One replay, four pauses:
      // the click and ←, then Escape, then a click to open it again, then a click inside it. A
      // capture at the stop before it does not replay on; its actions follow the earlier ones.
      const options = parseOptions([
        IMAGES,
        "--width",
        "100",
        "--height",
        "40",
        "--click-row",
        "20",
        "--key",
        "left",
        "--ansi",
        viewerAnsi,
      ]);
      const escape = { kind: "key", key: "\x1b" } as const;
      const openAgain = { kind: "clickRow", row: 20 } as const;
      // Row 12 is inside the frame: below the caption, over the image.
      const clickInside = { kind: "clickRow", row: 12 } as const;
      options.captures = [
        ...capturesOf(options),
        { until: options.until, actions: [escape], ansi: closedAnsi },
        { until: options.until, actions: [escape, openAgain], ansi: reopenedAnsi },
        { until: options.until, actions: [escape, openAgain, clickInside], ansi: clickedAnsi },
      ];
      await replay(options);
      const caption = "1 of 2 · read · shots/one.png · ← → switch images";
      // A later click opens the image under the pointer, which is the last one: the frame's keys are
      // what every open and close shares.
      const open = "← → switch images";
      const viewer = plain(readFileSync(viewerAnsi, "utf8"));
      assert(
        viewer.includes(caption),
        `a click on the last image should open the viewer, and left should step to the first\n${viewer}`,
      );
      const closed = plain(readFileSync(closedAnsi, "utf8"));
      assert(!closed.includes(open), `escape should close the viewer\n${closed}`);
      const reopened = plain(readFileSync(reopenedAnsi, "utf8"));
      assert(reopened.includes(open), `a click on the image should open it again after a close\n${reopened}`);
      const clicked = plain(readFileSync(clickedAnsi, "utf8"));
      assert(!clicked.includes(open), `a click inside the viewer should close it as escape does\n${clicked}`);
      console.log(
        "replay smoke: a click opened the image viewer; left stepped back; escape and a click inside it closed",
      );
    } finally {
      if (protocol === undefined) delete process.env.PI_IMAGE_PROTOCOL;
      else process.env.PI_IMAGE_PROTOCOL = protocol;
    }

    // A recorded todo list: pi-ui owns the `todo` rows and draws the list above the editor.
    const todosAnsi = join(out, "todos.ans");
    await replay(
      parseOptions([TODOS, "--width", "100", "--height", "34", "--until", "tool:3:end", "--ansi", todosAnsi]),
    );
    const todosView = plain(readFileSync(todosAnsi, "utf8"));
    assert(todosView.includes("● todo · add"), `pi-ui should render the todo rows\n${todosView}`);
    assert(todosView.includes("● todo · start #2"), `a started todo's header should name its row\n${todosView}`);
    assert(todosView.includes("● Todos 0/2  ▱▱"), `the panel should count the work\n${todosView}`);
    assert(todosView.includes("  ○ #1 Read the layout"), `a pending todo keeps its row and id\n${todosView}`);
    assert(
      /^ {2}\S #2 Write the panel \(Writing the panel renderer\)/m.test(todosView),
      `the running todo's row should carry the spinner and what it is doing\n${todosView}`,
    );
    console.log("replay smoke: the todo rows and the panel above the editor came from pi-ui");

    // A compaction in the loaded history: pi's own component, laid out in our rows.
    const compactAnsi = join(out, "compact.ans");
    await replay(
      parseOptions([COMPACT, "--width", "100", "--height", "24", "--until", "turn:2", "--ansi", compactAnsi]),
    );
    const compactView = plain(readFileSync(compactAnsi, "utf8"));
    assert(
      compactView.includes("▸ compaction · 128.4k tokens"),
      `a compaction should lead with its label and the count it replaced\n${compactView}`,
    );
    assert(
      compactView.includes("    Session so far") && /⋮ \d+ more lines/.test(compactView),
      `the summary's head should show, the rest counted\n${compactView}`,
    );
    console.log("replay smoke: the compaction in the history is pi-ui's block");

    // The last prompt, pinned: the row exists only while the prompt is out of view, so the prompt
    // is on screen once either way — pinned at the top, or as the transcript's own message.
    const promptText = "Split the ladder's regressions out of the render tests, then say what still fails.";
    const pinAnsi = join(out, "pin.ans");
    await replay(parseOptions([PIN, "--width", "100", "--height", "22", "--until", "end", "--ansi", pinAnsi]));
    const pinView = plain(readFileSync(pinAnsi, "utf8"));
    assert(/^❯ Split the ladder's regressions/m.test(pinView), `the prompt should be pinned\n${pinView}`);
    assert(
      pinView.split(promptText).length === 2,
      `the pinned prompt should not repeat a prompt that is still in the transcript\n${pinView}`,
    );
    const earlyAnsi = join(out, "pin-early.ans");
    await replay(
      parseOptions([PIN, "--width", "100", "--height", "22", "--until", "tool:1:start", "--ansi", earlyAnsi]),
    );
    const earlyView = plain(readFileSync(earlyAnsi, "utf8"));
    assert(!/^❯ /m.test(earlyView), `a prompt still in view should not be pinned\n${earlyView}`);
    assert(earlyView.includes(promptText.slice(0, 40)), `the prompt itself should be on screen\n${earlyView}`);
    console.log("replay smoke: the last prompt pins to the top only while it is out of view");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (import.meta.main) await replaySmoke();

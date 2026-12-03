// oxlint-disable no-await-in-loop -- the driver polls one tick at a time
/**
 * Replays a recorded pi session in real pi, offline, in a tmux pane of its own, and captures it.
 *
 *   bun run replay -- <session.jsonl> [options]
 *
 * pi is the install pinned in pi-ui's devDependencies (or PI_CODING_AGENT_ROOT), loaded with
 * pi-ui and dev/replay/extension.ts only, an empty agent directory, and a session file of its own:
 * nothing reads or writes ~/.pi, and the recorded session is only read.
 *
 * pi runs with a fixed environment (`env -i`): HOME is an empty directory of the work directory,
 * and the working directory is `$HOME/<the recorded directory's name>`, so pi's footer reads
 * `~/pi-ui` for a session recorded in a `pi-ui` checkout, and pi-ui's bash diff hook finds no git
 * work tree to snapshot. With `--cwd`, the replay still shows each command's recorded changes,
 * never the directory's.
 *
 * pi runs on a virtual clock (clock.ts): every timer and clock in the process reads replay time,
 * and time stands still while pi does real work. A capture is therefore the same on every run:
 * the replay stops at the same instant, the clock runs `--settle` virtual milliseconds further and
 * holds, and the driver captures once the screen has stopped changing. Each mouse action runs the
 * clock `--settle` further again. The clock runs as fast as pi renders, so a long session replays
 * in seconds. A GIF is pi's own output: every write it made to the terminal, logged with its
 * virtual time (clock-preload.ts), so it holds every frame pi drew, at the moment it drew it.
 *
 * What does not replay as recorded:
 * - pi's own clocks run on replay time: a running thought's timer, the spinner, and each tool's
 *   duration read the replay's time, so at `--speed N` they read 1/N of the recording. A finished
 *   thought shows its recorded time.
 * - The footer names the `replay` provider's copy of the model; the context bar is out of a very
 *   large window, so pi never compacts mid-replay. Model switches inside the replay are not
 *   applied.
 * - Turns before the last compaction load as history; empty error messages that pi retried, user
 *   `!` commands, custom entries and custom messages are left out (--list counts them).
 * - Tools from extensions the recording had loaded (a todo list, a question prompt) render with
 *   pi's generic renderer, not their own.
 * - A shell command's output streams line by line over its recorded duration; the recording
 *   holds only the final output, not when each line arrived.
 * - A prompt after a tool result is sent as a steer while the tools run, also when the recorded
 *   run was in fact interrupted there.
 * - A turn whose every request failed (only empty error messages, left out) replays as an
 *   empty answer, and the driver prints a warning.
 * - Tool calls stream whole at high --speed, a few deltas per block; only the message a
 *   `message:N@P%` stop names keeps fine deltas.
 *
 * Run with --help for the options.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { piInstallRoot } from "../../design-system/lib/pi.ts";
import { tmuxSession } from "../tmux.ts";
import { asciicast, renderGif, renderPng, streamCast, type Write } from "./capture.ts";
import { GO_AT } from "./clock.ts";
import type { Command, ReplayConfig } from "./extension.ts";
import { assistantSteps, buildScript, liveSteps, outline, parseSession, type Script } from "./session.ts";
import { formatStop, parseStop, reached, type Stop, type TimedEvent } from "./stops.ts";

const ROOT = join(import.meta.dir, "..", "..");
const SESSION = "replay";

const HELP = `Usage: bun run replay -- <session.jsonl> [options]

Replays a recorded pi session in pi, offline, and captures the screen.

  --list               print the session's turns, messages and tools, and exit
  --until SPEC         pause there and capture (default: end)
                       turn:N | message:N[@P%] | tool:N|ID[:start|:end|@P%] | end
                       A point is reached once it has happened: turn:N when pi settles
                       after turn N, message:N when it has streamed (message:N@0% at its
                       first delta), tool:N when it starts (tool:N:end when it returns,
                       tool:N@P% when P% of its recorded time has passed).
  --start turn:N       load the turns before N as history and replay from turn N
  --speed N            play N times as fast (default 1)
  --max-gap MS         longest pause between prompts (default 2000)
  --max-wait MS        longest a message or a tool may take, after --speed (default: none)
  --coarse MS          recorded time between deltas of a message no mid-stream stop names
                       (default 40); wider deltas replay a long session faster
  --width N --height N pane size (default 120x40)
  --theme dark|light   pi's theme and the render's palette (default dark)
  --cwd DIR            pi's working directory (default: an empty temporary one)
  --show-thinking      start pi with thinking blocks shown (default: hidden, pi-ui's decaying tails)
  --hover TEXT         after the pause, move the mouse over the one row with TEXT
  --click TEXT         after the pause, click the one row with TEXT
                       (TEXT on no row, or on more than one, is an error listing them)
  --click-row N        after the pause, click screen row N (1-based), in the middle of the pane
  --key KEY            after the pause, press KEY: left, right, up, down, escape, enter, or one character
  --wait MS            after the pause, run the clock MS virtual milliseconds with no input:
                       a hold in a GIF between two actions
  --scroll N           after the pause, turn the mouse wheel N notches up (negative: down)
  --settle MS          virtual time the clock runs after the pause and after each action,
                       before it holds for the capture (default 200)
  --shot FILE.png      a PNG of the final screen
  --ansi FILE          the final screen as ANSI text
  --gif FILE.gif       a GIF from --from (default: the replay's start) to the pause and the
                       actions after it, and its asciicast next to it as FILE.cast: every
                       frame pi drew, at the replay's pace
  --from SPEC          where the GIF starts, reached as --until is
  --fps N              the GIF's highest frame rate (default 30); pi's frames closer
                       together than that are dropped
  --font-size N        render font size in pixels (default 16)
  --timeout S          give up after S seconds (default: 1.5 times the replay's length, plus 60)
  --keep               leave tmux running and keep the work directory
  --help

With no output option, writes a PNG and the ANSI text under tmp/replay-out/.`;

export type Action =
  | { kind: "hover" | "click"; text: string }
  | { kind: "clickRow"; row: number }
  | { kind: "key"; key: string }
  | { kind: "wait"; ms: number }
  | { kind: "scroll"; lines: number };

/** What `--key` sends for a named key. */
const KEYS: Record<string, string> = {
  left: "\x1b[D",
  right: "\x1b[C",
  up: "\x1b[A",
  down: "\x1b[B",
  escape: "\x1b",
  enter: "\r",
};

/** A point to pause at, what to do there, and where to save the screen. */
export interface Capture {
  until: Stop;
  actions: Action[];
  shot?: string | undefined;
  ansi?: string | undefined;
}

export interface Options {
  session: string;
  list: boolean;
  until: Stop;
  from: Stop | undefined;
  startTurn: number | undefined;
  speed: number;
  maxGapMs: number;
  maxWaitMs: number | undefined;
  coarseMs: number | undefined;
  width: number;
  height: number;
  theme: "dark" | "light";
  cwd: string | undefined;
  actions: Action[];
  /**
   * Several pauses in one replay, in order, instead of `until`, `actions`, `shot` and `ansi`.
   * A capture with the same stop as the one before it does not replay on: its actions follow the
   * earlier ones. Actions last: a click keeps its block open in every later capture.
   */
  captures?: Capture[];
  settleMs: number;
  showThinking: boolean;
  shot: string | undefined;
  ansi: string | undefined;
  gif: string | undefined;
  fps: number;
  fontSize: number;
  timeoutS: number | undefined;
  keep: boolean;
}

function number(value: string | undefined, flag: string): number {
  const parsed = Number(value);
  if (value === undefined || !Number.isFinite(parsed) || parsed <= 0)
    throw new Error(`${flag} needs a positive number`);
  return parsed;
}

export function parseOptions(argv: string[]): Options {
  const options: Options = {
    session: "",
    list: false,
    until: { kind: "end" },
    from: undefined,
    startTurn: undefined,
    speed: 1,
    maxGapMs: 2000,
    maxWaitMs: undefined,
    coarseMs: undefined,
    width: 120,
    height: 40,
    theme: "dark",
    cwd: undefined,
    actions: [],
    settleMs: 200,
    showThinking: false,
    shot: undefined,
    ansi: undefined,
    gif: undefined,
    fps: 30,
    fontSize: 16,
    timeoutS: undefined,
    keep: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    switch (flag) {
      case "--help":
      case "-h":
        console.log(HELP);
        process.exit(0);
        break;
      case "--list":
        options.list = true;
        break;
      case "--until":
      case "--to":
        options.until = parseStop(value());
        break;
      case "--from":
        options.from = parseStop(value());
        break;
      case "--start": {
        const stop = parseStop(value());
        if (stop.kind !== "turn") throw new Error("--start takes turn:N");
        options.startTurn = stop.turn;
        break;
      }
      case "--speed":
        options.speed = number(value(), flag);
        break;
      case "--max-gap":
        options.maxGapMs = number(value(), flag);
        break;
      case "--max-wait":
        options.maxWaitMs = number(value(), flag);
        break;
      case "--coarse":
        options.coarseMs = number(value(), flag);
        break;
      case "--width":
        options.width = Math.round(number(value(), flag));
        break;
      case "--height":
        options.height = Math.round(number(value(), flag));
        break;
      case "--theme": {
        const theme = value();
        if (theme !== "dark" && theme !== "light") throw new Error("--theme is dark or light");
        options.theme = theme;
        break;
      }
      case "--cwd":
        options.cwd = resolve(value());
        break;
      case "--hover":
      case "--click":
        options.actions.push({ kind: flag.slice(2) as "hover" | "click", text: value() });
        break;
      case "--click-row": {
        const row = Number(value());
        if (!Number.isInteger(row) || row < 1) throw new Error(`${flag} needs a row number from 1`);
        options.actions.push({ kind: "clickRow", row });
        break;
      }
      case "--wait":
        options.actions.push({ kind: "wait", ms: Math.round(number(value(), flag)) });
        break;
      case "--key": {
        const key = value();
        const sent = KEYS[key] ?? key;
        if (!KEYS[key] && [...key].length !== 1)
          throw new Error(`${flag} is ${Object.keys(KEYS).join(", ")} or one character`);
        options.actions.push({ kind: "key", key: sent });
        break;
      }
      case "--scroll":
        {
          const raw = value();
          const lines = Number(raw);
          if (!Number.isInteger(lines) || lines === 0)
            throw new Error(`${flag} needs a whole number of notches, not 0`);
          options.actions.push({ kind: "scroll", lines });
        }
        break;
      case "--show-thinking":
        options.showThinking = true;
        break;
      case "--settle":
        options.settleMs = Math.round(number(value(), flag));
        break;
      case "--shot":
        options.shot = resolve(value());
        break;
      case "--ansi":
        options.ansi = resolve(value());
        break;
      case "--gif":
        options.gif = resolve(value());
        break;
      case "--fps":
        options.fps = number(value(), flag);
        break;
      case "--font-size":
        options.fontSize = number(value(), flag);
        break;
      case "--timeout":
        options.timeoutS = number(value(), flag);
        break;
      case "--keep":
        options.keep = true;
        break;
      default:
        if (flag.startsWith("-") || options.session) throw new Error(`unknown argument ${flag}\n\n${HELP}`);
        options.session = resolve(flag);
    }
  }
  if (!options.session && !argv.includes("--help")) throw new Error(`a session file is required\n\n${HELP}`);
  return options;
}

/** Whether `stop` names something the live replay will reach. */
export function checkStop(script: Script, stop: Stop, flag: string): void {
  const live = liveSteps(script);
  const fail = (why: string) => {
    throw new Error(`${flag} ${formatStop(stop)}: ${why}; see --list`);
  };
  if (stop.kind === "turn" && !live.some((step) => step.kind === "prompt" && step.turn === stop.turn))
    fail("no such turn in the live replay");
  if (stop.kind === "message" && !assistantSteps(script).some((step) => step.live && step.index === stop.message))
    fail("no such message in the live replay");
  if (stop.kind === "tool") {
    const call = script.tools.find((candidate) =>
      typeof stop.tool === "number" ? candidate.index === stop.tool : candidate.id === stop.tool,
    );
    if (!call || !live.some((step) => step.kind === "assistant" && step.calls.includes(call)))
      fail("no such tool call in the live replay");
  }
}

/** The capture rows on which `text` shows: one, or the error to report. */
export function rowFor(pane: string, text: string): { row: number; column: number } | { error: string } {
  const rows = pane.split("\n").flatMap((line, index) => (line.includes(text) ? [{ index, line }] : []));
  if (rows.length === 1) return { row: rows[0]!.index + 1, column: rows[0]!.line.indexOf(text) + 1 };
  if (!rows.length) return { error: `no row on screen holds ${JSON.stringify(text)}` };
  const listed = rows.map(({ index, line }) => `  row ${index + 1}: ${line.trimEnd()}`).join("\n");
  return { error: `${rows.length} rows hold ${JSON.stringify(text)}; name one of them:\n${listed}` };
}

/** The captures a run makes: `captures`, else one from `until`, `actions`, `shot` and `ansi`. */
export function capturesOf(options: Options): Capture[] {
  return (
    options.captures ?? [{ until: options.until, actions: options.actions, shot: options.shot, ansi: options.ansi }]
  );
}

/**
 * The replay's session file: a header, the history verbatim, then the replay model selected.
 * Fixed ids and times: nothing in it varies from run to run.
 */
export function replaySession(script: Script, cwd: string, model: string): string {
  const now = typeof script.header?.timestamp === "string" ? script.header.timestamp : "2026-01-01T09:00:00.000Z";
  const lines: object[] = [{ type: "session", version: 3, id: "replay", timestamp: now, cwd }];
  let parentId: string | null = null;
  for (const entry of script.history) {
    if (entry.type === "session") continue;
    lines.push(entry);
    parentId = entry.id ?? parentId;
  }
  lines.push({
    type: "model_change",
    id: "replay-model",
    parentId,
    timestamp: now,
    provider: "replay",
    modelId: model,
  });
  if (script.thinkingLevel)
    lines.push({
      type: "thinking_level_change",
      id: "replay-thinking",
      parentId: "replay-model",
      timestamp: now,
      thinkingLevel: script.thinkingLevel,
    });
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

/** About how long the live replay takes, in milliseconds of replay time. */
function replayLength(script: Script, options: Options): number {
  const scaled = (ms: number, cap = options.maxWaitMs ?? Number.POSITIVE_INFINITY) => Math.min(ms / options.speed, cap);
  let total = 0;
  for (const step of liveSteps(script)) {
    if (step.kind === "prompt") total += scaled(step.gapMs, options.maxGapMs);
    else
      total += scaled(step.durationMs) + Math.max(0, ...step.calls.map((call) => scaled(call.result?.durationMs ?? 0)));
  }
  return total;
}

function defaultOutputs(options: Options): void {
  if (options.captures || options.shot || options.ansi || options.gif) return;
  const dir = join(ROOT, "tmp", "replay-out");
  mkdirSync(dir, { recursive: true });
  const stem = `${basename(options.session, ".jsonl")}-${formatStop(options.until).replace(/[^a-z0-9]+/gi, "-")}`;
  options.shot = join(dir, `${stem}.png`);
  options.ansi = join(dir, `${stem}.ans`);
}

let replays = 0;

export async function replay(options: Options): Promise<{ outputs: string[]; events: TimedEvent[] }> {
  const script = buildScript(parseSession(readFileSync(options.session, "utf8")), { startTurn: options.startTurn });
  if (options.list) {
    console.log(outline(script));
    return { outputs: [], events: [] };
  }
  if (!liveSteps(script).some((step) => step.kind === "prompt"))
    throw new Error("nothing to replay: no prompt on the active branch");
  defaultOutputs(options);
  const captures = capturesOf(options);
  for (const capture of captures) checkStop(script, capture.until, "--until");
  if (options.from) checkStop(script, options.from, "--from");
  if (options.gif && captures.length > 1) throw new Error("--gif records up to one pause");

  // Outside any git work tree, so pi-ui's bash diff hook has nothing to snapshot; the real path,
  // as pi reads its working directory, so the footer shortens it to ~.
  const work = realpathSync(mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "pi-replay-")));
  const control = join(work, "control");
  /** pi's writes to the terminal, with their virtual times, when a GIF is recorded. */
  const streamPath = join(work, "stream.jsonl");
  const agent = join(work, "agent");
  const home = join(work, "home");
  mkdirSync(control);
  mkdirSync(agent);
  mkdirSync(home);
  // The startup listing would name the replay's own extension files.
  // pi-ui draws a thought as a decaying tail when pi hides thinking blocks, the setting it is designed for.
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({ quietStartup: true, hideThinkingBlock: !options.showThinking }),
  );
  const cwd = options.cwd ?? join(home, basename(script.cwd ?? "") || "project");
  mkdirSync(cwd, { recursive: true });
  const model = script.model ?? "replay";
  const sessionFile = join(work, "session.jsonl");
  writeFileSync(sessionFile, replaySession(script, cwd, model));
  const config: ReplayConfig = {
    session: options.session,
    speed: options.speed,
    maxGapMs: options.maxGapMs,
    ...(options.maxWaitMs ? { maxWaitMs: options.maxWaitMs } : {}),
    ...(options.coarseMs ? { coarseMs: options.coarseMs } : {}),
    ...(options.startTurn ? { startTurn: options.startTurn } : {}),
    until: formatStop(captures[0]!.until),
    theme: options.theme,
    control,
    settleMs: options.settleMs,
  };
  writeFileSync(join(work, "config.json"), JSON.stringify(config, null, 2));
  writeFileSync(
    join(work, "tmux.conf"),
    [
      "set -g status off",
      "set -g remain-on-exit on",
      "set -g default-terminal tmux-256color",
      "set -g extended-keys on",
      "set -sq extended-keys-format csi-u",
    ].join("\n"),
  );

  // One server per replay: a process can run several at once.
  const socket = `pi-replay-${process.pid}-${++replays}`;
  const { tmux, capture, captureStyled, mouse } = tmuxSession(socket, SESSION);
  const piCli = join(piInstallRoot(), "dist", "bundle", "cli.js");
  const node = process.execPath.endsWith("node") ? process.execPath : (Bun.which("node") ?? "node");
  const piCommand = [
    "env",
    "-i",
    `PATH=${process.env.PATH ?? "/usr/bin:/bin"}`,
    `HOME=${home}`,
    "TERM=tmux-256color",
    "COLORTERM=truecolor",
    "LANG=en_US.UTF-8",
    "LC_ALL=en_US.UTF-8",
    "TZ=UTC",
    `PI_REPLAY_CONFIG=${join(work, "config.json")}`,
    `PI_CODING_AGENT_DIR=${agent}`,
    "PI_OFFLINE=1",
    "PI_SKIP_VERSION_CHECK=1",
    // pi draws images only on a terminal it believes shows them; tmux never says so.
    ...(process.env.PI_IMAGE_PROTOCOL ? [`PI_IMAGE_PROTOCOL=${process.env.PI_IMAGE_PROTOCOL}`] : []),
    ...(options.gif ? [`PI_REPLAY_STREAM=${streamPath}`] : []),
    node,
    "--import",
    join(import.meta.dir, "clock-preload.ts"),
    piCli,
    "--offline",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "-na",
    "-e",
    join(ROOT, "packages", "pi-ui", "extensions", "index.ts"),
    "-e",
    join(import.meta.dir, "extension.ts"),
    "--session",
    sessionFile,
    "--model",
    `replay/${model}`,
    ...(script.thinkingLevel ? ["--thinking", script.thinkingLevel] : []),
  ];
  // Rendering adds to the recorded waits, more so in a long session: half again, and a minute.
  const timeoutMs = options.timeoutS ? options.timeoutS * 1000 : replayLength(script, options) * 1.5 + 60_000;
  const eventsPath = join(control, "events.jsonl");
  const events: TimedEvent[] = [];
  let read = 0;
  const poll = (): TimedEvent[] => {
    if (!existsSync(eventsPath)) return [];
    const text = readFileSync(eventsPath, "utf8");
    const complete = text.lastIndexOf("\n") + 1;
    const fresh = text
      .slice(read, complete)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TimedEvent);
    read = complete;
    events.push(...fresh);
    return fresh;
  };

  const tickMs = 50;
  const deadline = performance.now() + timeoutMs;
  const dead = () => tmux("display-message", "-p", "-t", SESSION, "#{pane_dead}").trim() === "1";
  const fail = (why: string): never => {
    throw new Error(`${why}\n--- pane ---\n${capture()}\n--- work directory: ${work}`);
  };
  /** Ticks until `done` holds, reading events. */
  const until = async (done: (fresh: TimedEvent[]) => boolean, what: string): Promise<void> => {
    for (;;) {
      const fresh = poll();
      if (done(fresh)) return;
      if (dead()) fail(`pi exited while waiting for ${what}`);
      if (performance.now() > deadline) fail(`timed out waiting for ${what}`);
      await Bun.sleep(tickMs);
    }
  };
  const command = (line: Command) => appendFileSync(join(control, "commands.jsonl"), `${JSON.stringify(line)}\n`);
  const count = (type: TimedEvent["type"]) => events.filter((event) => event.type === type).length;
  /**
   * Once the clock holds, nothing in pi moves, but tmux may still be drawing what pi wrote: the
   * screen is ready when several captures in a row agree.
   */
  const steady = async (): Promise<string> => {
    let last = captureStyled();
    for (let same = 0; same < 4; ) {
      await until(() => true, "the screen to settle");
      await Bun.sleep(40);
      const next = captureStyled();
      same = next === last ? same + 1 : 0;
      last = next;
    }
    return last;
  };
  let mice = 0;
  let keys = 0;
  /**
   * Sends one mouse report and waits until pi has read it, then runs the clock `ms` and holds.
   * One report at a time: pi reads each in a read of its own, whatever the machine's timing.
   */
  const act = async (ms: number, ...report: Parameters<typeof mouse>) => {
    mouse(...report);
    mice += 1;
    await advance(ms, "pi to read the mouse");
  };
  /** Sends a key's bytes and waits until pi has read them, then runs the clock `ms` and holds. */
  const press = async (ms: number, sent: string) => {
    tmux("send-keys", "-l", "-t", SESSION, sent);
    keys += sent.length;
    await advance(ms, "pi to read the key");
  };
  /** Once pi has read every input sent so far, runs the clock `ms` further and holds. */
  const advance = async (ms: number, what: string) => {
    const before = count("advanced");
    command({ type: "advance", ms, mice, keys });
    await until(() => count("advanced") > before, what);
  };

  const outputs: string[] = [];
  try {
    tmux(
      "-f",
      join(work, "tmux.conf"),
      "new-session",
      "-d",
      "-s",
      SESSION,
      "-x",
      String(options.width),
      "-y",
      String(options.height),
      "-c",
      cwd,
      ...piCommand,
    );
    await until(() => events.some((event) => event.type === "ready"), "pi to start");
    // The first paint follows the extension's ready event.
    await until(() => capture().trim().length > 0, "pi's first paint");
    await Bun.sleep(300);
    command({ type: "go" });
    let final = "";
    for (const [index, current] of captures.entries()) {
      const previous = captures[index - 1];
      if (!previous || formatStop(previous.until) !== formatStop(current.until)) {
        const held = count("held");
        if (previous) command({ type: "resume", until: formatStop(current.until) });
        // The pause can follow the finished event by a moment: give it half a second.
        let finishedAt: number | undefined;
        await until((fresh) => {
          if (count("held") > held) return true;
          if (finishedAt === undefined && fresh.some((event) => event.type === "finished"))
            finishedAt = performance.now();
          if (finishedAt !== undefined && performance.now() - finishedAt > 500)
            fail(`the replay ended without reaching --until ${formatStop(current.until)}`);
          return false;
        }, formatStop(current.until));
      }
      final = await steady();
      for (const action of current.actions) {
        if (action.kind === "scroll") {
          // SGR wheel buttons: 64 up, 65 down, over the middle of the transcript.
          for (let notch = 1; notch <= Math.abs(action.lines); notch++)
            await act(
              notch === Math.abs(action.lines) ? options.settleMs : 0,
              action.lines > 0 ? 64 : 65,
              Math.ceil(options.width / 2),
              Math.ceil(options.height / 2),
            );
          final = await steady();
          continue;
        }
        if (action.kind === "wait") {
          await advance(action.ms, "the clock to run");
          final = await steady();
          continue;
        }
        if (action.kind === "key") {
          await press(options.settleMs, action.key);
          final = await steady();
          continue;
        }
        if (action.kind === "clickRow") {
          const column = Math.ceil(options.width / 2);
          await act(0, 0, column, action.row);
          await act(options.settleMs, 0, column, action.row, true);
          final = await steady();
          continue;
        }
        const target = rowFor(capture(), action.text);
        if ("error" in target) fail(`--${action.kind}: ${target.error}`);
        const { row, column } = target as { row: number; column: number };
        if (action.kind === "hover") await act(options.settleMs, 35, column, row);
        else {
          await act(0, 0, column, row);
          await act(options.settleMs, 0, column, row, true);
        }
        final = await steady();
      }
      if (current.ansi) {
        mkdirSync(dirname(current.ansi), { recursive: true });
        writeFileSync(current.ansi, final);
        outputs.push(current.ansi);
      }
      if (current.shot) {
        mkdirSync(dirname(current.shot), { recursive: true });
        const cast = join(work, "shot.cast");
        writeFileSync(cast, asciicast([{ time: 0, pane: final }], options.width, options.height));
        renderPng(cast, join(work, "shot.gif"), current.shot, { theme: options.theme, fontSize: options.fontSize });
        outputs.push(current.shot);
      }
    }
    if (options.gif) {
      // The recording starts where --from was first reached, or where the replay began.
      const startMs = options.from ? events.find((event) => reached(options.from!, event))?.now : GO_AT;
      if (startMs === undefined)
        fail(`--from ${formatStop(options.from!)} was not reached before --until ${formatStop(options.until)}`);
      // It ends where the clock last held: after the pause, or after the last action's settle.
      const endMs = Math.max(...events.map((event) => event.now));
      const writes = readFileSync(streamPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Write);
      mkdirSync(dirname(options.gif), { recursive: true });
      // The cast stays next to the GIF: asciinema plays it, agg renders it again.
      const cast = options.gif.replace(/\.gif$/i, "") + ".cast";
      writeFileSync(cast, streamCast(writes, startMs!, endMs, options.width, options.height));
      renderGif(cast, options.gif, { theme: options.theme, fontSize: options.fontSize, fps: options.fps });
      outputs.push(options.gif, cast);
    }
  } finally {
    if (options.keep) {
      console.log(`pi is still running: tmux -L ${socket} attach -t ${SESSION}`);
      console.log(`work directory: ${work}`);
    } else {
      try {
        tmux("kill-server");
      } catch {}
      if (!process.env.PI_REPLAY_KEEP_WORK) rmSync(work, { recursive: true, force: true });
    }
  }
  return { outputs, events };
}

if (import.meta.main) {
  try {
    const options = parseOptions(process.argv.slice(2));
    const { outputs, events } = await replay(options);
    const paused = events.find((event) => event.type === "paused");
    if (paused) console.log(`paused at ${formatStop(options.until)} after ${(paused.t / 1000).toFixed(1)}s`);
    for (const output of outputs) console.log(`wrote ${output}`);
    // A warning means the replay and pi disagreed about what comes next: the capture may be wrong.
    for (const event of events) if (event.type === "warning") console.error(`warning: ${event.text}`);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

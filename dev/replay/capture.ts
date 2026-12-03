/**
 * Recordings to files: asciicast v2 casts, and PNG and GIF renders of them.
 *
 * A still is a pane capture: `tmux capture-pane -e -p -N`, every row with its SGR styling and its
 * trailing blanks, drawn as one frame that redraws the whole screen from the top left with the
 * cursor hidden. A recording is pi's own output: every write it made to the terminal, at the
 * virtual time it made it (`streamCast`), so it holds every frame pi drew, evenly timed however
 * fast the machine replayed it. `agg` renders a cast to a GIF; a PNG is the first frame of a
 * one-frame GIF, through `ffmpeg`.
 *
 * Renders are reproducible: the fonts are named (macOS system fonts, no fallback search), and the
 * PNG carries no encoder string or metadata, so one cast gives the same bytes every time.
 */

export interface Frame {
  /** Seconds from the start of the recording. */
  time: number;
  pane: string;
}

/** The fonts agg draws with: Menlo, then symbols and emoji it lacks. */
export const FONT_FAMILY = "Menlo,Apple Symbols,Apple Color Emoji";

/** agg's custom theme: background, foreground, then the 16 ANSI colours, as hex without `#`. */
export const AGG_THEMES: Record<string, string> = {
  dark: [
    "1e1e1e",
    "d4d4d4",
    "1e1e1e,cd3131,0dbc79,e5e510,2472c8,bc3fbc,11a8cd,e5e5e5",
    "666666,f14c4c,23d18b,f5f543,3b8eea,d670d6,29b8db,ffffff",
  ].join(","),
  light: [
    "ffffff",
    "1f1f1f",
    "000000,cd3131,00bc00,949800,0451a5,bc05bc,0598bc,555555",
    "666666,cd3131,14ce14,b5ba00,0451a5,bc05bc,0598bc,a5a5a5",
  ].join(","),
};

/**
 * One frame as terminal output: a cleared screen, then the rows, cursor hidden. The clear matters:
 * a captured row stops at its last written cell, short of the pane's width. tmux writes a style
 * only where it changes, so a style can carry over from one row to the next: the rows must not
 * be reset between them.
 */
export function frameOutput(pane: string): string {
  const rows = pane.replace(/\n$/, "").split("\n");
  return `\x1b[?25l\x1b[0m\x1b[H\x1b[2J${rows.join("\r\n")}\x1b[0m`;
}

export function asciicast(frames: Frame[], width: number, height: number): string {
  const header = { version: 2, width, height, env: { TERM: "xterm-256color" } };
  const events = frames.map((frame) => JSON.stringify([Number(frame.time.toFixed(3)), "o", frameOutput(frame.pane)]));
  return `${[JSON.stringify(header), ...events].join("\n")}\n`;
}

/** One write pi made to the terminal: the virtual time in milliseconds, and the text. */
export type Write = [ms: number, text: string];

/**
 * A cast of pi's own writes, timed from `startMs`. The writes before it play at once, so the cast
 * opens on the screen pi had drawn by then; a last, empty event at `endMs` keeps the final screen
 * until the replay held there.
 */
export function streamCast(writes: Write[], startMs: number, endMs: number, width: number, height: number): string {
  const header = { version: 2, width, height, env: { TERM: "xterm-256color" } };
  const seconds = (ms: number) => Number((Math.max(0, ms - startMs) / 1000).toFixed(3));
  const events = writes.map(([ms, text]) => JSON.stringify([seconds(ms), "o", text]));
  const last = writes.at(-1)?.[0] ?? startMs;
  if (endMs > last) events.push(JSON.stringify([seconds(endMs), "o", ""]));
  return `${[JSON.stringify(header), ...events].join("\n")}\n`;
}

function run(command: string[]): void {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${command[0]} failed: ${result.stderr.toString().trim()}`);
}

export interface RenderOptions {
  theme: string;
  fontSize: number;
  /** The GIF's highest frame rate: agg drops frames closer together than this allows. */
  fps?: number;
}

export function renderGif(
  castPath: string,
  gifPath: string,
  options: RenderOptions & { lastFrameSeconds?: number },
): void {
  run([
    "agg",
    "--quiet",
    "--theme",
    AGG_THEMES[options.theme] ?? AGG_THEMES.dark!,
    "--font-family",
    FONT_FAMILY,
    "--font-size",
    String(options.fontSize),
    "--line-height",
    "1.2",
    "--idle-time-limit",
    "60",
    "--last-frame-duration",
    String(options.lastFrameSeconds ?? 3),
    ...(options.fps ? ["--fps-cap", String(options.fps)] : []),
    castPath,
    gifPath,
  ]);
}

export function renderPng(castPath: string, gifPath: string, pngPath: string, options: RenderOptions): void {
  renderGif(castPath, gifPath, { ...options, lastFrameSeconds: 0.1 });
  run([
    "ffmpeg",
    "-loglevel",
    "error",
    "-y",
    "-i",
    gifPath,
    "-frames:v",
    "1",
    "-update",
    "1",
    "-bitexact",
    "-map_metadata",
    "-1",
    pngPath,
  ]);
}

// Running a game without a person: a list of timed actions (keys, typed text, mouse clicks, screenshots,
// save states) played into an engine on its own clock. Used by the CLI's `run` command and by tests; a game
// run this way behaves the same every time.
//
// The script is text, one action per line (or separated by ";"):
//
//     3     key Enter              press a key (names as in the DOM: Enter, Escape, ArrowUp, F5, Tab, a, A ...)
//     4.5   type look at tree      type the text and press Enter
//     6     text hello             type the text without Enter
//     7     click 160 100          left click at x y (0..319, 0..199); add "right" or "middle" for another button
//     8     move 10 10             move the mouse
//     9     shot beach.png         take a screenshot
//     10    save here.state        store a save state
//     11    load here.state        continue from a save state
//     12    quit                   ask the game to quit
//
// The number is the game time in seconds at which the action happens; "+2" means two seconds after the
// previous action. Lines starting with # are comments.

const MODIFIERS = { 'ctrl+': 'ctrlKey', 'alt+': 'altKey', 'shift+': 'shiftKey' };

/**
 * @param {string} text
 * @returns {{time: number, action: string, args: string[], text: string, line: number}[]} sorted by time
 * @throws {Error} with the line number when a line cannot be understood
 */
export function parseInputScript(text) {
  const actions = [];
  let previous = 0;
  let lineNumber = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    lineNumber++;
    for (const part of rawLine.split(/;(?=\s*\+?\d)/)) {
      const line = part.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^(\+?)(\d+(?:\.\d+)?)\s*:?\s+(\w+)(?:\s+(.*))?$/.exec(line);
      if (!m) throw new Error(`Input script line ${lineNumber}: expected "<seconds> <action> ...", got "${line}"`);
      const time = m[1] ? previous + Number(m[2]) : Number(m[2]);
      const action = m[3].toLowerCase();
      const rest = m[4] ?? '';
      const args = rest.split(/\s+/).filter(Boolean);
      const need = (n, what) => {
        if (args.length < n) throw new Error(`Input script line ${lineNumber}: "${action}" needs ${what}`);
      };
      switch (action) {
        case 'key': need(1, 'a key name'); break;
        case 'type': case 'text': break;
        case 'click': case 'move':
          need(2, 'x and y');
          if (!Number.isFinite(Number(args[0])) || !Number.isFinite(Number(args[1]))) throw new Error(`Input script line ${lineNumber}: x and y must be numbers`);
          break;
        case 'shot': case 'save': case 'load': need(1, 'a file name'); break;
        case 'quit': break;
        default: throw new Error(`Input script line ${lineNumber}: unknown action "${action}" (key, type, text, click, move, shot, save, load, quit)`);
      }
      actions.push({ time, action, args, text: rest, line: lineNumber });
      previous = time;
    }
  }
  return actions.sort((a, b) => a.time - b.time);
}

/** Turns "ctrl+s" / "Alt+X" / "Enter" into the key event fields the engine's input takes. */
export function parseKey(name) {
  const event = { key: name };
  let rest = name;
  for (;;) {
    const lower = rest.toLowerCase();
    const prefix = Object.keys(MODIFIERS).find((p) => lower.startsWith(p) && rest.length > p.length);
    if (!prefix) break;
    event[MODIFIERS[prefix]] = true;
    rest = rest.slice(prefix.length);
  }
  event.key = rest;
  return event;
}

/**
 * Plays actions into a started engine for `seconds` of game time.
 * @param {import('./engine.js').Engine} engine
 * @param {object} options
 * @param {number} options.seconds
 * @param {ReturnType<typeof parseInputScript>} [options.actions]
 * @param {(action: object, engine: object) => void|Promise<void>} [options.onAction] called for shot/save/load
 *   (the caller owns the files)
 * @param {number} [options.step] milliseconds per engine step (default one 60 Hz frame)
 * @returns {Promise<{seconds: number, performed: number}>}
 */
export async function runScripted(engine, { seconds, actions = [], onAction, step = 1000 / 60 }) {
  const queue = actions.slice();
  let performed = 0;
  const start = engine.state.millis;
  const elapsed = () => (engine.state.millis - start) / 1000;
  const steps = Math.ceil((seconds * 1000) / step);
  for (let i = 0; i <= steps; i++) {
    const now = (i * step) / 1000;
    while (queue.length && queue[0].time <= now) {
      const a = queue.shift();
      performed++;
      const input = engine.input;
      switch (a.action) {
        case 'key': input.keyDown(parseKey(a.args[0])); break;
        case 'type': input.typeText(`${a.text}\n`); break;
        case 'text': input.typeText(a.text); break;
        case 'move': input.mouseMove(Number(a.args[0]), Number(a.args[1])); break;
        case 'click': {
          const button = a.args[2] === 'right' ? 2 : a.args[2] === 'middle' ? 1 : 0;
          input.mouseMove(Number(a.args[0]), Number(a.args[1]));
          input.mouseButton(button, true);
          input.mouseButton(button, false);
          break;
        }
        case 'quit': input.quit(); break;
        default: await onAction?.(a, engine);
      }
    }
    if (i === steps || engine.status !== 'running') break;
    engine.advance(step);
  }
  return { seconds: elapsed(), performed };
}

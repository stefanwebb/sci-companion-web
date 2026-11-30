// The interpreter core: heap, save state codec, version detection, input conversion, the virtual machine
// (checked with a script compiled for the purpose), and whole games booted headless: the template games run,
// answer input, save and restore state exactly, restart, stop at breakpoints and follow edited resources.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { systemIncludes, describeErrors } from './compiler-helpers.js';
import { compileScript } from '../src/lib/script/compiler/index.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { Heap, HEAP_BASE } from '../src/lib/engine/heap.js';
import { encodeSnapshot, decodeSnapshot, packBytes, unpackBytes } from '../src/lib/engine/snapshot-codec.js';
import { SciVersion, toSigned } from '../src/lib/engine/sci-version.js';
import { kernelNamesFor } from '../src/lib/engine/state.js';
import { keyToSci, SciKey, SciEventType } from '../src/lib/engine/events.js';
import { Engine, EngineStatus } from '../src/lib/engine/engine.js';
import { Debugger } from '../src/lib/engine/debugger.js';
import { GameFiles } from '../src/lib/engine/files.js';
import { listSaves } from '../src/lib/engine/kernel/savegame.js';

const FRAME = 1000 / 60;

function boot(which, options = {}) {
  const game = typeof which === 'string' ? loadTemplateGame(which) : which;
  const warnings = [];
  const engine = new Engine(game, { audio: { driver: 'none' }, onWarn: (m) => warnings.push(m), ...options });
  engine.start();
  return { game, engine, warnings };
}

function run(engine, seconds) {
  for (let i = 0; i < seconds * 60 && engine.status === EngineStatus.Running; i++) engine.advance(FRAME);
}

function frameHash(engine) {
  let h = 0;
  for (const b of engine.frame().pixels) h = (Math.imul(h, 31) + b) >>> 0;
  return h;
}

function assertRunning(engine) {
  assert.equal(engine.status, EngineStatus.Running, engine.error ? `${engine.error.message}\n${new Debugger(engine).where()}` : `the game is ${engine.status}`);
}

// ---- heap -------------------------------------------------------------------------------------------

test('heap: allocation follows the original policy (first fit, size word, even sizes, coalescing)', () => {
  const heap = new Heap();
  const total = heap.totalFree();
  assert.equal(total, 0x10000 - HEAP_BASE);
  assert.equal(heap.largestFree(), total - 2);
  const a = heap.alloc(10);
  const b = heap.alloc(7);
  const c = heap.alloc(100);
  assert.equal(a, HEAP_BASE + 2);
  assert.equal(b, a + 12, 'a 10-byte block takes 12 with its size word');
  assert.equal(c, b + 10, 'odd sizes are rounded up');
  assert.equal(heap.r16(a - 2), 12);
  assert.equal(heap.sizeOf(b), 8);
  assert.equal(heap.totalFree(), total - 12 - 10 - 102);
  // Freeing the middle block leaves a hole that the next fitting request takes.
  assert.equal(heap.free(b), true);
  assert.equal(heap.free(b), false, 'freeing twice is refused');
  assert.equal(heap.alloc(6), b, 'first fit');
  // The 2 bytes left of the hole are handed out too (a remainder under 4 bytes cannot stand alone).
  assert.equal(heap.totalFree(), total - 12 - 10 - 102);
  heap.free(a);
  heap.free(b);
  heap.free(c);
  assert.equal(heap.totalFree(), total);
  assert.equal(heap.largestFree(), total - 2, 'neighbouring free blocks join');
  assert.equal(heap.tryAlloc(0x10000), 0);
  assert.throws(() => heap.alloc(0x10000), /Out of heap/);
});

test('heap: words, strings and save state', () => {
  const heap = new Heap();
  const p = heap.alloc(32);
  heap.w16(p, 0xbeef);
  assert.equal(heap.r16(p), 0xbeef);
  assert.equal(heap.rs16(p), toSigned(0xbeef));
  assert.equal(heap.r8(p), 0xef);
  heap.setString(p + 2, 'Graham');
  assert.equal(heap.getString(p + 2), 'Graham');
  heap.setString(p + 2, 'Rosella', 3);
  assert.equal(heap.getString(p + 2), 'Ros');
  const state = heap.saveState();
  heap.w16(p, 1);
  const q = heap.alloc(8);
  heap.loadState(state);
  assert.equal(heap.r16(p), 0xbeef);
  assert.equal(heap.isAllocated(q), false);
  assert.equal(heap.alloc(8), q);
});

// ---- save state codec -------------------------------------------------------------------------------

test('snapshot codec: run-length packing round-trips every pattern', () => {
  const cases = [
    new Uint8Array(0), Uint8Array.of(7), new Uint8Array(1000), Uint8Array.from({ length: 700 }, (_, i) => i & 0xff),
    Uint8Array.from({ length: 900 }, (_, i) => (i % 7 < 4 ? 9 : i)), Uint8Array.of(1, 1, 2, 2, 2, 3, 3, 3, 3, 4),
  ];
  for (const bytes of cases) assert.deepEqual(unpackBytes(packBytes(bytes), bytes.length), bytes);
  assert.ok(packBytes(new Uint8Array(64000)).length < 1200);
});

test('snapshot codec: objects, typed arrays, maps and sets', () => {
  const value = {
    n: 5, s: 'text', list: [1, { a: null }], bytes: Uint8Array.of(1, 2, 3, 3, 3, 3), words: Uint16Array.of(65535, 0, 7),
    map: new Map([[1, 'one'], [2, 'two']]), set: new Set([4, 5]), nested: { deep: { arr: new Int16Array([-1, 2]) } },
  };
  const bytes = encodeSnapshot(value);
  assert.deepEqual(decodeSnapshot(bytes), value);
  assert.throws(() => decodeSnapshot(Uint8Array.of(1, 2, 3)), /not a saved game/);
  const wrongFormat = bytes.slice();
  wrongFormat[4] = 99;
  assert.throws(() => decodeSnapshot(wrongFormat), /different version/);
});

// ---- detection and tables ---------------------------------------------------------------------------

test('the template games are recognised', () => {
  const sci0 = boot('sci0').engine;
  assert.equal(sci0.state.sciVersion, SciVersion.V0_LATE);
  assert.equal(sci0.gameId, 'sci-fanmade');
  assert.equal(sci0.versionName, 'SCI0 late');
  const sci11 = boot('sci11').engine;
  assert.equal(sci11.state.sciVersion, SciVersion.V1_1);
  assert.equal(sci11.gameId, 'sci-fanmade', 'the template keeps the game object name of SQ5 but is not SQ5');
});

test('kernel tables per interpreter version', () => {
  const sci0 = kernelNamesFor(SciVersion.V0_LATE, {});
  assert.equal(sci0.length, 0x72);
  assert.equal(sci0[0x29], 'FOpen');
  assert.equal(sci0[0x2d], 'SaveGame');
  assert.equal(sci0[0x55], 'DoAvoider');
  assert.equal(sci0[0x51], 'CanBeHere');
  const sci01 = kernelNamesFor(SciVersion.V01, { hasCantBeHere: true });
  assert.equal(sci01[0x4d], 'CantBeHere');
  assert.equal(sci01[0x78], 'StrSplit');
  const sci11 = kernelNamesFor(SciVersion.V1_1, { messageFunctionType: SciVersion.V1_1 });
  assert.equal(sci11[0x26], 'Empty');
  assert.equal(sci11[0x71], 'PalVary');
  assert.equal(sci11[0x7c], 'Message');
  assert.equal(kernelNamesFor(SciVersion.V1_LATE, {})[0x71], 'MoveCursor');
});

test('every kernel function the template games name is implemented', () => {
  for (const which of ['sci0', 'sci11']) {
    const { engine } = boot(which);
    const missing = engine.state.vm.kernelTable.filter((e) => !e.fn).map((e) => e.name);
    assert.deepEqual(missing, [], which);
  }
});

test('keys become SCI keyboard messages', () => {
  assert.equal(keyToSci({ key: 'a' }), 0x61);
  assert.equal(keyToSci({ key: 'A', shiftKey: true }), 0x41);
  assert.equal(keyToSci({ key: 'Enter' }), 13);
  assert.equal(keyToSci({ key: 'Escape' }), 27);
  assert.equal(keyToSci({ key: 'ArrowUp' }), SciKey.Up);
  assert.equal(keyToSci({ key: 'F1' }), 59 << 8);
  assert.equal(keyToSci({ key: 'F10' }), 68 << 8);
  assert.equal(keyToSci({ key: 'F3', shiftKey: true }), 86 << 8);
  assert.equal(keyToSci({ key: 'Tab', shiftKey: true }), SciKey.ShiftTab);
  assert.equal(keyToSci({ key: 's', ctrlKey: true }), 19);
  assert.equal(keyToSci({ key: 'x', altKey: true }), 0x2d << 8, 'Alt-X is its scan code');
  assert.equal(keyToSci({ key: 'å', code: 'KeyA', altKey: true }), 0x1e << 8, 'Alt-A where Alt composes a character');
  assert.equal(keyToSci({ key: 'F11' }), 0);
  assert.equal(keyToSci({ key: 'Shift' }), 0);
  assert.equal(keyToSci({ key: 'é' }), 0);
  assert.equal(keyToSci({ key: 'é' }, true), 0x82, 'in the DOS code page when the fonts have it');
});

test('events: queue order, masks, peeking, and a click after a mouse jump waits one poll', async () => {
  const { EventManager } = await import('../src/lib/engine/events.js');
  const events = new EventManager({ sciVersion: SciVersion.V0_LATE, version: {} });
  events.keyDown({ key: 'a' });
  events.keyDown({ key: 'Enter' });
  assert.equal(events.getSciEvent(SciEventType.Mouse).type, SciEventType.None);
  assert.equal(events.getSciEvent(SciEventType.Any | SciEventType.Peek).character, 0x61);
  assert.equal(events.getSciEvent(SciEventType.KeyDown).character, 0x61);
  assert.equal(events.getSciEvent(SciEventType.Any).character, 13);
  assert.equal(events.getSciEvent(SciEventType.Any).type, SciEventType.None);
  // A click where the mouse already is arrives at once.
  events.mouseButton(0, true);
  events.mouseButton(0, false);
  assert.equal(events.getSciEvent(SciEventType.Any).type, SciEventType.MousePress);
  assert.equal(events.getSciEvent(SciEventType.Any).type, SciEventType.MouseRelease);
  // A click together with a move: first an idle poll that shows the new position, then press and release.
  events.mouseMove(40, 50);
  events.mouseButton(2, true);
  events.mouseButton(2, false);
  const idle = events.getSciEvent(SciEventType.Any);
  assert.deepEqual([idle.type, idle.mousePos], [SciEventType.None, { x: 40, y: 50 }]);
  const press = events.getSciEvent(SciEventType.Any);
  assert.equal(press.type, SciEventType.MousePress);
  assert.equal(press.modifiers & 3, 3, 'the right button reports as Shift');
  assert.equal(events.getSciEvent(SciEventType.Any).type, SciEventType.MouseRelease);
});

// ---- the virtual machine ----------------------------------------------------------------------------

const vmSource = (which) => `;;; Sierra Script 1.0 - (do not remove this comment)
(script# 600)
(include sci.sh)
(use Main)
(use ${which === 'sci0' ? 'Obj' : 'System'})

(public
	vmTest 0
)

(local
	[results 40]
	[arr 5] = [10 20 30 40 50]
	calls
)

(procedure (Add3 a b c)
	(++ calls)
	(return (+ a b c))
)

(procedure (Forward a)
	(return (Add3 a &rest))
)

(procedure (Count)
	(return argc)
)

(procedure (Fact n)
	(if (<= n 1) (return 1))
	(return (* n (Fact (- n 1))))
)

(class Counter of ${which === 'sci0' ? 'Obj' : 'Object'}
	(properties
		value 0
		step 1
	)

	(method (inc n)
		(+= value (* n step))
		(return value)
	)

	(method (get)
		(return value)
	)
)

(instance doubler of Counter
	(properties
		step 2
	)

	(method (inc n)
		(return (+ 1000 (super inc: n)))
	)
)

(instance ctr of Counter
	(properties)
)

(instance vmTest of ${which === 'sci0' ? 'Obj' : 'Object'}
	(properties)

	(method (doit &tmp i c t [buf 20] a b)
		(= a 7)
		(= b 5)
		(= [results 0] (+ a b))
		(= a 3)
		(= b 10)
		(= [results 1] (- a b))
		(= a -3)
		(= b 7)
		(= [results 2] (* a b))
		(= a -7)
		(= b 2)
		(= [results 3] (/ a b))
		(= b 3)
		(= [results 4] (mod a b))
		(= a 7)
		(= b -3)
		(= [results 5] (mod a b))
		(= a $8000)
		(= b 15)
		(= [results 6] (>> a b))
		(= a 3)
		(= b 14)
		(= [results 7] (<< a b))
		(= a $f0f0)
		(= b $3c3c)
		(= [results 8] (& a b))
		(= [results 9] (| a b))
		(= [results 10] (^ a b))
		(= a 0)
		(= [results 11] (~ a))
		(= a 5)
		(= [results 12] (not a))
		(= a -1)
		(= b 1)
		(= [results 13] (< a b))
		(= [results 14] (u< a b))
		(= [results 15] (>= b b))
		(= [results 16] (Forward 1 2 3))
		(= t 0)
		(for ((= i 0)) (< i 5) ((++ i))
			(+= t [arr i])
		)
		(= [results 17] t)
		(ctr inc: 5)
		(= [results 18] (ctr inc: 3 get:))
		(= [results 19] (doubler inc: 4))
		(= c (ctr new:))
		(= [results 20] (c inc: 1))
		(c dispose:)
		(= [results 21] (ctr value?))
		(= [results 22] (StrLen {hello}))
		(= [results 23] (Count 9 8 7 6))
		(= [results 24] (Fact 7))
		(= a 3)
		(= [results 25] (switch a (1 11) (3 33) (else 99)))
		(= [results 26] (cond ((> a 5) 1) ((== a 3) 2) (else 3)))
		(= [results 27] calls)
		(= [results 28] (doubler value?))
		(ctr value: 77 step: 3)
		(= [results 29] (+ (ctr value?) (ctr step?)))
		(Format @buf {%d-%s-%x} -12 {ab} 255)
		(= [results 30] (StrLen @buf))
		(= [results 31] (StrCmp @buf {-12-ab-ff}))
		(= i 10)
		(= [results 32] (+ (-- i) (++ i) i))
		(= [results 33] (IsObject ctr))
		(= [results 34] (IsObject c))
		(= a 32767)
		(= b -1)
		(= [results 35] (/ a b))
		(= a 300)
		(= [results 36] (* a a))
		(= a 20)
		(= [results 37] (>> $ffff a))
		(= [results 38] [arr (- (Count 1 2 3 4) 1)])
		(= [results 39] 12345)
		(return 4321)
	)
)
`;

const vmExpected = [
  12, -7, -21, -3, 2, 1, 1, -16384, 0x3030, toSigned(0xfcfc), toSigned(0xcccc), -1, 0, 1, 0, 1, 6, 150, 8, 1008, 9, 8, 5, 4, 5040,
  33, 2, 1, 8, 80, 9, 0, 29, 1, 0, -32767, toSigned((300 * 300) & 0xffff), 0, 40, 12345,
];

for (const which of ['sci0', 'sci11']) {
  test(`virtual machine: arithmetic, calls, &rest, sends, super, clones and kernel calls (${which})`, () => {
    const game = loadTemplateGame(which);
    game.writeFile('src/VmTest.sc', new TextEncoder().encode(vmSource(which)));
    const compiled = compileScript(game, 'src/VmTest.sc', { includes: systemIncludes });
    assert.ok(compiled.ok, describeErrors(compiled.errors));
    const engine = new Engine(game, { audio: { driver: 'none' } });
    const s = engine.state;
    const free = s.heap.totalFree();
    const script = s.scripts.load(600);
    const object = s.scripts.exportAddress(script, 0);
    assert.equal(s.getObjectName(object), 'vmTest');
    const sp = s.vm.sp;
    s.vm.startSend(object, s.sel.doit);
    assert.equal(s.vm.run(1e6), 'done');
    assert.equal(s.vm.acc, 4321);
    assert.equal(s.vm.sp, sp, 'the stack is back where it was');
    const got = vmExpected.map((_, i) => toSigned(s.heap.r16(script.locals + i * 2)));
    assert.deepEqual(got, vmExpected);
    // Unloading gives back all the memory (the clone was disposed by the script itself).
    s.scripts.dispose(600);
    assert.equal(s.heap.totalFree(), free);
    assert.equal(s.scripts.isObject(object), false);
  });
}

test('virtual machine: a script error stops the game with a message and a position', () => {
  const game = loadTemplateGame('sci0');
  const source = vmSource('sci0').replace('(= a 7)\n\t\t(= b 5)', '(= a 7)\n\t\t(= b 0)\n\t\t(= i (/ a b))\n\t\t(= b 5)');
  game.writeFile('src/VmTest.sc', new TextEncoder().encode(source));
  assert.ok(compileScript(game, 'src/VmTest.sc', { includes: systemIncludes }).ok);
  const engine = new Engine(game, { audio: { driver: 'none' } });
  const s = engine.state;
  const object = s.scripts.exportAddress(s.scripts.load(600), 0);
  s.vm.startSend(object, s.sel.doit);
  engine.status = EngineStatus.Running;
  engine.advance(FRAME);
  assert.equal(engine.status, EngineStatus.Error);
  assert.match(engine.error.message, /Division by zero/);
  assert.match(new Debugger(engine).where(), /vmTest::doit \(script 600/);
});

// ---- whole games ------------------------------------------------------------------------------------

for (const which of ['sci0', 'sci11']) {
  test(`the ${which} template game boots, draws and runs the same way every time`, () => {
    const first = boot(which);
    run(first.engine, 6);
    assertRunning(first.engine);
    const { pixels, palette, width, height } = first.engine.frame();
    assert.equal(width * height, pixels.length);
    assert.equal(palette.length, 256 * 3);
    assert.ok(new Set(pixels).size > 1, 'something is on screen');
    assert.equal(first.engine.frameRGBA().length, width * height * 4);
    const second = boot(which);
    run(second.engine, 6);
    assert.equal(frameHash(second.engine), frameHash(first.engine));
    assert.equal(second.engine.state.vm.instructions, first.engine.state.vm.instructions);
    assert.ok(first.engine.state.heap.totalFree() > 8000);
  });
}

test('scripts with their code outside the heap (the SCI1 arrangement) run the same game', () => {
  // The SCI0 template game is run both ways: whole scripts in the heap, and data blocks only. Everything the
  // player sees must be the same; only the heap is much emptier.
  const play = (splitScripts) => {
    const { engine } = boot('sci0', { splitScripts });
    run(engine, 3);
    engine.input.typeText('\n');
    run(engine, 4);
    engine.input.keyDown({ key: 'ArrowRight' });
    run(engine, 2);
    engine.input.typeText('look\n');
    run(engine, 2);
    assertRunning(engine);
    return { engine, frame: frameHash(engine), free: engine.state.heap.totalFree() };
  };
  const whole = play(false);
  const split = play(true);
  assert.equal(split.frame, whole.frame);
  assert.ok(split.free > whole.free + 10000, `heap free ${split.free} against ${whole.free}`);
  const s = split.engine.state;
  const script0 = s.scripts.scripts.get(0);
  assert.notEqual(script0.code, s.heap.bytes);
  assert.ok(script0.size < script0.codeSize, 'only the data blocks are in the heap');
  // Save state and restore in this arrangement.
  const snapshot = split.engine.snapshot();
  run(split.engine, 1);
  split.engine.input.typeText('\n');
  run(split.engine, 1);
  const after = frameHash(split.engine);
  split.engine.loadSnapshot(decodeSnapshot(encodeSnapshot(snapshot)));
  run(split.engine, 1);
  split.engine.input.typeText('\n');
  run(split.engine, 1);
  assert.equal(frameHash(split.engine), after);
  // The debugger still finds its way: a breakpoint in a method.
  const dbg = new Debugger(split.engine);
  const where = dbg.findMethod('Rm', 'doit') ?? dbg.findMethod('Game', 'doit');
  split.engine.setBreakpoint(where.script, where.offset);
  run(split.engine, 2);
  assert.equal(split.engine.status, EngineStatus.Paused);
  assert.equal(dbg.stack()[0].offset, where.offset);
});

/** Runs the SCI0 template game to its first room (the title screen waits for a key). */
function sci0InRoom() {
  const booted = boot('sci0');
  run(booted.engine, 3);
  booted.engine.input.typeText('\n');
  run(booted.engine, 4);
  assertRunning(booted.engine);
  return booted;
}

test('sci0 template: keyboard walks the ego and the parser answers a typed command', () => {
  const { engine } = sci0InRoom();
  const s = engine.state;
  assert.equal(s.currentRoomNumber(), 1, 'the room number of a template game (not in global 13 there)');
  const ego = s.global(0);
  assert.ok(s.isObject(ego));
  assert.equal(s.getObjectName(ego), 'ego');
  const x = s.readSelectorSigned(ego, s.sel.x);
  engine.input.keyDown({ key: 'ArrowRight' });
  run(engine, 2);
  assert.ok(s.readSelectorSigned(ego, s.sel.x) > x, 'ego walked right');
  engine.input.keyDown({ key: 'ArrowRight' }); // the same key stops her
  run(engine, 0.5);
  const before = frameHash(engine);
  engine.input.typeText('look\n');
  run(engine, 2);
  assertRunning(engine);
  assert.notEqual(frameHash(engine), before, 'a message window opened');
  assert.ok(s.gfx.ports._windowList.length > 2, 'a window is open');
  engine.input.typeText('\n');
  run(engine, 1);
  assert.equal(s.gfx.ports._windowList.length, 2, 'Enter closed it');
});

test('save states: a snapshot continues exactly, also after going through bytes', () => {
  const { engine } = sci0InRoom();
  assert.ok(engine.canSnapshot);
  const bytes = encodeSnapshot(engine.snapshot());
  const play = () => {
    engine.input.keyDown({ key: 'ArrowLeft' });
    run(engine, 2);
    engine.input.typeText('look\n');
    run(engine, 1.5);
    return [frameHash(engine), engine.state.vm.instructions, engine.state.heap.totalFree(), engine.state.millis];
  };
  const atSnapshot = frameHash(engine);
  const first = play();
  assert.notEqual(first[0], atSnapshot);
  engine.loadSnapshot(decodeSnapshot(bytes));
  assert.equal(frameHash(engine), atSnapshot);
  assert.deepEqual(play(), first);
  assertRunning(engine);
});

test('save states: sci1.1 template, and requestSnapshot resolves', async () => {
  const { engine } = boot('sci11');
  const click = (x, y) => {
    engine.input.mouseMove(x, y);
    engine.input.mouseButton(0, true);
    engine.input.mouseButton(0, false);
  };
  run(engine, 5);
  click(160, 104); // "Play a new game" on the title menu
  run(engine, 4);
  assert.equal(engine.state.currentRoomNumber(), 110);
  const snapshot = await engine.requestSnapshot();
  const play = () => {
    click(60, 150); // walk there
    run(engine, 3);
    return [frameHash(engine), engine.state.vm.instructions];
  };
  const first = play();
  engine.loadSnapshot(snapshot);
  assert.deepEqual(play(), first);
  assertRunning(engine);
});

test("the game's own save and restore: files, catalogue, and the game redraws after restoring", () => {
  const written = new Map();
  const { engine } = sci0InRoom();
  engine.files.onChange = (name, bytes) => (bytes ? written.set(name, bytes) : written.delete(name));
  const s = engine.state;
  const heap = s.heap;
  const kernel = (name, args) => s.vm.kernelTable.find((e) => e.name === name).fn(s, args);
  const text = (str) => { const p = heap.alloc(str.length + 1); heap.setString(p, str); return p; };
  const gameName = text('TEMPLATE');
  const ego = s.global(0);
  s.writeSelector(ego, s.sel.x, 77);
  assert.equal(kernel('CheckSaveGame', [gameName, 3, text('1.0')]), 0);
  assert.equal(kernel('SaveGame', [gameName, 3, text('By the door'), text('1.0')]), 1);
  assert.equal(kernel('SaveGame', [gameName, 0, text('Second'), text('1.0')]), 1);
  assert.deepEqual([...written.keys()].sort(), ['templatesg.000', 'templatesg.003']);
  assert.equal(kernel('CheckSaveGame', [gameName, 3, text('1.0')]), 1);
  assert.deepEqual(listSaves(s, 'TEMPLATE').map((e) => [e.slot, e.name]), [[0, 'Second'], [3, 'By the door']]);
  const names = heap.alloc(36 * 21);
  const slots = heap.alloc(2 * 21);
  assert.equal(kernel('GetSaveFiles', [gameName, names, slots]), 2);
  assert.equal(heap.getString(names), 'Second');
  assert.equal(heap.getString(names + 36), 'By the door');
  assert.equal(heap.r16(slots + 2), 3);
  // Change the world, then restore slot 3.
  s.writeSelector(ego, s.sel.x, 200);
  run(engine, 1);
  assert.equal(kernel('RestoreGame', [gameName, 3, text('1.0')]), undefined);
  run(engine, 2);
  assertRunning(engine);
  assert.equal(engine.state.readSelectorSigned(engine.state.global(0), engine.state.sel.x), 77);
  assert.equal(engine.state.gameIsRestarting, 0, 'the game saw the restore flag and cleared it');
  assert.ok(new Set(engine.frame().pixels).size > 2);
  // A new engine given the stored files sees the saved games.
  const later = new Engine(loadTemplateGame('sci0'), { audio: { driver: 'none' }, savedFiles: written });
  assert.deepEqual(listSaves(later.state, 'TEMPLATE').map((e) => e.slot), [0, 3]);
});

test('written files: names are DOS names, reads fall back to the game folder', () => {
  const game = loadTemplateGame('sci0');
  const files = new GameFiles(game);
  const changes = [];
  files.onChange = (name, bytes) => changes.push([name, bytes?.length ?? null]);
  assert.ok(files.exists('RESOURCE.MAP'));
  assert.ok(files.read('C:\\GAMES\\resource.map').length > 0);
  files.write('C:\\SAVES\\Hero.SAV', Uint8Array.of(1, 2, 3));
  assert.deepEqual(files.read('hero.sav'), Uint8Array.of(1, 2, 3));
  assert.deepEqual(files.list('*.sav'), ['hero.sav']);
  assert.deepEqual(files.list('h?ro.*'), ['hero.sav']);
  assert.equal(files.rename('HERO.SAV', 'old.sav'), true);
  assert.equal(files.remove('old.sav'), true);
  assert.equal(files.remove('old.sav'), false);
  assert.deepEqual(changes, [['hero.sav', 3], ['hero.sav', null], ['old.sav', 3], ['old.sav', null]]);
  assert.equal(game.hasPendingChanges, false, 'the game folder is not written to');
});

test('restart: the game starts over in a fresh state and keeps its files', () => {
  const { engine } = sci0InRoom();
  const old = engine.state;
  let restarts = 0;
  engine.on('restart', () => restarts++);
  old.vm.kernelTable.find((e) => e.name === 'RestartGame').fn(old, []);
  run(engine, 3);
  assert.equal(restarts, 1);
  assert.notEqual(engine.state, old);
  assertRunning(engine);
  assert.equal(engine.state.resMan, old.resMan);
});

test('quit event ends the game', () => {
  const { engine } = sci0InRoom();
  engine.input.quit();
  run(engine, 1);
  assert.equal(engine.status, EngineStatus.Ended);
});

// ---- debugger ---------------------------------------------------------------------------------------

test('debugger: breakpoint on a method, stack, listing, variables, objects, stepping', () => {
  const { engine } = boot('sci0');
  const dbg = new Debugger(engine);
  const where = dbg.findMethod('Rm', 'init');
  assert.ok(where, 'Rm::init exists');
  engine.setBreakpoint(where.script, where.offset);
  const breaks = [];
  engine.on('break', (b) => breaks.push(b.reason));
  run(engine, 3);
  engine.input.typeText('\n');
  run(engine, 6);
  assert.equal(engine.status, EngineStatus.Paused);
  assert.deepEqual(breaks, ['breakpoint']);

  const stack = dbg.stack();
  assert.match(stack[0].title, /::init \(Rm\)$/);
  assert.equal(stack[0].script, where.script);
  assert.equal(stack[0].offset, where.offset);
  assert.match(stack[stack.length - 1].title, /::play/, 'the game loop is at the bottom');

  const listing = dbg.listing(stack[0].script, stack[0].offset);
  assert.equal(listing.function.name, 'Rm::init');
  assert.equal(listing.lines[0].offset, where.offset);
  assert.ok(listing.lines.length > 5);

  const variables = dbg.variables(stack[0]);
  assert.ok(variables.globals.length > 20);
  const ego = variables.globals.find((g) => g.object === 'ego');
  assert.ok(ego, 'a global holds ego');
  assert.match(ego.name, /ego/i, 'globals are named from Main.sc');

  const room = dbg.object(stack[0].object);
  assert.equal(room.isClass, false);
  assert.deepEqual(room.superChain.map((c) => c.name).slice(0, 2), ['Rm', 'Rgn']);
  assert.ok(room.properties.some((p) => p.name === 'picture'));
  assert.ok(room.methods.includes('init'));
  assert.equal(dbg.object(12), null);
  assert.ok(dbg.findObjects('ego').length >= 1);
  assert.ok(dbg.memory().scripts.some((sc) => sc.number === 0));

  // Stepping: one instruction at a time, over a call, and out of the method.
  const pcs = [];
  for (let i = 0; i < 3; i++) {
    engine.step('into');
    assert.equal(engine.status, EngineStatus.Paused);
    pcs.push(dbg.stack()[0].offset);
  }
  assert.equal(new Set(pcs).size, 3);
  const depth = dbg.stack().length;
  for (let i = 0; i < 12; i++) {
    engine.step('over');
    assert.ok(dbg.stack().length <= depth, 'step over does not stop inside calls');
  }
  engine.step('out');
  assert.equal(engine.status, EngineStatus.Paused);
  assert.ok(dbg.stack().length < depth);

  // A poke changes the game.
  const picture = room.properties.find((p) => p.name === 'picture');
  dbg.poke(picture.address, 123);
  assert.equal(engine.state.readSelector(room.address, engine.state.sel.picture), 123);
  dbg.poke(picture.address, picture.value);

  engine.setBreakpoint(where.script, where.offset, false);
  engine.resume();
  run(engine, 2);
  assertRunning(engine);
  dbg.dispose();
});

test('debugger: pause and resume, kernel and selector breaks', () => {
  const { engine } = sci0InRoom();
  const dbg = new Debugger(engine);
  engine.pause();
  run(engine, 0.2);
  assert.equal(engine.status, EngineStatus.Paused);
  const millis = engine.state.millis;
  engine.advance(500);
  assert.equal(engine.state.millis, millis, 'game time stands still while paused');
  engine.resume();
  run(engine, 0.5);
  assertRunning(engine);

  engine.setKernelBreak('Animate');
  run(engine, 1);
  assert.equal(engine.status, EngineStatus.Paused);
  assert.equal(engine.state.vm.breakReason, 'kernel');
  engine.setKernelBreak('Animate', false);
  engine.resume();
  run(engine, 0.5);
  assertRunning(engine);

  engine.setSelectorBreak('doit');
  run(engine, 1);
  assert.equal(engine.status, EngineStatus.Paused);
  assert.equal(engine.state.vm.breakReason, 'selector');
  assert.match(dbg.stack()[0].title, /::doit/);
  engine.setSelectorBreak('doit', false);
  assert.throws(() => engine.setSelectorBreak('noSuchSelectorName'), /no selector/);
  engine.resume();
  run(engine, 0.5);
  assertRunning(engine);
});

// ---- live editing -----------------------------------------------------------------------------------

test('live editing: an edited picture or view shows in the running game, before and after saving', () => {
  const { engine, game } = sci0InRoom();
  const s = engine.state;
  run(engine, 1);
  const original = frameHash(engine);
  assert.equal(s.live.ops[0].op, 'pic');
  const picture = s.live.ops[0].args[0];
  // An editor's unsaved state: a different picture under the same number.
  const other = game.list(ResourceType.Pic).find((p) => p.number !== picture);
  s.resMan.setOverride(ResourceType.Pic, picture, other.data);
  run(engine, 1);
  const edited = frameHash(engine);
  assert.notEqual(edited, original);
  assertRunning(engine);
  s.resMan.setOverride(ResourceType.Pic, picture, null);
  run(engine, 1);
  assert.equal(frameHash(engine), original, 'dropping the edit brings the picture back');
  // Saving a resource into the game is followed too.
  const saved = game.get(ResourceType.Pic, picture).data;
  game.put(ResourceType.Pic, picture, other.data);
  run(engine, 1);
  assert.equal(frameHash(engine), edited);
  game.put(ResourceType.Pic, picture, saved);
  run(engine, 1);
  assert.equal(frameHash(engine), original);
  // A view: ego's view replaced by another one changes what is drawn.
  const ego = s.global(0);
  const view = s.readSelector(ego, s.sel.view);
  const otherView = game.list(ResourceType.View).find((v) => v.number !== view && v.data.length !== game.get(ResourceType.View, view).data.length);
  s.resMan.setOverride(ResourceType.View, view, otherView.data);
  run(engine, 1);
  const otherEgo = frameHash(engine);
  assert.notEqual(otherEgo, original);
  s.resMan.clearOverrides();
  run(engine, 1);
  // (Not necessarily the original frame: a view with fewer cels makes the game reset ego's cel.)
  assert.notEqual(frameHash(engine), otherEgo);
  assertRunning(engine);
});

// ---- real games (opt-in) ----------------------------------------------------------------------------

for (const dir of listExtraGameFolders()) {
  const name = dir.split('/').pop();
  test(`real game ${name}: boots and runs a minute of game time`, () => {
    const game = new Game(readFolder(dir));
    const { engine } = boot(game, { audio: { driver: 'adlib' } });
    for (let t = 0; t < 60 && engine.status === EngineStatus.Running; t += 5) {
      run(engine, 5);
      engine.input.typeText('\n');
    }
    assert.notEqual(engine.status, EngineStatus.Error, engine.error ? `${engine.error.message}\n${new Debugger(engine).where()}` : undefined);
    assert.ok(new Set(engine.frame().pixels).size > 1 || engine.status === EngineStatus.Ended);
    const missing = engine.state.vm.kernelTable.filter((e) => !e.fn).map((e) => e.name);
    assert.deepEqual(missing, []);
  });
}

assert.equal(SciEventType.KeyDown, 4);

// The SCI virtual machine ("PMachine"): executes script bytecode.
//
// Registers and stack layout follow Sierra's interpreter: an accumulator, a data stack that lives in the heap
// and grows upward (`sp` is the address of the top word), and four variable frames (globals, the current
// script's locals, temporaries and parameters), each a heap address.
//
// Calls never recurse in JavaScript: every send, call and kernel call that runs script code pushes a frame on
// `frames`, and `run()` can return to its caller between any two instructions. That is what lets a browser
// drive the game from animation frames, the debugger stop and single-step it, and a save state capture it.
//
// A kernel function is either a plain function, or a generator when it has to call back into script code
// (`yield s.invoke(obj, selector, args)`) or let time pass (`yield s.delay(ms)`). A plain function may
// return `vm.retry(wake)` to say "call me again when ...": the call instruction is rewound and run() returns.

import { SelectorType, OBJECT_MAGIC } from './scripts.js';
import { SciVersion } from './sci-version.js';

export const RunResult = Object.freeze({
  /** The script stack is empty: the game's play method returned. */
  Done: 'done',
  /** A kernel call is waiting: see `vm.wake`. */
  Yield: 'yield',
  /** The instruction budget ran out. */
  Budget: 'budget',
  /** A breakpoint or step ended. */
  Break: 'break',
  /** The kernel asked for the whole machine to be replaced (restart or restore): see `vm.abort`. */
  Abort: 'abort',
});

/** Kinds of request a generator kernel function yields. */
export const Request = Object.freeze({ Invoke: 1, Delay: 2 });

export const StepMode = Object.freeze({ None: 0, Into: 1, Over: 2, Out: 3 });

/** How a `lofsa` operand is turned into an address. */
export const LofsType = Object.freeze({ Relative: 0, ScriptAbsolute: 1, HeapAbsolute: 2 });

const K_CALL = 0;
const K_SEND = 1;
const K_KERNEL = 2;

const RETRY = Object.freeze({ retry: true });

// Size of the script stack in bytes. SCI1.1's is known (PSTACKSIZE in Sierra's source) and is used from SCI1 on.
// The SCI0 and SCI01 interpreters' is not known: their games get as deep as 3.7K (a Print with its text buffers
// on top of a few calls) and, with whole scripts in the heap, leave little of it free (KQ1 runs within a few K
// of the limit), so the stack is taken to be 4K there.
export const STACK_SIZE = 0x1400;
export const STACK_SIZE_OLD = 0x1000;

/** An error raised by script code (Sierra's "Oops!" errors). */
export class VmError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VmError';
  }
}

export class VM {
  /** @param {object} s the engine state */
  constructor(s) {
    this.s = s;
    this.heap = s.heap;
    this.scripts = s.scripts;
    this.early = s.sciVersion === SciVersion.V0_EARLY;
    this.lofsType = LofsType.Relative;
    /** @type {{name: string, fn: Function|null, generator: boolean}[]} indexed by kernel number */
    this.kernelTable = [];

    this.stackSize = s.sciVersion >= SciVersion.V1_EGA_ONLY ? STACK_SIZE : STACK_SIZE_OLD;
    this.stackBase = this.heap.alloc(this.stackSize);
    this.stackEnd = this.stackBase + this.stackSize - 2;

    // Registers.
    this.acc = 0;
    this.prev = 0;
    this.sp = this.stackBase - 2;
    this.code = this.heap.bytes;
    this.pc = 0;
    this.object = 0;
    this.globalVar = 0;
    this.localVar = 0;
    this.tempVar = 0;
    this.parmVar = 0;
    this.restArgs = 0;

    /** @type {object[]} */
    this.frames = [];
    /** Why run() returned RunResult.Yield: {ticks} | {ms} | {idle: true}. */
    this.wake = null;
    /** Set by kernel functions that replace the machine: 'restart' | 'restore' | 'quit'. */
    this.abort = null;
    /** Instructions executed since the machine was created. */
    this.instructions = 0;

    // Debugging.
    this.debugging = false;
    this.stepMode = StepMode.None;
    this.stepDepth = 0;
    this._skipBreak = false;
    /** One flag per heap byte (old layout); 1.1 scripts carry their own map in `script.breakpoints`. */
    this.heapBreakpoints = null;
    this._bp = null;
    /** Kernel function names to stop at; selector numbers to stop at. */
    this.kernelBreaks = null;
    this.selectorBreaks = null;
    /** Why the last Break happened: 'breakpoint' | 'step' | 'kernel' | 'selector' | 'pause'. */
    this.breakReason = null;
    this.pauseRequested = false;
    this._pendingBreak = null;
    this._kernelBreakPassed = false;
    this._lofsScript = null;
    this._budget = 0;
    /** Non-Sierra compilers emit pushSelf with the low bit set; Sierra's debug builds use that byte as a marker. */
    this.oddPushSelf = false;
  }

  /** For plain kernel functions: "not done, call me again"; `wake` says when ({ticks}, {ms} or {idle: true}). */
  retry(wake) {
    this.wake = wake;
    return RETRY;
  }

  // ---- starting things --------------------------------------------------------------------------

  /**
   * Sends one message to an object from outside script code, the way the interpreter starts the game
   * (`theGame play:`) and the way kernel functions call methods. The frame is run by run().
   */
  startSend(obj, selector, args = []) {
    const heap = this.heap;
    let sp = this.sp;
    const top = sp;
    sp += 2; heap.w16(sp, selector);
    sp += 2; heap.w16(sp, args.length);
    for (const a of args) { sp += 2; heap.w16(sp, a); }
    if (sp >= this.stackEnd) throw new VmError('Script stack overflow');
    this.sp = sp;
    this.frames.push({
      kind: K_SEND, code: this.code, pc: this.pc, object: this.object, parmVar: this.parmVar, tempVar: this.tempVar,
      localVar: this.localVar, sendObj: obj, msg: top + 2, left: (args.length + 2) * 2, stackTop: top,
      restoreObject: true, external: true, selector: -1,
    });
    this.object = obj;
    this._nextMessage();
  }

  /** True while script code or a kernel call is in progress. */
  get active() { return this.frames.length > 0; }

  // ---- the message loop of a send ---------------------------------------------------------------

  /**
   * Runs the messages of the send frame on top of `frames` until one is a method (then the registers point
   * at its code and this returns true) or none are left (the frame is popped, registers restored: false).
   */
  _nextMessage() {
    const f = this.frames[this.frames.length - 1];
    const heap = this.heap;
    const scripts = this.scripts;
    while (f.left > 0) {
      const selector = heap.r16(f.msg);
      const argcAddr = f.msg + 2;
      const bytes = heap.r16(argcAddr) * 2 + this.restArgs;
      const argc = (bytes >> 1) & 0xffff;
      heap.w16(argcAddr, argc);
      f.left -= bytes + 4;
      f.msg = argcAddr + bytes + 2;
      this.restArgs = 0;
      if (!scripts.isObject(f.sendObj)) {
        throw new VmError(`Message "${this.s.selectorName(selector)}" sent to ${hex(f.sendObj)}, which is not an object`);
      }
      const type = scripts.lookupSelector(f.sendObj, selector);
      if (type === SelectorType.Variable) {
        if (argc === 0) this.acc = heap.r16(scripts.lkAddr);
        else heap.w16(scripts.lkAddr, heap.r16(argcAddr + 2));
        continue;
      }
      if (type === SelectorType.None) {
        throw new VmError(`${this.s.describeObject(f.sendObj)} does not respond to "${this.s.selectorName(selector)}"`);
      }
      f.tempVar = this.tempVar;
      f.selector = selector;
      this.parmVar = argcAddr;
      this.localVar = scripts.lkLocals;
      this.code = scripts.lkCode;
      this.pc = scripts.lkPc;
      this._bp = this.debugging ? this._breakpointsFor(this.code) : null;
      if (this.selectorBreaks !== null && this.selectorBreaks.has(selector)) this._pendingBreak = 'selector';
      return true;
    }
    // All messages done.
    this.frames.length--;
    this.sp = f.stackTop;
    this.parmVar = f.parmVar;
    this.localVar = f.localVar;
    this.code = f.code;
    this.pc = f.pc;
    if (f.restoreObject) this.object = f.object;
    this._bp = this.debugging ? this._breakpointsFor(this.code) : null;
    return false;
  }

  // ---- debugging --------------------------------------------------------------------------------

  _breakpointsFor(code) {
    if (code === this.heap.bytes) return this.heapBreakpoints;
    const script = this.scripts.scriptOfCode(code, 0);
    return script ? script.breakpoints : null;
  }

  /** Recomputes whether the slow, checking path is needed. Call after changing breakpoints or step mode. */
  updateDebugging() {
    this.debugging = this.stepMode !== StepMode.None || this.pauseRequested || this.heapBreakpoints !== null
      || this.kernelBreaks !== null || this.selectorBreaks !== null || this._anyScriptBreakpoints();
    this._bp = this.debugging ? this._breakpointsFor(this.code) : null;
  }

  _anyScriptBreakpoints() {
    for (const script of this.scripts.scripts.values()) if (script.breakpoints) return true;
    return false;
  }

  /** Whether any frame (or the current position) is executing inside a script's memory. */
  isRunning(script) {
    const inside = (code, pc) => (code === script.code
      && (code !== this.heap.bytes || (pc >= script.base && pc < script.base + script.size)));
    if (inside(this.code, this.pc)) return true;
    for (const f of this.frames) if (f.kind !== K_KERNEL && inside(f.code, f.pc)) return true;
    return false;
  }

  // ---- running ----------------------------------------------------------------------------------

  /**
   * Executes until something needs the host.
   * @param {number} budget maximum number of instructions
   * @returns {string} a RunResult
   */
  run(budget = 1e6) {
    this.wake = null;
    for (;;) {
      if (this.abort) return RunResult.Abort;
      const top = this.frames[this.frames.length - 1];
      if (top === undefined) return RunResult.Done;
      if (top.kind === K_KERNEL) {
        // A generator kernel function is on top: give it the result of what it asked for.
        let value;
        if (top.invoking) {
          top.invoking = false;
          value = this.acc;
        }
        const r = top.gen.next(value);
        if (this.abort) return RunResult.Abort;
        if (r.done) {
          if (r.value !== undefined) this.acc = r.value & 0xffff;
          this.sp = top.argp - 2;
          this.frames.length--;
          continue;
        }
        const request = r.value;
        if (request.op === Request.Invoke) {
          top.invoking = true;
          this.startSend(request.obj, request.selector, request.args);
          continue;
        }
        if (request.op === Request.Delay) {
          this.wake = { ms: request.ms };
          return RunResult.Yield;
        }
        throw new VmError(`Kernel function ${top.name} yielded something that is not a request`);
      }
      const result = this._exec(budget);
      budget = this._budget;
      if (result !== null) return result;
      // _exec stopped because a kernel frame is on top (or the stack emptied): loop.
    }
  }

  /**
   * The interpreter loop. Returns a RunResult, or null when control must go back to run() (a kernel frame
   * is on top of the stack, or the stack is empty).
   */
  _exec(budget) {
    const s = this.s;
    const heap = this.heap;
    const h = heap.bytes;
    const scripts = this.scripts;
    const frames = this.frames;
    const kernelTable = this.kernelTable;
    const early = this.early;
    const lofsType = this.lofsType;
    const stackEnd = this.stackEnd;
    let code = this.code;
    let pc = this.pc;
    let sp = this.sp;
    let acc = this.acc;
    let debugging = this.debugging;
    let bp = this._bp;
    const start = budget;

    try {
      for (;;) {
        if (budget-- <= 0) {
          this.code = code; this.pc = pc; this.sp = sp; this.acc = acc;
          return RunResult.Budget;
        }
        if (debugging) {
          if (this._skipBreak) {
            this._skipBreak = false;
          } else {
            let reason = null;
            if (this._pendingBreak) { reason = this._pendingBreak; this._pendingBreak = null; }
            else if (bp !== null && bp[pc]) reason = 'breakpoint';
            else if (this.pauseRequested) reason = 'pause';
            else if (this.stepMode === StepMode.Into) reason = 'step';
            else if (this.stepMode === StepMode.Over && frames.length <= this.stepDepth) reason = 'step';
            else if (this.stepMode === StepMode.Out && frames.length < this.stepDepth) reason = 'step';
            if (reason !== null) {
              this.code = code; this.pc = pc; this.sp = sp; this.acc = acc;
              this.breakReason = reason;
              this.pauseRequested = false;
              this.stepMode = StepMode.None;
              return RunResult.Break;
            }
          }
        }

        const opStart = pc;
        const op = code[pc++];
        switch (op >> 1) {
          case 0x00: acc ^= 0xffff; break; // bnot
          case 0x01: acc = ((h[sp] | (h[sp + 1] << 8)) + acc) & 0xffff; sp -= 2; break; // add
          case 0x02: acc = ((h[sp] | (h[sp + 1] << 8)) - acc) & 0xffff; sp -= 2; break; // sub
          case 0x03: acc = Math.imul(h[sp] | (h[sp + 1] << 8), acc) & 0xffff; sp -= 2; break; // mul
          case 0x04: { // div
            if (acc === 0) throw new VmError('Division by zero');
            const a = ((h[sp] | (h[sp + 1] << 8)) << 16) >> 16;
            sp -= 2;
            acc = Math.trunc(a / ((acc << 16) >> 16)) & 0xffff;
            break;
          }
          case 0x05: { // mod: the result is never negative
            if (acc === 0) throw new VmError('Modulo by zero');
            const a = ((h[sp] | (h[sp + 1] << 8)) << 16) >> 16;
            sp -= 2;
            const m = Math.abs((acc << 16) >> 16);
            let r = a % m;
            if (r < 0) r += m;
            acc = r & 0xffff;
            break;
          }
          case 0x06: { // shr (logical)
            const n = acc & 0x1f;
            acc = n >= 16 ? 0 : (h[sp] | (h[sp + 1] << 8)) >>> n;
            sp -= 2;
            break;
          }
          case 0x07: { // shl
            const n = acc & 0x1f;
            acc = n >= 16 ? 0 : ((h[sp] | (h[sp + 1] << 8)) << n) & 0xffff;
            sp -= 2;
            break;
          }
          case 0x08: acc ^= h[sp] | (h[sp + 1] << 8); sp -= 2; break; // xor
          case 0x09: acc &= h[sp] | (h[sp + 1] << 8); sp -= 2; break; // and
          case 0x0a: acc |= h[sp] | (h[sp + 1] << 8); sp -= 2; break; // or
          case 0x0b: acc = (-acc) & 0xffff; break; // neg
          case 0x0c: acc = acc ? 0 : 1; break; // not
          case 0x0d: this.prev = acc; acc = (h[sp] | (h[sp + 1] << 8)) === acc ? 1 : 0; sp -= 2; break; // eq?
          case 0x0e: this.prev = acc; acc = (h[sp] | (h[sp + 1] << 8)) !== acc ? 1 : 0; sp -= 2; break; // ne?
          case 0x0f: this.prev = acc; acc = (((h[sp] | (h[sp + 1] << 8)) << 16) >> 16) > ((acc << 16) >> 16) ? 1 : 0; sp -= 2; break; // gt?
          case 0x10: this.prev = acc; acc = (((h[sp] | (h[sp + 1] << 8)) << 16) >> 16) >= ((acc << 16) >> 16) ? 1 : 0; sp -= 2; break; // ge?
          case 0x11: this.prev = acc; acc = (((h[sp] | (h[sp + 1] << 8)) << 16) >> 16) < ((acc << 16) >> 16) ? 1 : 0; sp -= 2; break; // lt?
          case 0x12: this.prev = acc; acc = (((h[sp] | (h[sp + 1] << 8)) << 16) >> 16) <= ((acc << 16) >> 16) ? 1 : 0; sp -= 2; break; // le?
          case 0x13: this.prev = acc; acc = (h[sp] | (h[sp + 1] << 8)) > acc ? 1 : 0; sp -= 2; break; // ugt?
          case 0x14: this.prev = acc; acc = (h[sp] | (h[sp + 1] << 8)) >= acc ? 1 : 0; sp -= 2; break; // uge?
          case 0x15: this.prev = acc; acc = (h[sp] | (h[sp + 1] << 8)) < acc ? 1 : 0; sp -= 2; break; // ult?
          case 0x16: this.prev = acc; acc = (h[sp] | (h[sp + 1] << 8)) <= acc ? 1 : 0; sp -= 2; break; // ule?
          case 0x17: // bt
            if (op & 1) { const rel = (code[pc++] << 24) >> 24; if (acc) pc = (pc + rel) & 0xffff; }
            else { const rel = code[pc] | (code[pc + 1] << 8); pc += 2; if (acc) pc = (pc + rel) & 0xffff; }
            break;
          case 0x18: // bnt
            if (op & 1) { const rel = (code[pc++] << 24) >> 24; if (!acc) pc = (pc + rel) & 0xffff; }
            else { const rel = code[pc] | (code[pc + 1] << 8); pc += 2; if (!acc) pc = (pc + rel) & 0xffff; }
            break;
          case 0x19: // jmp
            if (op & 1) { const rel = (code[pc++] << 24) >> 24; pc = (pc + rel) & 0xffff; }
            else { const rel = code[pc] | (code[pc + 1] << 8); pc = (pc + 2 + rel) & 0xffff; }
            break;
          case 0x1a: // ldi
            if (op & 1) acc = ((code[pc++] << 24) >> 24) & 0xffff;
            else { acc = code[pc] | (code[pc + 1] << 8); pc += 2; }
            break;
          case 0x1b: sp += 2; h[sp] = acc; h[sp + 1] = acc >> 8; break; // push
          case 0x1c: { // pushi
            let v;
            if (op & 1) v = ((code[pc++] << 24) >> 24) & 0xffff;
            else { v = code[pc] | (code[pc + 1] << 8); pc += 2; }
            sp += 2; h[sp] = v; h[sp + 1] = v >> 8;
            break;
          }
          case 0x1d: sp -= 2; break; // toss
          case 0x1e: h[sp + 2] = h[sp]; h[sp + 3] = h[sp + 1]; sp += 2; break; // dup
          case 0x1f: { // link
            let n;
            if (op & 1) n = code[pc++];
            else { n = code[pc] | (code[pc + 1] << 8); pc += 2; }
            this.tempVar = sp + 2;
            sp += n * 2;
            if (sp >= stackEnd) throw new VmError('Script stack overflow');
            break;
          }
          case 0x20: { // call
            let rel;
            if (op & 1) rel = (code[pc++] << 24) >> 24;
            else { rel = code[pc] | (code[pc + 1] << 8); pc += 2; }
            const argBytes = code[pc++];
            const rest = this.restArgs;
            const parm = sp - argBytes - rest;
            if (rest) {
              const n = (h[parm] | (h[parm + 1] << 8)) + (rest >> 1);
              h[parm] = n; h[parm + 1] = n >> 8;
              this.restArgs = 0;
            }
            frames.push({ kind: K_CALL, code, pc, object: this.object, parmVar: this.parmVar, tempVar: this.tempVar, localVar: this.localVar });
            this.parmVar = parm;
            pc = (pc + rel) & 0xffff;
            break;
          }
          case 0x21: { // callk
            let index;
            if (op & 1) index = code[pc++];
            else { index = code[pc] | (code[pc + 1] << 8); pc += 2; }
            const argBytes = code[pc++];
            const rest = this.restArgs;
            let argp;
            if (early) {
              argp = sp - argBytes;
            } else {
              argp = sp - argBytes - rest;
              if (rest) {
                const n = (h[argp] | (h[argp + 1] << 8)) + (rest >> 1);
                h[argp] = n; h[argp + 1] = n >> 8;
                this.restArgs = 0;
              }
            }
            const argc = h[argp] | (h[argp + 1] << 8);
            const entry = kernelTable[index];
            if (entry === undefined || entry.fn === null) {
              throw new VmError(`The game called kernel function ${entry ? entry.name : `#${index}`}, which this interpreter does not have`);
            }
            const args = new Array(argc);
            for (let i = 0, a = argp + 2; i < argc; i++, a += 2) args[i] = h[a] | (h[a + 1] << 8);
            this.code = code; this.pc = pc; this.sp = sp; this.acc = acc;
            if (this.kernelBreaks !== null && this.kernelBreaks.has(entry.name) && !this._kernelBreakPassed) {
              // Stop before the call; resuming runs it.
              if (!early && rest) {
                const n = argc - (rest >> 1);
                h[argp] = n; h[argp + 1] = n >> 8;
                this.restArgs = rest;
              }
              this.pc = opStart;
              this._kernelBreakPassed = true;
              this.breakReason = 'kernel';
              return RunResult.Break;
            }
            this._kernelBreakPassed = false;
            if (entry.generator) {
              frames.push({ kind: K_KERNEL, gen: entry.fn(s, args), argp, name: entry.name, invoking: false, code, pc, object: this.object, parmVar: this.parmVar, tempVar: this.tempVar, localVar: this.localVar });
              return null;
            }
            const r = entry.fn(s, args);
            if (r === RETRY) {
              if (!early && rest) {
                const n = argc - (rest >> 1);
                h[argp] = n; h[argp + 1] = n >> 8;
                this.restArgs = rest;
              }
              this.pc = opStart;
              return RunResult.Yield;
            }
            if (this.abort) {
              return RunResult.Abort;
            }
            acc = r !== undefined ? r & 0xffff : this.acc;
            sp = argp - 2;
            debugging = this.debugging;
            bp = this._bp;
            break;
          }
          case 0x22: // callb
          case 0x23: { // calle
            let number = 0;
            let index;
            if ((op >> 1) === 0x23) {
              if (op & 1) number = code[pc++];
              else { number = code[pc] | (code[pc + 1] << 8); pc += 2; }
            }
            if (op & 1) index = code[pc++];
            else { index = code[pc] | (code[pc + 1] << 8); pc += 2; }
            const argBytes = code[pc++];
            const rest = this.restArgs;
            const parm = sp - argBytes - rest;
            if (rest) {
              const n = (h[parm] | (h[parm + 1] << 8)) + (rest >> 1);
              h[parm] = n; h[parm + 1] = n >> 8;
              this.restArgs = 0;
            }
            const script = scripts.load(number);
            const target = scripts.exportCode(script, index);
            if (target < 0) throw new VmError(`Script ${number} has no public procedure ${index}`);
            frames.push({ kind: K_CALL, code, pc, object: this.object, parmVar: this.parmVar, tempVar: this.tempVar, localVar: this.localVar, calle: number, index });
            this.parmVar = parm;
            this.localVar = script.locals;
            code = script.code;
            pc = target;
            if (debugging) { this._bp = bp = this._breakpointsFor(code); }
            break;
          }
          case 0x24: { // ret
            const f = frames[frames.length - 1];
            if (f.kind === K_CALL) {
              frames.length--;
              sp = this.parmVar - 2;
              code = f.code;
              pc = f.pc;
              this.parmVar = f.parmVar;
              this.tempVar = f.tempVar;
              this.localVar = f.localVar;
              if (debugging) { this._bp = bp = this._breakpointsFor(code); }
            } else {
              // The method of a send returned: carry on with the send's next message.
              this.tempVar = f.tempVar;
              this.acc = acc; this.sp = sp;
              const more = this._nextMessage();
              code = this.code; pc = this.pc; sp = this.sp; acc = this.acc;
              bp = this._bp;
              if (!more && f.external) {
                return null;
              }
            }
            if (scripts.zombies.length) {
              this.code = code; this.pc = pc;
              scripts.collectZombies((script) => this.isRunning(script));
            }
            break;
          }
          case 0x25: // send
          case 0x2a: // self
          case 0x2b: { // super
            const kind = op >> 1;
            let target;
            if (kind === 0x25) target = acc;
            else if (kind === 0x2a) target = this.object;
            else {
              let species;
              if (op & 1) species = code[pc++];
              else { species = code[pc] | (code[pc + 1] << 8); pc += 2; }
              target = scripts.getClass(species);
            }
            const bytes = code[pc++] + this.restArgs;
            const top = sp - bytes;
            frames.push({
              kind: K_SEND, code, pc, object: this.object, parmVar: this.parmVar, tempVar: this.tempVar,
              localVar: this.localVar, sendObj: target, msg: top + 2, left: bytes, stackTop: top,
              restoreObject: kind === 0x25, external: false, selector: -1,
            });
            if (kind === 0x25) this.object = target;
            this.acc = acc; this.sp = sp;
            this._nextMessage();
            code = this.code; pc = this.pc; sp = this.sp; acc = this.acc;
            bp = this._bp;
            if (this._pendingBreak) debugging = true;
            break;
          }
          case 0x28: { // class
            let species;
            if (op & 1) species = code[pc++];
            else { species = code[pc] | (code[pc + 1] << 8); pc += 2; }
            acc = scripts.getClass(species);
            break;
          }
          case 0x2c: { // rest
            let first;
            if (op & 1) first = code[pc++];
            else { first = code[pc] | (code[pc + 1] << 8); pc += 2; }
            const parm = this.parmVar;
            let count = (h[parm] | (h[parm + 1] << 8)) - first + 1;
            if (count < 0 || count > 0x7fff) count = 0;
            this.restArgs = (this.restArgs + count * 2) & 0xffff;
            for (let a = parm + first * 2; count > 0; count--, a += 2) {
              sp += 2; h[sp] = h[a]; h[sp + 1] = h[a + 1];
            }
            if (sp >= stackEnd) throw new VmError('Script stack overflow');
            break;
          }
          case 0x2d: { // lea
            let type;
            let index;
            if (op & 1) { type = code[pc++]; index = code[pc++]; }
            else { type = code[pc] | (code[pc + 1] << 8); index = code[pc + 2] | (code[pc + 3] << 8); pc += 4; }
            if (type & 0x10) index += acc;
            let base;
            switch ((type >> 1) & 3) {
              case 0: base = this.globalVar; break;
              case 1: base = this.localVar; break;
              case 2: base = this.tempVar; break;
              default: base = this.parmVar; break;
            }
            acc = (base + index * 2) & 0xffff;
            break;
          }
          case 0x2e: acc = this.object; break; // selfID
          case 0x30: { const v = this.prev; sp += 2; h[sp] = v; h[sp + 1] = v >> 8; break; } // pprev
          case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: case 0x36: case 0x37: case 0x38: {
            let offset;
            if (op & 1) offset = code[pc++];
            else { offset = code[pc] | (code[pc + 1] << 8); pc += 2; }
            const a = (this.object + offset) & 0xffff;
            switch (op >> 1) {
              case 0x31: acc = h[a] | (h[a + 1] << 8); break; // pToa
              case 0x32: h[a] = acc; h[a + 1] = acc >> 8; break; // aTop
              case 0x33: sp += 2; h[sp] = h[a]; h[sp + 1] = h[a + 1]; break; // pTos
              case 0x34: h[a] = h[sp]; h[a + 1] = h[sp + 1]; sp -= 2; break; // sTop
              case 0x35: acc = ((h[a] | (h[a + 1] << 8)) + 1) & 0xffff; h[a] = acc; h[a + 1] = acc >> 8; break; // ipToa
              case 0x36: acc = ((h[a] | (h[a + 1] << 8)) - 1) & 0xffff; h[a] = acc; h[a + 1] = acc >> 8; break; // dpToa
              case 0x37: { const v = ((h[a] | (h[a + 1] << 8)) + 1) & 0xffff; h[a] = v; h[a + 1] = v >> 8; sp += 2; h[sp] = v; h[sp + 1] = v >> 8; break; } // ipTos
              default: { const v = ((h[a] | (h[a + 1] << 8)) - 1) & 0xffff; h[a] = v; h[a + 1] = v >> 8; sp += 2; h[sp] = v; h[sp + 1] = v >> 8; break; } // dpTos
            }
            break;
          }
          case 0x39: // lofsa
          case 0x3a: { // lofss
            const at = pc;
            let v;
            if (op & 1) v = (code[pc++] << 24) >> 24;
            else { v = code[pc] | (code[pc + 1] << 8); pc += 2; }
            if (code !== h) {
              // The code is not in the heap (SCI1): the operand refers to data of the script by its offset
              // in the script resource, relative to this instruction or absolute.
              if (lofsType !== LofsType.HeapAbsolute) {
                let script = this._lofsScript;
                if (script === null || script.code !== code) script = this._lofsScript = scripts.scriptOfCode(code, pc) ?? null;
                if (lofsType === LofsType.Relative) v = script === null ? 0 : scripts.translate(script, (pc + v) & 0xffff);
                else if (script !== null && !script.relocated.has(at)) v = scripts.translate(script, v & 0xffff);
              }
            } else if (lofsType === LofsType.Relative) v = (pc + v) & 0xffff;
            else if (lofsType === LofsType.ScriptAbsolute) {
              let script = this._lofsScript;
              if (script === null || at < script.base || at >= script.base + script.size) script = this._lofsScript = scripts.scriptAt(at) ?? null;
              if (script !== null && !script.relocated.has(at)) v = (v + script.base) & 0xffff;
            }
            v &= 0xffff;
            if ((op >> 1) === 0x39) acc = v;
            else { sp += 2; h[sp] = v; h[sp + 1] = v >> 8; }
            break;
          }
          case 0x3b: sp += 2; h[sp] = 0; h[sp + 1] = 0; break; // push0
          case 0x3c: sp += 2; h[sp] = 1; h[sp + 1] = 0; break; // push1
          case 0x3d: sp += 2; h[sp] = 2; h[sp + 1] = 0; break; // push2
          case 0x3e: // pushSelf; the odd form is the debug build's "file" marker
            if ((op & 1) && !this.oddPushSelf) { while (code[pc++] !== 0); }
            else { const v = this.object; sp += 2; h[sp] = v; h[sp + 1] = v >> 8; }
            break;
          case 0x3f: pc += 2; break; // the debug build's "line" marker
          default: {
            if (op < 0x80) throw new VmError(`Invalid opcode ${hex(op, 2)}`);
            // Variable access: 1 oo i s tt w  (operation, indexed by acc, to/from stack, variable frame, byte operand)
            let index;
            if (op & 1) index = code[pc++];
            else { index = code[pc] | (code[pc + 1] << 8); pc += 2; }
            const indexed = (op & 0x10) !== 0;
            if (indexed) index += acc;
            let base;
            switch ((op >> 1) & 3) {
              case 0: base = this.globalVar; break;
              case 1: base = this.localVar; break;
              case 2: base = this.tempVar; break;
              default: base = this.parmVar; break;
            }
            const a = (base + ((index << 1) & 0xffff)) & 0xffff;
            const toStack = (op & 0x08) !== 0;
            switch ((op >> 5) & 3) {
              case 0: // load
                if (toStack) { sp += 2; h[sp] = h[a]; h[sp + 1] = h[(a + 1) & 0xffff]; }
                else acc = h[a] | (h[(a + 1) & 0xffff] << 8);
                break;
              case 1: // store
                if (toStack || indexed) {
                  const v = h[sp] | (h[sp + 1] << 8);
                  sp -= 2;
                  h[a] = v; h[(a + 1) & 0xffff] = v >> 8;
                  // With the accumulator used as the index, the value comes from the stack and ends up in it.
                  if (!toStack) acc = v;
                } else {
                  h[a] = acc; h[(a + 1) & 0xffff] = acc >> 8;
                }
                break;
              case 2: { // increment
                const v = ((h[a] | (h[(a + 1) & 0xffff] << 8)) + 1) & 0xffff;
                h[a] = v; h[(a + 1) & 0xffff] = v >> 8;
                if (toStack) { sp += 2; h[sp] = v; h[sp + 1] = v >> 8; } else acc = v;
                break;
              }
              default: { // decrement
                const v = ((h[a] | (h[(a + 1) & 0xffff] << 8)) - 1) & 0xffff;
                h[a] = v; h[(a + 1) & 0xffff] = v >> 8;
                if (toStack) { sp += 2; h[sp] = v; h[sp + 1] = v >> 8; } else acc = v;
                break;
              }
            }
            break;
          }
        }
      }
    } catch (e) {
      // Leave the registers at the failing instruction for the debugger.
      this.code = code; this.pc = pc; this.sp = sp; this.acc = acc;
      throw e;
    } finally {
      this._budget = budget;
      this.instructions += start - budget;
    }
  }

  // ---- inspection (debugger, save states) -------------------------------------------------------

  /**
   * The call stack, outermost first. Each entry is a piece of script code in progress (a method or a
   * procedure) with the position it is at, or a kernel function that is calling back into script code.
   * @returns {object[]}
   */
  callStack() {
    const out = [];
    const n = this.frames.length;
    for (let i = 0; i < n; i++) {
      const f = this.frames[i];
      if (f.kind === K_KERNEL) {
        out.push({ kind: 'kernel', name: f.name, frame: i });
        continue;
      }
      // Where this activation is now was saved by the frame above it (or is the live position).
      const next = i + 1 < n ? this.frames[i + 1] : this;
      const script = this.scripts.scriptOfCode(next.code, next.pc);
      const isSend = f.kind === K_SEND;
      out.push({
        kind: isSend ? 'method' : 'procedure', frame: i, script, code: next.code, pc: next.pc,
        offset: script ? next.pc - script.codeBase : next.pc,
        object: i + 1 < n ? next.object : this.object,
        receiver: isSend ? f.sendObj : 0, selector: isSend ? f.selector : -1,
        calle: f.calle, index: f.index,
        parmVar: next.parmVar, tempVar: next.tempVar, localVar: next.localVar,
      });
    }
    return out;
  }

  /** True when the machine could be captured: no kernel generator is in progress. */
  get canSnapshot() {
    return !this.frames.some((f) => f.kind === K_KERNEL);
  }

  saveState() {
    if (!this.canSnapshot) throw new Error('The game is inside a kernel call and cannot be captured right now');
    const codeRef = (code) => (code === this.heap.bytes ? -1 : (this.scripts.scriptOfCode(code, 0)?.number ?? -2));
    return {
      acc: this.acc, prev: this.prev, sp: this.sp, pc: this.pc, code: codeRef(this.code), object: this.object,
      globalVar: this.globalVar, localVar: this.localVar, tempVar: this.tempVar, parmVar: this.parmVar,
      restArgs: this.restArgs, stackBase: this.stackBase, instructions: this.instructions,
      frames: this.frames.map((f) => ({ ...f, code: codeRef(f.code) })),
    };
  }

  loadState(state) {
    const codeOf = (ref) => (ref === -1 ? this.heap.bytes : (this.scripts.scripts.get(ref)?.code ?? this.heap.bytes));
    this.acc = state.acc; this.prev = state.prev; this.sp = state.sp; this.pc = state.pc;
    this.code = codeOf(state.code); this.object = state.object;
    this.globalVar = state.globalVar; this.localVar = state.localVar; this.tempVar = state.tempVar;
    this.parmVar = state.parmVar; this.restArgs = state.restArgs;
    this.stackBase = state.stackBase; this.stackEnd = this.stackBase + this.stackSize - 2;
    this.frames = state.frames.map((f) => ({ ...f, code: codeOf(f.code) }));
    this.instructions = state.instructions ?? this.instructions;
    this.wake = null; this.abort = null; this._lofsScript = null;
    this.updateDebugging();
  }
}

function hex(v, digits = 4) { return `$${v.toString(16).padStart(digits, '0')}`; }

export { RETRY, OBJECT_MAGIC };

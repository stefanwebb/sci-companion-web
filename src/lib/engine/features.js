// Behaviour variants of the interpreter that cannot be told from the resource formats: they are found by
// looking at what the game's own system scripts do (ScummVM's GameFeatures).

import { ResourceType } from '../core/resource-types.js';
import { readCompiledScript } from '../script/compiled-script.js';
import { decodeInstruction, Opcode } from '../script/opcodes.js';
import { SciVersion } from './sci-version.js';
import { LofsType } from './vm.js';

export const MoveCountType = Object.freeze({ Uninitialized: 0, Ignore: 1, Increment: 2 });

export class GameFeatures {
  /** @param {object} s engine state: resMan, version, sciVersion, sel, kernelNames, gameId */
  constructor(s) {
    this.s = s;
    this._compiled = new Map();
    this._doSoundType = SciVersion.NONE;
    this._gfxFunctionsType = SciVersion.NONE;
    this._setCursorType = SciVersion.NONE;
    this._messageFunctionType = SciVersion.NONE;
    this._moveCountType = MoveCountType.Uninitialized;
  }

  /** The parsed form of a script resource (not the loaded script), or null. */
  compiled(number) {
    if (this._compiled.has(number)) return this._compiled.get(number);
    const { resMan, version } = this.s;
    let script = null;
    const bytes = resMan.find(ResourceType.Script, number);
    if (bytes) {
      try {
        script = readCompiledScript(bytes, version.SeparateHeapResources ? resMan.find(ResourceType.Heap, number) : null, version, number);
      } catch {
        script = null;
      }
    }
    this._compiled.set(number, script);
    return script;
  }

  /** Finds a class or instance by name in the game's scripts: {script, object} or null. */
  findObject(name, { classesOnly = false } = {}) {
    const numbers = this.s.resMan.list(ResourceType.Script);
    // System classes live in the high scripts: look there first.
    numbers.sort((a, b) => (b >= 900 ? b : b - 2000) - (a >= 900 ? a : a - 2000));
    for (const n of numbers) {
      const script = this.compiled(n);
      if (!script) continue;
      for (const object of script.objects) {
        if (object.name === name && (!classesOnly || !object.isInstance)) return { script, object };
      }
    }
    return null;
  }

  /** The instructions of a method up to its first `ret`. */
  _methodInstructions(found, selector, methodIndex = -1) {
    if (!found) return null;
    const { script, object } = found;
    const index = methodIndex >= 0 ? methodIndex : object.methodSelectors.indexOf(selector);
    if (index < 0 || index >= object.methodOffsets.length) return null;
    const out = [];
    let pos = object.methodOffsets[index];
    try {
      while (pos < script.bytes.length) {
        const inst = decodeInstruction(script.bytes, pos, script.version);
        if (inst.opcode === Opcode.RET) break;
        out.push(inst);
        pos += inst.length;
      }
    } catch {
      // ran off the end of the code: use what was decoded
    }
    return out;
  }

  // ---- lofsa ----------------------------------------------------------------------------------

  /** How lofsa/lofss operands are read: a LofsType. */
  detectLofsType() {
    if (this.s.sciVersion >= SciVersion.V1_1) return LofsType.HeapAbsolute;
    if (this.s.sciVersion <= SciVersion.V01) return LofsType.Relative;
    return this.s.version.lofsaOpcodeIsAbsolute ? LofsType.ScriptAbsolute : LofsType.Relative;
  }

  // ---- DoSound --------------------------------------------------------------------------------

  /** Which generation of kDoSound the game calls: V0_EARLY, V0_LATE, V1_EARLY or V1_LATE. */
  detectDoSoundType() {
    if (this._doSoundType !== SciVersion.NONE) return this._doSoundType;
    const s = this.s;
    if (s.sciVersion === SciVersion.V0_EARLY) {
      this._doSoundType = this._detectEarlySound() ? SciVersion.V0_EARLY : SciVersion.V0_LATE;
    } else if (s.sel.nodePtr === -1) {
      this._doSoundType = SciVersion.V0_LATE;
    } else if (s.sciVersion >= SciVersion.V1_LATE) {
      this._doSoundType = SciVersion.V1_LATE;
    } else if (!this._autoDetectSoundType()) {
      s.warn('DoSound detection failed, taking an educated guess');
      if (s.sciVersion >= SciVersion.V1_MIDDLE) this._doSoundType = SciVersion.V1_LATE;
      else if (s.sciVersion > SciVersion.V01) this._doSoundType = SciVersion.V1_EARLY;
      else this._doSoundType = SciVersion.V0_LATE;
    }
    return this._doSoundType;
  }

  _detectEarlySound() {
    const res = this.s.resMan.find(ResourceType.Sound, 1);
    if (res && res.length >= 0x22 && (res[0x1f] | (res[0x20] << 8)) === 0 && res[0x21] === 0) return false;
    return true;
  }

  _autoDetectSoundType() {
    const insts = this._methodInstructions(this.findObject('Sound', { classesOnly: true }), this.s.sel.play);
    if (!insts) return false;
    let intParam = 0xffff;
    let foundTarget = false;
    for (const inst of insts) {
      if (inst.opcode === Opcode.PUSHI) {
        intParam = inst.operands[0];
      } else if (inst.opcode === Opcode.CALLK) {
        const k = inst.operands[0];
        if (k === 6) { // kIsObject
          foundTarget = true;
        } else if (k === 45) { // kDoSound
          switch (intParam) {
            case 1: this._doSoundType = SciVersion.V0_EARLY; break;
            case 7: this._doSoundType = SciVersion.V1_EARLY; break;
            case 8: this._doSoundType = SciVersion.V1_LATE; break;
            default: this._doSoundType = foundTarget ? SciVersion.V1_LATE : SciVersion.V1_EARLY; break;
          }
          return true;
        }
      }
    }
    return false;
  }

  // ---- SetCursor ------------------------------------------------------------------------------

  detectSetCursorType() {
    if (this._setCursorType !== SciVersion.NONE) return this._setCursorType;
    const s = this.s;
    if (s.sciVersion <= SciVersion.V1_MIDDLE) {
      this._setCursorType = SciVersion.V0_EARLY;
    } else if (s.sciVersion >= SciVersion.V1_1) {
      this._setCursorType = SciVersion.V1_1;
    } else if (!this.findObject('Cursor')) {
      this._setCursorType = SciVersion.V0_EARLY;
    } else {
      // An SCI1 late game: view cursors if handCursor's number is 0.
      const hand = this.findObject('handCursor');
      if (!hand) {
        this._setCursorType = SciVersion.V1_1;
      } else {
        const cls = this.findObject('Cursor', { classesOnly: true });
        const index = cls ? cls.object.propertySelectors.indexOf(s.sel.number) : -1;
        const number = index >= 0 ? (hand.object.propertyValues[index]?.value ?? 0) : 0;
        this._setCursorType = number === 0 ? SciVersion.V1_1 : SciVersion.V0_EARLY;
      }
    }
    return this._setCursorType;
  }

  // ---- graphics functions ---------------------------------------------------------------------

  /** V0_EARLY for the old drawing functions (KQ4, LSL2, early SQ3...), V0_LATE for the newer ones. */
  detectGfxFunctionsType() {
    if (this._gfxFunctionsType !== SciVersion.NONE) return this._gfxFunctionsType;
    const s = this.s;
    if (s.sciVersion === SciVersion.V0_EARLY) {
      this._gfxFunctionsType = SciVersion.V0_EARLY;
    } else if (s.sciVersion >= SciVersion.V01) {
      this._gfxFunctionsType = SciVersion.V0_LATE;
    } else {
      // SCI0 late: look at how the Rm class calls kDrawPic.
      const rm = this.findObject('Rm', { classesOnly: true });
      const scan = (insts) => {
        for (const inst of insts ?? []) {
          if (inst.opcode !== Opcode.CALLK || inst.operands[0] !== 8) continue; // kDrawPic
          const argc = inst.operands[1] >> 1;
          if (argc === 3) { this._gfxFunctionsType = SciVersion.V0_EARLY; return true; }
          if (argc === 4) { this._gfxFunctionsType = SciVersion.V0_LATE; return true; }
        }
        return false;
      };
      let searchRoom = true;
      if (rm && s.sel.overlay !== -1 && rm.object.methodSelectors.includes(s.sel.overlay)) {
        searchRoom = false;
        if (!scan(this._methodInstructions(rm, s.sel.overlay))) {
          s.warn('Graphics functions detection failed, taking an educated guess');
          this._gfxFunctionsType = s.sel.motionCue !== -1 ? SciVersion.V0_LATE : SciVersion.V0_EARLY;
        }
      }
      if (searchRoom) {
        let found = false;
        if (rm) for (let m = 0; m < rm.object.methodOffsets.length && !found; m++) found = scan(this._methodInstructions(rm, -1, m));
        if (!found) this._gfxFunctionsType = SciVersion.V0_EARLY;
      }
    }
    return this._gfxFunctionsType;
  }

  usesOldGfxFunctions() { return this.detectGfxFunctionsType() === SciVersion.V0_EARLY; }

  // ---- messages -------------------------------------------------------------------------------

  detectMessageFunctionType() {
    if (this._messageFunctionType !== SciVersion.NONE) return this._messageFunctionType;
    const s = this.s;
    if (s.sciVersion < SciVersion.V1_1) {
      this._messageFunctionType = SciVersion.V1_LATE;
    } else {
      const numbers = s.resMan.list(ResourceType.Message);
      const res = numbers.length ? s.resMan.find(ResourceType.Message, numbers[0]) : null;
      const version = res && res.length >= 4 ? (res[0] | (res[1] << 8) | (res[2] << 16) | (res[3] << 24)) >>> 0 : 0;
      this._messageFunctionType = res && Math.floor(version / 1000) === 2 ? SciVersion.V1_LATE : SciVersion.V1_1;
    }
    return this._messageFunctionType;
  }

  // ---- move count -----------------------------------------------------------------------------

  /** Whether kDoBresen counts moves itself (old games) or leaves that to the scripts. */
  detectMoveCountType() {
    if (this._moveCountType !== MoveCountType.Uninitialized) return this._moveCountType;
    const s = this.s;
    if (s.sciVersion <= SciVersion.V01) {
      this._moveCountType = MoveCountType.Increment;
    } else if (s.sciVersion >= SciVersion.V1_1) {
      this._moveCountType = MoveCountType.Ignore;
    } else {
      // Games that ignore the move count call kAbs before kDoBresen in Motion::doit.
      this._moveCountType = MoveCountType.Increment;
      let foundAbs = false;
      for (const inst of this._methodInstructions(this.findObject('Motion', { classesOnly: true }), s.sel.doit) ?? []) {
        if (inst.opcode !== Opcode.CALLK) continue;
        const name = s.kernelNames[inst.operands[0]];
        if (name === 'Abs') foundAbs = true;
        else if (name === 'DoBresen') { this._moveCountType = foundAbs ? MoveCountType.Ignore : MoveCountType.Increment; break; }
      }
    }
    return this._moveCountType;
  }

  handleMoveCount() { return this.detectMoveCountType() === MoveCountType.Increment; }

  /** PC games have no CD audio tracks here. */
  usesCdTrack() { return false; }
}

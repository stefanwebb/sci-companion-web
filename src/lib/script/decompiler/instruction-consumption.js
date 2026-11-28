// Turns the control flow tree into a tree of "consumption" nodes: every instruction that consumes
// accumulator or stack values gets the instructions (or control structures) that produce those values as
// children. Port of the first half of SCICompanion's Compile/DecompilerNew.cpp (EnumerateCodeChunks and the
// tree fix-ups run by OutputNewStructure); ast-builder.js turns the result into syntax nodes.
//
// The code is walked backwards, so children are prepended as they are found. Sierra's compiler reuses values
// left in the accumulator and on the stack across statement and branch boundaries, so after the first pass the
// tree contains "needs accumulator" / "needs stack" placeholders which the fix-ups resolve by stealing or
// cloning an earlier node.
//
// Differences from the original: places where the original asserts and then carries on with a tree that can
// only produce wrong code (a chain node with two successors, a switch value that isn't a stack value, an
// accumulator value that can't be found ...) throw a ConsumptionError here, which makes the function fall
// back to disassembly.

import { Opcode, getInstructionConsumption } from '../opcodes.js';
import {
  CFGNodeType, SemId, SemanticTags, ConditionType, getThenAndElseBranches, isThenBranch, ControlFlowNode,
} from './control-flow.js';

export const ChunkType = Object.freeze({
  None: 'None',
  If: 'If',
  Then: 'Then',
  Else: 'Else',
  Condition: 'Condition',
  Do: 'Do',
  While: 'While',
  LoopBody: 'LoopBody',
  And: 'And',
  Or: 'Or',
  First: 'First',
  FirstNegated: 'First_N',
  Second: 'Second',
  SecondNegated: 'Second_N',
  Invert: 'Invert',
  Switch: 'Switch',
  Case: 'Case',
  DefaultCase: 'DefaultCase',
  CaseCondition: 'CaseCondition',
  CaseBody: 'CaseBody',
  SwitchValue: 'SwitchValue',
  Break: 'Break',
  Continue: 'Continue',
  NeedsAccumulator: 'NeedsAccumulator',
  NeedsAccumulatorSpecial: 'NeedsAccumulatorSpecial',
  FailedToGetAccumulator: 'FailedToGetAccumulator',
  FailedToGetStack: 'FailedToGetStack',
  NeedsStack: 'NeedsStack',
  ZeroNode: 'ZeroNode',
  TrueNode: 'TrueNode',
  ShortCircuitInstruction: 'ShortCircuitInstruction',
  FunctionBody: 'FunctionBody',
  CaseDeleted: 'CaseDeleted',
  Nary: 'Nary',
});

export class ConsumptionError extends Error {
  constructor(node, message) {
    super(message);
    this.name = 'ConsumptionError';
    this.node = node;
  }
}

export class ConsumptionNode {
  constructor() {
    this.hasPos = false;
    /** index into the function's instruction array */
    this.pos = -1;
    this.chunkType = ChunkType.None;
    this.parent = null;
    /** @type {ConsumptionNode[]} */
    this.children = [];
    /** For a pprev: the index of the comparison whose accumulator operand it pushes again. */
    this.pprevSource = -1;
  }

  clone() {
    const copy = new ConsumptionNode();
    copy.hasPos = this.hasPos;
    copy.pos = this.pos;
    copy.chunkType = this.chunkType;
    copy.pprevSource = this.pprevSource;
    for (const child of this.children) {
      const c = child.clone();
      c.parent = copy;
      copy.children.push(c);
    }
    return copy;
  }

  get childCount() { return this.children.length; }
  child(i) { return this.children[i]; }

  indexOf(child) {
    const i = this.children.indexOf(child);
    if (i < 0) throw new ConsumptionError(this, 'Corrupt hierarchy');
    return i;
  }

  myIndex() { return this.parent.indexOf(this); }

  getChild(type) {
    for (const child of this.children) if (child.chunkType === type) return child;
    return null;
  }

  setPos(pos) { this.pos = pos; this.hasPos = true; }
  setType(type) { this.chunkType = type; this.hasPos = false; }
  setTypeDontClearPos(type) { this.chunkType = type; }

  prependNew() {
    const node = new ConsumptionNode();
    this.prependChild(node);
    return node;
  }

  prependChild(node) { node.parent = this; this.children.unshift(node); }
  appendChild(node) { node.parent = this; this.children.push(node); }

  replaceChild(index, replacement) {
    const old = this.children[index];
    this.children[index] = replacement;
    replacement.parent = this;
    old.parent = null;
    return old;
  }

  insertChild(index, node) {
    this.children.splice(index, 0, node);
    node.parent = this;
  }

  /**
   * Removes and returns a child. With `ctx`, a stack value this node was relying on is replaced by a
   * NeedsStack placeholder (SQ4, script 376).
   */
  stealChild(index, ctx = null) {
    const stolen = this.children[index];
    this.children.splice(index, 1);
    stolen.parent = null;
    if (ctx && ctx.consumption(stolen).stackGenerate && ctx.consumption(this).stackConsume) {
      this.prependNew().setType(ChunkType.NeedsStack);
    }
    return stolen;
  }
}

/** Shared state of one function's consumption analysis. */
export class ConsumptionContext {
  /**
   * @param {import('./instructions.js').DInstruction[]} code
   * @param {{returnsValue: boolean}} hints
   * @param {string[]} warnings
   */
  constructor(code, hints, warnings) {
    this.code = code;
    this.hints = hints;
    this.warnings = warnings;
    /** Indices of instructions that are represented by structure rather than by syntax (case branches). */
    this.accounted = new Set();
  }

  instructionConsumption(pos) { return getInstructionConsumption(this.code[pos], this.hints); }

  /** What a node consumes / generates: its instruction's, or (if, switch) one accumulator value. */
  consumption(node) {
    if (node.hasPos) return this.instructionConsumption(node.pos);
    const generates = node.chunkType === ChunkType.If || node.chunkType === ChunkType.Switch || node.chunkType === ChunkType.Nary;
    return {
      accConsume: 0, accGenerate: generates ? 1 : 0, stackConsume: 0, stackGenerate: 0, prevConsume: 0, prevGenerate: 0,
    };
  }

  opcodeOf(node) { return node.hasPos ? this.code[node.pos].opcode : -1; }
}

// ---- first pass: the control flow tree -> consumption nodes ----------------------------------------------

class CodeChunkEnumContext {
  constructor(ctx, mainChunk) {
    this.ctx = ctx;
    this.frames = [];
    this.current = mainChunk;
  }

  frame() {
    const f = this.frames[this.frames.length - 1];
    if (!f) throw new ConsumptionError(null, 'Ran out of frames');
    return f;
  }

  get levelCount() { return this.frames.length; }

  // We can pop a frame that belongs to an instruction, not one that belongs to a control structure.
  canPopBeyond() { return this.frames.length > 1 && this.frame().node === null; }

  popFrame() {
    this.frames.pop();
    this.current = this.frames.length > 1 ? this.frame().parent : null;
  }

  pushFrame(accConsume, stackConsume, node) {
    this.frames.push({ node, accConsume, stackConsume, parent: this.current });
  }

  addStructured(type) {
    this.current = this.frame().parent.prependNew();
    this.current.setType(type);
  }

  maybeAddNeedsAcc() {
    const frame = this.frame();
    if (frame.accConsume > 0) this.addStructured(ChunkType.NeedsAccumulator);
    // (SQ5, script 999, proc 999_4; script 995, InvI::showSelf: more than one may be needed.)
    while (frame.stackConsume > 0) {
      this.addStructured(ChunkType.NeedsStack);
      frame.stackConsume--;
    }
  }

  // An example is SQ5, script 32, setSize.
  notifyAnyoneAboveThatWeEncounteredAccGenerator() {
    for (let i = this.frames.length - 2; i >= 0; i--) {
      const frame = this.frames[i];
      if (frame.accConsume) {
        frame.accConsume--;
        frame.parent.prependNew().setType(ChunkType.NeedsAccumulatorSpecial);
      }
      if (frame.node) break; // reached a structure
    }
  }

  pushStructured(type, ownerNode) {
    this.current = this.frame().parent.prependNew();
    this.current.setType(type);
    this.pushFrame(0, 0, ownerNode);
  }

  startInstruction(pos) {
    this.current = this.frame().parent.prependNew();
    this.current.setPos(pos);
    const c = this.ctx.instructionConsumption(pos);
    if (c.accConsume || c.stackConsume) this.pushFrame(c.accConsume, c.stackConsume, null);
  }

  addInstructionToCurrent(pos) {
    const child = this.current.prependNew();
    child.setPos(pos);
    const c = this.ctx.instructionConsumption(pos);
    if (c.accConsume || c.stackConsume) {
      this.current = child;
      this.pushFrame(c.accConsume, c.stackConsume, null);
    }
  }

  // A structured node like an if counts as generating one accumulator value.
  consumeAccForStructuredNode() {
    const frame = this.frame();
    if (frame.accConsume) frame.accConsume--;
  }

  popBackUpMax() {
    while (this.frames.length && this.frame().accConsume === 0 && this.frame().stackConsume === 0) {
      if (this.canPopBeyond()) this.popFrame();
      else break;
    }
  }
}

function firstSuccOrNull(node) {
  if (node.successors.size > 1) throw new ConsumptionError(null, 'Unresolved branch in a statement sequence');
  return node.successors.first();
}

function firstPredOrNull(node) {
  if (node.predecessors.size > 1) throw new ConsumptionError(null, 'Unresolved join in the function body');
  return node.predecessors.first();
}

class EnumerateCodeChunks {
  constructor(context, ctx) {
    this.context = context;
    this.ctx = ctx;
    this.code = ctx.code;
  }

  accept(node) {
    switch (node.type) {
      case CFGNodeType.RawCode: this.visitRawCode(node); break;
      case CFGNodeType.Loop: this.visitLoop(node); break;
      case CFGNodeType.Switch: this.visitSwitch(node); break;
      case CFGNodeType.Case: this.visitCase(node); break;
      case CFGNodeType.CompoundCondition: this.visitCompoundCondition(node); break;
      case CFGNodeType.Invert: this.visitInvert(node); break;
      case CFGNodeType.If: this.visitIf(node); break;
      case CFGNodeType.Main: this.visitMain(node); break;
      default: break; // exits, common latches, fake breaks
    }
  }

  /** Runs fn inside a frame for a structured chunk, force-popping whatever is left open afterwards. */
  structured(type, node, fn) {
    const context = this.context;
    context.pushStructured(type, node);
    const level = context.levelCount;
    fn();
    while (context.levelCount > level) {
      context.maybeAddNeedsAcc();
      context.popFrame();
    }
    context.popFrame();
  }

  visitRawCode(node) {
    const context = this.context;
    let cur = node.end - 1;
    let start = node.start;
    if (this.code[start].opcode !== Opcode.INDETERMINATE) start--;
    while (cur !== start) {
      const frame = context.frame();
      if (frame.accConsume === 0 && frame.stackConsume === 0) {
        if (context.canPopBeyond()) {
          context.popFrame();
        } else {
          // Can't pop any further: a new instruction in the current frame.
          context.startInstruction(cur);
          cur--;
        }
      } else {
        const c = this.ctx.instructionConsumption(cur);
        if (c.accGenerate) {
          if (frame.accConsume) frame.accConsume -= c.accGenerate;
          // Someone further up may have needed an accumulator value too.
          context.notifyAnyoneAboveThatWeEncounteredAccGenerator();
        }
        if (c.stackGenerate) {
          if (frame.stackConsume) {
            frame.stackConsume -= c.stackGenerate;
          } else {
            // Something put a value on the stack that we didn't need. Don't process the instruction: back up
            // a frame, noting that we still need an accumulator value.
            context.addStructured(ChunkType.NeedsAccumulator);
            context.popFrame();
            continue;
          }
        }
        context.addInstructionToCurrent(cur);
        cur--;
      }
    }
    context.popBackUpMax();
  }

  visitLoop(loopNode) {
    const context = this.context;
    context.consumeAccForStructuredNode();
    const latch = loopNode.get(SemId.Latch);
    const head = loopNode.get(SemId.Head);
    if (latch.successors.size === 2 && head.successors.size === 1) {
      // A do loop: the condition is the latch. When it is true we go back to the header; if the "then" branch
      // of the latch isn't the header the condition is inverted.
      this.structured(ChunkType.Do, loopNode, () => {
        if (isThenBranch(latch, head)) {
          this.structured(ChunkType.Condition, loopNode, () => this.accept(latch));
        } else {
          this.structured(ChunkType.Condition, loopNode, () => {
            this.structured(ChunkType.Invert, loopNode, () => this.accept(latch));
          });
        }
        this.structured(ChunkType.LoopBody, loopNode, () => this.followForwardChain(head, latch.predecessors.first()));
      });
    } else if (latch.successors.size === 1 && head.successors.size === 2) {
      // A while loop: the condition is the head.
      this.structured(ChunkType.While, loopNode, () => {
        let { thenNode, elseNode } = getThenAndElseBranches(head);
        // Occasionally the *then* node of a compound condition is the exit (Game::checkAni in QFG3, the
        // Christmas card 1990 VGA): swap, and invert the condition.
        if (thenNode.type === CFGNodeType.Exit && elseNode.type !== CFGNodeType.Exit) {
          [thenNode, elseNode] = [elseNode, thenNode];
          this.structured(ChunkType.Condition, loopNode, () => {
            const invert = new ControlFlowNode(-1, head, CFGNodeType.Invert, [SemId.Tail]);
            this.accept(invert);
          });
        } else {
          this.structured(ChunkType.Condition, loopNode, () => this.accept(head));
        }
        this.structured(ChunkType.LoopBody, loopNode, () => this.followForwardChain(thenNode, latch));
      });
    } else {
      // An infinite loop: while (TRUE). (When the head or the latch branches after all - a loop that is a single
      // block, say - writing it as an infinite loop would lose its exit.)
      if (latch.successors.size > 1 || head.successors.size > 1) throw new ConsumptionError(null, 'Unrecognized loop shape');
      this.structured(ChunkType.While, loopNode, () => {
        this.structured(ChunkType.Condition, loopNode, () => context.addStructured(ChunkType.TrueNode));
        this.structured(ChunkType.LoopBody, loopNode, () => this.followForwardChain(head, latch));
      });
    }
    context.popBackUpMax();
  }

  visitSwitch(switchNode) {
    const context = this.context;
    this.accept(switchNode.get(SemId.Tail));
    // The tail is the toss, which we have just processed.
    if (context.frame().stackConsume) context.frame().stackConsume--;
    context.popBackUpMax();

    context.consumeAccForStructuredNode();
    context.pushStructured(ChunkType.Switch, switchNode);
    // The cases are the immediate successors of the head.
    const switchHead = switchNode.get(SemId.Head);
    const cases = switchHead.successors.toArray().reverse();
    for (const caseNode of cases) this.accept(caseNode);
    // The switch value may come with a preamble, so move out of the switch node before processing the head;
    // the value is picked up from before the switch later (fixupSwitches).
    context.popFrame();
    this.accept(switchHead);
    context.popBackUpMax();
  }

  visitCase(caseNode) {
    const context = this.context;
    context.pushStructured(ChunkType.Case, caseNode);
    const caseHead = caseNode.get(SemId.Head);
    let caseBody = caseHead;
    if (caseHead.hasTag(SemanticTags.CaseCondition)) {
      this.structured(ChunkType.CaseCondition, caseNode, () => this.accept(caseHead));
      caseBody = firstSuccOrNull(caseHead);
    }
    this.structured(ChunkType.CaseBody, caseNode, () => this.followForwardChain(caseBody));
    context.popFrame();
    context.popBackUpMax();
  }

  visitCompoundCondition(conditionNode) {
    const context = this.context;
    context.consumeAccForStructuredNode();
    context.pushStructured(conditionNode.condition === ConditionType.And ? ChunkType.And : ChunkType.Or, conditionNode);
    this.structured(conditionNode.isFirstTermNegated ? ChunkType.FirstNegated : ChunkType.First, conditionNode,
      () => this.accept(conditionNode.get(SemId.First)));
    this.structured(conditionNode.isSecondTermNegated ? ChunkType.SecondNegated : ChunkType.Second, conditionNode,
      () => this.accept(conditionNode.get(SemId.Second)));
    context.popFrame();
    context.popBackUpMax();
  }

  visitInvert(invert) {
    const context = this.context;
    context.consumeAccForStructuredNode();
    this.structured(ChunkType.Invert, invert, () => this.accept(invert.get(SemId.Head)));
    context.popBackUpMax();
  }

  followForwardChain(node, inclusiveEnd = null) {
    const nodes = [];
    while (node) {
      nodes.push(node);
      if (inclusiveEnd === node) break;
      if (nodes.length > 100000) throw new ConsumptionError(null, 'Statement sequence does not end');
      node = firstSuccOrNull(node);
    }
    // We go backwards. (Breaks and continues were identified during control flow analysis.)
    for (let i = nodes.length - 1; i >= 0; i--) {
      const current = nodes[i];
      if (current.hasTag(SemanticTags.LoopBreak)) this.context.addStructured(ChunkType.Break);
      else if (current.hasTag(SemanticTags.LoopContinue)) this.context.addStructured(ChunkType.Continue);
      this.accept(current);
    }
  }

  visitIf(ifNode) {
    const context = this.context;
    context.consumeAccForStructuredNode();
    context.pushStructured(ChunkType.If, ifNode);
    const ifCondition = ifNode.get(SemId.Head);
    const { thenNode, elseNode } = getThenAndElseBranches(ifCondition);
    this.structured(ChunkType.Then, ifNode, () => this.followForwardChain(thenNode));
    if (elseNode && elseNode.type !== CFGNodeType.Exit) {
      this.structured(ChunkType.Else, ifNode, () => this.followForwardChain(elseNode));
    }
    this.structured(ChunkType.Condition, ifNode, () => this.accept(ifCondition));
    context.popFrame();
    context.popBackUpMax();
  }

  visitMain(main) {
    this.context.pushFrame(0, 0, main);
    let node = main.get(SemId.Tail);
    let guard = 0;
    while (node) {
      this.accept(node);
      node = firstPredOrNull(node);
      if (++guard > 1000000) throw new ConsumptionError(null, 'Function body does not end');
    }
    this.context.popFrame();
  }
}

// ---- fix-ups -------------------------------------------------------------------------------------------

function isDebugOpcode(opcode) { return opcode === Opcode.LineNumber || opcode === Opcode.Filename; }

function stripOutUnneededInstructions(ctx, chunk) {
  for (let i = chunk.childCount - 1; i >= 0; i--) {
    if (chunk.child(i).hasPos && isDebugOpcode(ctx.opcodeOf(chunk.child(i)))) chunk.stealChild(i);
  }
  for (const child of chunk.children) stripOutUnneededInstructions(ctx, child);
}

function removeDoubleInverts(chunk) {
  for (let i = 0; i < chunk.childCount; i++) {
    const child = chunk.child(i);
    if (child.chunkType === ChunkType.Invert && child.childCount && child.child(0).chunkType === ChunkType.Invert
      && child.child(0).childCount) {
      chunk.replaceChild(i, child.child(0).stealChild(0));
    }
  }
  for (const child of chunk.children) removeDoubleInverts(child);
}

function removeToss(ctx, chunk) {
  for (let i = 0; i < chunk.childCount; i++) {
    if (chunk.child(i).chunkType === ChunkType.Switch && i < chunk.childCount - 1) {
      const next = chunk.child(i + 1);
      if (!next.hasPos || ctx.opcodeOf(next) !== Opcode.TOSS) throw new ConsumptionError(next, 'Expected a toss after a switch');
      chunk.stealChild(i + 1);
    }
  }
  for (const child of chunk.children) removeToss(ctx, child);
}

// The value a switch dispatches on was processed outside the switch chunk: it is the sibling before the switch
// (or before one of its ancestors).
function findAndStealSwitchValue(ctx, frames) {
  for (let frameIndex = frames.length - 1; frameIndex >= 0; frameIndex--) {
    const index = frames[frameIndex].index - 1;
    const parent = frames[frameIndex].node;
    if (index >= 0) {
      const c = ctx.consumption(parent.child(index));
      if (c.stackGenerate !== 1) throw new ConsumptionError(parent.child(index), "Couldn't find switch value");
      return parent.stealChild(index, ctx);
    }
  }
  throw new ConsumptionError(null, "Couldn't find switch value");
}

function fixupSwitches(ctx, root) {
  let changes = true;
  while (changes) {
    changes = false;
    const frames = [{ node: root, index: 0 }];
    while (frames.length) {
      const top = frames[frames.length - 1];
      const current = top.node;
      if (top.index < current.childCount) {
        const child = current.child(top.index);
        if (child.chunkType === ChunkType.Switch && !child.getChild(ChunkType.SwitchValue)) {
          const stolen = findAndStealSwitchValue(ctx, frames);
          const switchValue = child.prependNew();
          switchValue.setType(ChunkType.SwitchValue);
          switchValue.prependChild(stolen);
          changes = true;
          break;
        }
        frames.push({ node: child, index: 0 });
      } else {
        frames.pop();
        if (frames.length) frames[frames.length - 1].index++;
      }
    }
  }
}

// Does an if look like an expression: does each of its branches end in something that leaves a value?
function isValueLikeIf(ctx, ifNode) {
  const producesValue = (branch) => {
    // (The then branch ends in the jump over the else branch.)
    let last = branch.childCount - 1;
    while (last >= 0 && isNoSyntaxInstruction(ctx, branch.child(last))) last--;
    return last >= 0 && ctx.consumption(branch.child(last)).accGenerate === 1;
  };
  const thenNode = ifNode.getChild(ChunkType.Then);
  const elseNode = ifNode.getChild(ChunkType.Else);
  if (!thenNode || !producesValue(thenNode)) return false;
  return !elseNode || producesValue(elseNode);
}

// SCICompanion gives an if whose value is used an (else 0) when it has no else branch: the value is that of
// the failed condition, FALSE. That is not done here: (= x (if a 5)) compiles to exactly the code it came
// from and leaves 0 in x as well, where (= x (if a 5 else 0)) adds a jump and a load.
//
// What is done instead concerns returns. In a function that returns a value every ret takes the accumulator,
// so an if right before the final ret becomes its value: (return (if (and a b) (return 1))). When the if
// doesn't look like an expression it is put back in front of the return, as the statement it was.
function fixupIfs(ctx, chunk) {
  for (const child of chunk.children.slice()) fixupIfs(ctx, child);
  if (chunk.hasPos && ctx.opcodeOf(chunk) === Opcode.RET && chunk.childCount === 1 && chunk.child(0).chunkType === ChunkType.If
    && chunk.parent && isNodeStructureWithInstructionSequence2(chunk.parent) && !isValueLikeIf(ctx, chunk.child(0))) {
    const ifNode = chunk.stealChild(0);
    chunk.parent.insertChild(chunk.parent.indexOf(chunk), ifNode);
  }
}

function isNodeStructureWithInstructionSequence(node) {
  switch (node.chunkType) {
    case ChunkType.None: case ChunkType.Then: case ChunkType.Else: case ChunkType.LoopBody:
    case ChunkType.CaseBody: case ChunkType.FunctionBody:
      return true;
    default:
      return false;
  }
}

function isNodeStructureWithInstructionSequence2(node) {
  switch (node.chunkType) {
    case ChunkType.FunctionBody: case ChunkType.Then: case ChunkType.Else: case ChunkType.LoopBody:
    case ChunkType.CaseBody:
      return true;
    default:
      return false;
  }
}

// A [condition] node of an [if] always executes once the code before the if is reached, as does the [first]
// condition of a compound condition (but not the second). `ref` is {child, parent}.
function skipGuaranteedExecutions(ref) {
  const { parent } = ref;
  const grand = parent.parent;
  if (!grand) return false;
  if ((parent.chunkType === ChunkType.Condition && grand.chunkType === ChunkType.If)
    || (parent.chunkType === ChunkType.First && (grand.chunkType === ChunkType.And || grand.chunkType === ChunkType.Or))) {
    ref.parent = grand.parent;
    ref.child = ref.child.parent.parent;
    return true;
  }
  return false;
}

function skipStructuredLevels(ref) {
  while (ref.parent && !isNodeStructureWithInstructionSequence2(ref.parent)) {
    if (!skipGuaranteedExecutions(ref)) return false;
  }
  return true;
}

function liftOutFromConditionsWorker(chunk) {
  switch (chunk.chunkType) {
    case ChunkType.Condition: case ChunkType.First: case ChunkType.Second:
    case ChunkType.FirstNegated: case ChunkType.SecondNegated:
      if (chunk.childCount > 1) {
        const ref = { child: chunk.child(0), parent: chunk };
        if (skipStructuredLevels(ref) && ref.child && ref.parent) {
          const stolen = chunk.stealChild(0);
          ref.parent.insertChild(ref.parent.indexOf(ref.child), stolen);
          return true;
        }
      }
      break;
    default:
      break;
  }
  for (const child of chunk.children) if (liftOutFromConditionsWorker(child)) return true;
  return false;
}

// Conditions (and the First / Second nodes of an and / or) should have exactly one child. Control flow analysis
// doesn't always partition the way the consumption tree does:
//      (= temp0 5)
//      (if (== ACC 4) ...
function liftOutFromConditions(root) {
  let guard = 0;
  while (liftOutFromConditionsWorker(root)) {
    if (++guard > 100000) throw new ConsumptionError(root, 'Lifting out of conditions does not terminate');
  }
}

export function isOpcodeWeCanShortCircuit(opcode) {
  switch (opcode) {
    case Opcode.SAT: case Opcode.SAL: case Opcode.SAG: case Opcode.SAP: // store acc (acc keeps the value)
    case Opcode.pAT: case Opcode.pAL: case Opcode.pAG: case Opcode.pAP: // increment, load into acc
    case Opcode.nAT: case Opcode.nAL: case Opcode.nAG: case Opcode.nAP:
    case Opcode.pST: case Opcode.pSL: case Opcode.pSG: case Opcode.pSP: // increment, push
    case Opcode.nST: case Opcode.nSL: case Opcode.nSG: case Opcode.nSP:
      return true;
    default:
      return false;
  }
}

function noPreviousChildrenProduceAcc(ctx, parent, child) {
  for (let i = child.myIndex() - 1; i >= 0; i--) {
    if (ctx.consumption(parent.child(i)).accGenerate !== 0) return false;
  }
  return true;
}

function containsChunkType(node, type) {
  if (node.chunkType === type) return true;
  for (const child of node.children) if (containsChunkType(child, type)) return true;
  return false;
}

function noPreviousChildrenNeedAcc(parent, child) {
  for (let i = child.myIndex() - 1; i >= 0; i--) {
    if (containsChunkType(parent.child(i), ChunkType.NeedsAccumulator)
      || containsChunkType(parent.child(i), ChunkType.NeedsAccumulatorSpecial)) return false;
  }
  return true;
}

// Something can be lifted out if it is a guaranteed execution (the first term of an and / or, an if condition)
// or the first thing in an instruction node - all the way up to an ordered instruction sequence.
function canLiftOut(ctx, ref) {
  while (ref.parent) {
    if (ref.parent.chunkType === ChunkType.None) {
      // Keep going up as long as nothing before us produces (or still needs) an accumulator value.
      if (noPreviousChildrenProduceAcc(ctx, ref.parent, ref.child) && noPreviousChildrenNeedAcc(ref.parent, ref.child)) {
        ref.parent = ref.parent.parent;
        ref.child = ref.child.parent;
      } else {
        return false;
      }
    } else if (!skipGuaranteedExecutions(ref)) {
      return isNodeStructureWithInstructionSequence2(ref.parent);
    }
  }
  return false;
}

function liftOutAssignmentsWorker(ctx, chunk) {
  if (chunk.hasPos && isOpcodeWeCanShortCircuit(ctx.opcodeOf(chunk)) && chunk.parent) {
    // See if this assignment can be pulled out into an ordered instruction sequence.
    const ref = { parent: chunk.parent, child: chunk };
    if (!isNodeStructureWithInstructionSequence2(ref.parent) && canLiftOut(ctx, ref) && ref.parent && ref.child.parent === ref.parent) {
      const stub = new ConsumptionNode();
      stub.setType(ChunkType.NeedsAccumulator);
      const lifted = chunk.parent.replaceChild(chunk.myIndex(), stub);
      ref.parent.insertChild(ref.child.myIndex(), lifted);
      return true;
    }
  }
  for (const child of chunk.children) if (liftOutAssignmentsWorker(ctx, child)) return true;
  return false;
}

function indexOfAccChild(ctx, parent) {
  for (let i = 0; i < parent.childCount; i++) if (ctx.consumption(parent.child(i)).accGenerate) return i;
  return 0;
}

function lookForRestsAndMaybeLiftOutAssignmentsWorker(ctx, chunk) {
  let changes = false;
  if (chunk.hasPos && ctx.opcodeOf(chunk) === Opcode.REST && chunk.parent) {
    // The parent is a call or send; its accumulator child is the send target. If that contains a call, try to
    // lift assignments out of it in the hope that this pulls the call out (&rest can't be used when the send
    // target itself contains calls).
    const sendTarget = chunk.parent.child(indexOfAccChild(ctx, chunk.parent));
    changes = liftOutAssignmentsWorker(ctx, sendTarget);
  }
  if (!changes) {
    for (let i = 0; !changes && i < chunk.childCount; i++) {
      changes = lookForRestsAndMaybeLiftOutAssignmentsWorker(ctx, chunk.child(i));
    }
  }
  return changes;
}

function lookForRestsAndMaybeLiftOutAssignments(ctx, root) {
  let guard = 0;
  while (lookForRestsAndMaybeLiftOutAssignmentsWorker(ctx, root)) {
    if (++guard > 100000) throw new ConsumptionError(root, 'Lifting out assignments does not terminate');
  }
}

function findChunk(chunk, pos) {
  if (chunk.hasPos && chunk.pos === pos) return chunk;
  for (const child of chunk.children) {
    const found = findChunk(child, pos);
    if (found) return found;
  }
  return null;
}

// A copy of a property store / increment must not store or increment again either: it reads the property.
// (SCICompanion only does this for variables, so its copies of e.g. "aTop script" assign a second time.)
function isPropertyOpcodeWeCanShortCircuit(opcode) {
  return opcode === Opcode.ATOP || opcode === Opcode.IPTOA || opcode === Opcode.DPTOA || opcode === Opcode.IPTOS || opcode === Opcode.DPTOS;
}

function cloneNode(ctx, node) {
  const copy = node.clone();
  if (copy.hasPos && (isOpcodeWeCanShortCircuit(ctx.opcodeOf(copy)) || isPropertyOpcodeWeCanShortCircuit(ctx.opcodeOf(copy)))) {
    copy.setTypeDontClearPos(ChunkType.ShortCircuitInstruction);
  }
  return copy;
}

function stealNode(ctx, node) { return node.parent.stealChild(node.myIndex(), ctx); }

// If the node to steal is a store (the accumulator is written to a variable and keeps its value), a load of
// that variable does instead of stealing.
function stealNodeOrReuseAcc(ctx, node) {
  if (node.hasPos && isOpcodeWeCanShortCircuit(ctx.opcodeOf(node))) {
    const reuse = new ConsumptionNode();
    reuse.setType(ChunkType.ShortCircuitInstruction);
    reuse.setPos(node.pos);
    return reuse;
  }
  return node.parent.stealChild(node.myIndex(), ctx);
}

function replaceNodeWithNode(nodeToBeReplaced, replacement) {
  nodeToBeReplaced.parent.replaceChild(nodeToBeReplaced.myIndex(), replacement);
}

const generatesStack = (c) => c.stackGenerate === 1;
const generatesAcc = (c) => c.accGenerate === 1;

// Looks for an earlier node that produces what `originalChild` needs: among the previous siblings, then the
// previous siblings of the parent, and so on - but only up through nodes that are certain to have executed.
function tryToStealOrCloneSomething(ctx, originalChild, startSearchFrom, satisfiesNeeds, create, replace) {
  let child = startSearchFrom;
  let parent = child.parent;
  while (parent) {
    if (isNodeStructureWithInstructionSequence(parent)) {
      const index = parent.indexOf(child);
      for (let i = index - 1; i >= 0; i--) {
        if (satisfiesNeeds(ctx.consumption(parent.child(i)))) {
          const stolen = create(ctx, parent.child(i));
          replace(originalChild, stolen);
          return true;
        }
      }
    }
    switch (parent.chunkType) {
      case ChunkType.First: // but not Second
      case ChunkType.FirstNegated:
      case ChunkType.And:
      case ChunkType.Or:
      case ChunkType.None:
      case ChunkType.Invert:
      case ChunkType.FunctionBody:
      case ChunkType.Condition: // (we won't get past a while or the like)
      case ChunkType.If:
        child = parent;
        parent = child.parent;
        break;
      default:
        return false;
    }
  }
  return false;
}

function lookBackwardsAndFindAndCloneAccGenerator(ctx, root, inclusiveStart) {
  const code = ctx.code;
  for (let current = inclusiveStart; current >= 0 && code[current].opcode !== Opcode.INDETERMINATE; current--) {
    if (ctx.instructionConsumption(current).accGenerate) {
      const toClone = findChunk(root, current);
      return toClone && toClone.parent ? cloneNode(ctx, toClone) : null;
    }
  }
  return null;
}

function isNoSyntaxInstruction(ctx, node) {
  if (!node.hasPos) return false;
  const opcode = ctx.opcodeOf(node);
  return opcode === Opcode.JMP || opcode === Opcode.LINK || isDebugOpcode(opcode);
}

// When a function returns a value somewhere, every ret is taken to consume the accumulator. Where the value
// isn't computed right at the ret, SCICompanion goes looking for it and clones whatever produced it, which
// can duplicate calls: (if (not (Foo)) (return)) becomes (if (not (Foo)) (return (not (Foo)))).
// A bare (return) compiles to just the ret, leaving the accumulator as it is - exactly what the code does. So
// the value is only attached to the return when the statement right before it produces it.
function resolveReturnValues(ctx, chunk) {
  if (chunk.hasPos && ctx.opcodeOf(chunk) === Opcode.RET && chunk.parent) {
    for (let i = chunk.childCount - 1; i >= 0; i--) {
      const child = chunk.child(i);
      if (child.chunkType !== ChunkType.NeedsAccumulator && child.chunkType !== ChunkType.NeedsAccumulatorSpecial) continue;
      const parent = chunk.parent;
      let index = parent.indexOf(chunk) - 1;
      while (index >= 0 && isNoSyntaxInstruction(ctx, parent.child(index))) index--;
      const candidate = index >= 0 ? parent.child(index) : null;
      if (candidate && isNodeStructureWithInstructionSequence2(parent) && ctx.consumption(candidate).accGenerate === 1
        && (candidate.chunkType !== ChunkType.If || isValueLikeIf(ctx, candidate))) {
        // (Moved into the return, also when it is an assignment: (return (= temp0 5)) is the code that
        // "sat temp0; ret" comes from.)
        chunk.replaceChild(chunk.indexOf(child), stealNode(ctx, candidate));
      } else {
        chunk.stealChild(i);
      }
    }
  }
  for (const child of chunk.children.slice()) resolveReturnValues(ctx, child);
}

function resolveNeededAccWorker(ctx, root, chunk) {
  // In reverse: with several NeedsStack they must be processed backwards for the final order to be right.
  for (let i = chunk.childCount - 1; i >= 0; i--) {
    const child = chunk.child(i);
    if (child.chunkType === ChunkType.NeedsAccumulator || child.chunkType === ChunkType.NeedsAccumulatorSpecial) {
      // Steal when we are somewhere that is guaranteed to execute after the producer, otherwise clone.
      if (child.chunkType === ChunkType.NeedsAccumulator
        && tryToStealOrCloneSomething(ctx, child, child, generatesAcc, stealNodeOrReuseAcc, replaceNodeWithNode)) {
        return true;
      }
      // Go straight back through the instructions and clone the first accumulator producer. (chunk, not
      // child: the placeholder has no code, its parent is the one that needs the value.)
      if (!chunk.hasPos) throw new ConsumptionError(chunk, "Needed acc, but couldn't find it");
      const clone = lookBackwardsAndFindAndCloneAccGenerator(ctx, root, chunk.pos - 1);
      if (!clone) throw new ConsumptionError(chunk, "Needed acc, but couldn't find it");
      chunk.replaceChild(i, clone);
      // (Cloning doesn't count as changing the tree.)
    } else if (child.chunkType === ChunkType.NeedsStack) {
      // Stack values can only be stolen, never cloned.
      if (tryToStealOrCloneSomething(ctx, child, child, generatesStack, stealNode, replaceNodeWithNode)) return true;
      child.setType(ChunkType.FailedToGetStack);
      throw new ConsumptionError(chunk, "Needed stack value, but couldn't find it");
    }
  }
  for (const child of chunk.children) if (resolveNeededAccWorker(ctx, root, child)) return true;
  return false;
}

function resolveNeededAcc(ctx, root) {
  let guard = 0;
  while (resolveNeededAccWorker(ctx, root, root)) {
    if (++guard > 100000) throw new ConsumptionError(root, 'Resolving needed values does not terminate');
  }
}

// pprev pushes the "previous" value of a comparison chain, (< a b c): find the comparison before it and clone
// its accumulator operand.
function resolvePPrevs(ctx, root, chunk) {
  const code = ctx.code;
  for (let i = 0; i < chunk.childCount; i++) {
    const child = chunk.child(i);
    if (!ctx.consumption(child).prevConsume) continue;
    let lookingForPrev = true;
    let found = false;
    for (let current = child.pos - 1; current >= 0 && code[current].opcode !== Opcode.INDETERMINATE; current--) {
      if (lookingForPrev && ctx.instructionConsumption(current).prevGenerate) {
        lookingForPrev = false;
        const theNode = findChunk(root, current);
        if (!theNode) throw new ConsumptionError(chunk, 'Unable to find pprev source');
        if (theNode.childCount !== 2) throw new ConsumptionError(theNode, "prev producer doesn't have two children");
        let accGenerator = null;
        if (ctx.consumption(theNode.child(0)).accGenerate) accGenerator = theNode.child(0);
        else if (ctx.consumption(theNode.child(1)).accGenerate) accGenerator = theNode.child(1);
        if (!accGenerator) throw new ConsumptionError(theNode, "prev producer doesn't have an acc generator child");
        child.prependChild(cloneNode(ctx, accGenerator));
        child.pprevSource = theNode.pos;
        found = true;
      }
    }
    if (!lookingForPrev && !found) throw new ConsumptionError(chunk, 'Unable to find pprev source');
  }
  for (const child of chunk.children) resolvePPrevs(ctx, root, child);
}

// [CaseCondition]                      [CaseCondition]
//   bnt                                  ldi        (whatever puts the case value in the accumulator)
//     eq?                     ->
//       dup
//       ldi
function restructureCaseHeaders(ctx, chunk) {
  if (chunk.chunkType === ChunkType.CaseCondition) {
    const bnt = chunk.child(0);
    const eq = bnt?.child(0);
    if (!bnt || !eq || chunk.childCount !== 1 || ctx.opcodeOf(bnt) !== Opcode.BNT || ctx.opcodeOf(eq) !== Opcode.EQ
      || eq.childCount !== 2 || ctx.opcodeOf(eq.child(0)) !== Opcode.DUP) {
      throw new ConsumptionError(chunk, 'Unexpected structure for a case condition');
    }
    const putInAcc = eq.stealChild(1);
    ctx.accounted.add(bnt.pos);
    chunk.stealChild(0);
    chunk.prependChild(putInAcc);
  }
  for (const child of chunk.children) restructureCaseHeaders(ctx, child);
}

// Sierra's compiler sometimes produced a case value without a branch instruction: a final case with no code.
// There's nothing useful to turn it into, so it is marked as deleted.
//      [Case]
//        [CaseBody]
//          eq?
//            dup
//            ldi
function identifyDegenerateCase(ctx, node) {
  node = node.parent;
  if (node && node.hasPos && ctx.opcodeOf(node) === Opcode.EQ) {
    node = node.parent;
    if (node && node.chunkType === ChunkType.CaseBody) {
      node = node.parent;
      if (node && node.chunkType === ChunkType.Case && !node.getChild(ChunkType.CaseCondition)) {
        node.setType(ChunkType.CaseDeleted);
        ctx.warnings.push('Removed degenerate case statement.');
        return true;
      }
    }
  }
  return false;
}

// Later SCI uses dup as a one byte optimization when two parameters in a row have the same value. That doesn't
// fit the consumption model, so replace each dup with a copy of the previous stack producer.
function resolveDUPs(ctx, chunk) {
  for (let i = 0; i < chunk.childCount; i++) {
    const child = chunk.child(i);
    if (!child.hasPos || ctx.opcodeOf(child) !== Opcode.DUP) continue;
    let found = false;
    for (let j = i - 1; !found && j >= 0; j--) {
      if (ctx.consumption(chunk.child(j)).stackGenerate === 1) {
        found = true;
        chunk.replaceChild(i, cloneNode(ctx, chunk.child(j)));
      }
    }
    if (!found) found = tryToStealOrCloneSomething(ctx, child, child, generatesStack, cloneNode, replaceNodeWithNode);
    if (!found && !identifyDegenerateCase(ctx, child)) throw new ConsumptionError(chunk, "Couldn't find DUP source");
  }
  for (const child of chunk.children) resolveDUPs(ctx, child);
}

/**
 * Builds the consumption tree for a function whose control flow has been structured.
 * @param {ControlFlowNode} main the root of the control flow tree
 * @param {ConsumptionContext} ctx
 * @returns {ConsumptionNode} the FunctionBody chunk; its children are the function's statements
 * @throws {ConsumptionError}
 */
export function buildConsumptionTree(main, ctx) {
  const mainChunk = new ConsumptionNode();
  mainChunk.setType(ChunkType.FunctionBody);
  const context = new CodeChunkEnumContext(ctx, mainChunk);
  new EnumerateCodeChunks(context, ctx).visitMain(main);

  stripOutUnneededInstructions(ctx, mainChunk);
  removeDoubleInverts(mainChunk);
  removeToss(ctx, mainChunk);
  fixupSwitches(ctx, mainChunk);
  fixupIfs(ctx, mainChunk);
  liftOutFromConditions(mainChunk);
  lookForRestsAndMaybeLiftOutAssignments(ctx, mainChunk);
  resolveReturnValues(ctx, mainChunk);
  resolveNeededAcc(ctx, mainChunk);
  resolvePPrevs(ctx, mainChunk, mainChunk);
  restructureCaseHeaders(ctx, mainChunk);
  resolveDUPs(ctx, mainChunk); // must follow the case restructuring
  return mainChunk;
}

/** Indented text rendering of a consumption tree, for debugging. */
export function dumpConsumptionTree(ctx, node, indent = 0, lines = []) {
  const pad = ' '.repeat(indent);
  if (node.hasPos) {
    const inst = ctx.code[node.pos];
    const tag = node.chunkType === ChunkType.None ? '' : ` {${node.chunkType}}`;
    lines.push(`${pad}op${inst.opcode} [${inst.offset.toString(16).padStart(4, '0')}]${tag}`);
  } else {
    lines.push(`${pad}[${node.chunkType}]`);
  }
  for (const child of node.children) dumpConsumptionTree(ctx, child, indent + 2, lines);
  return lines;
}

// Control flow analysis for the decompiler: partitions a function's instructions into basic blocks and
// structures them into loops, switches, compound conditions and if statements.
// Port of SCICompanion's Compile/ControlFlowGraph.cpp, ControlFlowNode.{h,cpp} and TarjanAlgorithm.cpp.
//
// The result is a tree of ControlFlowNodes (the "main" node at the root) that instruction-consumption.js
// walks. Like the original this leans on properties of Sierra's compiler rather than on general graph
// theory: code is laid out sequentially, only loops branch backwards, a switch ends in a `toss`.
// Anything that doesn't fit throws a ControlFlowError and the function is disassembled instead.
//
// Differences from the original, all deliberate:
//   * Node sets are ordered by (start address, node type, creation order); the original's tie-break is the
//     node's memory address.
//   * The original's sorted_vector::erase removes the element at the lower bound even when the node asked for
//     isn't in the set; here erasing an absent node does nothing.
//   * Where the original reads the offset of the list's end() iterator (undefined behaviour) the address just
//     past the last instruction is used.
//   * A loop that is directly followed by another loop is handled (see collectMoreChildren).
//   * Dominator sets are bit sets. A lookup the original would do with std::map::at() on a missing node
//     (an uncaught std::out_of_range that kills the whole decompile) is a ControlFlowError here.

import { Opcode } from '../opcodes.js';
import { getInstructionConsumption } from '../opcodes.js';
import { isBranch, isConditionalBranch, offsetAt } from './instructions.js';

export const CFGNodeType = Object.freeze({
  Main: 0,
  RawCode: 1,
  Loop: 2,
  Switch: 3,
  Case: 4,
  Exit: 5,
  CompoundCondition: 6,
  If: 7,
  Invert: 8,
  CommonLatch: 9,
  FakeBreakOrContinue: 10,
});

export const cfgNodeTypeNames = Object.freeze([
  'Main', 'RawCode', 'Loop', 'Switch', 'Case', 'Exit', 'CompoundCondition', 'If', 'Invert', 'CommonLatch', 'FakeBreakOrContinue',
]);

export const SemId = Object.freeze({
  Head: 'Head', Tail: 'Tail', Follow: 'Follow', Latch: 'Latch', First: 'First', Second: 'Second', Then: 'Then', Else: 'Else',
});

export const SemanticTags = Object.freeze({
  LoopBreak: 'LoopBreak', DefaultCase: 'DefaultCase', CaseCondition: 'CaseCondition', LoopContinue: 'LoopContinue',
});

export const ConditionType = Object.freeze({ And: 'And', Or: 'Or' });

export class ControlFlowError extends Error {
  constructor(node, message) {
    super(message);
    this.name = 'ControlFlowError';
    this.node = node;
  }
}

function compareNodes(a, b) {
  const la = a.startingAddress();
  const lb = b.startingAddress();
  if (la !== lb) return la - lb;
  if (a.type !== b.type) return a.type - b.type;
  return a.id - b.id;
}

/** A set of nodes that iterates in (address, type, creation) order. */
export class NodeSet {
  constructor(source) {
    this.items = source ? source.items.slice() : [];
    this.lookup = source ? new Set(source.lookup) : new Set();
  }

  get size() { return this.items.length; }
  contains(node) { return this.lookup.has(node); }
  first() { return this.items.length ? this.items[0] : null; }
  [Symbol.iterator]() { return this.items[Symbol.iterator](); }
  copy() { return new NodeSet(this); }
  toArray() { return this.items.slice(); }

  /** @returns {boolean} true when the node was not in the set yet */
  insert(node) {
    if (this.lookup.has(node)) return false;
    this.lookup.add(node);
    const items = this.items;
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareNodes(items[mid], node) < 0) lo = mid + 1;
      else hi = mid;
    }
    items.splice(lo, 0, node);
    return true;
  }

  erase(node) {
    if (!this.lookup.delete(node)) return;
    this.items.splice(this.items.indexOf(node), 1);
  }

  equals(other) {
    if (this.items.length !== other.items.length) return false;
    for (const node of this.items) if (!other.lookup.has(node)) return false;
    return true;
  }
}

const dummyInstruction = Object.freeze({ opcode: Opcode.INDETERMINATE, operands: [0, 0, 0], offset: 0xffff, size: 0, branch: -1 });

export class ControlFlowNode {
  constructor(id, head, type, semanticIds = []) {
    this.id = id;
    this.type = type;
    this.tags = new Set();
    /** @type {Map<string, ControlFlowNode|null>} */
    this.semantic = new Map([[SemId.Head, head]]);
    for (const semId of semanticIds) this.semantic.set(semId, null);
    this.children = new NodeSet();
    this.successors = new NodeSet();
    this.predecessors = new NodeSet();
    this.dominators = null;
    this.postDominators = null;
    this.dirty = true;
    this.postDirty = true;
    // RawCode
    this.code = null;
    this.start = -1;
    this.end = -1;
    // Exit / CommonLatch
    this.address = 0xffff;
    // CompoundCondition
    this.condition = null;
    this.thenBranch = 0xffff;
    this.isFirstTermNegated = false;
    this.isSecondTermNegated = false;
  }

  get typeName() { return cfgNodeTypeNames[this.type]; }

  startingAddress() {
    switch (this.type) {
      case CFGNodeType.RawCode: return this.code[this.start].offset;
      case CFGNodeType.Exit:
      case CFGNodeType.CommonLatch: return this.address;
      case CFGNodeType.FakeBreakOrContinue: return 0;
      default: {
        const head = this.semantic.get(SemId.Head);
        if (!head) throw new ControlFlowError(null, 'Structured node without a head');
        return head.startingAddress();
      }
    }
  }

  /** The semantic child, null when unset (or when this kind of node has no such child). */
  get(semId) { return this.semantic.get(semId) ?? null; }
  set(semId, node) { this.semantic.set(semId, node); }
  hasTag(tag) { return this.tags.has(tag); }

  containsOpcode(opcode) {
    if (this.type !== CFGNodeType.RawCode) return false;
    for (let i = this.start; i < this.end; i++) if (this.code[i].opcode === opcode) return true;
    return false;
  }

  startsWith(opcode) { return this.type === CFGNodeType.RawCode && this.code[this.start].opcode === opcode; }
  endsWith(opcode) { return this.type === CFGNodeType.RawCode && this.code[this.end - 1].opcode === opcode; }
  lastInstruction() { return this.type === CFGNodeType.RawCode ? this.code[this.end - 1] : dummyInstruction; }

  notifyChildrenReplacedBy(newNode) {
    for (const [semId, node] of this.semantic) {
      if (node && newNode.children.contains(node)) this.semantic.set(semId, newNode);
    }
  }

  insertPredecessor(node) {
    this.dirty = true;
    this.postDirty = true;
    if (this.predecessors.insert(node)) node.successors.insert(this);
  }

  erasePredecessor(node) {
    this.dirty = true;
    this.postDirty = true;
    this.predecessors.erase(node);
    node.successors.erase(this);
  }

  clearPredecessors() {
    this.dirty = true;
    this.postDirty = true;
    for (const node of this.predecessors.toArray()) this.erasePredecessor(node);
  }

  assignPredecessors(newPredecessors) {
    const list = newPredecessors.toArray();
    this.clearPredecessors();
    for (const node of list) this.insertPredecessor(node);
  }

  insertChild(node) {
    this.dirty = true;
    this.postDirty = true;
    this.children.insert(node);
  }

  eraseChild(node) {
    this.dirty = true;
    this.postDirty = true;
    this.children.erase(node);
  }

  setChildren(newChildren) {
    this.dirty = true;
    this.postDirty = true;
    this.children = newChildren.copy();
  }
}

function firstSuccessorOrNull(node) {
  if (node.successors.size > 1) throw new ControlFlowError(node, 'Expected at most one successor');
  return node.successors.first();
}

function firstPredecessorOrNull(node) { return node.predecessors.first(); }

function advanceToExit(node) {
  while (node && node.type !== CFGNodeType.Exit) node = firstSuccessorOrNull(node);
  return node;
}

// Which of the two successors of a node is the one its branch instruction goes to? Normally that is a matter of
// addresses. A conditional branch back to the head of a loop with several latches goes to the loop's common
// latch node, though (or, once the node is inside an if, to an exit node that stands for it), and that has a
// made-up address. Then the other successor is recognized instead: it is what follows the branch instruction.
// (SCICompanion only compares addresses and gives up on such loops - e.g. the "repeat" around a "cond" in
// Gauge::doit and SRDialog::doit, where Sierra's compiler sends every failed condition straight back to the top.)
function branchDestination(node, last, one, two) {
  const target = offsetAt(node.code, last.branch);
  if (one.startingAddress() === target) return one;
  if (two.startingAddress() === target) return two;
  const next = offsetAt(node.code, node.end);
  const standsForLatch = (n) => n.type === CFGNodeType.CommonLatch || n.type === CFGNodeType.Exit;
  if (one.startingAddress() === next && standsForLatch(two)) return two;
  if (two.startingAddress() === next && standsForLatch(one)) return one;
  return null;
}

/**
 * For a node that ends in a conditional branch (raw code, a compound condition or an inverted condition):
 * which of its two successors is taken when the condition is true and which when it is false.
 * @returns {{thenNode: ControlFlowNode|null, elseNode: ControlFlowNode|null}}
 */
export function getThenAndElseBranches(node) {
  let thenNode = null;
  let elseNode = null;
  if (node.successors.size !== 2) throw new ControlFlowError(node, 'Expected node with two successors (then/else)');
  const [one, two] = node.successors.items;
  if (node.type === CFGNodeType.CompoundCondition) {
    if (node.thenBranch === one.startingAddress()) {
      elseNode = two;
      thenNode = one;
    } else {
      elseNode = one;
      thenNode = two;
    }
  } else if (node.type === CFGNodeType.RawCode) {
    const last = node.lastInstruction();
    if (last.opcode === Opcode.BNT) {
      elseNode = branchDestination(node, last, one, two);
      if (!elseNode) throw new ControlFlowError(node, 'Inconsistent then/else branches. Possible "continue" statement?');
      thenNode = elseNode === one ? two : one;
    } else if (last.opcode === Opcode.BT) {
      thenNode = branchDestination(node, last, one, two) ?? two;
      elseNode = thenNode === one ? two : one;
    }
  } else if (node.type === CFGNodeType.Invert) {
    const inner = getThenAndElseBranches(node.get(SemId.Head));
    const invThen = advanceToExit(inner.thenNode);
    if (!invThen) throw new ControlFlowError(node, 'Inverted condition without an exit');
    if (invThen.startingAddress() === one.startingAddress()) {
      thenNode = two;
      elseNode = one;
    } else {
      thenNode = one;
      elseNode = two;
    }
  }
  return { thenNode, elseNode };
}

export function maybeGetThenAndElseBranches(node) {
  if (node.successors.size === 2) {
    const result = getThenAndElseBranches(node);
    return result;
  }
  return null;
}

function getOtherBranch(branchNode, branch1) {
  if (branchNode.successors.size !== 2) return null;
  const { thenNode, elseNode } = getThenAndElseBranches(branchNode);
  if (thenNode === branch1) return elseNode;
  if (elseNode === branch1) return thenNode;
  return null;
}

export function isThenBranch(branchNode, target) {
  const { thenNode } = getThenAndElseBranches(branchNode);
  return target.startingAddress() === thenNode.startingAddress();
}

function endsWithConditionalBranch(node) {
  return node.type === CFGNodeType.CompoundCondition || node.endsWith(Opcode.BNT) || node.endsWith(Opcode.BT);
}

// ---- dominators --------------------------------------------------------------------------------------

/** For every node of a structure, the set of nodes that dominate it (as bit sets over `nodes`). */
class DominatorMap {
  constructor(nodes) {
    this.nodes = nodes; // in set order
    this.index = new Map();
    nodes.forEach((n, i) => this.index.set(n, i));
    this.words = Math.max(1, (nodes.length + 31) >> 5);
    this.rows = new Array(nodes.length);
  }

  get size() { return this.nodes.length; }
  has(node) { return this.index.has(node); }

  row(node) {
    const i = this.index.get(node);
    if (i === undefined) throw new ControlFlowError(node, 'Node is missing from the dominator map');
    return this.rows[i];
  }

  /** Does `b` dominate `a`? Throws when `a` is not in the map. */
  isADominatedByB(a, b) {
    const row = this.row(a);
    const j = this.index.get(b);
    return j !== undefined && (row[j >> 5] & (1 << (j & 31))) !== 0;
  }

  /** The dominators of `node`, in set order. */
  dominatorsOf(node) {
    const row = this.row(node);
    const out = [];
    for (let i = 0; i < this.nodes.length; i++) if (row[i >> 5] & (1 << (i & 31))) out.push(this.nodes[i]);
    return out;
  }
}

function generateDominatorsFor(nodeSet, n0, predecessorsOf) {
  // The universe: the structure's nodes, the start node, and any predecessor outside the structure (which the
  // original's map picks up with an empty dominator set).
  const universe = new NodeSet(nodeSet);
  universe.insert(n0);
  const preds = new Map();
  for (const n of nodeSet) {
    if (n === n0) continue;
    const list = predecessorsOf(n);
    preds.set(n, list);
    for (const p of list) universe.insert(p);
  }
  const map = new DominatorMap(universe.items);
  const words = map.words;
  const full = new Uint32Array(words);
  for (const n of nodeSet) {
    const i = map.index.get(n);
    full[i >> 5] |= 1 << (i & 31);
  }
  for (let i = 0; i < map.nodes.length; i++) {
    const n = map.nodes[i];
    if (n === n0) {
      const row = new Uint32Array(words);
      row[i >> 5] |= 1 << (i & 31);
      map.rows[i] = row;
    } else if (nodeSet.contains(n)) {
      map.rows[i] = full.slice();
    } else {
      map.rows[i] = new Uint32Array(words);
    }
  }
  const work = [];
  for (const n of nodeSet) if (n !== n0) work.push(n);
  const scratch = new Uint32Array(words);
  let changes = true;
  while (changes) {
    changes = false;
    for (const n of work) {
      const i = map.index.get(n);
      const list = preds.get(n);
      if (list.length === 0) {
        scratch.fill(0);
      } else {
        scratch.set(map.rows[map.index.get(list[0])]);
        for (let k = 1; k < list.length; k++) {
          const other = map.rows[map.index.get(list[k])];
          for (let w = 0; w < words; w++) scratch[w] &= other[w];
        }
      }
      scratch[i >> 5] |= 1 << (i & 31);
      const row = map.rows[i];
      let same = true;
      for (let w = 0; w < words; w++) if (row[w] !== scratch[w]) { same = false; break; }
      if (!same) {
        row.set(scratch);
        changes = true;
      }
    }
  }
  return map;
}

// Predecessors that are a lone jump nobody reaches are left out: they must stay in the tree because they may be
// breaks inside ifs, but they would keep loops from being recognized.
function noJmpPreds(node) {
  const out = [];
  for (const pred of node.predecessors) {
    if (pred.type === CFGNodeType.RawCode && pred.code[pred.start].opcode === Opcode.JMP && pred.predecessors.size === 0) continue;
    out.push(pred);
  }
  return out;
}

function generateDominators(parent, n0) {
  if (parent.dirty || !parent.dominators) {
    parent.dominators = generateDominatorsFor(parent.children, n0, noJmpPreds);
    parent.dirty = false;
  }
  return parent.dominators;
}

function generatePostDominators(parent, n0) {
  if (parent.postDirty || !parent.postDominators) {
    if (!n0) throw new ControlFlowError(parent, 'Structure has no tail');
    parent.postDominators = generateDominatorsFor(parent.children, n0, (node) => node.successors.items);
    parent.postDirty = false;
  }
  return parent.postDominators;
}

/** @returns {Map<ControlFlowNode, ControlFlowNode>} node -> its immediate dominator */
function calculateImmediateDominators(map) {
  const immediate = new Map();
  for (const dominatee of map.nodes) {
    const dominators = map.dominatorsOf(dominatee);
    for (const candidate of dominators) {
      if (candidate === dominatee) continue;
      let found = true;
      for (const test of dominators) {
        if (test !== candidate && test !== dominatee && map.isADominatedByB(test, candidate)) {
          // The candidate dominates another of the dominatee's dominators, so it isn't the immediate one.
          found = false;
          break;
        }
      }
      if (found) {
        immediate.set(dominatee, candidate);
        break;
      }
    }
  }
  if (immediate.size !== map.size - 1) {
    // Every node must have an immediate dominator except the header.
    throw new ControlFlowError(map.nodes[0] ?? null, 'Problem with calculating dominators');
  }
  return immediate;
}

/** All nodes between tail and head (inclusive), assuming they form a single entry and exit point. */
function collectNodesBetween(head, tail) {
  const collection = new NodeSet();
  const stack = [tail];
  while (stack.length) {
    const node = stack.pop();
    collection.insert(node);
    if (node !== head) {
      for (const pred of node.predecessors) if (!collection.contains(pred)) stack.push(pred);
    }
  }
  return collection;
}

// ---- node blocks ---------------------------------------------------------------------------------------

function collectNodesBetweenForBlock(head, tail) {
  const collection = new NodeSet();
  collection.insert(head);
  const stack = [tail];
  while (stack.length) {
    const d = stack.pop();
    if (!collection.contains(d)) {
      collection.insert(d);
      for (const pred of d.predecessors) if (pred !== head) stack.push(pred);
    }
  }
  return collection;
}

// An infinite loop with a break exit isn't found by following the tail to the head. SCI code is sequential,
// so gather the other nodes whose address lies between head and tail.
function collectMoreNodesByAddress(nodeSet, head, tail, parentToGatherMore) {
  const tailAddress = tail.startingAddress();
  const headAddress = head.startingAddress();
  for (const child of parentToGatherMore.children.toArray()) {
    if (!nodeSet.contains(child)) {
      const address = child.startingAddress();
      if (address > headAddress && address < tailAddress) nodeSet.insert(child);
    }
  }
}

class NodeBlock {
  constructor(head, followNode, includeFollow, parentToGatherMore) {
    this.head = head;
    this.latch = followNode;
    this.body = collectNodesBetweenForBlock(head, followNode);
    if (parentToGatherMore) collectMoreNodesByAddress(this.body, head, followNode, parentToGatherMore);
    if (!includeFollow) this.body.erase(followNode);
  }

  /** A block is "smaller" when it is nested in the other. */
  static compare(a, b) {
    if (a.head !== b.head) {
      // Blocks aren't complete (break statements), so rely on SCI addresses being sequential.
      const aStart = a.head.startingAddress();
      const aEnd = a.latch.startingAddress();
      const bStart = b.head.startingAddress();
      const bEnd = b.latch.startingAddress();
      if (bStart > aStart && bEnd <= aEnd) return 1; // B is nested in A
      if (aStart > bStart && aEnd <= bEnd) return -1; // A is nested in B
    }
    return 0;
  }
}

function removeSetFromSet(parent, subset) {
  for (const node of subset.toArray()) parent.eraseChild(node);
}

function hasPredecessorInSet(node, set) {
  for (const pred of node.predecessors) if (set.contains(pred)) return true;
  return false;
}

// Any predecessors of the follow node that are dominated by the structure's header belong to the structure
// (breaks and the like, which walking from the latch to the header doesn't reach).
function collectMoreChildren(structure, dominators) {
  const followNode = structure.get(SemId.Follow);
  const head = structure.get(SemId.Head);
  const toProcess = [followNode];
  while (toProcess.length) {
    const node = toProcess.pop();
    for (const pred of node.predecessors.toArray()) {
      // (Not what the follow node itself dominates: when a loop is directly followed by another one, the follow
      // node is that loop's head and its back edge would drag the second loop into the first. SCICompanion
      // doesn't make this exception and gives up on such functions.)
      if (pred !== head && dominators.isADominatedByB(pred, head) && !dominators.isADominatedByB(pred, followNode)) {
        if (!structure.children.contains(pred)) {
          structure.insertChild(pred);
          toProcess.push(pred);
        }
      }
    }
  }
}

function isNotAllowedAsPredecessor(inst) { return inst.opcode === Opcode.JMP || inst.opcode === Opcode.RET; }

/**
 * Works backward from `ending` to `beginning` (inclusive) until the instructions that produce what `ending`
 * consumes have been found.
 * @returns {{success: boolean, begin: number}}
 */
export function obtainInstructionSequence(code, ending, beginning, includeDebugOpcodes = false) {
  let success = true;
  const beforeBeginning = beginning - 1;
  let cur = ending;
  let begin = cur;
  const consumption = getInstructionConsumption(code[ending]);
  let stackConsume = consumption.stackConsume;
  let accConsume = consumption.accConsume;
  cur--;
  while (success && cur !== beforeBeginning && cur >= 0 && (stackConsume || accConsume)) {
    const cons = getInstructionConsumption(code[cur]);
    if (cons.accGenerate) {
      if (accConsume) accConsume -= cons.accGenerate;
    }
    if (cons.stackGenerate) {
      if (stackConsume) stackConsume -= cons.stackGenerate;
      else success = false; // something was put on the stack that we didn't need
    }
    if (cons.accConsume || cons.stackConsume) {
      // This instruction consumes things itself: let it find its own producers.
      const save = cur;
      const inner = obtainInstructionSequence(code, cur, beginning, false);
      success = inner.success;
      cur = inner.begin;
      if (!success && !cons.stackConsume) {
        // It only needs the accumulator. Try to muddle through anyway (SQ5, localproc_0beb needs this).
        success = true;
        cur = save;
      }
    }
    begin = cur;
    cur--;
  }
  if (includeDebugOpcodes) {
    while (success && cur !== beforeBeginning && cur >= 0) {
      if (code[cur].opcode !== Opcode.Filename && code[cur].opcode !== Opcode.LineNumber) break;
      begin = cur;
      cur--;
    }
  }
  return { success, begin };
}

// Some scripts have bt instructions that jump right to bnts (or vice versa). That is a no-op which confuses
// the detection of conditions.
function repairBranches(code) {
  for (let cur = 1; cur < code.length; cur++) {
    const inst = code[cur];
    if (inst.opcode === Opcode.BNT) {
      if (code[inst.branch]?.opcode === Opcode.BT && inst.branch + 1 < code.length) inst.branch++;
    } else if (inst.opcode === Opcode.BT) {
      if (code[inst.branch]?.opcode === Opcode.BNT && inst.branch + 1 < code.length) inst.branch++;
    }
  }
}

// A pattern seen in e.g. ScriptSync in SQ4:
//      bnt LoopHead
//      jmp LoopExit
//      jmp LoopHead
// As long as nobody jumps to the second jump, the bnt can go to the last jump instead, which makes this a loop
// without a tail condition that ends in (if (foo) break).
function fixupConfusingBranches(code, contextName, messages) {
  let cur = 0;
  while (cur < code.length) {
    const inst = code[cur];
    if (isConditionalBranch(inst) && code[inst.branch].offset < inst.offset) {
      const loopHead = code[inst.branch].offset;
      cur++;
      if (cur < code.length && code[cur].opcode === Opcode.JMP) {
        cur++;
        if (cur < code.length && code[cur].opcode === Opcode.JMP && code[code[cur].branch].offset === loopHead) {
          inst.branch = cur;
          messages?.push(`Restructured branches in ${contextName}`);
        }
      }
    }
    cur++;
  }
}

// ---- the graph -------------------------------------------------------------------------------------------

export class ControlFlowGraph {
  /**
   * @param {import('./instructions.js').DInstruction[]} code the function's instructions, dummy first
   * @param {{contextName?: string, allowContinues?: boolean, messages?: string[]}} [options]
   */
  constructor(code, options = {}) {
    this.code = code;
    this.contextName = options.contextName ?? '';
    this.allowContinues = options.allowContinues ?? true;
    this.messages = options.messages ?? null;
    this.nextId = 1;
    this.discoveredControlStructures = new NodeSet();
    this.mainStructure = null;
    /** Set when generate() fails: the ControlFlowError. */
    this.error = null;
  }

  get main() { return this.mainStructure; }

  makeNode(type, head = null, semanticIds = []) {
    return new ControlFlowNode(this.nextId++, head, type, semanticIds);
  }

  makeRawCodeNode(start) {
    const node = this.makeNode(CFGNodeType.RawCode);
    node.code = this.code;
    node.start = start;
    return node;
  }

  makeExitNode(address) {
    const node = this.makeNode(CFGNodeType.Exit);
    node.address = address;
    return node;
  }

  makeStructuredNode(type, head, semanticIds) {
    const node = this.makeNode(type, head, semanticIds);
    this.discoveredControlStructures.insert(node);
    return node;
  }

  /**
   * Runs the whole analysis.
   * @returns {boolean} false when the function can't be structured (see `error`)
   */
  generate() {
    try {
      repairBranches(this.code);
      fixupConfusingBranches(this.code, this.contextName, this.messages);
      const main = this.partitionCode();
      this.pruneDegenerateNodes(main);
      generateDominators(main, main.get(SemId.Head));
      this.findAllStructuresOf(
        (dominators, postDominators, structure) => this.findBackEdges(dominators, postDominators, structure),
        (parent, blocks) => this.checkForSameHeader(parent, blocks),
        (parent, block) => this.processNaturalLoop(parent, block),
      );
      this.findAllStructuresOf(
        (dominators, postDominators, structure) => this.findSwitchBlocks(dominators, postDominators, structure),
        () => true,
        (parent, block) => this.processSwitch(parent, block),
      );
      this.findAllCompoundConditions();
      this.doLoopTransforms();
      this.restructureBreaksAndContinues();
      this.resolveBreaksOrContinues();
      this.findAllIfStatements();
    } catch (e) {
      if (!(e instanceof ControlFlowError)) throw e;
      this.error = e;
      return false;
    }
    return true;
  }

  /** "<message>: <node type> at <address>" for the error of a failed generate(). */
  describeError() {
    const e = this.error;
    if (!e) return '';
    if (e.node) {
      let address = 0xffff;
      try { address = e.node.startingAddress(); } catch { /* keep 0xffff */ }
      return `${e.message}: ${e.node.typeName} at ${address.toString(16).padStart(4, '0')}`;
    }
    return e.message;
  }

  // -- partitioning ------------------------------------------------------------------------------------

  partitionCode() {
    const code = this.code;
    const end = code.length;
    const start = 0;
    const trueBeginning = 1;
    /** @type {Map<number, ControlFlowNode>} code position -> the node that starts there */
    const posToNode = new Map();
    /** @type {Map<number, number[]>} node start position -> positions of instructions that lead to it */
    const predecessors = new Map();
    const ensureNode = (pos) => { if (!posToNode.has(pos)) posToNode.set(pos, this.makeRawCodeNode(pos)); };
    const addPredecessor = (pos, pred) => {
      let list = predecessors.get(pos);
      if (!list) predecessors.set(pos, list = []);
      list.push(pred);
    };

    // Break the instructions into blocks:
    //  - the target of a branch starts a block, as does the instruction after a branch;
    //  - the instructions leading up to a conditional branch form a unit (when well formed);
    //  - a toss ends a block (one switch may immediately follow another).
    ensureNode(start);
    if (trueBeginning < end) ensureNode(trueBeginning);
    for (let cur = 1; cur < end; cur++) {
      const inst = code[cur];
      if (isBranch(inst)) {
        const target = inst.branch;
        ensureNode(target);
        addPredecessor(target, cur);
        const alternative = cur + 1;
        ensureNode(alternative);
        // (After a jmp there is no way from here to the next instruction.)
        if (isConditionalBranch(inst)) {
          addPredecessor(alternative, cur);
          // Without splitting before the condition, two nested ifs with instructions in between would be
          // mistaken for a compound condition.
          const sequence = obtainInstructionSequence(code, cur, trueBeginning, true);
          if (sequence.success) {
            ensureNode(sequence.begin);
            const pred = sequence.begin - 1;
            if (!isNotAllowedAsPredecessor(code[pred])) addPredecessor(sequence.begin, pred);
          }
        }
      } else if (inst.opcode === Opcode.TOSS) {
        ensureNode(cur + 1);
      }
    }

    const positions = [...posToNode.keys()].sort((a, b) => a - b);
    // Each node ends where the next one starts; falling into the next node makes us its predecessor.
    for (const pos of positions) {
      const node = posToNode.get(pos);
      if (pos >= end) { node.end = end; continue; }
      let prev = pos;
      let cur = pos + 1;
      while (cur < end) {
        if (posToNode.has(cur)) {
          const prevInst = code[prev];
          if (prevInst.opcode !== Opcode.JMP && !isBranch(prevInst)) addPredecessor(cur, prev);
          break;
        }
        prev = cur;
        cur++;
      }
      node.end = cur;
    }
    for (const pos of positions) {
      if (pos >= end) continue;
      const node = posToNode.get(pos);
      for (const predecessorPos of predecessors.get(pos) ?? []) {
        let cur = predecessorPos;
        while (!posToNode.has(cur)) cur--;
        node.insertPredecessor(posToNode.get(cur));
      }
    }

    const headerNode = posToNode.get(start);
    const finalNodes = new NodeSet();
    for (const pos of positions) {
      const node = posToNode.get(pos);
      if (pos >= end) continue;
      // Some nodes are inaccessible code (e.g. the final ret in proc990_0 in SQ5). Leave them out.
      if (node.successors.size !== 0 || node.predecessors.size !== 0) finalNodes.insert(node);
    }

    const main = this.makeStructuredNode(CFGNodeType.Main, headerNode, [SemId.Tail, SemId.Follow]);
    this.mainStructure = main;
    main.setChildren(finalNodes);
    for (const possibleTail of finalNodes) {
      if (possibleTail.successors.size === 0) {
        main.set(SemId.Tail, possibleTail);
        break;
      }
    }
    if (!main.get(SemId.Tail)) throw new ControlFlowError(null, 'Code partition failure.');
    const exitNode = this.makeExitNode(0xffff);
    exitNode.insertPredecessor(main); // not main's tail
    main.set(SemId.Follow, exitNode);
    return main;
  }

  // Two jmp instructions in a row (e.g. a break directly in a while loop) give the tree several entry points,
  // which the analysis can't handle. Remove nodes nothing leads to.
  pruneDegenerateNodes(structure) {
    const head = structure.get(SemId.Head);
    let changes = true;
    while (changes) {
      changes = false;
      for (const child of structure.children) {
        if (child !== head && child.predecessors.size === 0) {
          for (const successor of child.successors.toArray()) successor.erasePredecessor(child);
          structure.eraseChild(child);
          changes = true;
          break;
        }
      }
    }
  }

  // -- generic structure search -----------------------------------------------------------------------

  findAllStructuresOf(findBlocks, possiblyRearrangeAndProceed, processBlock) {
    // Structures found by this call are not searched themselves (as in the original).
    for (const structure of this.discoveredControlStructures.toArray()) {
      let blocks;
      let rounds = 0;
      do {
        if (++rounds > 20000) throw new ControlFlowError(structure, 'Control flow analysis does not terminate');
        const dominators = generateDominators(structure, structure.get(SemId.Head));
        const postDominators = generatePostDominators(structure, structure.get(SemId.Tail));
        blocks = findBlocks(dominators, postDominators, structure);
        if (blocks.length) {
          if (possiblyRearrangeAndProceed(structure, blocks)) {
            blocks.sort((one, two) => NodeBlock.compare(one, two));
            // Process the innermost blocks that don't intersect: those "equal" to all the ones before them.
            for (let i = 0; i < blocks.length; i++) {
              let process = true;
              for (let prev = 0; process && prev < i; prev++) process = NodeBlock.compare(blocks[i], blocks[prev]) === 0;
              if (!process) break;
              processBlock(structure, blocks[i]);
            }
          }
        }
      } while (blocks.length);
    }
  }

  // -- loops ------------------------------------------------------------------------------------------------

  findBackEdges(dominators, postDominators, structure) {
    calculateImmediateDominators(postDominators); // (only for its sanity check, as in the original)
    const backEdges = [];
    for (const node of structure.children.toArray()) {
      for (const pred of node.predecessors.toArray()) {
        // Does node dominate its predecessor? Then pred -> node is a back edge.
        if (dominators.isADominatedByB(pred, node)) backEdges.push(new NodeBlock(node, pred, true, structure));
      }
    }
    return backEdges;
  }

  /**
   * Blocks with the same header but different latches (e.g. do-while loops with compound conditions) get a
   * common latch node.
   * @returns {boolean} true when nothing was changed
   */
  checkForSameHeader(parent, blocks) {
    blocks.sort((a, b) => {
      const aStart = a.head.startingAddress();
      const bStart = b.head.startingAddress();
      if (aStart !== bStart) return aStart - bStart;
      return a.latch.startingAddress() - b.latch.startingAddress();
    });
    for (let i = 0; i < blocks.length;) {
      const sameHeader = [blocks[i]];
      i++;
      for (; i < blocks.length; i++) {
        if (blocks[i].head === sameHeader[0].head) sameHeader.push(blocks[i]);
        else break;
      }
      if (sameHeader.length > 1) {
        // The "address" of the common latch is the highest of the latches'. It doesn't really make sense, but
        // it needs one (node sets are ordered by address).
        let tokenAddress = 0;
        for (const block of sameHeader) tokenAddress = Math.max(tokenAddress, block.latch.startingAddress());
        const common = this.makeNode(CFGNodeType.CommonLatch);
        common.address = tokenAddress;
        parent.insertChild(common);
        for (const block of sameHeader) {
          common.insertPredecessor(block.latch);
          block.head.erasePredecessor(block.latch);
        }
        sameHeader[0].head.insertPredecessor(common);
        return false; // one set at a time
      }
    }
    return true;
  }

  processNaturalLoop(parent, backEdge) {
    const loopNode = this.makeStructuredNode(CFGNodeType.Loop, backEdge.head, [SemId.Latch, SemId.Follow, SemId.Tail]);
    loopNode.setChildren(backEdge.body);
    loopNode.set(SemId.Latch, backEdge.latch);
    loopNode.set(SemId.Follow, this.findFollowNodeForStructure(loopNode));
    const dominators = generateDominators(parent, parent.get(SemId.Head));
    collectMoreChildren(loopNode, dominators);
    this.replaceNodeInWorkingSet(parent, loopNode);
    this.replaceNodeInFollowNodes(loopNode);
    // No exit-point tail may mean several exits: a goto, or a mis-identified break.
    const tail = loopNode.get(SemId.Tail);
    if (!tail || tail.type !== CFGNodeType.Exit) {
      throw new ControlFlowError(loopNode, 'No loop tail, or not an exit. Multiple loop exits?');
    }
    return loopNode;
  }

  // The follow node can't be had from post dominators (compound conditions are unresolved at this point).
  // Code always proceeds forward in address, so find the furthest branch of any child and the node there.
  findFollowNodeForStructure(structure) {
    const code = this.code;
    let follow = null;
    const toProcess = [structure];
    let maxAddress = 0;
    while (toProcess.length) {
      const node = toProcess.pop();
      if (node.type === CFGNodeType.RawCode) {
        const last = node.lastInstruction();
        if (isBranch(last)) maxAddress = Math.max(maxAddress, offsetAt(code, last.branch));
        maxAddress = Math.max(maxAddress, offsetAt(code, node.end));
      } else {
        for (const child of node.children) toProcess.push(child);
      }
    }
    // (Callers use this before they replace themselves in the tree.)
    toProcess.push(this.mainStructure);
    while (toProcess.length) {
      const node = toProcess.pop();
      if (node.startingAddress() === maxAddress && hasPredecessorInSet(node, structure.children)) {
        follow = node;
        break;
      }
      for (const child of node.children) toProcess.push(child);
    }
    if (!follow) throw new ControlFlowError(structure, "Can't find follow node for structure");
    return follow;
  }

  ensureExitNode(existingExitNodes, exitNodePredecessor, exitNodeSuccessor) {
    const exitAddress = exitNodeSuccessor.startingAddress();
    let reuse = null;
    for (const existing of existingExitNodes) {
      if (existing.address === exitAddress) { reuse = existing; break; }
    }
    if (!reuse) {
      reuse = this.makeExitNode(exitAddress);
      existingExitNodes.insert(reuse);
    }
    reuse.insertPredecessor(exitNodePredecessor);
    return reuse;
  }

  // If someone has a follow node that is inside newNode's children, it becomes newNode - unless that someone is
  // a child of newNode itself.
  replaceNodeInFollowNodes(newNode) {
    for (const structure of this.discoveredControlStructures) {
      if (newNode.children.contains(structure)) continue;
      const oldFollow = structure.get(SemId.Follow);
      if (oldFollow && newNode.children.contains(oldFollow)) {
        structure.set(SemId.Follow, newNode);
        if (oldFollow !== newNode.get(SemId.Head)) throw new ControlFlowError(newNode, 'Unable to replace node in follow nodes');
      }
    }
  }

  /**
   * Makes `newNode` (whose head and children are set) take the place of its children in `parent`, rerouting
   * the edges that cross its boundary and giving it exit nodes for the edges that leave it.
   */
  replaceNodeInWorkingSet(parent, newNode) {
    const existingSingleExit = newNode.get(SemId.Tail);
    removeSetFromSet(parent, newNode.children);
    parent.notifyChildrenReplacedBy(newNode);

    const exitPoints = new NodeSet();
    for (const workingSetNode of parent.children.toArray()) {
      const toBeRemoved = [];
      for (const pred of workingSetNode.predecessors) if (newNode.children.contains(pred)) toBeRemoved.push(pred);
      if (toBeRemoved.length) {
        for (const eraseMe of toBeRemoved) {
          // An outside node had one of newNode's children as predecessor.
          workingSetNode.erasePredecessor(eraseMe);
          // Exit nodes aren't linked to the outside; they carry the address they exit to instead.
          if (!existingSingleExit) newNode.insertChild(this.ensureExitNode(exitPoints, eraseMe, workingSetNode));
        }
        workingSetNode.insertPredecessor(newNode);
      }
    }

    // The new node's predecessors are those of its head that lie outside it ...
    const head = newNode.get(SemId.Head);
    for (const pred of head.predecessors.toArray()) {
      if (!newNode.children.contains(pred)) newNode.insertPredecessor(pred);
    }
    parent.insertChild(newNode);
    // ... and the head itself is no longer attached to the outside world.
    for (const pred of head.predecessors.toArray()) {
      if (!newNode.children.contains(pred)) head.erasePredecessor(pred);
    }
    if (exitPoints.size === 1) newNode.set(SemId.Tail, exitPoints.first());
  }

  // -- switches ---------------------------------------------------------------------------------------------

  // Switches don't have a "pure" shape in a control flow graph like loops do. In SCI they finish with a toss,
  // so look for that and follow it back to the node that dominates it.
  findSwitchBlocks(dominators, postDominators, structure) {
    const blocks = [];
    for (const maybeToss of structure.children.toArray()) {
      if (!maybeToss.startsWith(Opcode.TOSS)) continue;
      let pred = firstPredecessorOrNull(maybeToss);
      let guard = 0;
      while (pred) {
        if (dominators.isADominatedByB(maybeToss, pred)) {
          if (!pred.containsOpcode(Opcode.DUP)) throw new ControlFlowError(pred, 'Encountered toss instruction but no switch.');
          if (pred.predecessors.size !== 1) throw new ControlFlowError(pred, 'Switch value with embedded branch not yet supported.');
          blocks.push(new NodeBlock(firstPredecessorOrNull(pred), maybeToss, true, null));
          break;
        }
        pred = firstPredecessorOrNull(pred);
        if (++guard > 100000) throw new ControlFlowError(maybeToss, 'Encountered toss instruction but no switch.');
      }
    }
    return blocks;
  }

  processSwitch(parent, switchBlock) {
    const switchNode = this.makeStructuredNode(CFGNodeType.Switch, switchBlock.head, [SemId.Tail]);
    switchNode.set(SemId.Tail, switchBlock.latch); // (the tail: the toss)
    switchNode.setChildren(switchBlock.body);
    this.replaceNodeInWorkingSet(parent, switchNode);
    this.replaceNodeInFollowNodes(switchNode);
    this.identifySwitchCases(switchNode);
    return switchNode;
  }

  identifySwitchCases(switchNode) {
    const toss = switchNode.get(SemId.Tail);
    const switchHead = switchNode.get(SemId.Head);
    // The first case comes right after the head's only successor.
    const firstCase = switchHead.successors.first();
    if (!firstCase || !firstCase.startsWith(Opcode.DUP) || !firstCase.endsWith(Opcode.BNT)) {
      throw new ControlFlowError(firstCase ?? switchNode, 'Unexpected structure for first case in switch');
    }
    const caseHeads = new NodeSet();
    let currentCase = firstCase;
    while (currentCase && currentCase.startsWith(Opcode.DUP) && currentCase.endsWith(Opcode.BNT)) {
      if (caseHeads.contains(currentCase)) throw new ControlFlowError(currentCase, 'Unexpected structure for case in switch');
      caseHeads.insert(currentCase);
      currentCase.tags.add(SemanticTags.CaseCondition);
      // It's a bnt, so the else node is the next case.
      currentCase = getThenAndElseBranches(currentCase).elseNode;
    }
    if (!currentCase) throw new ControlFlowError(switchNode, 'Unexpected structure for case in switch');
    // What remains is the default case, unless it is the toss.
    if (currentCase !== toss) caseHeads.insert(currentCase);

    const dominators = generateDominators(switchNode, switchHead);
    const caseNodes = new NodeSet();
    for (const caseHead of caseHeads) {
      const caseNode = this.makeStructuredNode(CFGNodeType.Case, caseHead, [SemId.Tail]);
      caseNode.insertChild(caseHead);
      // A statement that dominates all others in the case: the head for the default case, otherwise the first
      // statement after the head.
      let firstStatementInCase;
      if (!caseHead.hasTag(SemanticTags.CaseCondition)) {
        caseNode.tags.add(SemanticTags.DefaultCase);
        firstStatementInCase = caseHead;
      } else {
        firstStatementInCase = getThenAndElseBranches(caseHead).thenNode;
      }
      const exitPoints = new NodeSet();
      for (const tossPred of toss.predecessors) {
        if (dominators.isADominatedByB(tossPred, firstStatementInCase)) {
          for (const child of collectNodesBetween(firstStatementInCase, tossPred)) caseNode.insertChild(child);
          exitPoints.insert(tossPred);
        }
      }
      if (exitPoints.size === 1) {
        caseNode.set(SemId.Tail, exitPoints.first());
      } else {
        // Several exit points (possible with the final or default case): add a single exit node.
        const singleExit = this.makeExitNode(toss.startingAddress());
        for (const exitPoint of exitPoints) singleExit.insertPredecessor(exitPoint);
        caseNode.set(SemId.Tail, singleExit);
        caseNode.insertChild(singleExit);
      }
      caseNodes.insert(caseNode);
    }

    // Connect the cases to the switch (deliberately not through replaceNodeInWorkingSet).
    toss.clearPredecessors();
    for (const caseNode of caseNodes) {
      caseNode.get(SemId.Head).clearPredecessors();
      toss.insertPredecessor(caseNode);
      caseNode.insertPredecessor(switchHead);
      removeSetFromSet(switchNode, caseNode.children);
      switchNode.insertChild(caseNode);
    }
  }

  // -- compound conditions ------------------------------------------------------------------------------

  findAllCompoundConditions() {
    for (const structure of this.discoveredControlStructures.toArray()) this.findCompoundConditions(structure);
  }

  findCompoundConditions(structure) {
    let changesMade = true;
    while (changesMade) {
      changesMade = false;
      const head = structure.get(SemId.Head);
      const toVisit = [head];
      const visited = new Set([head]);
      while (toVisit.length) {
        const possibleStart = toVisit.pop();
        for (const successor of possibleStart.successors) {
          if (successor.type !== CFGNodeType.Exit && !visited.has(successor)) {
            toVisit.push(successor);
            visited.add(successor);
          }
        }
        // (A node can be its own successor - SQ5 script 850 - which is a loop, not a compound condition.)
        if (possibleStart.successors.size !== 2 || possibleStart.successors.contains(possibleStart)) continue;
        const [first, second] = possibleStart.successors.items;
        let branchNode = null;
        let other = null;
        const onlyReachedFromStart = (n) => n.predecessors.size === 1 && n.predecessors.first() === possibleStart;
        if (endsWithConditionalBranch(first) && onlyReachedFromStart(first)) {
          branchNode = first;
          other = second;
        }
        if (!branchNode && endsWithConditionalBranch(second) && onlyReachedFromStart(second)) {
          branchNode = second;
          other = first;
        }
        if (!branchNode || !branchNode.successors.contains(other)) continue;

        // See http://www.labri.fr/perso/fleury/download/papers/binary_analysis/cifuentes96structuring.pdf
        const a = getThenAndElseBranches(possibleStart);
        const b = getThenAndElseBranches(branchNode);
        let condition = null;
        let thenBranch = 0xffff;
        let failed = false;
        if (a.elseNode === b.elseNode) {
          // (X and Y)
          failed = a.thenNode !== branchNode;
          condition = ConditionType.And;
          thenBranch = b.thenNode.startingAddress();
        } else if (a.thenNode === b.thenNode) {
          // (X or Y)
          failed = a.elseNode !== branchNode;
          condition = ConditionType.Or;
          thenBranch = a.thenNode.startingAddress();
        }
        // (The mixed forms, e.g. (!X or Y), are not combined: if the value of the condition is used it
        // would be wrong.)
        if (failed) throw new ControlFlowError(possibleStart, 'Unable to resolve compound condition');
        if (condition) {
          const node = this.makeStructuredNode(CFGNodeType.CompoundCondition, possibleStart, [SemId.First, SemId.Second]);
          node.condition = condition;
          node.thenBranch = thenBranch;
          node.set(SemId.First, possibleStart);
          node.set(SemId.Second, branchNode);
          node.insertChild(possibleStart);
          node.insertChild(branchNode);
          this.replaceNodeInWorkingSet(structure, node);
          this.replaceNodeInFollowNodes(node);
          changesMade = true;
        }
        break; // start anew
      }
    }
  }

  // -- loop shapes ---------------------------------------------------------------------------------------------

  doLoopTransforms() {
    for (const structure of this.discoveredControlStructures.toArray()) {
      if (structure.type === CFGNodeType.Loop) this.doLoopTransform(structure);
    }
  }

  // The latch of a do-while is just a jmp; merge it with its predecessor, the 2-way node holding the condition:
  //        bnt A
  //     B: jmp to loop beginning
  //     A: outside of loop
  // is the same as "bt to loop beginning".
  doLoopTransform(loop) {
    const latch = loop.get(SemId.Latch);
    const head = loop.get(SemId.Head);
    if (head.successors.size > 1) return; // a while loop
    if (latch.type !== CFGNodeType.RawCode || !latch.startsWith(Opcode.JMP) || latch.predecessors.size !== 1) return;
    const branchNode = latch.predecessors.first();
    if (branchNode === head) return; // an empty while loop
    const otherDestination = getOtherBranch(branchNode, latch);
    if (!otherDestination || otherDestination.type !== CFGNodeType.Exit) return;
    const invert = this.makeStructuredNode(CFGNodeType.Invert, branchNode, [SemId.Tail]);
    invert.insertChild(latch);
    invert.insertChild(branchNode);
    this.replaceNodeInWorkingSet(loop, invert);
    this.replaceNodeInFollowNodes(invert);
  }

  // -- breaks and continues ---------------------------------------------------------------------------------

  restructureBreaksAndContinues() {
    let changes = true;
    while (changes) {
      changes = false;
      for (const structure of this.discoveredControlStructures) {
        if (structure.type !== CFGNodeType.Loop) continue;
        // Leave the loop condition alone, whether it is the head or the latch.
        let ignore = null;
        if (structure.get(SemId.Head).successors.size > 1) ignore = structure.get(SemId.Head);
        else if (structure.get(SemId.Latch).successors.size > 1) ignore = structure.get(SemId.Latch);
        changes = this.restructureBreakOrContinue(structure.get(SemId.Follow).startingAddress(), ignore, structure, true);
        if (changes) break;
      }
    }
  }

  // If statements are detected with breaks in the form
  //      if (something)   // bnt
  //          break;       // jmp, marked as a break and reconnected to "more code"
  //      more code
  // but a common pattern is "bt to exit; more code". Rewrite that into the first form.
  restructureBreakOrContinue(loopFollowOrHeadAddress, ignore, structure, isBreak) {
    const code = this.code;
    for (const node of structure.children) {
      if (node === ignore || node.type !== CFGNodeType.RawCode || !node.endsWith(Opcode.BT)) continue;
      const followingCode = node.end;
      const branch = code[followingCode - 1];
      if (offsetAt(code, branch.branch) !== loopFollowOrHeadAddress) continue;
      const { thenNode: exitNode, elseNode: subsequentCodeNode } = getThenAndElseBranches(node);
      // A branch-if-true to the exit: make it a bnt around a (fake) break.
      branch.opcode = Opcode.BNT;
      branch.branch = followingCode;
      const newJmp = this.makeNode(CFGNodeType.FakeBreakOrContinue);
      newJmp.tags.add(isBreak ? SemanticTags.LoopBreak : SemanticTags.LoopContinue);
      structure.insertChild(newJmp);
      exitNode.erasePredecessor(node);
      newJmp.insertPredecessor(node);
      subsequentCodeNode.insertPredecessor(newJmp);
      if (exitNode.predecessors.size === 0) structure.eraseChild(exitNode);
      return true;
    }
    // Recurse, but not into another loop.
    for (const child of structure.children) {
      if (child !== ignore && child.type !== CFGNodeType.Loop) {
        if (this.restructureBreakOrContinue(loopFollowOrHeadAddress, null, child, isBreak)) return true;
      }
    }
    return false;
  }

  // Go down the hierarchy of each loop (stopping at nested loops) looking for nodes that end in an unconditional
  // jump to the loop's follow (break) or head (continue), mark them and reconnect them to the code after them.
  resolveBreaksOrContinues() {
    let changes = true;
    while (changes) {
      changes = false;
      for (const structure of this.discoveredControlStructures) {
        if (structure.type !== CFGNodeType.Loop) continue;
        changes = this.resolveBreakOrContinue(structure.get(SemId.Follow).startingAddress(), structure, SemanticTags.LoopBreak, null);
        if (changes) break;
        if (this.allowContinues) {
          changes = this.resolveBreakOrContinue(structure.get(SemId.Head).startingAddress(), structure, SemanticTags.LoopContinue, structure.get(SemId.Latch));
          if (changes) break;
        }
      }
    }
  }

  resolveBreakOrContinue(loopFollowOrStartAddress, structure, tag, latchToAvoid) {
    const code = this.code;
    for (const node of structure.children) {
      if (node.type !== CFGNodeType.RawCode) continue;
      if (node.endsWith(Opcode.JMP)
        && !node.hasTag(tag) // not already identified
        && node !== latchToAvoid // the latch would be mistaken for a "continue"
        // (a jmp to a common latch node is already part of a regular loop structure)
        && !(node.successors.size === 1 && node.successors.first().type === CFGNodeType.CommonLatch)) {
        const inst = node.lastInstruction();
        if (offsetAt(code, inst.branch) === loopFollowOrStartAddress) {
          node.tags.add(tag);
          this.reconnectBreakNodeToSubsequentCode(structure, node, node.end, tag);
          return true;
        }
      }
    }
    for (const child of structure.children) {
      if (child !== latchToAvoid && child.type !== CFGNodeType.Loop) {
        if (this.resolveBreakOrContinue(loopFollowOrStartAddress, child, tag, latchToAvoid)) return true;
      }
    }
    return false;
  }

  reconnectBreakNodeToSubsequentCode(structure, breakNode, subsequentCode, tag) {
    const code = this.code;
    let subsequentAddress = offsetAt(code, subsequentCode);
    const currentSuccessor = breakNode.successors.first();
    if (currentSuccessor) {
      currentSuccessor.erasePredecessor(breakNode);
      if (currentSuccessor.predecessors.size === 0 && tag === SemanticTags.LoopBreak) {
        // Left in the children it would confuse the dominator and post-order code.
        structure.eraseChild(currentSuccessor);
      }
    }
    const connect = () => {
      for (const child of structure.children) {
        if (child.startingAddress() === subsequentAddress) {
          child.insertPredecessor(breakNode);
          return true;
        }
      }
      // The exit node may have been removed from the children because it had no predecessors left.
      const previouslyRemovedExit = structure.get(SemId.Tail);
      if (previouslyRemovedExit && previouslyRemovedExit.startingAddress() === subsequentAddress) {
        previouslyRemovedExit.insertPredecessor(breakNode);
        structure.insertChild(previouslyRemovedExit);
        return true;
      }
      return false;
    };
    if (connect()) return;
    // With two jmp instructions in a row (nobody branching to the second one) the node of the second was pruned.
    if (subsequentCode < code.length && code[subsequentCode].opcode === Opcode.JMP) {
      // When that second jump is the one that closes a loop with several latches, what follows the break is
      // the loop's common latch node. (Not in SCICompanion, which connects the break to the loop's exit and
      // then can't make an if out of it.)
      const jumpTarget = offsetAt(code, code[subsequentCode].branch);
      for (const child of structure.children) {
        if (child.type === CFGNodeType.CommonLatch && child.successors.first()?.startingAddress() === jumpTarget) {
          child.insertPredecessor(breakNode);
          return;
        }
      }
      // Otherwise skip it and try once more.
      subsequentCode++;
      subsequentAddress = offsetAt(code, subsequentCode);
      if (connect()) return;
    }
    throw new ControlFlowError(structure, 'Unable to re-connect break/continue statement. Need to add exit node to control structure?');
  }

  // -- if statements -----------------------------------------------------------------------------------------

  findAllIfStatements() {
    for (const structure of this.discoveredControlStructures.toArray()) {
      const dominators = generateDominators(structure, structure.get(SemId.Head));
      this.findIfStatements(dominators, structure);
    }
  }

  findIfStatements(dominators, structure) {
    if (structure.type === CFGNodeType.CompoundCondition || structure.type === CFGNodeType.Switch || structure.type === CFGNodeType.Invert) return;
    const loopLatchOrHead = structure.type === CFGNodeType.Loop ? getTrueLoopLatchOrHead(structure) : null;
    const postOrdered = getPostOrder(structure);
    const unresolvedNodes = new NodeSet();
    /** @type {Map<ControlFlowNode, ControlFlowNode>} header -> follow node */
    const followerOf = new Map();
    const immediateDominators = calculateImmediateDominators(dominators);

    for (const node of postOrdered) {
      // (Case conditions aren't picked up: the branch node of a case has a single successor.)
      if (node.successors.size !== 2 || node === loopLatchOrHead) continue;
      // The "follow" of the if: the furthest node whose immediate dominator is this one and that has two or
      // more in-edges.
      const n = findMaxNodeDominatedByMWithTwoOrMoreInEdges(dominators, immediateDominators, postOrdered, node, node);
      if (n) {
        followerOf.set(node, n);
        const nowResolved = [];
        for (const unresolved of unresolvedNodes) {
          const repeat = findMaxNodeDominatedByMWithTwoOrMoreInEdges(dominators, immediateDominators, postOrdered, node, unresolved);
          if (repeat) {
            nowResolved.push(unresolved);
            followerOf.set(unresolved, repeat);
          }
        }
        for (const resolved of nowResolved) unresolvedNodes.erase(resolved);
      } else {
        unresolvedNodes.insert(node);
      }
    }
    if (unresolvedNodes.size) throw new ControlFlowError(unresolvedNodes.first(), 'Unable to resolve if branches');

    // Replace each header (and what lies between it and its follower) with an if node, innermost first: the
    // post-order gives that.
    for (const possibleHead of postOrdered) {
      if (!followerOf.has(possibleHead)) continue;
      const newIfNode = this.replaceIfStatementInWorkingSet(structure, possibleHead, followerOf.get(possibleHead));
      for (const [head, follower] of followerOf) {
        if (follower === possibleHead) followerOf.set(head, newIfNode);
      }
    }
  }

  // Unlike replaceNodeInWorkingSet this deals with a node that has two exits. The follow node is not part of
  // the if (several ifs may share it).
  replaceIfStatementInWorkingSet(structure, ifHeader, ifFollowNode) {
    const ifNode = this.makeStructuredNode(CFGNodeType.If, ifHeader, [SemId.Then, SemId.Else, SemId.Follow]);
    const exitPoint = this.makeExitNode(ifFollowNode.startingAddress());
    const toProcess = [ifHeader];
    const exitPredecessors = new NodeSet();
    while (toProcess.length) {
      const node = toProcess.pop();
      // (Castle of Dr Brain, script 325.) Things should be met once only in the one or two paths.
      if (ifNode.children.contains(node)) throw new ControlFlowError(ifHeader, 'Encountered same node in two if paths.');
      ifNode.insertChild(node);
      for (const succ of node.successors) {
        if (succ === ifFollowNode) exitPredecessors.insert(node);
        else toProcess.push(succ);
      }
    }
    exitPoint.assignPredecessors(exitPredecessors);
    if (exitPoint.predecessors.size !== 2) throw new ControlFlowError(ifHeader, 'Unable to insert if node. Exit needs two predecessors.');

    for (const ifChild of ifNode.children) structure.eraseChild(ifChild);
    ifNode.insertChild(exitPoint);
    structure.notifyChildrenReplacedBy(ifNode);

    // The header's predecessors become the if's.
    ifNode.assignPredecessors(ifHeader.predecessors);
    ifHeader.clearPredecessors();
    // The follow node has the if as predecessor instead of the if's children.
    for (const followPred of ifFollowNode.predecessors.toArray()) {
      if (ifNode.children.contains(followPred)) ifFollowNode.erasePredecessor(followPred);
    }
    ifFollowNode.insertPredecessor(ifNode);
    structure.insertChild(ifNode);

    const { thenNode, elseNode } = getThenAndElseBranches(ifHeader);
    ifNode.set(SemId.Then, thenNode);
    ifNode.set(SemId.Else, elseNode);
    return ifNode;
  }

  /** A text rendering of the structure tree, for debugging. */
  dump() {
    const lines = [];
    const describe = (node) => {
      let text = `${node.typeName}`;
      if (node.type === CFGNodeType.RawCode) {
        text += ` ${hex4(node.startingAddress())}..${hex4(offsetAt(this.code, node.end))}`;
      } else if (node.type === CFGNodeType.Exit || node.type === CFGNodeType.CommonLatch) {
        text += ` -> ${hex4(node.address)}`;
      } else if (node.type === CFGNodeType.CompoundCondition) {
        text += ` ${node.condition}`;
      }
      if (node.tags.size) text += ` [${[...node.tags].join(', ')}]`;
      const succ = node.successors.items.map((s) => `${s.typeName}@${safeAddress(s)}`).join(', ');
      if (succ) text += `  => ${succ}`;
      return text;
    };
    const walk = (node, depth) => {
      lines.push(`${'  '.repeat(depth)}${describe(node)}`);
      for (const child of node.children) walk(child, depth + 1);
    };
    if (this.mainStructure) walk(this.mainStructure, 0);
    return lines.join('\n');
  }
}

function hex4(n) { return (n & 0xffff).toString(16).padStart(4, '0'); }
function safeAddress(node) { try { return hex4(node.startingAddress()); } catch { return '????'; } }

// A loop has its condition in the head or in the latch: whichever has a branch to the loop tail (exit).
function getTrueLoopLatchOrHead(loop) {
  const tail = loop.get(SemId.Tail);
  for (const candidate of [loop.get(SemId.Head), loop.get(SemId.Latch)]) {
    const branches = candidate ? maybeGetThenAndElseBranches(candidate) : null;
    if (branches && branches.thenNode && branches.elseNode && (branches.thenNode === tail || branches.elseNode === tail)) return candidate;
  }
  return null;
}

function getPostOrder(structure) {
  const ordered = [];
  const visited = new Set();
  const head = structure.get(SemId.Head);
  // Iterative depth-first walk (functions can be long chains of nodes).
  const stack = [{ node: head, index: 0 }];
  visited.add(head);
  while (stack.length) {
    const frame = stack[stack.length - 1];
    const successors = frame.node.successors.items;
    if (frame.index < successors.length) {
      const succ = successors[frame.index++];
      if (!visited.has(succ)) {
        visited.add(succ);
        stack.push({ node: succ, index: 0 });
      }
    } else {
      ordered.push(frame.node);
      stack.pop();
    }
  }
  return ordered;
}

function findMaxNodeDominatedByMWithTwoOrMoreInEdges(dominators, immediateDominators, postOrdered, m, dontGoBeyondThis) {
  // Work the graph from the bottom up until dontGoBeyondThis.
  for (const possibleFollow of postOrdered) {
    if (possibleFollow === dontGoBeyondThis) break;
    if (possibleFollow.predecessors.size >= 2
      && dominators.isADominatedByB(possibleFollow, m)
      && immediateDominators.get(possibleFollow) === m) {
      return possibleFollow;
    }
  }
  return null;
}

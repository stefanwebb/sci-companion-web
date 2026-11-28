// Consumption tree -> syntax tree. Port of _CodeNodeToSyntaxNode / _CodeNodeToSyntaxNode2 of SCICompanion's
// Compile/DecompilerNew.cpp and of the per-function clean-up passes of DecompilerCore.cpp (CollapseNots,
// DetermineHexValues, DetermineNegativeValues, ResolveCallSiteParameters).
//
// The nodes produced are the "core" forms of syntax/ast.js (If, While, DoLoop, Switch ...); the cond / repeat /
// breakif idioms are introduced later by syntax/convert.js.
//
// Differences from the original:
//   * A variable or property read is always a PropertyValue token. (The original returns an LValue for every
//     nested read - a side effect of its PreferLValue guard always setting the flag - which prints the same.)
//   * Where the original silently drops operands it has no use for, or uses selector / count 0 because it can't
//     read an immediate, a ConsumptionError is thrown when that would lose code with side effects.

import {
  Opcode, isVariableOpcode, LEA_ACC_AS_INDEX_MOD,
} from '../opcodes.js';
import { ChunkType, ConsumptionError } from './instruction-consumption.js';
import {
  getVariableReference, isVOIndexed, isVOStack, isVOStoreOperation, isVOIncremented, isVODecremented,
} from './instructions.js';

export const INVALID_LOOKUP = 'LOOKUP_ERROR';
export const REST_PARAM_NAME = 'params';
const SELF_TOKEN = 'self';

const binaryOperators = new Map([
  [Opcode.ADD, '+'], [Opcode.SUB, '-'], [Opcode.MUL, '*'], [Opcode.DIV, '/'], [Opcode.MOD, 'mod'],
  [Opcode.SHR, '>>'], [Opcode.SHL, '<<'], [Opcode.XOR, '^'], [Opcode.AND, '&'], [Opcode.OR, '|'],
  [Opcode.EQ, '=='], [Opcode.NE, '!='], [Opcode.GT, '>'], [Opcode.GE, '>='], [Opcode.LT, '<'], [Opcode.LE, '<='],
  [Opcode.UGT, 'u>'], [Opcode.UGE, 'u>='], [Opcode.ULT, 'u<'], [Opcode.ULE, 'u<='],
]);

const unaryOperators = new Map([[Opcode.BNOT, '~'], [Opcode.NOT, 'not'], [Opcode.NEG, '-']]);

// The plain load that reads back what a store / increment / decrement left behind.
const shortCircuitLoads = new Map([
  [Opcode.SAG, Opcode.LAG], [Opcode.pAG, Opcode.LAG], [Opcode.nAG, Opcode.LAG],
  [Opcode.SAP, Opcode.LAP], [Opcode.pAP, Opcode.LAP], [Opcode.nAP, Opcode.LAP],
  [Opcode.SAT, Opcode.LAT], [Opcode.pAT, Opcode.LAT], [Opcode.nAT, Opcode.LAT],
  [Opcode.SAL, Opcode.LAL], [Opcode.pAL, Opcode.LAL], [Opcode.nAL, Opcode.LAL],
  [Opcode.pSG, Opcode.LSG], [Opcode.nSG, Opcode.LSG],
  [Opcode.pSP, Opcode.LSP], [Opcode.nSP, Opcode.LSP],
  [Opcode.pST, Opcode.LST], [Opcode.nST, Opcode.LST],
  [Opcode.pSL, Opcode.LSL], [Opcode.nSL, Opcode.LSL],
  // (copies only, see cloneNode)
  [Opcode.ATOP, Opcode.PTOA], [Opcode.IPTOA, Opcode.PTOA], [Opcode.DPTOA, Opcode.PTOA],
  [Opcode.IPTOS, Opcode.PTOS], [Opcode.DPTOS, Opcode.PTOS],
]);

export function numberNode(value) {
  const node = { type: 'PropertyValue', kind: 'number', value: value & 0xffff };
  // Probably meant to be negative.
  if (node.value >= 32768) node.negative = true;
  return node;
}

export function tokenNode(name, indexer = null) {
  const node = { type: 'PropertyValue', kind: 'token', value: name };
  if (indexer) node.indexer = indexer;
  return node;
}

function hasSideEffects(ctx, node) {
  if (node.hasPos) {
    const opcode = ctx.opcodeOf(node);
    switch (opcode) {
      case Opcode.SEND: case Opcode.SELF: case Opcode.SUPER: case Opcode.CALL: case Opcode.CALLB:
      case Opcode.CALLE: case Opcode.CALLK: case Opcode.ATOP: case Opcode.STOP: case Opcode.IPTOA:
      case Opcode.DPTOA: case Opcode.IPTOS: case Opcode.DPTOS: case Opcode.RET: case Opcode.REST:
        return true;
      default:
        if (isVariableOpcode(opcode) && node.chunkType !== ChunkType.ShortCircuitInstruction
          && (isVOStoreOperation(opcode) || isVOIncremented(opcode) || isVODecremented(opcode))) return true;
        break;
    }
  } else {
    switch (node.chunkType) {
      case ChunkType.Break: case ChunkType.Continue: case ChunkType.While: case ChunkType.Do:
        return true;
      default: break;
    }
  }
  for (const child of node.children) if (hasSideEffects(ctx, child)) return true;
  return false;
}

/**
 * Builds the statements of one function from its consumption tree.
 */
export class SyntaxBuilder {
  /**
   * @param {import('./instruction-consumption.js').ConsumptionContext} ctx
   * @param {import('./lookups.js').DecompileLookups} lookups
   */
  constructor(ctx, lookups) {
    this.ctx = ctx;
    this.code = ctx.code;
    this.lookups = lookups;
    /** @type {Map<number, number>} instruction index -> how many times it was turned into syntax */
    this.emitted = new Map();
    /**
     * For comparisons: { pos, pprevOf, pprevCounts } - the instruction, and when its first operand is a pprev
     * the comparison that pprev repeats an operand of (and what converting that copy added to `emitted`).
     * @type {WeakMap<Object, Object>}
     */
    this.comparisons = new WeakMap();
  }

  // (< a b c) is compiled as "a < b", then "pprev < c": the second comparison pushes the b of the first again.
  // SCICompanion turns that into (and (< a b) (< b c)), evaluating b twice. Where the two comparisons are still
  // next to each other, they are put back together here.
  isChainSource(node, info) {
    const source = this.comparisons.get(node);
    return !!source && source.pos === info.pprevOf;
  }

  makeChain(first, second) {
    const info = this.comparisons.get(second);
    const operands = first.type === 'NaryOp' ? [...first.operands, second.right] : [first.left, first.right, second.right];
    const chain = { type: 'NaryOp', operator: second.operator, operands };
    // The copy of the operand is gone again.
    for (const [pos, count] of info.pprevCounts) this.emitted.set(pos, (this.emitted.get(pos) ?? 0) - count);
    this.comparisons.set(chain, { pos: info.pos, pprevOf: -1, pprevCounts: null });
    return chain;
  }

  /** (and X (op pprev c)) where X is, or ends in, the comparison (op a b). */
  mergeChainInAnd(node) {
    const info = this.comparisons.get(node.right);
    if (!info || info.pprevOf < 0) return node;
    const left = node.left;
    if (left.operator === node.right.operator && this.isChainSource(left, info)) return this.makeChain(left, node.right);
    if (left.type === 'BinaryOp' && left.operator === 'and' && left.right.operator === node.right.operator
      && this.isChainSource(left.right, info)) {
      node.right = this.makeChain(left.right, node.right);
      node.left = left.left;
    }
    return node;
  }

  /** (if X (op pprev c) [else 0]): the value form of the same thing. */
  mergeChainInIf(node) {
    if (node.thenBody.length !== 1) return node;
    if (node.elseBody && !(node.elseBody.length === 1 && node.elseBody[0].type === 'PropertyValue'
      && node.elseBody[0].kind === 'number' && node.elseBody[0].value === 0)) return node;
    const second = node.thenBody[0];
    const condition = node.condition;
    if (second.type === 'If' && (!second.elseBody || (second.elseBody.length === 1 && second.elseBody[0].type === 'PropertyValue'
      && second.elseBody[0].kind === 'number' && second.elseBody[0].value === 0))) {
      // (if (op a b) (if (op pprev c) ...)): the comparisons are the conditions of two nested ifs.
      const inner = this.comparisons.get(second.condition);
      if (inner && inner.pprevOf >= 0) {
        if (condition.operator === second.condition.operator && this.isChainSource(condition, inner)) {
          second.condition = this.makeChain(condition, second.condition);
          return second;
        }
        if (condition.type === 'BinaryOp' && condition.operator === 'and' && condition.right.operator === second.condition.operator
          && this.isChainSource(condition.right, inner)) {
          second.condition = this.makeChain(condition.right, second.condition);
          node.condition = condition.left;
        }
      }
      return node;
    }
    const info = this.comparisons.get(second);
    if (!info || info.pprevOf < 0) return node;
    if (condition.operator === second.operator && this.isChainSource(condition, info)) return this.makeChain(condition, second);
    if (condition.type === 'BinaryOp' && condition.operator === 'and' && condition.right.operator === second.operator
      && this.isChainSource(condition.right, info)) {
      node.thenBody = [this.makeChain(condition.right, second)];
      node.condition = condition.left;
    }
    return node;
  }

  /** @returns {Object[]} the function body */
  buildBody(mainChunk) {
    return this.statements(mainChunk.children);
  }

  statements(nodes) {
    const out = [];
    for (const node of nodes) {
      const syntax = this.convert(node);
      if (syntax) out.push(syntax);
    }
    return out;
  }

  /** Converts a node that must yield a value. */
  expression(node) {
    const syntax = this.convert(node);
    if (!syntax) throw new ConsumptionError(node, 'Expected a value.');
    return syntax;
  }

  /** Extra operands the original ignores: fine when they are just values, not when they do something. */
  checkDropped(nodes) {
    for (const node of nodes) if (hasSideEffects(this.ctx, node)) throw new ConsumptionError(node, 'Unused operand with side effects.');
  }

  onlyChildExpression(node, message) {
    if (node.childCount !== 1) throw new ConsumptionError(node, message);
    return this.expression(node.child(0));
  }

  convertStructured(node) {
    switch (node.chunkType) {
      case ChunkType.Break: return { type: 'Break', levels: 1 };
      case ChunkType.Continue: return { type: 'Continue', levels: 1 };

      case ChunkType.If: {
        const condition = node.getChild(ChunkType.Condition);
        const thenNode = node.getChild(ChunkType.Then);
        const elseNode = node.getChild(ChunkType.Else);
        if (!condition || !thenNode) throw new ConsumptionError(node, 'Incomplete if.');
        return this.mergeChainInIf({
          type: 'If',
          condition: this.expression(condition),
          thenBody: this.statements(thenNode.children),
          elseBody: elseNode ? this.statements(elseNode.children) : null,
        });
      }

      case ChunkType.Condition:
        if (node.childCount !== 1) {
          throw new ConsumptionError(node, 'Condition has too many children. Could be due to bad partition before if.');
        }
        return this.expression(node.child(0));

      case ChunkType.And:
      case ChunkType.Or: {
        const term = (plain, negated) => {
          const n = node.getChild(negated);
          if (n) {
            return { type: 'UnaryOp', operator: 'not', operand: this.onlyChildExpression(n, 'Too many children for condition node.') };
          }
          const p = node.getChild(plain);
          if (!p) throw new ConsumptionError(node, 'Incomplete compound condition.');
          return this.onlyChildExpression(p, 'Too many children for condition node.');
        };
        const left = term(ChunkType.First, ChunkType.FirstNegated);
        const right = term(ChunkType.Second, ChunkType.SecondNegated);
        const compound = { type: 'BinaryOp', operator: node.chunkType === ChunkType.And ? 'and' : 'or', left, right };
        return compound.operator === 'and' ? this.mergeChainInAnd(compound) : compound;
      }

      case ChunkType.Nary: {
        const child = node.child(0);
        return {
          type: 'NaryOp',
          operator: binaryOperators.get(this.ctx.opcodeOf(child)),
          operands: child.children.map((c) => this.expression(c)),
        };
      }

      case ChunkType.Then:
      case ChunkType.Else:
      case ChunkType.CaseBody:
        return { type: 'CodeBlock', statements: this.statements(node.children) };

      case ChunkType.While: {
        const condition = node.getChild(ChunkType.Condition);
        const body = node.getChild(ChunkType.LoopBody);
        if (!condition || !body) throw new ConsumptionError(node, 'Incomplete loop.');
        return { type: 'While', condition: this.expression(condition), body: this.statements(body.children) };
      }

      case ChunkType.Do: {
        const condition = node.getChild(ChunkType.Condition);
        const body = node.getChild(ChunkType.LoopBody);
        if (!condition || !body) throw new ConsumptionError(node, 'Incomplete loop.');
        return { type: 'DoLoop', body: this.statements(body.children), condition: this.expression(condition) };
      }

      case ChunkType.Invert:
        return { type: 'UnaryOp', operator: 'not', operand: this.onlyChildExpression(node, 'Too many children for Invert node.') };

      case ChunkType.Switch: {
        const result = { type: 'Switch', value: null, cases: [], switchTo: false };
        for (const child of node.children) {
          if (child.chunkType === ChunkType.Case) {
            // A case has a body and (unless it is the default) a condition.
            const cond = child.getChild(ChunkType.CaseCondition);
            const body = child.getChild(ChunkType.CaseBody);
            result.cases.push({
              type: 'Case',
              value: cond ? this.onlyChildExpression(cond, 'Unexpected structure for a case condition') : null,
              isDefault: !cond,
              body: body ? this.statements(body.children) : [],
            });
          } else if (child.chunkType === ChunkType.SwitchValue) {
            result.value = this.onlyChildExpression(child, 'Unexpected switch value');
          } else if (child.chunkType !== ChunkType.CaseDeleted) {
            throw new ConsumptionError(child, 'Unexpected child of switch chunk.');
          }
        }
        if (!result.value) throw new ConsumptionError(node, "Couldn't find switch value");
        return result;
      }

      // (This could mean FALSE or NULL; we don't know which.)
      case ChunkType.ZeroNode: return { type: 'PropertyValue', kind: 'number', value: 0 };
      case ChunkType.TrueNode: return tokenNode('TRUE');

      default:
        throw new ConsumptionError(node, `Unresolved ${node.chunkType} node.`);
    }
  }

  /**
   * The immediate value a node pushes (a selector or parameter count).
   * @returns {number|null} null when the node isn't a constant
   */
  immediate(node, previous = null) {
    if (!node.hasPos) return null;
    const inst = this.code[node.pos];
    switch (inst.opcode) {
      case Opcode.LDI:
      case Opcode.PUSHI: return inst.operands[0];
      case Opcode.PUSH0: return 0;
      case Opcode.PUSH1: return 1;
      case Opcode.PUSH2: return 2;
      case Opcode.PUSH:
        return node.childCount === 1 && this.ctx.opcodeOf(node.child(0)) === Opcode.LDI ? this.code[node.child(0).pos].operands[0] : null;
      case Opcode.DUP:
        if (previous) return this.immediate(previous);
        if (node.pos > 1) {
          const prev = this.code[node.pos - 1];
          switch (prev.opcode) {
            case Opcode.PUSHI: return prev.operands[0];
            case Opcode.PUSH0: return 0;
            case Opcode.PUSH1: return 1;
            case Opcode.PUSH2: return 2;
            default: break;
          }
        }
        return null;
      default: return null;
    }
  }

  restStatement(inst) {
    const rest = { type: 'Rest', name: '' };
    // The function is told that a rest with this parameter index is used; the name is settled later.
    this.lookups.trackRestStatement(rest, inst.operands[0]);
    return rest;
  }

  /** Looks for a &rest at `index` and adds it to the send parameter. */
  maybeConsumeRest(sendParam, index, node) {
    if (index >= node.childCount) return false;
    const child = node.child(index);
    if (!child.hasPos || this.ctx.opcodeOf(child) !== Opcode.REST) return false;
    this.emitted.set(child.pos, (this.emitted.get(child.pos) ?? 0) + 1);
    sendParam.args.push(this.restStatement(this.code[child.pos]));
    return true;
  }

  variableName(inst) {
    const { scope, index } = getVariableReference(inst);
    return { scope, index, name: this.lookups.variableName(scope, index) };
  }

  convertCall(node, inst) {
    const lookups = this.lookups;
    const opcode = inst.opcode;
    // + 1 for the parameter count that is pushed first.
    const paramCount = ((opcode === Opcode.CALLE ? inst.operands[2] : inst.operands[1]) >> 1) + 1;
    let name;
    switch (opcode) {
      case Opcode.CALLK:
        name = lookups.kernelName(inst.operands[0]);
        break;
      case Opcode.CALLB:
        name = lookups.possiblyMissingPublicProcedureName(0, inst.operands[0]);
        break;
      case Opcode.CALLE:
        name = lookups.possiblyMissingPublicProcedureName(inst.operands[0], inst.operands[1]);
        break;
      default:
        name = lookups.localProcedureName(inst.target);
        // Tracked so we can tell whether a local procedure "belongs" to a class.
        lookups.trackProcedureCall(inst.target);
        break;
    }
    const call = { type: 'ProcedureCall', name, args: [] };
    // The children are the parameter count and the parameters. A &rest - usually last, but it can be anywhere:
    // (Print &rest #at -1 12) - isn't counted.
    let rests = 0;
    for (const child of node.children) if (this.ctx.opcodeOf(child) === Opcode.REST) rests++;
    if (node.childCount - rests !== paramCount) throw new ConsumptionError(node, 'Unexpected number of call parameters.');
    const count = this.immediate(node.child(0));
    if (count === null || count + 1 !== paramCount) throw new ConsumptionError(node, 'Unexpected call parameter count.');
    for (let i = 1; i < node.childCount; i++) call.args.push(this.expression(node.child(i)));
    return call;
  }

  convertSend(node, inst) {
    const lookups = this.lookups;
    const opcode = inst.opcode;
    const ctx = this.ctx;
    const send = { type: 'SendCall', name: '', target: null, params: [] };
    if (opcode === Opcode.SELF) send.name = SELF_TOKEN;
    else if (opcode === Opcode.SUPER) send.name = 'super';
    const cons = ctx.consumption(node);
    if (cons.stackConsume === 0) {
      // A zero send: presumably where Sierra's programmers put something in extra parentheses. Forward to
      // what produces the accumulator value.
      if (node.childCount !== 1) throw new ConsumptionError(node, 'Unexpected zero send.');
      return this.convert(node.child(0));
    }
    let stackPushesLeft = cons.stackConsume;
    let accLeft = opcode === Opcode.SEND ? 1 : 0;
    let paramsLeft = 0;
    let lookingForSelector = true;
    let sendParam = null;
    let object = null;
    let i = 0;
    const finishParam = () => {
      if (this.maybeConsumeRest(sendParam, i + 1, node)) i++;
      send.params.push(sendParam);
      sendParam = null;
      lookingForSelector = true;
    };
    while ((accLeft || stackPushesLeft) && i < node.childCount) {
      const child = node.child(i);
      const previous = i ? node.child(i - 1) : null;
      const childCons = ctx.consumption(child);
      let used = false;
      if (sendParam && paramsLeft && ctx.opcodeOf(child) === Opcode.REST) {
        // A &rest in the middle of a selector's parameters.
        this.emitted.set(child.pos, (this.emitted.get(child.pos) ?? 0) + 1);
        sendParam.args.push(this.restStatement(this.code[child.pos]));
        used = true;
      }
      if (accLeft && childCons.accGenerate) {
        object = this.expression(child);
        accLeft--;
        used = true;
      }
      if (stackPushesLeft && childCons.stackGenerate) {
        used = true;
        if (lookingForSelector) {
          sendParam = { type: 'SendParam', selector: '', isMethod: true, args: [] };
          lookingForSelector = false;
          const value = this.immediate(child, previous);
          if (value === null) {
            // Occasionally selectors are variables.
            const syntax = this.convert(child);
            if (syntax && syntax.type === 'PropertyValue' && syntax.kind === 'token' && !syntax.indexer) {
              sendParam.selector = syntax.value;
            } else {
              throw new ConsumptionError(child, 'Expected selector.');
            }
          } else {
            sendParam.selector = lookups.selectorName(value);
            sendParam.isMethod = !lookups.isPropertySelectorOnly(value);
          }
        } else if (paramsLeft) {
          paramsLeft--;
          sendParam.args.push(this.expression(child));
          if (paramsLeft === 0) finishParam();
        } else {
          // Must be a parameter count.
          const value = this.immediate(child, previous);
          if (value === null) throw new ConsumptionError(child, 'Expected parameter count.');
          paramsLeft = value;
          if (paramsLeft === 0) finishParam();
        }
        stackPushesLeft--;
      }
      if (!used) this.checkDropped([child]);
      i++;
    }
    if (accLeft || stackPushesLeft || sendParam) throw new ConsumptionError(node, 'Incomplete send.');
    if (i < node.childCount) this.checkDropped(node.children.slice(i));
    if (object) {
      if (object.type === 'PropertyValue' && object.kind === 'token' && !object.indexer) send.name = object.value;
      else send.target = object;
    } else if (!send.name) {
      throw new ConsumptionError(node, 'Send call with no object');
    }
    return send;
  }

  /**
   * @param {import('./instruction-consumption.js').ConsumptionNode} node
   * @returns {Object|null} a syntax node; null for instructions that have no source form (jmp, link)
   */
  convert(node) {
    if (!node.hasPos) return this.convertStructured(node);
    const lookups = this.lookups;
    const ctx = this.ctx;
    let inst = this.code[node.pos];
    if (node.chunkType === ChunkType.ShortCircuitInstruction) {
      // (Reads the variable back; the store itself is elsewhere in the tree.)
      const load = shortCircuitLoads.get(inst.opcode);
      if (load === undefined) throw new ConsumptionError(node, 'Unexpected short circuit');
      inst = { ...inst, opcode: load };
    } else {
      this.emitted.set(node.pos, (this.emitted.get(node.pos) ?? 0) + 1);
    }
    const opcode = inst.opcode;
    switch (opcode) {
      case Opcode.LDI:
      case Opcode.PUSHI: return numberNode(inst.operands[0]);
      case Opcode.PUSH0: return numberNode(0);
      case Opcode.PUSH1: return numberNode(1);
      case Opcode.PUSH2: return numberNode(2);

      case Opcode.PUSH:
        // Forward to what gets into the accumulator.
        if (node.childCount < 1) throw new ConsumptionError(node, 'Unexpected opcode.');
        this.checkDropped(node.children.slice(1));
        return this.convert(node.child(0));

      case Opcode.CALLK:
      case Opcode.CALLB:
      case Opcode.CALLE:
      case Opcode.CALL:
        return this.convertCall(node, inst);

      case Opcode.SELF:
      case Opcode.SEND:
      case Opcode.SUPER:
        return this.convertSend(node, inst);

      case Opcode.BNT:
      case Opcode.BT:
        // One child: the condition.
        if (node.childCount < 1) throw new ConsumptionError(node, 'Unexpected opcode.');
        this.checkDropped(node.children.slice(1));
        return this.convert(node.child(0));

      case Opcode.SUB: case Opcode.MUL: case Opcode.DIV: case Opcode.MOD: case Opcode.SHR: case Opcode.SHL:
      case Opcode.XOR: case Opcode.AND: case Opcode.OR: case Opcode.ADD: case Opcode.EQ: case Opcode.GT:
      case Opcode.LT: case Opcode.LE: case Opcode.NE: case Opcode.GE: case Opcode.UGT: case Opcode.UGE:
      case Opcode.ULT: case Opcode.ULE: {
        if (node.childCount < 2) throw new ConsumptionError(node, 'Unexpected opcode.');
        // The child that pushes on the stack is the first operand.
        let stackNode = node.child(0);
        let accNode = node.child(1);
        if (!ctx.consumption(stackNode).stackGenerate) [stackNode, accNode] = [accNode, stackNode];
        this.checkDropped(node.children.slice(2));
        const result = { type: 'BinaryOp', operator: binaryOperators.get(opcode), left: null, right: null };
        if (opcode >= Opcode.EQ && opcode <= Opcode.ULE) {
          const info = { pos: node.pos, pprevOf: -1, pprevCounts: null };
          if (ctx.opcodeOf(stackNode) === Opcode.PPREV && stackNode.pprevSource >= 0) {
            // Note what converting the pprev's copy of the operand adds, in case the chain is put back together.
            const before = this.emitted;
            this.emitted = new Map();
            result.left = this.expression(stackNode);
            info.pprevCounts = this.emitted;
            info.pprevOf = stackNode.pprevSource;
            this.emitted = before;
            for (const [pos, count] of info.pprevCounts) before.set(pos, (before.get(pos) ?? 0) + count);
          }
          this.comparisons.set(result, info);
        }
        result.left ??= this.expression(stackNode);
        result.right = this.expression(accNode);
        return result;
      }

      case Opcode.BNOT:
      case Opcode.NOT:
      case Opcode.NEG:
        if (node.childCount < 1) throw new ConsumptionError(node, 'Unexpected opcode.');
        this.checkDropped(node.children.slice(1));
        return { type: 'UnaryOp', operator: unaryOperators.get(opcode), operand: this.expression(node.child(0)) };

      case Opcode.REST:
        return this.restStatement(inst);

      case Opcode.LEA: {
        const hasIndexer = ((inst.operands[0] >> 1) & LEA_ACC_AS_INDEX_MOD) === LEA_ACC_AS_INDEX_MOD;
        const { scope, index, name } = this.variableName(inst);
        const value = { type: 'PropertyValue', kind: 'pointer', value: name };
        if (hasIndexer) {
          if (node.childCount < 1) throw new ConsumptionError(node, 'Unexpected opcode.');
          value.indexer = this.expression(node.child(0));
        }
        lookups.trackVariableUsage(scope, index, true); // consider it indexed
        return value;
      }

      case Opcode.CLASS: {
        const className = lookups.className(inst.operands[0]);
        if (!className) throw new ConsumptionError(node, 'Unexpected opcode.');
        return tokenNode(className);
      }

      case Opcode.PUSHSELF:
      case Opcode.SELFID:
        return tokenNode(SELF_TOKEN);

      case Opcode.LOFSA:
      case Opcode.LOFSS:
        // (SQ4, main: there is a lofsa that points into the middle of a string.)
        return lookups.scriptThingValue(inst.target);

      case Opcode.ATOP: // acc to property
      case Opcode.STOP: { // stack to property
        if (node.childCount < 1) throw new ConsumptionError(node, 'Assignment RValue did not exist.');
        this.checkDropped(node.children.slice(1));
        return {
          type: 'Assignment',
          operator: '=',
          target: { type: 'LValue', name: lookups.propertyName(inst.operands[0]), indexer: null },
          value: this.expression(node.child(0)),
        };
      }

      case Opcode.PTOS: case Opcode.PTOA: case Opcode.IPTOA: case Opcode.DPTOA: case Opcode.IPTOS: case Opcode.DPTOS: {
        const value = tokenNode(lookups.propertyName(inst.operands[0]));
        if (opcode === Opcode.IPTOA || opcode === Opcode.IPTOS) return { type: 'UnaryOp', operator: '++', operand: value };
        if (opcode === Opcode.DPTOA || opcode === Opcode.DPTOS) return { type: 'UnaryOp', operator: '--', operand: value };
        return value;
      }

      case Opcode.JMP: // handled by the control flow analysis
      case Opcode.LINK:
      case Opcode.Filename:
      case Opcode.LineNumber:
        return null;

      case Opcode.PPREV:
        // The "previous" accumulator value was found earlier and inserted as a child.
        if (node.childCount < 1) throw new ConsumptionError(node, 'Unexpected opcode.');
        return this.convert(node.child(0));

      case Opcode.RET: {
        const ret = { type: 'Return', value: null };
        if (node.childCount) {
          this.checkDropped(node.children.slice(1));
          ret.value = this.expression(node.child(0));
        }
        return ret;
      }

      case Opcode.TOSS:
        // A lone toss means a "degenerate" switch with only a default case, e.g. SQ5, 200, rightDome::doVerb:
        //      lsp param1; pushi doVerb; push1; lsp param1; &rest 2; super Feature, 6; toss; ret
        // If the first child pushes on the stack it is the switch value; the rest forms the default case.
        if (node.childCount && ctx.consumption(node.child(0)).stackGenerate) {
          return {
            type: 'Switch',
            value: this.expression(node.child(0)),
            cases: [{ type: 'Case', value: null, isDefault: true, body: this.statements(node.children.slice(1)) }],
            switchTo: false,
          };
        }
        throw new ConsumptionError(node, 'Unexpected opcode.');

      default:
        break;
    }

    if (isVariableOpcode(opcode)) {
      const { scope, index, name } = this.variableName(inst);
      const isIndexed = isVOIndexed(opcode);
      lookups.trackVariableUsage(scope, index, isIndexed);
      if (isVOStoreOperation(opcode)) {
        const target = { type: 'LValue', name, indexer: null };
        let indexerNode = null;
        if (isIndexed) {
          // The accumulator is the index.
          indexerNode = node.children.find((c) => ctx.consumption(c).accGenerate) ?? null;
          if (!indexerNode) throw new ConsumptionError(node, 'Array index did not exist.');
          target.indexer = this.expression(indexerNode);
        }
        if (node.childCount < 1) throw new ConsumptionError(node, 'Assignment RValue did not exist.');
        const fromStack = isVOStack(opcode);
        let valueNode = null;
        for (const child of node.children) {
          const c = ctx.consumption(child);
          if ((fromStack && c.stackGenerate) || (!fromStack && c.accGenerate)) valueNode = child;
        }
        if (!valueNode) throw new ConsumptionError(node, 'Assignment RValue did not exist.');
        this.checkDropped(node.children.filter((c) => c !== valueNode && c !== indexerNode));
        return { type: 'Assignment', operator: '=', target, value: this.expression(valueNode) };
      }
      let indexer = null;
      if (isIndexed) {
        if (node.childCount < 1) throw new ConsumptionError(node, 'Array index did not exist.');
        indexer = this.expression(node.child(0));
        this.checkDropped(node.children.slice(1));
      }
      const value = tokenNode(name, indexer);
      if (isVOIncremented(opcode)) return { type: 'UnaryOp', operator: '++', operand: value };
      if (isVODecremented(opcode)) return { type: 'UnaryOp', operator: '--', operand: value };
      return value;
    }

    // E.g. a dup that could not be resolved, or a toss used in odd circumstances.
    throw new ConsumptionError(node, 'Unexpected opcode.');
  }
}

// ---- per-function clean-up of the syntax tree ----------------------------------------------------------

const CHILD_FIELDS = {
  PropertyValue: ['indexer'],
  LValue: ['indexer'],
  Assignment: ['target', 'value'],
  BinaryOp: ['left', 'right'],
  NaryOp: ['operands'],
  UnaryOp: ['operand'],
  SendCall: ['target', 'params'],
  SendParam: ['args'],
  ProcedureCall: ['args'],
  Return: ['value'],
  If: ['condition', 'thenBody', 'elseBody'],
  Switch: ['value', 'cases'],
  Case: ['value', 'body'],
  While: ['condition', 'body'],
  DoLoop: ['body', 'condition'],
  CodeBlock: ['statements'],
  AsmBlock: ['statements'],
  Asm: ['args'],
};

/** Calls fn(node, parent) for every node under the statements, parents first. */
export function walkStatements(nodes, fn, parent = null) {
  for (const node of nodes) {
    if (!node) continue;
    fn(node, parent);
    const fields = CHILD_FIELDS[node.type];
    if (!fields) continue;
    for (const field of fields) {
      const value = node[field];
      if (Array.isArray(value)) walkStatements(value, fn, node);
      else if (value && typeof value === 'object') walkStatements([value], fn, node);
    }
  }
}

const isLogical = (node) => node.type === 'BinaryOp' && (node.operator === 'and' || node.operator === 'or');

// De Morgan: (not (and a b)) -> (or (not a) (not b)), for the conditions of ifs and loops.
function collapseNot(statement) {
  if (isLogical(statement)) {
    statement.left = collapseNot(statement.left);
    statement.right = collapseNot(statement.right);
    return statement;
  }
  if (statement.type === 'UnaryOp' && statement.operator === 'not' && isLogical(statement.operand)) {
    const child = statement.operand;
    child.operator = child.operator === 'and' ? 'or' : 'and';
    child.left = { type: 'UnaryOp', operator: 'not', operand: child.left };
    child.right = { type: 'UnaryOp', operator: 'not', operand: child.right };
    return child;
  }
  return statement;
}

const HEX_OPERATORS = new Set(['|', '&', '^', '>>', '<<']);
const NEGATIVE_OPERATORS = new Set(['+', '-', '<', '>', '<=', '>=']);

/**
 * CollapseNots, ResolveCallSiteParameters, DetermineHexValues and DetermineNegativeValues, in that order.
 * @param {Object[]} body the function's statements (modified in place)
 * @param {import('./config.js').DecompilerConfig|null} config
 */
export function cleanUpFunctionBody(body, config) {
  walkStatements(body, (node) => {
    if (node.type === 'If' || node.type === 'While' || node.type === 'DoLoop') node.condition = collapseNot(node.condition);
  });
  if (config) {
    walkStatements(body, (node) => {
      if (node.type === 'SendParam') config.resolveMethodCallParameterTypes(node);
      else if (node.type === 'ProcedureCall') config.resolveProcedureCallParameterTypes(node);
    });
  }
  // The operands of bitwise operations are written in hex ...
  walkStatements(body, (node, parent) => {
    if (node.type !== 'PropertyValue' || node.kind !== 'number' || !parent) return;
    if ((parent.type === 'BinaryOp' && HEX_OPERATORS.has(parent.operator)) || (parent.type === 'UnaryOp' && parent.operator === '~')) {
      node.hex = true;
      delete node.negative;
    }
  });
  // ... and those of additions and signed comparisons as negative numbers when they are large.
  walkStatements(body, (node, parent) => {
    if (node.type !== 'PropertyValue' || node.kind !== 'number' || !parent) return;
    if (parent.type === 'BinaryOp' && NEGATIVE_OPERATORS.has(parent.operator) && node.value > 32768) node.negative = true;
  });
}

// The parser's grammar: turns the context-free SCI grammar rules (the "parse tree branches" of vocab.900 /
// vocab.901) into strict Greibach normal form (strict GNF), and tests tokenized input against that grammar,
// writing the parse tree when the input is a sentence of the language.
//
// Ports ScummVM's engines/sci/parser/grammar.cpp function by function, with its names. Differences that come
// with the language:
// - A ParseRuleList is a JS array of `{ terminal, rule }` entries instead of a singly linked list; the empty
//   array stands for ScummVM's null list. The order of the entries is the order of the linked list.
// - Tree nodes point at each other by reference (`left` / `right` are nodes or null), as the C++ pointers do.
// - Functions that print to ScummVM's debug console take a `verbose` callback that receives the text instead.
//
// The node types and the grammar's magic numbers are part of vocabulary.h; they are defined here (and
// re-exported by vocabulary.js) so that this module does not depend on vocabulary.js.

/** Number of nodes of a parse tree (the size of `Vocabulary._parserNodes` and of the said tree). */
export const VOCAB_TREE_NODES = 500;

export const VOCAB_TREE_NODE_LAST_WORD_STORAGE = 0x140;
export const VOCAB_TREE_NODE_COMPARE_TYPE = 0x146;
export const VOCAB_TREE_NODE_COMPARE_GROUP = 0x14d;
export const VOCAB_TREE_NODE_FORCE_STORAGE = 0x154;

/** ParseTypes: the `type` of a ParseTreeNode. */
export const kParseTreeWordNode = 4;
export const kParseTreeLeafNode = 5;
export const kParseTreeBranchNode = 6;

/**
 * @typedef {object} ParseTreeNode
 * @property {number} type kParseTreeWordNode, kParseTreeLeafNode or kParseTreeBranchNode
 * @property {number} value for leaves
 * @property {?ParseTreeNode} left left child, for branches
 * @property {?ParseTreeNode} right right child, for branches (and word leaves)
 */

/**
 * @typedef {object} ParseTreeBranch one grammar rule as stored in the resource (parse_tree_branch_t)
 * @property {number} id
 * @property {number[]} data 10 values, the last always 0
 */

/**
 * @typedef {object} ResultWord
 * @property {number} _class word class
 * @property {number} _group word group
 */

/** A zeroed array of `count` parse tree nodes (ScummVM's `ParseTreeNode nodes[count]` after memset). */
export function createParseTreeNodes(count = VOCAB_TREE_NODES) {
  const nodes = new Array(count);
  for (let i = 0; i < count; i++) nodes[i] = { type: 0, value: 0, left: null, right: null };
  return nodes;
}

// Tokens are kept as 32-bit signed integers, like the `int`s of ParseRule::_data, so that the two parenthesis
// tokens compare equal to these constants after any bitwise operation.
const TOKEN_OPAREN = 0xff000000 | 0;
const TOKEN_CPAREN = 0xfe000000 | 0;
const TOKEN_TERMINAL_CLASS = 0x10000;
const TOKEN_TERMINAL_GROUP = 0x20000;
const TOKEN_STUFFING_LEAF = 0x40000;
const TOKEN_STUFFING_WORD = 0x80000;
const TOKEN_NON_NT = TOKEN_OPAREN | TOKEN_TERMINAL_CLASS | TOKEN_TERMINAL_GROUP | TOKEN_STUFFING_LEAF | TOKEN_STUFFING_WORD;
const TOKEN_TERMINAL = TOKEN_TERMINAL_CLASS | TOKEN_TERMINAL_GROUP;

// ScummVM's iteration counter of buildGNF only runs in verbose mode, so nothing bounds the loop otherwise.
// A grammar that needs this many rounds is left-recursive and would never finish.
const GNF_MAX_ITERATIONS = 1000;

/** Thrown when a parse tree does not fit in its node array (ScummVM would write past the array). */
class ParseTreeOverflow extends Error {}

function hex(value, digits) {
  return (value >>> 0).toString(16).padStart(digits, '0');
}

export class ParseRule {
  constructor() {
    /** non-terminal ID */
    this._id = 0;
    /** first terminal or non-terminal */
    this._firstSpecial = 0;
    /** number of terminals and non-terminals */
    this._numSpecials = 0;
    /** actual data @type {number[]} */
    this._data = [];
  }

  /** The copy constructor. */
  clone() {
    const rule = new ParseRule();
    rule._id = this._id;
    rule._firstSpecial = this._firstSpecial;
    rule._numSpecials = this._numSpecials;
    rule._data = this._data.slice();
    return rule;
  }

  /** operator== */
  equals(other) {
    if (this._id !== other._id || this._firstSpecial !== other._firstSpecial || this._numSpecials !== other._numSpecials) return false;
    const a = this._data;
    const b = other._data;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
}

/** The ParseRuleList constructor: one list entry for a rule. */
function ParseRuleList(rule) {
  const term = rule._data[rule._firstSpecial];
  // Terminal character this rule matches against or 0 for a non-terminal rule
  return { terminal: (term & TOKEN_TERMINAL) ? term : 0, rule };
}

/**
 * One rule as text, e.g. `[12f] -> (141 14f _C(0080)_) [1 specials]`.
 * @param {?ParseRule} rule
 * @returns {string}
 */
export function vocab_print_rule(rule) {
  let wspace = 0;

  if (!rule) return 'NULL rule';

  let out = `[${hex(rule._id, 3)}] -> `;

  if (!rule._data.length) out += 'e';

  for (let i = 0; i < rule._data.length; i++) {
    const token = rule._data[i];

    if (token === TOKEN_OPAREN) {
      if (i === rule._firstSpecial) out += '_';

      out += '(';
      wspace = 0;
    } else if (token === TOKEN_CPAREN) {
      if (i === rule._firstSpecial) out += '_';

      out += ')';
      wspace = 0;
    } else {
      if (wspace) out += ' ';

      if (i === rule._firstSpecial) out += '_';
      if (token & TOKEN_TERMINAL_CLASS) out += `C(${hex(token & 0xffff, 4)})`;
      else if (token & TOKEN_TERMINAL_GROUP) out += `G(${hex(token & 0xffff, 4)})`;
      else if (token & TOKEN_STUFFING_LEAF) out += hex(token & 0xffff, 3);
      else if (token & TOKEN_STUFFING_WORD) out += `{${hex(token & 0xffff, 3)}}`;
      else out += `[${hex(token, 3)}]`; /* non-terminal */
      wspace = 1;
    }

    if (i === rule._firstSpecial) out += '_';
  }
  return `${out} [${rule._numSpecials} specials]`;
}

function _vdup(a) {
  return a.clone();
}

function _vinsert(turkey, stuffing) {
  let firstnt = turkey._firstSpecial;

  // Search for first TOKEN_NON_NT in 'turkey'
  while ((firstnt < turkey._data.length) && (turkey._data[firstnt] & TOKEN_NON_NT)) firstnt++;

  // If no TOKEN_NON_NT found, or if it doesn't match the id of 'stuffing', abort.
  if ((firstnt === turkey._data.length) || (turkey._data[firstnt] !== stuffing._id)) return null;

  // Create a new rule as a copy of 'turkey', where the token firstnt has been substituted
  // by the rule 'stuffing'.
  const rule = new ParseRule();
  rule._id = turkey._id;
  rule._numSpecials = turkey._numSpecials + stuffing._numSpecials - 1;
  rule._firstSpecial = firstnt + stuffing._firstSpecial;

  // Replace rule->_data[firstnt] by all of stuffing->_data
  const data = turkey._data.slice(0, firstnt);
  for (let i = 0; i < stuffing._data.length; i++) data.push(stuffing._data[i]);
  for (let i = firstnt + 1; i < turkey._data.length; i++) data.push(turkey._data[i]);
  rule._data = data;

  return rule;
}

/** @param {ParseTreeBranch} branch */
function _vbuild_rule(branch) {
  let tokens = 0;
  let tokenpos = 0;

  while (tokenpos < 10 && branch.data[tokenpos]) {
    const type = branch.data[tokenpos];
    tokenpos += 2;

    if ((type === VOCAB_TREE_NODE_COMPARE_TYPE) || (type === VOCAB_TREE_NODE_COMPARE_GROUP) || (type === VOCAB_TREE_NODE_FORCE_STORAGE)) ++tokens;
    else if (type > VOCAB_TREE_NODE_LAST_WORD_STORAGE) tokens += 5;
    else return null; // invalid
  }

  const rule = new ParseRule();

  rule._id = branch.id;
  rule._numSpecials = tokenpos >> 1;
  rule._data = new Array(tokens).fill(0);
  rule._firstSpecial = 0;

  tokens = 0;
  for (let i = 0; i < tokenpos; i += 2) {
    const type = branch.data[i];
    const value = branch.data[i + 1];

    if (type === VOCAB_TREE_NODE_COMPARE_TYPE) rule._data[tokens++] = value | TOKEN_TERMINAL_CLASS;
    else if (type === VOCAB_TREE_NODE_COMPARE_GROUP) rule._data[tokens++] = value | TOKEN_TERMINAL_GROUP;
    else if (type === VOCAB_TREE_NODE_FORCE_STORAGE) rule._data[tokens++] = value | TOKEN_STUFFING_WORD;
    else { // normal inductive rule
      rule._data[tokens++] = TOKEN_OPAREN;
      rule._data[tokens++] = type | TOKEN_STUFFING_LEAF;
      rule._data[tokens++] = value | TOKEN_STUFFING_LEAF;

      if (i === 0) rule._firstSpecial = tokens;

      rule._data[tokens++] = value; // The non-terminal
      rule._data[tokens++] = TOKEN_CPAREN;
    }
  }

  return rule;
}

/**
 * @param {ParseRule} rule
 * @param {ResultWord[]} input the readings of one word
 */
function _vsatisfy_rule(rule, input) {
  if (!rule._numSpecials) return null;

  const dep = rule._data[rule._firstSpecial];

  let count = 0;
  let match = 0;
  const matches = [];

  // We store the first match in 'match', and any subsequent matches in
  // 'matches'. 'match' replaces the special in the rule, and 'matches' gets
  // inserted after it.
  for (const iter of input) {
    if (((dep & TOKEN_TERMINAL_CLASS) && ((dep & 0xffff) & iter._class)) ||
        ((dep & TOKEN_TERMINAL_GROUP) && ((dep & 0xffff) & iter._group))) {
      if (count === 0) match = TOKEN_STUFFING_WORD | iter._group;
      else matches.push(TOKEN_STUFFING_WORD | iter._group);
      count++;
    }
  }

  if (count) {
    const retval = rule.clone();
    retval._data[rule._firstSpecial] = match;
    if (count > 1) retval._data.splice(rule._firstSpecial + 1, 0, ...matches);
    retval._numSpecials--;
    retval._firstSpecial = 0;

    if (retval._numSpecials) { // find first special, if it exists
      for (let i = rule._firstSpecial; i < retval._data.length; ++i) {
        const tmp = retval._data[i];
        if (!(tmp & TOKEN_NON_NT) || (tmp & TOKEN_TERMINAL)) {
          retval._firstSpecial = i;
          break;
        }
      }
    }

    return retval;
  }
  return null;
}

/**
 * Appends a rule to a list unless the list already has it.
 * @param {{terminal: number, rule: ParseRule}[]} list
 * @param {?ParseRule} rule
 * @param {?function(string): void} [warn]
 */
function _vocab_add_rule(list, rule, warn) {
  if (!rule) return list;
  if (!rule._data.length) {
    // Special case for qfg2 demo
    warn?.('no rule contents on _vocab_add_rule()');
    return list;
  }

  const new_elem = ParseRuleList(rule);

  if (list.length) {
    const term = new_elem.terminal;

    // As in ScummVM, the head of the list is never compared with the new rule.
    for (let i = 1; i < list.length; i++) {
      if (list[i].terminal === term && list[i].rule.equals(rule)) return list; // No duplicate rules
    }
  }

  list.push(new_elem);
  return list;
}

/** A rule list as text, one rule per line (ParseRuleList::print). */
function printRuleList(list) {
  let out = '';
  let pos = 0;
  for (const entry of list) {
    out += `R${String(pos).padStart(3, '0')}: ${vocab_print_rule(entry.rule)}\n`;
    pos++;
  }
  return `${out}${pos} rules total.\n`;
}

/**
 * Cuts the list before its first terminal rule (the head never counts) and returns the cut-off tail.
 * @param {{terminal: number, rule: ParseRule}[]} list
 */
function _vocab_split_rule_list(list) {
  let i = 1;
  while (i < list.length && !list[i].terminal) i++;
  return list.splice(i);
}

function _vocab_merge_rule_lists(l1, l2, warn) {
  for (const seeker of l2) _vocab_add_rule(l1, seeker.rule, warn);
  return l1;
}

function _vocab_rule_list_length(list) {
  return list.length;
}

function _vocab_clone_rule_list_by_id(list, id, warn) {
  const result = [];

  for (const seeker of list) {
    if (seeker.rule._id === id) _vocab_add_rule(result, _vdup(seeker.rule), warn);
  }

  return result;
}

/**
 * Constructs the Greibach Normal Form of the grammar supplied in 'branches' (Vocabulary::buildGNF).
 *
 * The original SCI rules are in almost-CNF (Chomsky Normal Form). Note that branch[0] is used only for a few
 * magical incantations, as it is treated specially by the SCI parser.
 * @param {ParseTreeBranch[]} branches
 * @param {?function(string): void} [verbose] receives the debug output. As in ScummVM, a verbose build only
 *   prints the rules and returns null
 * @param {?function(string): void} [warn] receives ScummVM's warnings
 * @returns {?{terminal: number, rule: ParseRule}[]} the GNF rules describing the same language that was
 *   described by 'branches', or null when a branch is invalid
 */
export function buildGNF(branches, verbose = null, warn = null) {
  let iterations = 0;
  let rounds = 0;
  let termrules = 0;
  const ntlist = [];

  for (let i = 1; i < branches.length; i++) { // branch rule 0 is treated specially
    const rule = _vbuild_rule(branches[i]);
    if (!rule) return null;
    _vocab_add_rule(ntlist, rule, warn);
  }

  let tlist = _vocab_split_rule_list(ntlist);
  const ntrules_nr = _vocab_rule_list_length(ntlist);

  if (verbose) verbose(`Starting with ${ntrules_nr} rules\n`);

  let new_tlist = tlist;
  tlist = [];

  do {
    const new_new_tlist = [];

    for (const ntseeker of ntlist) {
      for (const tseeker of new_tlist) {
        const newrule = _vinsert(ntseeker.rule, tseeker.rule);
        if (newrule) _vocab_add_rule(new_new_tlist, newrule, warn);
      }
    }

    tlist = _vocab_merge_rule_lists(tlist, new_tlist, warn);
    new_tlist = new_new_tlist;
    termrules = _vocab_rule_list_length(new_new_tlist);

    if (verbose) verbose(`After iteration #${++iterations}: ${termrules} new term rules\n`);

    if (++rounds >= GNF_MAX_ITERATIONS) {
      throw new Error('The parser grammar (parse tree branches vocabulary) cannot be brought into normal form: it is left-recursive');
    }
  } while (termrules && (iterations < 30));

  if (verbose) {
    verbose('\nGNF rules:\n');
    verbose(printRuleList(tlist));
    return null;
  }

  return tlist;
}

/** @param {{pos: number}} pos the last node in use; advanced as nodes are taken */
function nextNode(nodes, pos) {
  if (pos.pos + 1 >= nodes.length) throw new ParseTreeOverflow();
  return nodes[++pos.pos];
}

function _vbpt_pareno(nodes, pos, base) {
  // Opens parentheses
  const node = nextNode(nodes, pos);
  nodes[base].left = node;
  node.type = kParseTreeBranchNode;
  node.left = null;
  node.right = null;
  return pos.pos;
}

function _vbpt_parenc(nodes, pos, paren) {
  // Closes parentheses for appending
  const node = nextNode(nodes, pos);
  nodes[paren].right = node;
  node.type = kParseTreeBranchNode;
  node.left = null;
  node.right = null;
  return pos.pos;
}

function _vbpt_append(nodes, pos, base, value) {
  // writes one value to an existing base node and creates a successor node for writing
  let node = nextNode(nodes, pos);
  nodes[base].left = node;
  node.type = kParseTreeLeafNode;
  node.value = value;
  node.right = null;
  node = nextNode(nodes, pos);
  nodes[base].right = node;
  node.type = kParseTreeBranchNode;
  node.left = null;
  node.right = null;
  return pos.pos;
}

function _vbpt_terminate(nodes, pos, base, value) {
  // Terminates, overwriting a nextwrite forknode
  nodes[base].type = kParseTreeLeafNode;
  nodes[base].value = value;
  nodes[base].right = null;
  return pos.pos;
}

function _vbpt_append_word(nodes, pos, base, value) {
  // writes one value to an existing node and creates a sibling for writing
  const node = nextNode(nodes, pos);
  nodes[base].type = kParseTreeWordNode;
  nodes[base].value = value;
  nodes[base].right = node;
  node.type = kParseTreeBranchNode;
  node.left = null;
  node.right = null;
  return pos.pos;
}

function _vbpt_terminate_word(nodes, pos, base, value) {
  // Terminates, overwriting a nextwrite forknode
  nodes[base].type = kParseTreeWordNode;
  nodes[base].value = value;
  nodes[base].right = null;
  return pos.pos;
}

function _vbpt_write_subexpression(nodes, pos, rule, rulepos, writepos, warn) {
  let token;

  while ((token = ((rulepos < rule._data.length) ? rule._data[rulepos++] : TOKEN_CPAREN)) !== TOKEN_CPAREN) {
    let nexttoken = (rulepos < rule._data.length) ? rule._data[rulepos] : TOKEN_CPAREN;
    if (token === TOKEN_OPAREN) {
      const writepos2 = _vbpt_pareno(nodes, pos, writepos);
      rulepos = _vbpt_write_subexpression(nodes, pos, rule, rulepos, writepos2, warn);
      nexttoken = (rulepos < rule._data.length) ? rule._data[rulepos] : TOKEN_CPAREN;
      if (nexttoken !== TOKEN_CPAREN) writepos = _vbpt_parenc(nodes, pos, writepos);
    } else if (token & TOKEN_STUFFING_LEAF) {
      if (nexttoken === TOKEN_CPAREN) writepos = _vbpt_terminate(nodes, pos, writepos, token & 0xffff);
      else writepos = _vbpt_append(nodes, pos, writepos, token & 0xffff);
    } else if (token & TOKEN_STUFFING_WORD) {
      if (nexttoken === TOKEN_CPAREN) writepos = _vbpt_terminate_word(nodes, pos, writepos, token & 0xffff);
      else writepos = _vbpt_append_word(nodes, pos, writepos, token & 0xffff);
    } else {
      warn?.(`Error in parser (grammar.js, _vbpt_write_subexpression()): Rule data broken in rule ${vocab_print_rule(rule)}, at token position ${pos.pos}`);
      return rulepos;
    }
  }

  return rulepos;
}

/**
 * Builds a parse tree from a list of words, using a set of Greibach Normal Form rules (Vocabulary::parseGNF).
 * @param {ParseTreeNode[]} parserNodes the tree to write (Vocabulary::_parserNodes)
 * @param {ResultWord[][]} words the words to build the tree from: for each word its possible readings
 * @param {ParseTreeBranch[]} parserBranches the grammar as loaded; only branch 0 is used here
 * @param {?{terminal: number, rule: ParseRule}[]} parserRules the GNF rules of buildGNF
 * @param {?function(string): void} [verbose] receives the debug output
 * @param {?function(string): void} [warn] receives ScummVM's warnings
 * @returns {number} 0 on success, 1 if the tree couldn't be built in VOCAB_TREE_NODES nodes or if the sentence
 *   structure in 'words' is not part of the language described by the grammar
 */
export function parseGNF(parserNodes, words, parserBranches, parserRules, verbose = null, warn = null) {
  // ScummVM reads _parserBranches[0] and walks _parserRules unchecked; without a grammar nothing can match.
  if (!parserBranches.length || !parserRules) {
    if (verbose) verbose('No results.\n');
    return 1;
  }

  // Get the start rules:
  let work = _vocab_clone_rule_list_by_id(parserRules, parserBranches[0].data[1], warn);
  const words_nr = words.length;

  for (let word = 0; word < words_nr; word++) {
    let new_work = [];
    const reduced_rules = [];

    if (verbose) verbose(`Adding word ${word}...\n`);

    for (const seeker of work) {
      if (seeker.rule._numSpecials <= (words_nr - word)) {
        _vocab_add_rule(reduced_rules, _vsatisfy_rule(seeker.rule, words[word]), warn);
      }
    }

    if (!reduced_rules.length) {
      if (verbose) verbose('No results.\n');
      return 1;
    }

    if (word + 1 < words_nr) {
      for (const seeker of reduced_rules) {
        if (seeker.rule._numSpecials) {
          const my_id = seeker.rule._data[seeker.rule._firstSpecial];

          for (const subseeker of parserRules) {
            if (subseeker.rule._id === my_id) _vocab_add_rule(new_work, _vinsert(seeker.rule, subseeker.rule), warn);
          }
        }
      }
    } else { // last word
      new_work = reduced_rules;
    }

    work = new_work;
    if (verbose) verbose(`Now at ${_vocab_rule_list_length(work)} candidates\n`);
    if (!work.length) {
      if (verbose) verbose('No results.\n');
      return 1;
    }
  }

  const results = work;

  // ScummVM dereferences the first result unchecked; there is none when there were no words.
  if (!results.length) {
    if (verbose) verbose('No results.\n');
    return 1;
  }

  if (verbose) {
    verbose(`All results (excluding the surrounding '(141 ${hex(parserBranches[0].id, 3)}' and ')'):\n`);
    verbose(printRuleList(results));
    verbose('\n');
  }

  // now use the first result
  parserNodes[0].type = kParseTreeBranchNode;
  parserNodes[0].left = parserNodes[1];
  parserNodes[0].right = parserNodes[2];

  parserNodes[1].type = kParseTreeLeafNode;
  parserNodes[1].value = 0x141;
  parserNodes[1].right = null;

  parserNodes[2].type = kParseTreeBranchNode;
  parserNodes[2].left = null;
  parserNodes[2].right = null;

  const pos = { pos: 2 };

  try {
    const temp = _vbpt_append(parserNodes, pos, 2, parserBranches[0].id);
    _vbpt_write_subexpression(parserNodes, pos, results[0].rule, 0, temp, warn);
  } catch (e) {
    if (!(e instanceof ParseTreeOverflow)) throw e;
    // Mark parse tree as unused
    parserNodes[0].type = kParseTreeLeafNode;
    parserNodes[0].value = 0;
    parserNodes[0].left = null;
    parserNodes[0].right = null;
    warn?.(`The sentence needs a parse tree of more than ${parserNodes.length} nodes`);
    return 1;
  }

  return 0;
}
